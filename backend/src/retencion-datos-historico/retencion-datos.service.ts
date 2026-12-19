import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { NotificacionesAdministradorService } from '../correo/notificaciones-administrador.service';

// Identificadores de las cuentas cuyo primer año de conservación ha finalizado
type CuentaPendientePurga = {
    id: string;
    fecha_cierre: Date;
};

// Información congelada necesaria para generar el histórico mínimo
type DatosHistoricoMinimo = {

    solicitud_id: string;

    nombre_administrador: string;

    correo_administrador: string;

    nombre_lanzador_solicitante: string;

    correo_lanzador_solicitante: string;

    nombre_lanzador_validador: string;

    correo_lanzador_validador: string;

    estado_final: string;

    fecha_cierre: Date;
};


@Injectable()
export class RetencionDatosService implements OnModuleDestroy {

    private readonly logger = new Logger(
        RetencionDatosService.name
    );

    // Impedir ejecuciones simultáneas del ciclo de retención dentro de la misma instancia del backend
    private procesamientoEnCurso = false;

    // Impedir que se inicien nuevas eliminaciones cuando NestJS está cerrando el servicio
    private servicioDetenido = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly config: ConfigService,
        private readonly notificacionesAdministradorService:
            NotificacionesAdministradorService
    ) { }


    // -------------------------------------------------------------
    // 1. Comprobar si está autorizada la eliminación automática
    // -------------------------------------------------------------
    private purgaHabilitada(): boolean {

        return (

            !this.servicioDetenido &&

            this.config.get<string>(
                'PURGA_DATOS_AUTOMATICA'
            ) === 'true'
        );
    }

    // -------------------------------------------------------------
    // 2. Localizar cuentas que han cumplido un año desde su cierre
    // -------------------------------------------------------------
    // Calcular el plazo mediante años naturales utilizando el reloj de PostgreSQL.
    // Excluir las cuentas sujetas a una conservación legal.
    private async obtenerCuentasPendientesPurga(
        ultimoId: string | null = null
    ): Promise<CuentaPendientePurga[]> {

        return this.prisma.$queryRaw<
            CuentaPendientePurga[]
        >`

            SELECT

                id,

                fecha_cierre

            FROM public.cuentas

            WHERE rol = 'administrador'

                AND estado IN (
                    'finalizada',
                    'finalizada_con_incidencias'
                )

                AND fecha_cierre IS NOT NULL

                AND (
                    (
                        fecha_cierre AT TIME ZONE 'UTC'
                    ) + INTERVAL '1 year'
                ) AT TIME ZONE 'UTC' <= clock_timestamp()

                AND retencion_legal = false

                AND (
                    ${ultimoId}::uuid IS NULL

                    OR id > ${ultimoId}::uuid
                )

            ORDER BY id

            LIMIT 25

        `;
    }


    // -------------------------------------------------------------
    // 3. Recuperar solo los datos históricos congelados
    // -------------------------------------------------------------
    // No reconstruir los nombres ni correos a partir de los datos actuales.
    // La cuenta y la solicitud deben presentar estados de cierre coherentes.
    // Esta comprobación deberá repetirse dentro de la transacción de eliminación.
    private async obtenerDatosHistoricoMinimo(

        tx: Prisma.TransactionClient,

        administradorId: string

    ): Promise<DatosHistoricoMinimo> {

        const registros =
            await tx.$queryRaw<DatosHistoricoMinimo[]>`

                SELECT

                    solicitud.id AS solicitud_id,

                    solicitud.datos_historico_cierre
                        ->> 'nombre_administrador'
                        AS nombre_administrador,

                    solicitud.datos_historico_cierre
                        ->> 'correo_administrador'
                        AS correo_administrador,

                    solicitud.datos_historico_cierre
                        ->> 'nombre_lanzador_solicitante'
                        AS nombre_lanzador_solicitante,

                    solicitud.datos_historico_cierre
                        ->> 'correo_lanzador_solicitante'
                        AS correo_lanzador_solicitante,

                    solicitud.datos_historico_cierre
                        ->> 'nombre_lanzador_validador'
                        AS nombre_lanzador_validador,

                    solicitud.datos_historico_cierre
                        ->> 'correo_lanzador_validador'
                        AS correo_lanzador_validador,

                    cuenta.estado AS estado_final,

                    cuenta.fecha_cierre

                FROM public.solicitudes_activacion
                    AS solicitud

                JOIN public.cuentas AS cuenta

                    ON cuenta.id =
                        solicitud.administrador_id

                WHERE cuenta.id =
                    ${administradorId}::uuid

                AND cuenta.rol = 'administrador'

                AND cuenta.retencion_legal = false

                AND cuenta.fecha_cierre IS NOT NULL

                AND (
                    (
                        cuenta.fecha_cierre AT TIME ZONE 'UTC'
                    ) + INTERVAL '1 year'
                ) AT TIME ZONE 'UTC' <= clock_timestamp()

                AND solicitud.finalizada_en =
                    cuenta.fecha_cierre

                AND solicitud.validada_en IS NOT NULL

                AND solicitud.asignacion_validador_id
                    IS NOT NULL

                AND solicitud.procesamiento_iniciado_en
                    IS NOT NULL

                AND solicitud.cancelada_en IS NULL

                AND (

                    (
                        cuenta.estado = 'finalizada'

                        AND solicitud.estado = 'completada'
                    )

                    OR

                    (
                        cuenta.estado =
                            'finalizada_con_incidencias'

                        AND solicitud.estado =
                            'completada_con_incidencias'
                    )
                )

                AND jsonb_typeof(
                    solicitud.datos_historico_cierre
                ) = 'object'

                AND NOT EXISTS (

                    SELECT 1

                    FROM unnest(ARRAY[

                        'nombre_administrador',

                        'correo_administrador',

                        'nombre_lanzador_solicitante',

                        'correo_lanzador_solicitante',

                        'nombre_lanzador_validador',

                        'correo_lanzador_validador'

                    ]) AS campos(campo)

                    WHERE jsonb_typeof(

                        solicitud.datos_historico_cierre
                        -> campos.campo

                    ) IS DISTINCT FROM 'string'

                    OR NULLIF(

                        btrim(

                            solicitud.datos_historico_cierre
                            ->> campos.campo

                        ),

                        ''

                    ) IS NULL
                )

            `;


        if (registros.length !== 1) {

            throw new Error(
                'No se dispone de un histórico de cierre válido y único.'
            );
        }


        return registros[0];
    }


    // -------------------------------------------------------------
    // 4. Localizar los históricos que han cumplido dos años
    // -------------------------------------------------------------
    // Calcular el vencimiento desde el cierre y no desde la eliminación de los datos operativos
    private async obtenerHistoricosVencidos(
        ultimoId: string | null = null
    ): Promise<Array<{ id: string }>> {

        return this.prisma.$queryRaw<
            Array<{ id: string }>
        >`

            SELECT id

            FROM public.historico_cierre_cuentas

            WHERE (

                (
                    fecha_cierre AT TIME ZONE 'UTC'
                ) + INTERVAL '2 years'

            ) AT TIME ZONE 'UTC' <= clock_timestamp()

            AND retencion_legal = false

            AND (

                ${ultimoId}::uuid IS NULL

                OR id > ${ultimoId}::uuid
            )

            ORDER BY id

            LIMIT 25

        `;
    }

    // -------------------------------------------------------------
    // 5. Eliminar los datos operativos de una cuenta finalizada
    // -------------------------------------------------------------
    // Conservar los datos legítimos asociados a otros administradores.
    // Crear el histórico mínimo únicamente si todas las eliminaciones finalizan correctamente.
    // No ejecutar peticiones externas dentro de la transacción.

    private async purgarCuentaFinalizada(
        administradorId: string
    ): Promise<boolean> {

        if (!this.purgaHabilitada()) {
            return false;
        }

        return this.prisma.$transaction(async tx => {

            // Bloquear la cuenta y comprobar nuevamente el vencimiento de su plazo de conservación
            const cuentas = await tx.$queryRaw<
                Array<{ id: string }>
            >`

                SELECT id

                FROM public.cuentas

                WHERE id = ${administradorId}::uuid

                AND rol = 'administrador'

                AND estado IN (
                    'finalizada',
                    'finalizada_con_incidencias'
                )

                AND retencion_legal = false

                AND (
                    (
                        fecha_cierre AT TIME ZONE 'UTC'
                    ) + INTERVAL '1 year'
                ) AT TIME ZONE 'UTC' <= clock_timestamp()

                FOR UPDATE

            `;


            if (cuentas.length !== 1) {
                return false;
            }


            // Impedir la eliminación si existe alguna solicitud que no haya finalizado o sido cancelada
            const solicitudEnCurso =
                await tx.solicitudes_activacion.findFirst({

                    where: {

                        administrador_id: administradorId,

                        estado: {
                            notIn: [
                                'cancelada',
                                'interrumpida',
                                'completada',
                                'completada_con_incidencias'
                            ]
                        }
                    },

                    select: {
                        id: true
                    }
                });


            if (solicitudEnCurso) {

                throw new Error(
                    'La cuenta conserva solicitudes sin resolver.'
                );
            }

            // Recuperar los datos congelados antes de eliminar las solicitudes
            const datosHistoricos =
                await this.obtenerDatosHistoricoMinimo(
                    tx,
                    administradorId
                );


            // Identificar y bloquear las identidades de lanzadores que podrían quedar sin vinculaciones
            const lanzadoresAfectados =
                await tx.$queryRaw<Array<{ id: string }>>`

                    SELECT lanzador.id

                    FROM public.lanzadores AS lanzador

                    WHERE lanzador.usuario_id =
                        ${administradorId}::uuid

                    OR EXISTS (

                        SELECT 1

                        FROM public.asignaciones_lanzadores
                            AS asignacion

                        WHERE asignacion.lanzador_id =
                            lanzador.id

                        AND asignacion.administrador_id =
                            ${administradorId}::uuid
                    )

                    ORDER BY lanzador.id

                    FOR UPDATE OF lanzador

                `;


            // Impedir la eliminación de la identidad de autenticación si el titular conserva autorizaciones vigentes como lanzador.
            // La desvinculación de usuario_id no debe permitir recuperar autorizaciones que debieron quedar inhabilitadas durante el cierre.
            const [autorizacionesRestantes] =
                await tx.$queryRaw<Array<{
                    existen: boolean;
                }>>`

                    SELECT EXISTS (

                        SELECT 1

                        FROM public.asignaciones_lanzadores
                            AS asignacion

                        JOIN public.lanzadores AS lanzador

                            ON lanzador.id =
                                asignacion.lanzador_id

                        WHERE lanzador.usuario_id =
                            ${administradorId}::uuid

                        AND asignacion.estado IN (
                            'pendiente',
                            'aceptada'
                        )

                    ) AS existen

                `;


            if (
                autorizacionesRestantes?.existen !== false
            ) {

                throw new Error(
                    'La cuenta finalizada conserva autorizaciones como lanzador que deben revisarse antes de su eliminación.'
                );
            }

            // Eliminar las solicitudes junto con sus comunicaciones, avisos, intentos y eventos mediante las relaciones CASCADE
            await tx.solicitudes_activacion.deleteMany({

                where: {
                    administrador_id: administradorId
                }
            });

            // Eliminar los destinatarios y sus mensajes personalizados
            await tx.contactos_destinatarios.deleteMany({

                where: {
                    administrador_id: administradorId
                }
            });

            // Eliminar las verificaciones antes de eliminar las invitaciones
            await tx.$executeRaw`

                DELETE FROM
                    public.verificaciones_invitaciones_lanzadores
                    AS verificacion

                USING public.invitaciones_lanzadores
                    AS invitacion,

                    public.asignaciones_lanzadores
                    AS asignacion

                WHERE verificacion.invitacion_id =
                    invitacion.id

                AND invitacion.asignacion_id =
                    asignacion.id

                AND asignacion.administrador_id =
                    ${administradorId}::uuid

            `;

            // Eliminar las invitaciones correspondientes a las asignaciones propias
            await tx.$executeRaw`

                DELETE FROM
                    public.invitaciones_lanzadores
                    AS invitacion

                USING public.asignaciones_lanzadores
                    AS asignacion

                WHERE invitacion.asignacion_id =
                    asignacion.id

                AND asignacion.administrador_id =
                    ${administradorId}::uuid

            `;

            // Eliminar las credenciales de las asignaciones propias
            await tx.$executeRaw`

                DELETE FROM
                    public.credenciales_acceso_lanzadores
                    AS credencial

                USING public.asignaciones_lanzadores
                    AS asignacion

                WHERE credencial.asignacion_id =
                    asignacion.id

                AND asignacion.administrador_id =
                    ${administradorId}::uuid

            `;

            // Eliminar las sesiones de las asignaciones propias
            await tx.$executeRaw`

                DELETE FROM
                    public.sesiones_lanzadores
                    AS sesion

                USING public.asignaciones_lanzadores
                    AS asignacion

                WHERE sesion.asignacion_id =
                    asignacion.id

                AND asignacion.administrador_id =
                    ${administradorId}::uuid

            `;

            // Eliminar el historial de las asignaciones propias cuyo plazo de conservación ha finalizado
            await tx.$executeRaw`

                DELETE FROM
                    public.historial_asignaciones
                    AS historial

                USING public.asignaciones_lanzadores
                    AS asignacion

                WHERE historial.asignacion_id =
                    asignacion.id

                AND asignacion.administrador_id =
                    ${administradorId}::uuid

            `;

            // Eliminar las asignaciones propias sin modificar las correspondientes a otros titulares
            await tx.asignaciones_lanzadores.deleteMany({

                where: {
                    administrador_id: administradorId
                }
            });

            // Eliminar las credenciales de acceso del titular finalizado como lanzador
            await tx.$executeRaw`

                DELETE FROM
                    public.credenciales_acceso_lanzadores
                    AS credencial

                USING public.lanzadores AS lanzador

                WHERE credencial.lanzador_id =
                    lanzador.id

                AND lanzador.usuario_id =
                    ${administradorId}::uuid

            `;

            // Eliminar las sesiones del titular finalizado como lanzador
            await tx.$executeRaw`

                DELETE FROM
                    public.sesiones_lanzadores
                    AS sesion

                USING public.lanzadores AS lanzador

                WHERE sesion.lanzador_id =
                    lanzador.id

                AND lanzador.usuario_id =
                    ${administradorId}::uuid

            `;

            // Eliminar los registros de auditoría propios para conservar únicamente el histórico mínimo durante el segundo año
            await tx.auditoria_operaciones_cuentas.deleteMany({

                where: {
                    cuenta_afectada_id: administradorId
                }
            });

            // Eliminar la cuenta operativa y sus bloqueos de edición asociados
            const cuentasEliminadas =
                await tx.cuentas.deleteMany({

                    where: {

                        id: administradorId,

                        estado: {
                            in: [
                                'finalizada',
                                'finalizada_con_incidencias'
                            ]
                        }
                    }
                });

            if (cuentasEliminadas.count !== 1) {

                throw new Error(
                    'No se ha podido eliminar la cuenta finalizada.'
                );
            }

            // Eliminar la identidad de autenticación después de retirar las referencias obligatorias
            const identidadesEliminadas =
                await tx.$executeRaw`

                    DELETE FROM auth.users

                    WHERE id = ${administradorId}::uuid

                `;

            if (identidadesEliminadas !== 1) {

                throw new Error(
                    'No se ha podido eliminar la identidad de autenticación.'
                );
            }

            // Eliminar únicamente las identidades de lanzadores afectadas que hayan quedado sin ninguna vinculación
            for (const lanzador of lanzadoresAfectados) {

                const [resultado] =
                    await tx.$queryRaw<Array<{
                        eliminable: boolean;
                    }>>`

                        SELECT EXISTS (

                            SELECT 1

                            FROM public.lanzadores AS l

                            WHERE l.id =
                                ${lanzador.id}::uuid

                            AND l.usuario_id IS NULL

                            AND NOT EXISTS (

                                SELECT 1

                                FROM public.asignaciones_lanzadores
                                    AS a

                                WHERE a.lanzador_id =
                                    l.id
                            )

                        ) AS eliminable

                    `;

                if (resultado?.eliminable !== true) {
                    continue;
                }

                await tx.credenciales_acceso_lanzadores.deleteMany({

                    where: {
                        lanzador_id: lanzador.id
                    }
                });

                await tx.sesiones_lanzadores.deleteMany({

                    where: {
                        lanzador_id: lanzador.id
                    }
                });

                await tx.lanzadores.delete({

                    where: {
                        id: lanzador.id
                    }
                });
            }

            // Crear el histórico mínimo con los valores originales y la fecha efectiva de eliminación
            const registrosHistoricos =
                await tx.$executeRaw`

                    INSERT INTO public.historico_cierre_cuentas (

                        id,

                        nombre_administrador,

                        correo_administrador,

                        nombre_lanzador_solicitante,

                        correo_lanzador_solicitante,

                        nombre_lanzador_validador,

                        correo_lanzador_validador,

                        estado_final,

                        fecha_cierre,

                        fecha_eliminacion_datos,

                        retencion_legal
                    )

                    VALUES (

                        ${datosHistoricos.solicitud_id}::uuid,

                        ${datosHistoricos.nombre_administrador},

                        ${datosHistoricos.correo_administrador},

                        ${datosHistoricos.nombre_lanzador_solicitante},

                        ${datosHistoricos.correo_lanzador_solicitante},

                        ${datosHistoricos.nombre_lanzador_validador},

                        ${datosHistoricos.correo_lanzador_validador},

                        ${datosHistoricos.estado_final},

                        ${datosHistoricos.fecha_cierre},

                        clock_timestamp(),

                        false
                    )

                `;

            if (registrosHistoricos !== 1) {

                throw new Error(
                    'No se ha podido registrar el histórico mínimo.'
                );
            }

            return true;

        }, {

            isolationLevel: 'ReadCommitted',

            timeout: 30000
        });
    }

    // -------------------------------------------------------------
    // 6. Eliminar un histórico mínimo cuyo plazo haya finalizado
    // -------------------------------------------------------------
    // Respetar los dos años de conservación desde el cierre original.
    // Impedir la eliminación de registros sujetos a conservación legal.
    private async eliminarHistoricoVencido(
        historicoId: string
    ): Promise<boolean> {

        if (!this.purgaHabilitada()) {
            return false;
        }

        const eliminados =
            await this.prisma.$executeRaw`

                DELETE FROM
                    public.historico_cierre_cuentas

                WHERE id = ${historicoId}::uuid

                AND retencion_legal = false

                AND (

                    (
                        fecha_cierre AT TIME ZONE 'UTC'
                    ) + INTERVAL '2 years'

                ) AT TIME ZONE 'UTC' <= clock_timestamp()

            `;

        return eliminados === 1;
    }

    // -------------------------------------------------------------
    // 7. Procesar las cuentas cuyo primer año ha finalizado
    // -------------------------------------------------------------
    // Procesar cada cuenta mediante una transacción independiente.
    // Continuar con las demás cuentas si una eliminación presenta incidencias.
    // No registrar nombres, correos ni mensajes privados en los logs por privacidad de datos.
    private async procesarCuentasPendientesPurga(): Promise<number> {

        let ultimoId: string | null = null;

        let numeroEliminaciones = 0;


        while (this.purgaHabilitada()) {

            const cuentas: CuentaPendientePurga[] =
                await this.obtenerCuentasPendientesPurga(
                    ultimoId
                );

            if (cuentas.length === 0) {
                break;
            }


            for (const cuenta of cuentas) {

                if (!this.purgaHabilitada()) {
                    return numeroEliminaciones;
                }


                try {

                    const eliminada =
                        await this.purgarCuentaFinalizada(
                            cuenta.id
                        );


                    if (eliminada) {
                        numeroEliminaciones++;
                    }

                } catch {

                    this.logger.error(
                        'No se ha podido completar la eliminación de una cuenta finalizada.'
                    );
                }
            }


            ultimoId =
                cuentas[cuentas.length - 1].id;
        }

        return numeroEliminaciones;
    }


    // -------------------------------------------------------------
    // 8. Procesar los históricos cuyo segundo año ha finalizado
    // -------------------------------------------------------------
    // Comprobar nuevamente el vencimiento y la conservación legal antes de cada eliminación.
    // Procesar los registros por bloques para limitar el volumen de cada consulta.
    private async procesarHistoricosVencidos(): Promise<number> {

        let ultimoId: string | null = null;

        let numeroEliminaciones = 0;


        while (this.purgaHabilitada()) {

            const historicos: Array<{ id: string }> =
                await this.obtenerHistoricosVencidos(
                    ultimoId
                );


            if (historicos.length === 0) {
                break;
            }


            for (const historico of historicos) {

                if (!this.purgaHabilitada()) {
                    return numeroEliminaciones;
                }


                try {

                    const eliminado =
                        await this.eliminarHistoricoVencido(
                            historico.id
                        );


                    if (eliminado) {
                        numeroEliminaciones++;
                    }

                } catch {

                    this.logger.error(
                        'No se ha podido eliminar un histórico de cierre vencido.'
                    );
                }
            }


            ultimoId =
                historicos[historicos.length - 1].id;
        }


        return numeroEliminaciones;
    }


    // -------------------------------------------------------------
    // 8.1. Eliminar la auditoría vencida de cuentas dadas de baja
    // -------------------------------------------------------------
    // Conservar la cuenta y su identidad para permitir una recuperación posterior.
    // Eliminar únicamente la auditoría propia cuando hayan transcurrido dos años desde la baja.
    // Bloquear las cuentas para coordinar la eliminación con una posible recuperación.
    private async eliminarAuditoriaCuentasDeBaja(): Promise<number> {

        if (!this.purgaHabilitada()) {
            return 0;
        }


        return this.prisma.$executeRaw`

            WITH cuentas_vencidas AS (

                SELECT id

                FROM public.cuentas

                WHERE estado = 'baja'

                AND rol = 'administrador'

                AND fecha_baja IS NOT NULL

                AND retencion_legal = false

                AND (

                    (
                        fecha_baja AT TIME ZONE 'UTC'
                    ) + INTERVAL '2 years'

                ) AT TIME ZONE 'UTC' <= clock_timestamp()

                ORDER BY id

                FOR UPDATE SKIP LOCKED
            )

            DELETE FROM
                public.auditoria_operaciones_cuentas
                AS auditoria

            USING cuentas_vencidas AS cuenta

            WHERE auditoria.cuenta_afectada_id =
                cuenta.id

        `;
    }


    // -------------------------------------------------------------
    // 8.2. Eliminar la auditoría general de superadministración vencida
    // -------------------------------------------------------------
    // Conservar las operaciones generales de superadministración durante dos años desde su realización.
    // No eliminar mediante este procedimiento las actuaciones sobre administradores titulares.
    // Respetar los indicadores de conservación legal de las cuentas existentes.
    private async eliminarAuditoriaSuperadministracion(): Promise<number> {

        if (!this.purgaHabilitada()) {
            return 0;
        }


        return this.prisma.$executeRaw`

            WITH superadministradores_permitidos AS (

                SELECT id

                FROM public.cuentas

                WHERE rol = 'superadministrador'

                AND retencion_legal = false

                ORDER BY id

                FOR UPDATE SKIP LOCKED
            )

            DELETE FROM
                public.auditoria_operaciones_cuentas
                AS auditoria

            WHERE (

                (
                    auditoria.fecha_evento AT TIME ZONE 'UTC'
                ) + INTERVAL '2 years'

            ) AT TIME ZONE 'UTC' <= clock_timestamp()

            AND auditoria.accion IN (

                'crear_superadministrador',

                'activar_superadministrador',

                'generar_reenvio_superadmin',

                'reenviar_invitacion_superadmin',

                'iniciar_eliminacion_superadmin',

                'eliminar_superadministrador'

            )

            AND (

                EXISTS (

                    SELECT 1

                    FROM superadministradores_permitidos
                        AS cuenta

                    WHERE cuenta.id =
                        auditoria.cuenta_afectada_id
                )

                OR NOT EXISTS (

                    SELECT 1

                    FROM public.cuentas AS cuenta

                    WHERE cuenta.id =
                        auditoria.cuenta_afectada_id
                )
            )

        `;
    }


