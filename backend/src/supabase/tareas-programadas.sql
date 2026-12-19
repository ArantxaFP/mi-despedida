-- OJO VERSION ANTERIOR DE LA CONFIGURACION DE SUPABASE CRON
-- Pendiente de adaptacion y revision para PROD
-- No ejecutar en DEV ni en PROD


-- Mi despedida | Configuración de Supabase Cron para versión MVP
-- Ejecutar como postgres en el SQL Editor de Supabase, con los envíos y la purga deshabilitados en Render.
-- Las funciones de detección no envían correos, no eliminan datos y no sustituyen las validaciones de NestJS.

BEGIN;

-- 1. Crear un esquema interno que no debe exponerse mediante Data API
CREATE SCHEMA IF NOT EXISTS mi_despedida_cron;
REVOKE ALL ON SCHEMA mi_despedida_cron FROM PUBLIC, anon, authenticated, service_role;

-- 2. Comprobar el horario ordinario y la excepción nocturna
-- La hora local se calcula con Barcelona y la excepción se calcula en UTC, equivalente a GMT.
-- Cron sigue comprobando el reloj cada minuto, pero durante la pausa no consulta las tablas operativas salvo a las 03:30 UTC.
CREATE OR REPLACE FUNCTION mi_despedida_cron.horario_despedidas(p_ahora timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $funcion$
    SELECT (p_ahora AT TIME ZONE 'Europe/Madrid')::time < TIME '02:00'
        OR (p_ahora AT TIME ZONE 'Europe/Madrid')::time >= TIME '07:00'
        OR date_trunc('minute', p_ahora AT TIME ZONE 'UTC')::time = TIME '03:30';
$funcion$;

-- 3. Detectar trabajo pendiente de despedidas en modo MVP
-- Los límites de dos intentos corresponden al MVP; revisar esta función antes de cambiar al modo completo.
-- Los márgenes de 2 minutos, 2 horas y 5 minutos deben mantenerse coordinados con tiempos-brevo.ts.
-- Nest vuelve a comprobar fechas, autorizaciones, cuotas, bloqueos y resultados antes de actuar.
CREATE OR REPLACE FUNCTION mi_despedida_cron.hay_despedidas_pendientes(p_ahora timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $funcion$
    SELECT
        -- 3.1. Eventos persistidos pendientes de procesamiento, incluso de solicitudes canceladas o finalizadas
        EXISTS (
            SELECT 1 FROM public.eventos_brevo e
            WHERE e.procesado_en IS NULL
              AND e.tipo_comunicacion IN ('aviso_activacion', 'comunicacion_despedida')
        )
        -- 3.2. Avisos de seguridad pendientes de envío o reintento
        OR EXISTS (
            SELECT 1
            FROM public.avisos_activacion_administrador a
            JOIN public.solicitudes_activacion s ON s.id = a.solicitud_id
            JOIN public.cuentas c ON c.id = s.administrador_id
            WHERE a.estado_envio IN ('pendiente', 'reintento_programado')
              AND a.numero_intentos_automaticos < 2
              AND a.numero_intentos_automaticos + a.numero_intentos_manuales < 2
              AND a.proximo_intento_en <= p_ahora
              AND NOT EXISTS (
                  SELECT 1 FROM public.cuotas_consumo_brevo b
                  WHERE b.tipo_consumo = 'bloqueo_envios_avisos'
                    AND b.periodo_inicio <= p_ahora AND b.periodo_fin > p_ahora
              )
              AND a.cancelado_en IS NULL AND a.entregado_en IS NULL
              AND s.estado IN ('pendiente_validacion', 'periodo_seguridad')
              AND c.rol = 'administrador' AND c.estado = 'activa'
        )
        -- 3.3. Avisos pendientes de confirmación cuyo margen de espera ha vencido
        OR EXISTS (
            SELECT 1
            FROM public.avisos_activacion_administrador a
            JOIN public.solicitudes_activacion s ON s.id = a.solicitud_id
            JOIN public.cuentas c ON c.id = s.administrador_id
            CROSS JOIN LATERAL (
                SELECT i.estado, i.iniciado_en, i.aceptado_por_brevo_en,
                       i.entregado_en, i.finalizado_en, i.codigo_error
                FROM public.intentos_envio_avisos_activacion i
                WHERE i.aviso_id = a.id
                  AND (
                      (a.numero_intentos_automaticos < 2
                       AND a.numero_intentos_automaticos + a.numero_intentos_manuales < 2)
                      OR (
                          i.estado IN ('aceptado_brevo', 'pendiente_confirmacion', 'incierto')
                          AND i.entregado_en IS NULL AND i.finalizado_en IS NULL
                          AND i.codigo_error IS DISTINCT FROM 'PLAZO_CONFIRMACION_AGOTADO'
                      )
                  )
                ORDER BY i.numero_intento DESC
                LIMIT 1
            ) i
            WHERE a.estado_envio IN ('aceptado_brevo', 'pendiente_confirmacion')
              AND a.entregado_en IS NULL AND a.cancelado_en IS NULL
              AND s.estado IN ('pendiente_validacion', 'periodo_seguridad')
              AND c.rol = 'administrador' AND c.estado = 'activa'
              AND i.estado IN ('aceptado_brevo', 'pendiente_confirmacion', 'incierto')
              AND i.entregado_en IS NULL AND i.finalizado_en IS NULL
              AND i.codigo_error IS DISTINCT FROM 'PLAZO_CONFIRMACION_AGOTADO'
              AND p_ahora >= CASE
                  WHEN a.numero_intentos_automaticos < 2
                   AND a.numero_intentos_automaticos + a.numero_intentos_manuales < 2
                  THEN greatest(
                      coalesce(i.aceptado_por_brevo_en, i.iniciado_en) + INTERVAL '2 minutes',
                      coalesce(a.primer_intento_en, i.aceptado_por_brevo_en, i.iniciado_en)
                      + CASE WHEN a.numero_intentos_automaticos = 0
                             THEN INTERVAL '0 minutes' ELSE INTERVAL '15 minutes' END
                  )
                  ELSE coalesce(i.aceptado_por_brevo_en, i.iniciado_en) + INTERVAL '2 hours'
              END
        )
        -- 3.4. Intentos de avisos interrumpidos, incluso si la cuenta está suspendida o el aviso cancelado
        OR EXISTS (
            SELECT 1 FROM public.intentos_envio_avisos_activacion i
            WHERE i.estado = 'en_proceso'
              AND i.iniciado_en <= p_ahora - INTERVAL '5 minutes'
              AND i.referencia_proveedor IS NULL
              AND i.aceptado_por_brevo_en IS NULL
              AND i.entregado_en IS NULL AND i.finalizado_en IS NULL
        )
        -- 3.5. Solicitudes cuyo periodo de seguridad ha finalizado, incluso si no tienen destinatarios
        OR EXISTS (
            SELECT 1
            FROM public.solicitudes_activacion s
            JOIN public.cuentas c ON c.id = s.administrador_id
            WHERE s.estado = 'periodo_seguridad'
              AND s.validada_en IS NOT NULL AND s.asignacion_validador_id IS NOT NULL
              AND s.procesar_desde <= p_ahora
              AND s.cancelada_en IS NULL AND s.procesamiento_iniciado_en IS NULL
              AND s.finalizada_en IS NULL
              AND c.rol = 'administrador' AND c.estado = 'activa'
        )
        -- 3.6. Comunicaciones pendientes cuyo momento de envío o reintento ha llegado
        OR EXISTS (
            SELECT 1
            FROM public.comunicaciones_lote l
            JOIN public.solicitudes_activacion s ON s.id = l.solicitud_id
            JOIN public.cuentas c ON c.id = s.administrador_id
            WHERE l.estado_envio IN ('pendiente', 'reintento_programado')
              AND l.numero_intentos < 2
              AND l.proximo_intento_en <= p_ahora AND l.entregado_en IS NULL
              AND NOT EXISTS (
                  SELECT 1 FROM public.cuotas_consumo_brevo b
                  WHERE b.tipo_consumo = 'bloqueo_envios_avisos'
                    AND b.periodo_inicio <= p_ahora AND b.periodo_fin > p_ahora
              )
              AND s.estado IN ('en_procesamiento', 'con_incidencias')
              AND s.procesamiento_iniciado_en IS NOT NULL
              AND s.cancelada_en IS NULL AND s.finalizada_en IS NULL
              AND s.envios_detenidos_en IS NULL
              AND c.rol = 'administrador' AND c.estado = 'activa'
        )
        -- 3.7. Intentos de comunicaciones interrumpidos
        OR EXISTS (
            SELECT 1
            FROM public.intentos_envio i
            JOIN public.comunicaciones_lote l ON l.id = i.comunicacion_id
            JOIN public.solicitudes_activacion s ON s.id = l.solicitud_id
            WHERE i.estado = 'en_proceso'
              AND i.iniciado_en <= p_ahora - INTERVAL '5 minutes'
              AND i.referencia_proveedor IS NULL AND i.aceptado_por_brevo_en IS NULL
              AND i.entregado_en IS NULL AND i.finalizado_en IS NULL
              AND s.cancelada_en IS NULL AND s.finalizada_en IS NULL
        )
        -- 3.8. Resultados de comunicaciones pendientes de reconciliación
        OR EXISTS (
            SELECT 1
            FROM public.intentos_envio i
            JOIN public.comunicaciones_lote l ON l.id = i.comunicacion_id
            JOIN public.solicitudes_activacion s ON s.id = l.solicitud_id
            WHERE i.estado IN ('aceptado_brevo', 'pendiente_confirmacion', 'incierto')
              AND i.finalizado_en IS NULL AND i.entregado_en IS NULL
              AND (i.proxima_consulta_en IS NULL OR i.proxima_consulta_en <= p_ahora)
              AND i.iniciado_en <= p_ahora - INTERVAL '2 minutes'
              AND s.cancelada_en IS NULL AND s.finalizada_en IS NULL
        )
        -- 3.9. Solicitudes que requieren registrar incidencias o comprobar un posible cierre
        -- No despertar Render únicamente porque una solicitud espera un reintento futuro.
        -- El cierre de un lote vacío también se detecta mediante NOT EXISTS.
        OR EXISTS (
            SELECT 1
            FROM public.solicitudes_activacion s
            JOIN public.cuentas c ON c.id = s.administrador_id
            WHERE s.estado IN ('en_procesamiento', 'con_incidencias')
              AND s.procesamiento_iniciado_en IS NOT NULL
              AND s.cancelada_en IS NULL AND s.finalizada_en IS NULL
              AND s.envios_detenidos_en IS NULL
              AND c.rol = 'administrador' AND c.estado = 'activa'
              AND (
                  (
                      s.estado = 'en_procesamiento'
                      AND EXISTS (
                          SELECT 1 FROM public.comunicaciones_lote l
                          WHERE l.solicitud_id = s.id
                            AND (
                                l.estado_envio IN ('reintento_programado', 'pendiente_confirmacion', 'fallido_definitivo')
                                OR (l.estado_envio IN ('entregado', 'fallido_definitivo') AND l.proximo_intento_en IS NOT NULL)
                                OR (l.estado_envio = 'entregado' AND (
                                    l.entregado_en IS NULL OR NOT EXISTS (
                                        SELECT 1 FROM public.intentos_envio i
                                        WHERE i.comunicacion_id = l.id AND i.estado = 'entregado'
                                          AND i.entregado_en IS NOT NULL AND i.finalizado_en IS NOT NULL
                                    )
                                ))
                            )
                      )
                  )
                  OR (
                      NOT EXISTS (
                          SELECT 1 FROM public.comunicaciones_lote l
                          WHERE l.solicitud_id = s.id
                            AND l.estado_envio NOT IN ('entregado', 'fallido_definitivo')
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM public.intentos_envio i
                          JOIN public.comunicaciones_lote l ON l.id = i.comunicacion_id
                          WHERE l.solicitud_id = s.id
                            AND (i.finalizado_en IS NULL OR i.estado NOT IN ('entregado', 'fallido', 'cancelado'))
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM public.comunicaciones_lote l
                          WHERE l.solicitud_id = s.id
                            AND (
                                l.proximo_intento_en IS NOT NULL
                                OR (l.estado_envio = 'entregado' AND (
                                    l.entregado_en IS NULL OR NOT EXISTS (
                                        SELECT 1 FROM public.intentos_envio i
                                        WHERE i.comunicacion_id = l.id AND i.estado = 'entregado'
                                          AND i.entregado_en IS NOT NULL AND i.finalizado_en IS NOT NULL
                                    )
                                ))
                                OR (l.estado_envio = 'fallido_definitivo' AND (
                                    l.numero_intentos < 2
                                    OR EXISTS (
                                        SELECT 1 FROM public.intentos_envio i
                                        WHERE i.comunicacion_id = l.id AND i.estado = 'entregado'
                                    )
                                    OR (SELECT count(*) FROM public.intentos_envio i
                                        WHERE i.comunicacion_id = l.id AND i.estado = 'fallido'
                                          AND i.finalizado_en IS NOT NULL
                                          AND i.codigo_error IS DISTINCT FROM 'BREVO_HTTP_429') < l.numero_intentos
                                ))
                            )
                      )
                      AND NOT EXISTS (
                          SELECT 1 FROM public.eventos_brevo e
                          JOIN public.intentos_envio i ON i.id = e.intento_comunicacion_id
                          JOIN public.comunicaciones_lote l ON l.id = i.comunicacion_id
                          WHERE l.solicitud_id = s.id AND e.procesado_en IS NULL
                      )
                  )
              )
        );
$funcion$;

-- 4. Detectar los cuatro grupos de datos vencidos que gestiona RetencionDatosService
CREATE OR REPLACE FUNCTION mi_despedida_cron.hay_retencion_pendiente(p_ahora timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $funcion$
    SELECT
        EXISTS (
            SELECT 1 FROM public.cuentas c
            WHERE c.rol = 'administrador'
              AND c.estado IN ('finalizada', 'finalizada_con_incidencias')
              AND c.retencion_legal = false AND c.fecha_cierre IS NOT NULL
              AND ((c.fecha_cierre AT TIME ZONE 'UTC') + INTERVAL '1 year') AT TIME ZONE 'UTC' <= p_ahora
        )
        OR EXISTS (
            SELECT 1 FROM public.historico_cierre_cuentas h
            WHERE h.retencion_legal = false
              AND ((h.fecha_cierre AT TIME ZONE 'UTC') + INTERVAL '2 years') AT TIME ZONE 'UTC' <= p_ahora
        )
        OR EXISTS (
            SELECT 1 FROM public.cuentas c
            JOIN public.auditoria_operaciones_cuentas a ON a.cuenta_afectada_id = c.id
            WHERE c.rol = 'administrador' AND c.estado = 'baja'
              AND c.retencion_legal = false AND c.fecha_baja IS NOT NULL
              AND ((c.fecha_baja AT TIME ZONE 'UTC') + INTERVAL '2 years') AT TIME ZONE 'UTC' <= p_ahora
        )
        OR EXISTS (
            SELECT 1 FROM public.auditoria_operaciones_cuentas a
            LEFT JOIN public.cuentas c ON c.id = a.cuenta_afectada_id
            WHERE ((a.fecha_evento AT TIME ZONE 'UTC') + INTERVAL '2 years') AT TIME ZONE 'UTC' <= p_ahora
              AND a.accion IN (
                  'crear_superadministrador', 'activar_superadministrador',
                  'generar_reenvio_superadmin', 'reenviar_invitacion_superadmin',
                  'iniciar_eliminacion_superadmin', 'eliminar_superadministrador'
              )
              AND (c.id IS NULL OR (c.rol = 'superadministrador' AND c.retencion_legal = false))
        );
$funcion$;

-- 5. Encolar una petición autorizada sin incluir valores reales de secretos en el repositorio
-- Esta función solo admite las dos rutas de tareas programadas y se ejecuta con los permisos del invocador.
CREATE OR REPLACE FUNCTION mi_despedida_cron.solicitar_backend(p_endpoint text)
RETURNS bigint
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $funcion$
DECLARE
    url_backend text;
    secreto text;
    peticion_id bigint;
BEGIN
    IF p_endpoint IS NULL OR p_endpoint NOT IN (
        '/tareas-programadas/procesar-despedidas',
        '/tareas-programadas/procesar-retencion'
    ) THEN
        RAISE EXCEPTION 'Ruta de tarea programada no permitida.';
    END IF;

    SELECT decrypted_secret INTO STRICT url_backend
    FROM vault.decrypted_secrets WHERE name = 'mi_despedida_backend_url';

    SELECT decrypted_secret INTO STRICT secreto
    FROM vault.decrypted_secrets WHERE name = 'mi_despedida_tareas_secret';

    IF url_backend IS NULL OR url_backend !~ '^https://[^/[:space:]?#]+/?$'
        OR secreto IS NULL OR secreto !~ '^[a-fA-F0-9]{64}$' THEN
        RAISE EXCEPTION 'Configuracion de Vault no valida para tareas programadas.';
    END IF;

    -- Evitar duplicar una petición que todavía permanece en la cola HTTP
    IF EXISTS (
        SELECT 1 FROM net.http_request_queue q
        WHERE q.method = 'POST' AND q.url = rtrim(url_backend, '/') || p_endpoint
    ) THEN
        RETURN NULL;
    END IF;

    -- No mostrar errores detallados que puedan incluir cabeceras con credenciales
    BEGIN
        peticion_id := net.http_post(
            url := rtrim(url_backend, '/') || p_endpoint,
            headers := jsonb_build_object(
                'Content-Type', 'application/json',
                'x-tareas-programadas-secret', secreto
            ),
            body := '{}'::jsonb,
            timeout_milliseconds := 90000
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'No se ha podido encolar la tarea programada.';
    END;

    RETURN peticion_id;
END;
$funcion$;

-- 6. Comprobar primero el horario, después el trabajo y finalmente solicitar la ejecución
CREATE OR REPLACE FUNCTION mi_despedida_cron.procesar_despedidas()
RETURNS bigint
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $funcion$
DECLARE
    ahora timestamptz := clock_timestamp();
BEGIN
    IF NOT mi_despedida_cron.horario_despedidas(ahora) THEN
        RETURN NULL;
    END IF;
    IF NOT mi_despedida_cron.hay_despedidas_pendientes(ahora) THEN
        RETURN NULL;
    END IF;
    RETURN mi_despedida_cron.solicitar_backend('/tareas-programadas/procesar-despedidas');
END;
$funcion$;

CREATE OR REPLACE FUNCTION mi_despedida_cron.procesar_retencion()
RETURNS bigint
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $funcion$
BEGIN
    IF NOT mi_despedida_cron.hay_retencion_pendiente(clock_timestamp()) THEN
        RETURN NULL;
    END IF;
    RETURN mi_despedida_cron.solicitar_backend('/tareas-programadas/procesar-retencion');
END;
$funcion$;

-- 7. Restringir la ejecución de todas las funciones internas al propietario autorizado
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA mi_despedida_cron FROM PUBLIC, anon, authenticated, service_role;

-- 8. Modificar las tareas existentes por nombre, sin crear duplicados ni activarlas todavía
DO $configuracion$
DECLARE
    id_despedidas bigint;
    id_retencion bigint;
    id_limpieza bigint;
BEGIN
    IF current_setting('cron.timezone', true) NOT IN ('GMT', 'UTC', 'Etc/UTC', 'Etc/GMT')
        OR current_setting('cron.timezone', true) IS NULL THEN
        RAISE EXCEPTION 'Revisar la zona horaria de Cron antes de aplicar esta configuracion.';
    END IF;

    SELECT jobid INTO STRICT id_despedidas FROM cron.job
    WHERE jobname = 'mi-despedida-procesar-despedidas' AND username = current_user;

    SELECT jobid INTO STRICT id_retencion FROM cron.job
    WHERE jobname = 'mi-despedida-procesar-retencion' AND username = current_user;

    SELECT jobid INTO STRICT id_limpieza FROM cron.job
    WHERE jobname = 'mi-despedida-limpiar-historial-cron' AND username = current_user;

    PERFORM cron.alter_job(id_despedidas, schedule := '* * * * *',
        command := 'SELECT mi_despedida_cron.procesar_despedidas();', active := false);

    PERFORM cron.alter_job(id_retencion, schedule := '0 3 * * *',
        command := 'SELECT mi_despedida_cron.procesar_retencion();', active := false);

    -- Mantener intacta la tarea de limpieza de siete días que ya está activa
END;
$configuracion$;

COMMIT;

-- 9. Consultas de comprobación exclusivamente de lectura
SELECT jobid, jobname, schedule, active
FROM cron.job
WHERE jobname IN ('mi-despedida-procesar-despedidas', 'mi-despedida-procesar-retencion', 'mi-despedida-limpiar-historial-cron')
ORDER BY jobid;

SELECT
    mi_despedida_cron.hay_despedidas_pendientes(now()) AS hay_despedidas_pendientes,
    mi_despedida_cron.hay_retencion_pendiente(now()) AS hay_retencion_pendiente;

-- Comprobar los límites de horario y el cambio estacional sin encolar ninguna petición
SELECT caso, instante AT TIME ZONE 'Europe/Madrid' AS hora_madrid,
       esperado, mi_despedida_cron.horario_despedidas(instante) AS obtenido,
       esperado = mi_despedida_cron.horario_despedidas(instante) AS correcto
FROM (VALUES
    ('Invierno, antes de la pausa', TIMESTAMPTZ '2026-12-02 00:59:00+00', true),
    ('Invierno, inicio de la pausa', TIMESTAMPTZ '2026-12-02 01:00:00+00', false),
    ('Invierno, extraordinaria', TIMESTAMPTZ '2026-12-02 03:30:00+00', true),
    ('Invierno, tras extraordinaria', TIMESTAMPTZ '2026-12-02 03:31:00+00', false),
    ('Invierno, fin de la pausa', TIMESTAMPTZ '2026-12-02 06:00:00+00', true),
    ('Verano, inicio de la pausa', TIMESTAMPTZ '2026-07-01 00:00:00+00', false),
    ('Verano, extraordinaria', TIMESTAMPTZ '2026-07-01 03:30:00+00', true),
    ('Verano, tras extraordinaria', TIMESTAMPTZ '2026-07-01 03:31:00+00', false),
    ('Verano, fin de la pausa', TIMESTAMPTZ '2026-07-01 05:00:00+00', true)
) AS pruebas(caso, instante, esperado);

-- Comprobar que los roles de la aplicación no tienen acceso al esquema interno
SELECT rolname AS rol,
    has_schema_privilege(rolname, 'mi_despedida_cron', 'USAGE') AS acceso_esquema,
    has_function_privilege(rolname, 'mi_despedida_cron.solicitar_backend(text)', 'EXECUTE') AS puede_solicitar_backend
FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role', 'postgres')
ORDER BY rolname;

-- 10. Activación posterior y pausa de emergencia
-- SELECT cron.alter_job(jobid, active := true) FROM cron.job
-- WHERE jobname IN ('mi-despedida-procesar-despedidas', 'mi-despedida-procesar-retencion');
-- SELECT cron.alter_job(jobid, active := false) FROM cron.job
-- WHERE jobname IN ('mi-despedida-procesar-despedidas', 'mi-despedida-procesar-retencion');
-- Eliminar las tareas o modificar sus frecuencias no habilita ni deshabilita las variables de seguridad de NestJS.
-- La limpieza de cron.job_run_details sigue a cargo de la tarea 3 y no afecta a la auditoría funcional de la aplicación.
