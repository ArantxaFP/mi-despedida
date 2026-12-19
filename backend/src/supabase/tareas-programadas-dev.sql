-- Mi despedida 
-- Solo para el proyecto DEV
-- No ejecutar durante el desarrollo sin necesidad de restaurar esta configuracion
-- No instala extensiones ni crea tareas nuevas ni activa ninguna tarea
-- El transporte DEV no realiza peticiones HTTP ni consulta valores de Vault
-- Los horarios funcionales se comprueban en horario de Barcelona y las cuotas se mantienen en UTC
-- Los limites de intentos y consumo corresponden al modo MVP
-- Esto no sirve para configurar PROD
-- Sirve para conservar y restaurar la configuración de una infraestructura DEV previamente instalada

BEGIN;

-- Comprobar el entorno y exigir que las tareas se encuentren desactivadas
DO $guardia$
BEGIN
    IF current_user <> 'postgres'
        OR obj_description(
            to_regnamespace('mi_despedida_cron'),
            'pg_namespace'
        ) IS DISTINCT FROM
            'Mi despedida: infraestructura cron DEV sin salida HTTP'
    THEN
        RAISE EXCEPTION 'Esta configuracion solo puede aplicarse al entorno DEV ya instalado.';
    END IF;

    IF to_regclass('cron.job') IS NULL
        OR to_regclass('vault.secrets') IS NULL
    THEN
        RAISE EXCEPTION 'Falta la infraestructura Cron o Vault de DEV.';
    END IF;

    IF current_setting('cron.timezone', true) IS NULL
        OR current_setting('cron.timezone', true) NOT IN (
            'GMT', 'UTC', 'Etc/UTC', 'Etc/GMT'
        )
    THEN
        RAISE EXCEPTION 'La zona horaria de Cron no coincide con la configuracion UTC/GMT verificada.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM vault.secrets
        WHERE name IN (
            'mi_despedida_backend_url',
            'mi_despedida_tareas_secret'
        )
    ) THEN
        RAISE EXCEPTION 'DEV no debe disponer de configuraciones de salida HTTP en Vault.';
    END IF;

    IF (
        SELECT count(*)
        FROM cron.job
        WHERE jobname IN (
            'mi-despedida-procesar-despedidas',
            'mi-despedida-procesar-retencion',
            'mi-despedida-limpiar-historial-cron'
        )
        AND username = current_user
        AND NOT active
    ) <> 3
        OR EXISTS (
            SELECT 1
            FROM cron.job
            WHERE jobname IN (
                'mi-despedida-procesar-despedidas',
                'mi-despedida-procesar-retencion',
                'mi-despedida-limpiar-historial-cron'
            )
            AND (active OR username IS DISTINCT FROM current_user)
        )
    THEN
        RAISE EXCEPTION 'Las tres tareas de DEV deben existir, pertenecer a postgres y permanecer desactivadas.';
    END IF;
END;
$guardia$;

-- Mantener privado el esquema interno
REVOKE ALL ON SCHEMA mi_despedida_cron
    FROM PUBLIC, anon, authenticated, service_role;