// -------------------------------------------------------------
// 8.3. Eliminar las notificaciones vencidas de cuentas dadas de baja
// -------------------------------------------------------------
// Conservar la cuenta y su identidad para permitir una recuperación posterior
// Eliminar las notificaciones, sus intentos y eventos al finalizar los dos años de conservación
// Respetar los indicadores de conservación legal
private async eliminarNotificacionesCuentasDeBaja(): Promise<number> {

    if (!this.purgaHabilitada()) {
        return 0;
    }

    return this.prisma.$executeRaw`

        WITH cuentas_vencidas AS (

            SELECT cuenta.id

            FROM public.cuentas AS cuenta

            WHERE cuenta.estado = 'baja'

            AND cuenta.rol = 'administrador'

            AND cuenta.fecha_baja IS NOT NULL

            AND cuenta.retencion_legal = false

            AND (

                (
                    cuenta.fecha_baja AT TIME ZONE 'UTC'
                ) + INTERVAL '2 years'

            ) AT TIME ZONE 'UTC' <= clock_timestamp()

            AND EXISTS (

                SELECT 1

                FROM public.notificaciones_administrador
                    AS notificacion

                WHERE notificacion.administrador_id =
                    cuenta.id
            )

            ORDER BY cuenta.id

            FOR UPDATE SKIP LOCKED
        )

        DELETE FROM
            public.notificaciones_administrador
            AS notificacion

        USING cuentas_vencidas AS cuenta

        WHERE notificacion.administrador_id =
            cuenta.id

    `;
}



    // -------------------------------------------------------------
    // 9. Ejecutar el ciclo completo de retención
    // -------------------------------------------------------------
    // Comprobar la configuración antes de iniciar cualquier eliminación.
    // Impedir ciclos simultáneos dentro de la misma instancia del backend.
    // Registrar únicamente los resultados agregados del procesamiento.
    async procesarRetencionDatos(): Promise<void> {

        if (

            !this.purgaHabilitada() ||

            this.procesamientoEnCurso

        ) {

            return;
        }


        this.procesamientoEnCurso = true;


        try {

            const cuentasEliminadas =
                await this.procesarCuentasPendientesPurga();


            if (!this.purgaHabilitada()) {
                return;
            }


            const historicosEliminados =
                await this.procesarHistoricosVencidos();


            if (!this.purgaHabilitada()) {
                return;
            }


            const auditoriasBajaEliminadas =
                await this.eliminarAuditoriaCuentasDeBaja();


            if (!this.purgaHabilitada()) {
                return;
            }

            const auditoriasSuperadminEliminadas =
                await this.eliminarAuditoriaSuperadministracion();

                if (!this.purgaHabilitada()) {
                    return;
                }
                
                const notificacionesBajaEliminadas =
                    await this.eliminarNotificacionesCuentasDeBaja();
                
                if (!this.purgaHabilitada()) {
                    return;
                }
                
                // Eliminar los correos temporales de las notificaciones cuyo plazo de conservación ha finalizado
                await this.notificacionesAdministradorService
                    .eliminarCorreosTemporalesVencidos(
                        () => this.purgaHabilitada()
                    );
                
                if (!this.purgaHabilitada()) {
                    return;
                }


            this.logger.log(

                'Ciclo de retención finalizado. ' +

                `Cuentas eliminadas: ${cuentasEliminadas}. ` +

                `Históricos eliminados: ${historicosEliminados}. ` +

                `Auditorías de bajas eliminadas: ${auditoriasBajaEliminadas}. ` +

                `Auditorías de superadministración eliminadas: ${auditoriasSuperadminEliminadas}. ` +

                `Notificaciones de bajas eliminadas: ${notificacionesBajaEliminadas}.`
            );

        } catch {

            this.logger.error(
                'No se ha podido completar el ciclo de retención de datos.'
            );

        } finally {

            this.procesamientoEnCurso = false;
        }
    }

    // -------------------------------------------------------------
    // 10. Detener el inicio de nuevas operaciones de retención
    // -------------------------------------------------------------
    onModuleDestroy(): void {

        this.servicioDetenido = true;
    }



}