-- Comprobar el horario ordinario y la excepcion a las 03:30 en Barcelona
CREATE OR REPLACE FUNCTION mi_despedida_cron.horario_despedidas(p_ahora timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
    SELECT (p_ahora AT TIME ZONE 'Europe/Madrid')::time < TIME '02:00'
        OR (p_ahora AT TIME ZONE 'Europe/Madrid')::time >= TIME '07:00'
        OR date_trunc('minute', p_ahora AT TIME ZONE 'Europe/Madrid')::time = TIME '03:30';
$function$;

-- Detectar trabajo pendiente de despedidas, avisos, caducidades y notificaciones ordinarias
CREATE OR REPLACE FUNCTION mi_despedida_cron.hay_despedidas_pendientes(p_ahora timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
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
        )

        -- Invitaciones caducadas pendientes de procesamiento automatico
        OR EXISTS (
            SELECT 1
            FROM public.asignaciones_lanzadores a
            JOIN public.cuentas c
                ON c.id = a.administrador_id
            WHERE a.estado = 'pendiente'
              AND a.fecha_caducidad <= p_ahora
              AND c.rol = 'administrador'
              AND c.estado = 'activa'
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.solicitudes_activacion s
                  WHERE s.administrador_id = c.id
                    AND s.estado IN (
                        'pendiente_validacion',
                        'periodo_seguridad',
                        'en_procesamiento',
                        'con_incidencias'
                    )
              )
        )
        -- Notificaciones ordinarias pendientes: detectar intentos utilizables y cuentas que requieren cancelación
        OR EXISTS (
            SELECT 1 FROM public.notificaciones_administrador n
            JOIN public.cuentas c ON c.id = n.administrador_id
            LEFT JOIN auth.users u ON u.id = c.id
            LEFT JOIN LATERAL (
                SELECT i.estado, i.finalizado_en
                FROM public.intentos_envio_notificaciones_administrador i
                WHERE i.notificacion_id = n.id
                ORDER BY i.numero_intento DESC LIMIT 1
            ) ultimo ON true
            WHERE n.tipo_notificacion IN ('renuncia_lanzador', 'invitacion_caducada', 'perdida_minimo_lanzadores')
              AND (
                  (n.estado_envio = 'pendiente' AND ultimo.estado IS NULL)
                  OR (n.estado_envio = 'reintento_programado'
                      AND n.proximo_intento_en <= p_ahora
                      AND ultimo.estado = 'fallido'
                      AND ultimo.finalizado_en + INTERVAL '24 hours' <= p_ahora)
              )
              AND NOT EXISTS (
                  SELECT 1 FROM public.cuotas_consumo_brevo b
                  WHERE b.tipo_consumo = 'bloqueo_envios_avisos'
                    AND b.periodo_inicio <= p_ahora AND b.periodo_fin > p_ahora
              )
              AND (
                  -- Resolver cuentas que ya no pueden recibir correos
                  c.rol <> 'administrador'
                  OR c.estado IN ('baja', 'finalizada', 'finalizada_con_incidencias')
                  OR (
                      c.rol = 'administrador' AND c.estado = 'activa'
                      AND u.email_confirmed_at IS NOT NULL
                      AND lower(btrim(u.email)) = c.correo
                      AND NOT EXISTS (
                          SELECT 1 FROM public.solicitudes_activacion s
                          WHERE s.administrador_id = c.id
                            AND s.estado IN ('pendiente_validacion', 'periodo_seguridad', 'en_procesamiento', 'con_incidencias')
                      )
                      -- Límite diario ordinario del MVP y cierre de la reserva UTC
                      AND NOT EXISTS (
                          SELECT 1 FROM public.cuotas_consumo_brevo b
                          WHERE b.tipo_consumo = 'notificaciones_ordinarias_diarias'
                            AND b.periodo_inicio <= p_ahora AND b.periodo_fin > p_ahora
                            AND b.consumo >= 20
                      )
                      AND p_ahora + INTERVAL '5 minutes' < (
                          date_trunc('day', p_ahora AT TIME ZONE 'UTC') + INTERVAL '1 day'
                      ) AT TIME ZONE 'UTC'
                  )
              )
        )
        -- Recuperar intentos ordinarios interrumpidos incluso cuando ha cambiado el estado de la cuenta
        OR EXISTS (
            SELECT 1 FROM public.intentos_envio_notificaciones_administrador i
            WHERE i.estado = 'en_proceso' AND i.iniciado_en <= p_ahora - INTERVAL '5 minutes'
        )
        -- Consultas ordinarias cuyo plazo de ejecución se ha alcanzado
        OR EXISTS (
            SELECT 1 FROM public.intentos_envio_notificaciones_administrador i
            WHERE i.estado IN ('aceptado_brevo', 'incierto')
              AND i.proxima_consulta_en <= p_ahora
              AND NOT EXISTS (
                  SELECT 1 FROM public.cuotas_consumo_brevo b
                  WHERE b.tipo_consumo = 'bloqueo_consultas_eventos'
                    AND b.periodo_inicio <= p_ahora AND b.periodo_fin > p_ahora
              )
              AND NOT EXISTS (
                  SELECT 1 FROM public.cuotas_consumo_brevo b
                  WHERE b.tipo_consumo = 'consultas_eventos_horarias'
                    AND b.periodo_inicio <= p_ahora AND b.periodo_fin > p_ahora
                    AND b.consumo >= 100
              )
              AND p_ahora + INTERVAL '30 seconds' < (
                  date_trunc('hour', p_ahora AT TIME ZONE 'UTC') + INTERVAL '1 hour'
              ) AT TIME ZONE 'UTC'
        );
$function$;

-- Detectar datos cuyo plazo de conservacion ha vencido
CREATE OR REPLACE FUNCTION mi_despedida_cron.hay_retencion_pendiente(p_ahora timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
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
        )
        -- Notificaciones de cuentas dadas de baja cuyo historial ha vencido
        OR EXISTS (
            SELECT 1 FROM public.cuentas c
            JOIN public.notificaciones_administrador n ON n.administrador_id = c.id
            WHERE c.rol = 'administrador' AND c.estado = 'baja'
              AND c.retencion_legal = false AND c.fecha_baja IS NOT NULL
              AND ((c.fecha_baja AT TIME ZONE 'UTC') + INTERVAL '2 years') AT TIME ZONE 'UTC' <= p_ahora
        )
        -- Correos o seguimientos vencidos, con plazo común desde el primer intento
        OR EXISTS (
            SELECT 1 FROM public.notificaciones_administrador n
            LEFT JOIN public.intentos_envio_notificaciones_administrador primero
              ON primero.notificacion_id = n.id AND primero.numero_intento = 1
            WHERE (primero.id IS NULL OR primero.iniciado_en <= p_ahora - INTERVAL '168 hours')
              AND EXISTS (
                  SELECT 1 FROM public.intentos_envio_notificaciones_administrador i
                  WHERE i.notificacion_id = n.id
                    AND (
                        i.correo_destinatario IS NOT NULL
                        OR i.proxima_consulta_en IS NOT NULL
                        OR i.estado IN ('en_proceso', 'aceptado_brevo')
                        OR n.estado_envio IN ('en_procesamiento', 'aceptado_por_brevo', 'reintento_programado')
                    )
              )
        );
$function$;

-- Impedir peticiones externas desde DEV
CREATE OR REPLACE FUNCTION mi_despedida_cron.solicitar_backend(p_endpoint text)
 RETURNS bigint
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
    IF p_endpoint IS NULL OR p_endpoint NOT IN (
        '/tareas-programadas/procesar-despedidas',
        '/tareas-programadas/procesar-retencion'
    ) THEN
        RAISE EXCEPTION 'Ruta de tarea programada no permitida.';
    END IF;
    -- DEV no dispone de un backend público: no leer Vault ni enviar peticiones externas
    RETURN NULL;
END;
$function$;

-- Comprobar el horario y detectar operaciones pendientes de despedida
CREATE OR REPLACE FUNCTION mi_despedida_cron.procesar_despedidas()
 RETURNS bigint
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
$function$;

-- Comprobar la hora local y detectar operaciones pendientes de retencion
CREATE OR REPLACE FUNCTION mi_despedida_cron.procesar_retencion()
 RETURNS bigint
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
    IF date_trunc('minute', clock_timestamp() AT TIME ZONE 'Europe/Madrid')::time <> TIME '03:00' THEN
        RETURN NULL;
    END IF;
    IF NOT mi_despedida_cron.hay_retencion_pendiente(clock_timestamp()) THEN
        RETURN NULL;
    END IF;
    RETURN mi_despedida_cron.solicitar_backend('/tareas-programadas/procesar-retencion');
END;
$function$;

-- Eliminar el historial tecnico de las tareas propias con mas de siete dias
CREATE OR REPLACE FUNCTION mi_despedida_cron.limpiar_historial_cron()
 RETURNS bigint
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
    eliminados bigint;
BEGIN
    IF date_trunc('minute', clock_timestamp() AT TIME ZONE 'Europe/Madrid')::time <> TIME '03:30' THEN
        RETURN 0;
    END IF;
    DELETE FROM cron.job_run_details
    WHERE end_time < clock_timestamp() - INTERVAL '168 hours'
      AND jobid IN (SELECT jobid FROM cron.job WHERE jobname IN ('mi-despedida-procesar-despedidas', 'mi-despedida-procesar-retencion', 'mi-despedida-limpiar-historial-cron'));
    GET DIAGNOSTICS eliminados = ROW_COUNT;
    RETURN eliminados;
END;
$function$;


-- Conservar la restriccion de acceso de los roles de la aplicacion
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA mi_despedida_cron
    FROM PUBLIC, anon, authenticated, service_role;

-- Conservar la planificacion verificada de DEV y mantener todas las tareas desactivadas
-- Cron funciona en UTC/GMT; las funciones validan la hora local para ambos horarios estacionales
DO $configuracion$
DECLARE
    id_despedidas bigint;
    id_retencion bigint;
    id_limpieza bigint;
BEGIN
    SELECT jobid INTO STRICT id_despedidas FROM cron.job
    WHERE jobname = 'mi-despedida-procesar-despedidas' AND username = current_user;

    SELECT jobid INTO STRICT id_retencion FROM cron.job
    WHERE jobname = 'mi-despedida-procesar-retencion' AND username = current_user;

    SELECT jobid INTO STRICT id_limpieza FROM cron.job
    WHERE jobname = 'mi-despedida-limpiar-historial-cron' AND username = current_user;

    PERFORM cron.alter_job(
        id_despedidas,
        schedule := '* * * * *',
        command := 'SELECT mi_despedida_cron.procesar_despedidas();',
        active := false
    );

    PERFORM cron.alter_job(
        id_retencion,
        schedule := '0 1,2 * * *',
        command := 'SELECT mi_despedida_cron.procesar_retencion();',
        active := false
    );

    PERFORM cron.alter_job(
        id_limpieza,
        schedule := '30 1,2 * * *',
        command := 'SELECT mi_despedida_cron.limpiar_historial_cron();',
        active := false
    );
END;
$configuracion$;

-- Validar las funciones de deteccion sin ejecutar tareas de envio ni purga
SELECT
    mi_despedida_cron.hay_despedidas_pendientes(clock_timestamp()) AS hay_trabajo_pendiente,
    mi_despedida_cron.hay_retencion_pendiente(clock_timestamp()) AS hay_retencion_pendiente;

COMMIT;

-- Consultas de comprobacion de solo lectura
SELECT jobname, schedule, active
FROM cron.job
WHERE jobname IN (
    'mi-despedida-procesar-despedidas',
    'mi-despedida-procesar-retencion',
    'mi-despedida-limpiar-historial-cron'
)
ORDER BY jobname;

-- No activar tareas en DEV porque no existe un backend DEV accesible desde Internet
