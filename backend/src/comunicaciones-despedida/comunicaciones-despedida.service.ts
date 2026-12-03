import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { bloquearFilasCuentas } from '../cuentas/bloqueo-cuentas';
import { CorreoService, ErrorEnvioAvisoActivacion, type DatosEnvioComunicacionDespedida } from '../correo/correo.service';
import { CuotasBrevoService } from '../correo/cuotas-brevo.service';
import { BREVO_TIEMPO_RECUPERACION_INTENTO_MS, BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS, BREVO_ESPERA_MINIMA_CONFIRMACION_MS, BREVO_BLOQUEO_HTTP_429_MS } from '../configuracion/tiempos-brevo';

import { obtenerConfiguracionModoFuncionamiento, type ConfiguracionModoFuncionamiento } from '../configuracion/modo-funcionamiento';
import { PERIODO_SEGURIDAD_MS, INTERVALO_REINTENTOS_DESPEDIDA_MS } from '../configuracion/tiempos-activacion';


// Resultado de la preparación del lote definitivo de comunicaciones
type ResultadoPreparacionLote = {

    solicitudId: string;

    administradorId: string;

    numeroComunicaciones: number;

    procesamientoIniciadoEn: Date;
};

// Identificadores necesarios para ejecutar un intento previamente reservado en Postgre
type ReservaComunicacionDespedida = {

    administradorId: string;

    solicitudId: string;

    comunicacionId: string;

    intentoId: string;
};


// Resultados que pueden obtenerse durante la ejecución y comprobación de un intento de envío
type ResultadoIntentoComunicacion =
    | {
        estado: 'aceptado';
        referenciaProveedor: string;
    }
    | {
        estado: 'incierto';
        codigoError: string;
    }
    | {
        estado: 'fallido';
        codigoError: string;
        referenciaProveedor?: string;
    }
    | {
        estado: 'entregado';
        referenciaProveedor: string;
        entregadoEn: Date;
    }
    | {
        estado: 'no_ejecutado';
    };


@Injectable()
export class ComunicacionesDespedidaService
    implements OnModuleDestroy {

    private readonly logger = new Logger(
        ComunicacionesDespedidaService.name
    );


    private readonly configuracionModo:
        ConfiguracionModoFuncionamiento;


    private readonly maximoIntentosComunicaciones: number;

    // Bloqueo local de seguridad cuando Brevo rechaza peticiones por exceso de consumo
    private bloqueoLocalEnviosHasta = 0;

    // Impedir ejecuciones simultáneas del ciclo de procesamiento dentro de la misma instancia del backend
    private procesamientoEnCurso = false;

    // Impedir que se inicien nuevas operaciones cuando NestJS está cerrando el servicio
    private servicioDetenido = false;

    constructor(

        private readonly prisma: PrismaService,

        private readonly config: ConfigService,

        private readonly correoService: CorreoService,

        private readonly cuotasBrevoService: CuotasBrevoService

    ) {

        this.configuracionModo =
            obtenerConfiguracionModoFuncionamiento(
                this.config
            );

        this.maximoIntentosComunicaciones =
            this.configuracionModo
                .maximoIntentosComunicacionesDespedida;
    }


    // -------------------------------------------------------------
    // 1. Comprobar si está habilitado el procesamiento de despedidas
    // -------------------------------------------------------------
    private procesamientoDespedidasHabilitado(): boolean {

        return (

            !this.servicioDetenido &&

            this.config.get<string>(
                'COMUNICACIONES_DESPEDIDA_AUTOMATICAS'
            ) === 'true'
        );
    }


    // --------------------------------------------------
    // 2. Obtener la fecha y hora de Postgre
    // --------------------------------------------------
    // Utilizar un reloj común para comprobar los plazos de seguridad y los intervalos entre intentos
    private async obtenerHoraPostgre(
        tx?: Prisma.TransactionClient
    ): Promise<Date> {

        const cliente = tx ?? this.prisma;


        const resultado =
            await cliente.$queryRaw<Array<{
                ahora: Date;
            }>>`

                SELECT clock_timestamp() AS ahora

            `;


        const ahora = resultado[0]?.ahora;


        if (
            !(ahora instanceof Date) ||
            !Number.isFinite(ahora.getTime())
        ) {

            throw new Error(
                'No se ha podido obtener la fecha y hora de PostgreSQL.'
            );
        }


        return ahora;
    }


    // -------------------------------------------------------------
    // 3. Localizar solicitudes cuyo periodo de seguridad ha finalizado
    // -------------------------------------------------------------
    // La consulta inicial identifica posibles solicitudes que pueden comenzar su procesamiento.
    // Todas las condiciones deberán comprobarse nuevamente dentro de la transacción que prepara el lote.
    private async obtenerSolicitudesPreparables() {

        const ahora =
            await this.obtenerHoraPostgre();


        return this.prisma.solicitudes_activacion.findMany({

            where: {

                estado: 'periodo_seguridad',

                validada_en: {
                    not: null
                },

                procesar_desde: {
                    lte: ahora
                },

                asignacion_validador_id: {
                    not: null
                },

                cancelada_en: null,

                procesamiento_iniciado_en: null,

                finalizada_en: null,

                cuentas: {
                    rol: 'administrador',
                    estado: 'activa'
                }
            },

            orderBy: [
                {
                    procesar_desde: 'asc'
                },
                {
                    id: 'asc'
                }
            ],

            take: 25,

            select: {
                id: true,
                administrador_id: true
            }
        });
    }


    // -------------------------------------------------------------
    // 4. Autorizar el procesamiento del lote congelado de una despedida
    // -------------------------------------------------------------
    // Bloquear la cuenta y la solicitud para coordinar el procesamiento con las operaciones concurrentes.
    // Comprobar que el periodo de seguridad ha terminado y que la activación no ha sido cancelada.
    // Utilizar el lote congelado al registrar la solicitud del primer lanzador.
    // Autorizar las comunicaciones y cambiar el estado de la solicitud dentro de una única transacción.
    // No realizar peticiones a Brevo dentro de esta transacción.
    // No devolver al exterior los mensajes privados ni las direcciones de los destinatarios pro privacidad de datos del administrador.  
    private async prepararLoteComunicaciones(

        solicitudId: string,

        administradorId: string

    ): Promise<ResultadoPreparacionLote | null> {


        // Impedir el procesamiento cuando la configuración de seguridad no lo autoriza
        if (!this.procesamientoDespedidasHabilitado()) {
            return null;
        }


        return this.prisma.$transaction(async tx => {


            // Bloquear la cuenta para coordinar el procesamiento con la cancelación, suspensión, baja y edición de destinatarios
            const cuentasBloqueadas =
                await bloquearFilasCuentas(
                    tx,
                    administradorId
                );


            const administrador =
                cuentasBloqueadas.find(
                    cuenta =>
                        cuenta.id === administradorId
                );


            if (
                !administrador ||
                administrador.rol !== 'administrador' ||
                administrador.estado !== 'activa'
            ) {
                return null;
            }

            // Bloquear la solicitud después de bloquear la cuenta
            await tx.$queryRaw`

                SELECT id

                FROM public.solicitudes_activacion

                WHERE id = ${solicitudId}::uuid

                    AND administrador_id =
                        ${administradorId}::uuid

                FOR UPDATE

            `;

            const solicitud =
                await tx.solicitudes_activacion.findFirst({

                    where: {
                        id: solicitudId,
                        administrador_id: administradorId
                    },

                    select: {

                        id: true,

                        estado: true,

                        asignacion_solicitante_id: true,

                        asignacion_validador_id: true,

                        mensaje_general: true,

                        administrador_nombre_congelado: true,

                        validada_en: true,

                        procesar_desde: true,

                        cancelada_en: true,

                        procesamiento_iniciado_en: true,

                        finalizada_en: true,

                        asignacion_solicitante: {

                            select: {

                                administrador_id: true,

                                lanzador_id: true
                            }
                        },

                        asignacion_validador: {

                            select: {

                                administrador_id: true,

                                lanzador_id: true
                            }

                        }
                    }
                });

            // Comprobar que existe una activación confirmada que todavía no ha comenzado a procesarse
            if (
                !solicitud ||
                solicitud.estado !== 'periodo_seguridad' ||
                solicitud.validada_en === null ||
                solicitud.procesar_desde === null ||
                solicitud.cancelada_en !== null ||
                solicitud.procesamiento_iniciado_en !== null ||
                solicitud.finalizada_en !== null ||
                solicitud.asignacion_validador_id === null ||
                solicitud.asignacion_validador === null
            ) {
                return null;
            }


            const solicitante =
                solicitud.asignacion_solicitante;

            const validador =
                solicitud.asignacion_validador;


            // Comprobar que las intervenciones registradas corresponden al mismo administrador y a dos lanzadores distintos.
            // No volver a validar las intervenciones utilizando los datos personales actuales de los lanzadores.
            // Los datos identificativos de cada lanzador quedaron congelados en el momento de su intervención.
            if (

                solicitante.administrador_id !==
                administradorId ||

                validador.administrador_id !==
                administradorId ||

                solicitud.asignacion_solicitante_id ===
                solicitud.asignacion_validador_id ||

                solicitante.lanzador_id ===
                validador.lanzador_id

            ) {

                throw new Error(
                    'Las intervenciones registradas en la activación no son coherentes.'
                );
            }


            // Comprobar que existe una comunicación general válida
            if (
                typeof solicitud.mensaje_general !== 'string' ||
                solicitud.mensaje_general.trim().length === 0
            ) {

                throw new Error(
                    'La solicitud no dispone de una comunicación general válida.'
                );
            }


            // Obtener la hora efectiva después de adquirir los bloqueos
            const ahora =
                await this.obtenerHoraPostgre(tx);


            const fechaMinimaProcesamiento =
                solicitud.validada_en.getTime() +
                PERIODO_SEGURIDAD_MS;


            // Impedir cualquier procesamiento anterior al final del periodo de seguridad
            if (
                solicitud.procesar_desde.getTime() <
                fechaMinimaProcesamiento ||

                ahora.getTime() <
                solicitud.procesar_desde.getTime()
            ) {

                return null;
            }


            // Comprobar que el lote y los datos del administrador quedaron fijados al registrar la solicitud.
            // El nombre congelado permite distinguir una solicitud preparada de una solicitud anterior a esta implementación.
            // Un lote vacío es válido y no debe reconstruirse consultando los contactos originales.

            if (
                !solicitud.administrador_nombre_congelado?.trim()
            ) {

                throw new Error(
                    'La solicitud no dispone de los datos congelados del administrador.'
                );
            }

            // Comprobar que los datos históricos quedaron congelados antes de autorizar el envío
            await this.comprobarDatosHistoricoCierre(
                tx,
                solicitudId,
                administradorId
            );

            const numeroComunicaciones =
                await tx.comunicaciones_lote.count({

                    where: {
                        solicitud_id: solicitudId
                    }
                });


            // Comprobar que ninguna comunicación del lote ha iniciado su envío antes del periodo autorizado
            const comunicacionIncompatible =
                await tx.comunicaciones_lote.findFirst({

                    where: {

                        solicitud_id: solicitudId,

                        OR: [
                            {
                                estado_envio: {
                                    not: 'pendiente'
                                }
                            },
                            {
                                numero_intentos: {
                                    not: 0
                                }
                            },
                            {
                                proximo_intento_en: {
                                    not: null
                                }
                            },
                            {
                                referencia_proveedor: {
                                    not: null
                                }
                            },
                            {
                                aceptado_por_brevo_en: {
                                    not: null
                                }
                            },
                            {
                                entregado_en: {
                                    not: null
                                }
                            }
                        ]
                    },

                    select: {
                        id: true
                    }
                });


            const intentosPrevios =
                await tx.intentos_envio.count({

                    where: {

                        comunicaciones_lote: {

                            solicitud_id: solicitudId
                        }
                    }
                });


            if (
                comunicacionIncompatible ||
                intentosPrevios !== 0
            ) {

                throw new Error(
                    'El lote contiene comunicaciones que no pueden iniciar su procesamiento.'
                );
            }

            // Cambiar el estado de la solicitud solamente cuando el lote definitivo esté preparado
            const actualizacion =
                await tx.solicitudes_activacion.updateMany({

                    where: {
                        id: solicitudId,
                        administrador_id: administradorId,
                        estado: 'periodo_seguridad',
                        cancelada_en: null,
                        procesamiento_iniciado_en: null,
                        finalizada_en: null
                    },

                    data: {

                        estado: 'en_procesamiento',

                        procesamiento_iniciado_en:
                            ahora
                    }
                });


            if (actualizacion.count !== 1) {

                throw new Error(
                    'La solicitud ha cambiado durante la preparación del lote.'
                );
            }


            // Autorizar el envío de las comunicaciones previamente congeladas al finalizar el periodo de seguridad
            const comunicacionesAutorizadas =
                await tx.comunicaciones_lote.updateMany({

                    where: {

                        solicitud_id: solicitudId,

                        estado_envio: 'pendiente',

                        numero_intentos: 0,

                        proximo_intento_en: null
                    },

                    data: {

                        proximo_intento_en: ahora,

                        actualizado_en: ahora
                    }
                });


            if (
                comunicacionesAutorizadas.count !==
                numeroComunicaciones
            ) {

                throw new Error(
                    'No se ha podido autorizar el procesamiento del lote completo.'
                );
            }
            // Cancelar los avisos de seguridad que hayan quedado pendientes cuando comienza el procesamiento.
            // Conservar los avisos entregados y los registros históricos de todos los intentos.
            await tx.avisos_activacion_administrador.updateMany({

                where: {

                    solicitud_id: solicitudId,

                    entregado_en: null,

                    cancelado_en: null,

                    estado_envio: {
                        notIn: [
                            'entregado',
                            'cancelado'
                        ]
                    }
                },

                data: {

                    estado_envio: 'cancelado',

                    cancelado_en: ahora,

                    proximo_intento_en: null,

                    actualizado_en: ahora
                }
            });



            // Invalidar cualquier autorización de edición del perfil que estuviera abierta al comenzar el procesamiento
            await tx.$executeRaw`

                    DELETE FROM public.bloqueos_edicion_cuentas

                    WHERE cuenta_id = ${administradorId}::uuid

                    `;

            // Registrar el inicio del procesamiento sin conservar información privada en la auditoría
            await tx.auditoria_operaciones_cuentas.create({

                data: {

                    cuenta_afectada_id:
                        administradorId,

                    actor_id: null,

                    rol_actor: 'sistema',

                    accion:
                        'iniciar_procesamiento_despedida',

                    resultado: 'realizada',

                    campos_modificados: [
                        'estado',
                        'procesamiento_iniciado_en'
                    ],

                    fecha_evento: ahora
                }
            });


            // Devolver solo información operativa
            return {

                solicitudId,

                administradorId,

                numeroComunicaciones,

                procesamientoIniciadoEn:
                    ahora
            };

        }, {

            isolationLevel: 'ReadCommitted'
        });
    }


    // -------------------------------------------------------------
    // 5. Preparar las solicitudes que pueden iniciar su procesamiento
    // -------------------------------------------------------------
    // Cada despedida se procesa de manera independiente.
    // Una incidencia en una solicitud no debe impedir preparar las restantes.
    // No registrar destinatarios ni mensajes privados en los logs del backend.
    private async prepararLotesPendientes(): Promise<void> {


        if (!this.procesamientoDespedidasHabilitado()) {
            return;
        }


        const solicitudes =
            await this.obtenerSolicitudesPreparables();


        for (const solicitud of solicitudes) {


            if (!this.procesamientoDespedidasHabilitado()) {
                break;
            }


            try {

                await this.prepararLoteComunicaciones(

                    solicitud.id,

                    solicitud.administrador_id

                );

            } catch {

                this.logger.error(
                    'No se ha podido preparar el lote de una solicitud de despedida.'
                );
            }
        }
    }


    // -------------------------------------------------------------
    // 6. Localizar comunicaciones pendientes de envío
    // -------------------------------------------------------------
    // No seleccionar comunicaciones aceptadas por Brevo ni comunicaciones cuyo resultado sea incierto.
    // Los resultados pendientes de confirmación se resolverán mediante un procedimiento independiente.
    private async obtenerComunicacionesPendientes() {

        const ahora =
            await this.obtenerHoraPostgre();


        return this.prisma.comunicaciones_lote.findMany({

            where: {

                estado_envio: {
                    in: [
                        'pendiente',
                        'reintento_programado'
                    ]
                },

                numero_intentos: {
                    lt: this.maximoIntentosComunicaciones
                },

                proximo_intento_en: {
                    lte: ahora
                },

                entregado_en: null,

                solicitudes_activacion: {

                    estado: {
                        in: [
                            'en_procesamiento',
                            'con_incidencias'
                        ]
                    },

                    procesamiento_iniciado_en: {
                        not: null
                    },

                    cancelada_en: null,

                    finalizada_en: null,

                    envios_detenidos_en: null,

                    cuentas: {
                        rol: 'administrador',
                        estado: 'activa'
                    }
                }
            },

            orderBy: [
                {
                    proximo_intento_en: 'asc'
                },
                {
                    id: 'asc'
                }
            ],

            take: 25,

            select: {

                id: true,

                solicitud_id: true,

                solicitudes_activacion: {

                    select: {
                        administrador_id: true
                    }
                }
            }
        });
    }


    // -------------------------------------------------------------
    // 7. Reservar un intento de envío de una comunicación
    // -------------------------------------------------------------
    // Bloquear la cuenta, la solicitud y la comunicación siguiendo siempre el mismo orden.
    // Registrar el intento antes de realizar cualquier petición a Brevo.
    // No autorizar un nuevo intento si existe otro cuyo resultado todavía no está resuelto.
    private async reservarIntentoComunicacion(

        administradorId: string,

        solicitudId: string,

        comunicacionId: string

    ): Promise<ReservaComunicacionDespedida | null> {


        if (!this.procesamientoDespedidasHabilitado()) {
            return null;
        }

        return this.prisma.$transaction(async tx => {


            const cuentas =
                await bloquearFilasCuentas(
                    tx,
                    administradorId
                );


            const administrador =
                cuentas.find(
                    cuenta => cuenta.id === administradorId
                );


            if (
                !administrador ||
                administrador.rol !== 'administrador' ||
                administrador.estado !== 'activa'
            ) {
                return null;
            }


            // Bloquear la solicitud antes de reservar cualquier comunicación
            await tx.$queryRaw`

            SELECT id

            FROM public.solicitudes_activacion

            WHERE id = ${solicitudId}::uuid

                AND administrador_id =
                    ${administradorId}::uuid

            FOR UPDATE

        `;


            const solicitud =
                await tx.solicitudes_activacion.findFirst({

                    where: {

                        id: solicitudId,

                        administrador_id: administradorId
                    },

                    select: {

                        estado: true,

                        procesamiento_iniciado_en: true,

                        cancelada_en: true,

                        finalizada_en: true,

                        envios_detenidos_en: true,

                        administrador_nombre_congelado: true,

                        mensaje_general: true
                    }
                });


            if (

                !solicitud ||

                solicitud.envios_detenidos_en !== null ||

                ![
                    'en_procesamiento',
                    'con_incidencias'
                ].includes(solicitud.estado) ||

                solicitud.procesamiento_iniciado_en === null ||

                solicitud.cancelada_en !== null ||

                solicitud.finalizada_en !== null ||

                !solicitud.administrador_nombre_congelado?.trim() ||

                !solicitud.mensaje_general?.trim()

            ) {
                return null;
            }


            // Bloquear solo la comunicación asociada a esta solicitud
            await tx.$queryRaw`

            SELECT id

            FROM public.comunicaciones_lote

            WHERE id = ${comunicacionId}::uuid

                AND solicitud_id =
                    ${solicitudId}::uuid

            FOR UPDATE

        `;


            const comunicacion =
                await tx.comunicaciones_lote.findFirst({

                    where: {

                        id: comunicacionId,

                        solicitud_id: solicitudId
                    }
                });


            const ahora =
                await this.obtenerHoraPostgre(tx);


            if (

                !comunicacion ||

                ![
                    'pendiente',
                    'reintento_programado'
                ].includes(comunicacion.estado_envio) ||

                comunicacion.entregado_en !== null ||

                comunicacion.numero_intentos >=
                this.maximoIntentosComunicaciones ||

                comunicacion.proximo_intento_en === null ||

                comunicacion.proximo_intento_en.getTime() >
                ahora.getTime()

            ) {
                return null;
            }


            // Impedir nuevos envíos si cualquier intento anterior continúa pendiente de resolución
            const intentoSinResolver =
                await tx.intentos_envio.findFirst({

                    where: {

                        comunicacion_id: comunicacionId,

                        estado: {
                            in: [
                                'en_proceso',
                                'aceptado_brevo',
                                'pendiente_confirmacion',
                                'incierto'
                            ]
                        },

                        finalizado_en: null
                    },

                    select: {
                        id: true
                    }
                });


            if (intentoSinResolver) {
                return null;
            }


            // Impedir nuevos intentos mientras existan eventos de Brevo pendientes de procesamiento
            const eventosPendientes =
                await tx.$queryRaw<Array<{

                    id: string;

                }>>`

                    SELECT evento.id

                    FROM public.eventos_brevo AS evento

                    INNER JOIN public.intentos_envio AS intento

                    ON intento.id =
                        evento.intento_comunicacion_id

                    WHERE intento.comunicacion_id =
             ${comunicacionId}::uuid

                    AND evento.tipo_comunicacion =
                        'comunicacion_despedida'

                    AND evento.procesado_en IS NULL

                    LIMIT 1

                    `;

            if (eventosPendientes.length > 0) {

                return null;
            }

            // Comprobar también el historial de entregas antes de autorizar un nuevo intento
            const entregaAnterior =
                await tx.intentos_envio.findFirst({

                    where: {

                        comunicacion_id: comunicacionId,

                        estado: 'entregado'
                    },

                    select: {
                        id: true
                    }
                });


            if (entregaAnterior) {
                return null;
            }


            // Recuperar el último número histórico de intento sin reutilizar identificadores anteriores
            const ultimoIntento =
                await tx.intentos_envio.findFirst({

                    where: {
                        comunicacion_id: comunicacionId
                    },

                    orderBy: {
                        numero_intento: 'desc'
                    },

                    select: {

                        numero_intento: true,

                        iniciado_en: true
                    }
                });


            // Recuperar el último intento que no fue cancelado antes de ejecutar el envío
            const ultimoIntentoConsumido =
                await tx.intentos_envio.findFirst({

                    where: {

                        comunicacion_id: comunicacionId,

                        estado: {
                            not: 'cancelado'
                        }
                    },

                    orderBy: {
                        numero_intento: 'desc'
                    },

                    select: {
                        iniciado_en: true
                    }
                });

            // Comprobar nuevamente el intervalo mínimo entre los intentos
            if (

                ultimoIntentoConsumido &&

                ahora.getTime() <
                ultimoIntentoConsumido.iniciado_en.getTime() +
                INTERVALO_REINTENTOS_DESPEDIDA_MS

            ) {
                return null;
            }


            // Registrar el intento antes de contactar con el proveedor de correo
            const intento =
                await tx.intentos_envio.create({

                    data: {

                        comunicacion_id: comunicacionId,

                        numero_intento:
                            (ultimoIntento?.numero_intento ?? 0) + 1,

                        estado: 'en_proceso',

                        iniciado_en: ahora
                    },

                    select: {
                        id: true
                    }
                });


            // Consumir un intento y retirar la comunicación de la cola de envíos pendientes
            await tx.comunicaciones_lote.update({

                where: {
                    id: comunicacionId
                },

                data: {

                    estado_envio: 'en_proceso',

                    numero_intentos: {
                        increment: 1
                    },

                    proximo_intento_en: null,

                    referencia_proveedor: null,

                    aceptado_por_brevo_en: null,

                    actualizado_en: ahora
                }
            });


            return {

                administradorId,

                solicitudId,

                comunicacionId,

                intentoId: intento.id
            };

        }, {

            isolationLevel: 'ReadCommitted'
        });
    }


    // -------------------------------------------------------------
    // 8. Comprobar una reserva antes de autorizar el envío
    // -------------------------------------------------------------
    // Recuperar los datos congelados solo cuando el intento reservado continúa siendo válido.
    // No realizar peticiones a Brevo dentro de la transacción.
    private async comprobarIntentoComunicacionReservado(

        reserva: ReservaComunicacionDespedida

    ): Promise<DatosEnvioComunicacionDespedida | null> {


        if (!this.procesamientoDespedidasHabilitado()) {
            return null;
        }


        return this.prisma.$transaction(async tx => {


            const cuentas =
                await bloquearFilasCuentas(

                    tx,

                    reserva.administradorId
                );


            const administrador =
                cuentas.find(
                    cuenta =>
                        cuenta.id === reserva.administradorId
                );


            if (
                !administrador ||
                administrador.rol !== 'administrador' ||
                administrador.estado !== 'activa'
            ) {
                return null;
            }


            await tx.$queryRaw`

            SELECT id

            FROM public.solicitudes_activacion

            WHERE id = ${reserva.solicitudId}::uuid

                AND administrador_id =
                    ${reserva.administradorId}::uuid

            FOR UPDATE

        `;


            await tx.$queryRaw`

            SELECT id

            FROM public.comunicaciones_lote

            WHERE id = ${reserva.comunicacionId}::uuid

                AND solicitud_id =
                    ${reserva.solicitudId}::uuid

            FOR UPDATE

        `;


            await tx.$queryRaw`

            SELECT id

            FROM public.intentos_envio

            WHERE id = ${reserva.intentoId}::uuid

                AND comunicacion_id =
                    ${reserva.comunicacionId}::uuid

            FOR UPDATE

        `;


            const intento =
                await tx.intentos_envio.findUnique({

                    where: {
                        id: reserva.intentoId
                    },

                    include: {

                        comunicaciones_lote: {

                            include: {

                                solicitudes_activacion: {

                                    select: {

                                        id: true,

                                        administrador_id: true,

                                        estado: true,

                                        administrador_nombre_congelado: true,

                                        mensaje_general: true,

                                        informacion_ceremonia: true,

                                        procesamiento_iniciado_en: true,

                                        cancelada_en: true,

                                        finalizada_en: true,

                                        envios_detenidos_en: true
                                    }
                                }
                            }
                        }
                    }
                });


            if (

                !intento ||

                intento.comunicacion_id !==
                reserva.comunicacionId ||

                intento.estado !== 'en_proceso' ||

                intento.referencia_proveedor !== null ||

                intento.aceptado_por_brevo_en !== null ||

                intento.entregado_en !== null ||

                intento.finalizado_en !== null

            ) {
                return null;
            }


            const comunicacion =
                intento.comunicaciones_lote;


            const solicitud =
                comunicacion.solicitudes_activacion;


            if (

                comunicacion.solicitud_id !==
                reserva.solicitudId ||

                comunicacion.estado_envio !== 'en_proceso' ||

                comunicacion.entregado_en !== null ||

                solicitud.administrador_id !==
                reserva.administradorId ||

                ![
                    'en_procesamiento',
                    'con_incidencias'
                ].includes(solicitud.estado) ||

                solicitud.procesamiento_iniciado_en === null ||

                solicitud.cancelada_en !== null ||

                solicitud.finalizada_en !== null ||

                solicitud.envios_detenidos_en !== null ||

                !solicitud.administrador_nombre_congelado?.trim() ||

                !solicitud.mensaje_general?.trim()

            ) {
                return null;
            }


            const ahora =
                await this.obtenerHoraPostgre(tx);


            const antiguedadReserva =

                ahora.getTime() -
                intento.iniciado_en.getTime();


            // No utilizar reservas antiguas que puedan haber sido recuperadas por otro proceso
            if (

                antiguedadReserva < 0 ||

                antiguedadReserva >=
                BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS

            ) {
                return null;
            }


            // Comprobar nuevamente si existe algún evento anterior que todavía no ha sido procesado
            const eventosPendientes =
                await tx.$queryRaw<Array<{

                    id: string;

                }>>`

                SELECT evento.id

                FROM public.eventos_brevo AS evento

                INNER JOIN public.intentos_envio AS intento

                    ON intento.id =
                        evento.intento_comunicacion_id

                WHERE intento.comunicacion_id =
                    ${reserva.comunicacionId}::uuid

                AND evento.tipo_comunicacion =
                    'comunicacion_despedida'

                AND evento.procesado_en IS NULL

                LIMIT 1

                `;


            if (eventosPendientes.length > 0) {

                return null;
            }

            // Recuperar solo los datos congelados de la comunicación que se va a enviar
            return {

                intentoId: intento.id,

                nombreAdministrador:
                    solicitud.administrador_nombre_congelado,

                nombreDestinatario:
                    comunicacion.destinatario_nombre,

                correoDestinatario:
                    comunicacion.destinatario_correo,

                mensajeGeneral:
                    solicitud.mensaje_general,

                mensajePrivado:
                    comunicacion.mensaje_privado,

                informacionCeremonia:
                    solicitud.informacion_ceremonia
            };

        }, {

            isolationLevel: 'ReadCommitted'
        });
    }

    // -------------------------------------------------------------
    // 9. Bloquear los registros relacionados con un intento de comunicación
    // -------------------------------------------------------------
    // Mantener el orden de bloqueo establecido para las operaciones de procesamiento.
    // Comprobar la relación entre la cuenta, la solicitud, la comunicación y el intento.
    private async bloquearRegistrosIntentoComunicacion(

        tx: Prisma.TransactionClient,

        reserva: ReservaComunicacionDespedida

    ) {

        const cuentas =
            await bloquearFilasCuentas(
                tx,
                reserva.administradorId
            );


        const administrador =
            cuentas.find(
                cuenta =>
                    cuenta.id === reserva.administradorId
            );


        if (
            !administrador ||
            administrador.rol !== 'administrador'
        ) {
            return null;
        }


        await tx.$queryRaw`
        SELECT id
        FROM public.solicitudes_activacion
        WHERE id = ${reserva.solicitudId}::uuid
            AND administrador_id = ${reserva.administradorId}::uuid
        FOR UPDATE
    `;


        await tx.$queryRaw`
        SELECT id
        FROM public.comunicaciones_lote
        WHERE id = ${reserva.comunicacionId}::uuid
            AND solicitud_id = ${reserva.solicitudId}::uuid
        FOR UPDATE
    `;


        await tx.$queryRaw`
        SELECT id
        FROM public.intentos_envio
        WHERE id = ${reserva.intentoId}::uuid
            AND comunicacion_id = ${reserva.comunicacionId}::uuid
        FOR UPDATE
    `;


        const intento =
            await tx.intentos_envio.findUnique({

                where: {
                    id: reserva.intentoId
                },

                include: {

                    comunicaciones_lote: {

                        include: {

                            solicitudes_activacion: {

                                select: {
                                    id: true,
                                    administrador_id: true,
                                    estado: true,
                                    cancelada_en: true,
                                    finalizada_en: true
                                }
                            }
                        }
                    }
                }
            });


        if (
            !intento ||
            intento.comunicacion_id !== reserva.comunicacionId ||
            intento.comunicaciones_lote.solicitud_id !== reserva.solicitudId ||
            intento.comunicaciones_lote.solicitudes_activacion.administrador_id !==
            reserva.administradorId
        ) {
            return null;
        }


        return {
            administrador,
            intento,
            comunicacion: intento.comunicaciones_lote,
            solicitud: intento.comunicaciones_lote.solicitudes_activacion
        };
    }


    // -------------------------------------------------------------
    // 10. Registrar el resultado de un intento de comunicación
    // -------------------------------------------------------------
    // Una entrega confirmada tiene prioridad sobre los resultados anteriores.
    // Un resultado incierto no permite programar otro envío.
    // Los fallos confirmados permiten programar un nuevo intento si no se ha alcanzado el límite establecido.
    // La aceptación de Brevo no equivale a la entrega efectiva del correo.
    private async registrarResultadoIntentoComunicacion(

        reserva: ReservaComunicacionDespedida,

        resultado: ResultadoIntentoComunicacion,

        recuperarInterrumpido = false

    ): Promise<void> {


        await this.prisma.$transaction(async tx => {


            const contexto =
                await this.bloquearRegistrosIntentoComunicacion(
                    tx,
                    reserva
                );


            if (!contexto) {
                return;
            }


            const {
                intento,
                comunicacion,
                solicitud
            } = contexto;


            const ahora =
                await this.obtenerHoraPostgre(tx);


            // No recuperar una reserva que todavía puede estar siendo ejecutada por otro proceso
            if (
                recuperarInterrumpido &&
                (
                    intento.estado !== 'en_proceso' ||
                    ahora.getTime() - intento.iniciado_en.getTime() <
                    BREVO_TIEMPO_RECUPERACION_INTENTO_MS
                )
            ) {
                return;
            }


            // No modificar un intento que ya consta como entregado
            if (intento.estado === 'entregado') {
                return;
            }


            // No modificar intentos cancelados antes de contactar con Brevo
            if (intento.estado === 'cancelado') {
                return;
            }


            // Comprobar la referencia del proveedor cuando el resultado contiene una
            const referencia =
                'referenciaProveedor' in resultado
                    ? resultado.referenciaProveedor ?? null
                    : null;


            if (
                referencia !== null &&
                (
                    referencia.trim().length === 0 ||
                    referencia.length > 255
                )
            ) {

                throw new Error(
                    'La referencia del proveedor no es válida.'
                );
            }


            // No asociar referencias contradictorias al mismo intento
            if (
                referencia !== null &&
                intento.referencia_proveedor !== null &&
                intento.referencia_proveedor !== referencia
            ) {

                throw new Error(
                    'La referencia de Brevo no coincide con la registrada.'
                );
            }


            // Comprobar si el intento corresponde al último registro histórico de la comunicación
            const ultimoIntento =
                await tx.intentos_envio.findFirst({

                    where: {
                        comunicacion_id: comunicacion.id
                    },

                    orderBy: {
                        numero_intento: 'desc'
                    },

                    select: {
                        id: true
                    }
                });


            const esUltimoIntento =
                ultimoIntento?.id === intento.id;


            // Permitir actualizar los resultados históricos de una comunicación aunque su solicitud haya sido interrumpida
            const permiteActualizarResultados =
                solicitud.finalizada_en === null &&
                solicitud.cancelada_en === null &&
                [
                    'en_procesamiento',
                    'con_incidencias',
                    'interrumpida'
                ].includes(solicitud.estado);


            // -------------------------------------------------------------
            // 10.1. Registrar una entrega efectiva confirmada por Brevo
            // -------------------------------------------------------------
            if (resultado.estado === 'entregado') {


                if (
                    !(resultado.entregadoEn instanceof Date) ||
                    !Number.isFinite(
                        resultado.entregadoEn.getTime()
                    )
                ) {
                    return;
                }


                await tx.intentos_envio.update({

                    where: {
                        id: intento.id
                    },

                    data: {

                        estado: 'entregado',

                        referencia_proveedor:
                            resultado.referenciaProveedor,

                        aceptado_por_brevo_en:
                            intento.aceptado_por_brevo_en ??
                            resultado.entregadoEn,

                        entregado_en:
                            resultado.entregadoEn,

                        finalizado_en:
                            ahora,

                        proxima_consulta_en: null,

                        codigo_error: null
                    }
                });


               // No modificar el resultado global de solicitudes canceladas o completadas
if (!permiteActualizarResultados) {
    return;
}


                // Una entrega confirmada de cualquier intento impide programar nuevos envíos
                if (comunicacion.estado_envio !== 'entregado') {

                    await tx.comunicaciones_lote.update({

                        where: {
                            id: comunicacion.id
                        },

                        data: {

                            estado_envio: 'entregado',

                            referencia_proveedor:
                                resultado.referenciaProveedor,

                            aceptado_por_brevo_en:
                                intento.aceptado_por_brevo_en ??
                                resultado.entregadoEn,

                            entregado_en:
                                resultado.entregadoEn,

                            proximo_intento_en: null,

                            actualizado_en: ahora
                        }
                    });
                }


                return;
            }


            // No sobrescribir resultados definitivos con respuestas posteriores no concluyentes
            if (intento.finalizado_en !== null) {
                return;
            }


            const actualizarComunicacion =
    permiteActualizarResultados &&
    esUltimoIntento &&
    comunicacion.estado_envio !== 'entregado';
    

            // -------------------------------------------------------------
            // 10.2. Registrar la aceptación de una petición por Brevo
            // -------------------------------------------------------------
            if (resultado.estado === 'aceptado') {


                await tx.intentos_envio.update({

                    where: {
                        id: intento.id
                    },

                    data: {

                        estado: 'aceptado_brevo',

                        referencia_proveedor:
                            resultado.referenciaProveedor,

                        aceptado_por_brevo_en:
                            intento.aceptado_por_brevo_en ?? ahora,

                        codigo_error: null,

                        proxima_consulta_en:
                            new Date(
                                ahora.getTime() +
                                BREVO_ESPERA_MINIMA_CONFIRMACION_MS
                            )
                    }
                });


                if (actualizarComunicacion) {

                    await tx.comunicaciones_lote.update({

                        where: {
                            id: comunicacion.id
                        },

                        data: {

                            estado_envio: 'aceptado_brevo',

                            referencia_proveedor:
                                resultado.referenciaProveedor,

                            aceptado_por_brevo_en:
                                intento.aceptado_por_brevo_en ?? ahora,

                            proximo_intento_en: null,

                            actualizado_en: ahora
                        }
                    });
                }


                return;
            }


            // -------------------------------------------------------------
            // 10.3. Registrar un resultado incierto
            // -------------------------------------------------------------
            if (resultado.estado === 'incierto') {


                // Conservar una aceptación que ya hubiera sido registrada por otro procedimiento
                if (
                    intento.estado === 'aceptado_brevo' ||
                    intento.referencia_proveedor !== null ||
                    intento.aceptado_por_brevo_en !== null
                ) {
                    return;
                }


                await tx.intentos_envio.update({

                    where: {
                        id: intento.id
                    },

                    data: {

                        estado: 'incierto',

                        codigo_error:
                            resultado.codigoError,

                        proxima_consulta_en:
                            new Date(
                                ahora.getTime() +
                                BREVO_ESPERA_MINIMA_CONFIRMACION_MS
                            )
                    }
                });


                if (actualizarComunicacion) {

                    await tx.comunicaciones_lote.update({

                        where: {
                            id: comunicacion.id
                        },

                        data: {

                            estado_envio: 'pendiente_confirmacion',

                            proximo_intento_en: null,

                            actualizado_en: ahora
                        }
                    });
                }


                return;
            }


            // -------------------------------------------------------------
            // 10.4. Registrar una reserva cuyo envío no llegó a ejecutarse
            // -------------------------------------------------------------
            if (resultado.estado === 'no_ejecutado') {


                if (
                    intento.estado !== 'en_proceso' ||
                    intento.referencia_proveedor !== null ||
                    intento.aceptado_por_brevo_en !== null
                ) {
                    return;
                }


                await tx.intentos_envio.update({

                    where: {
                        id: intento.id
                    },

                    data: {

                        estado: 'cancelado',

                        finalizado_en: ahora,

                        proxima_consulta_en: null,

                        codigo_error: 'ENVIO_NO_EJECUTADO'

                    }
                });


                if (actualizarComunicacion) {

                    const numeroIntentos =
                        Math.max(
                            0,
                            comunicacion.numero_intentos - 1
                        );


                    await tx.comunicaciones_lote.update({

                        where: {
                            id: comunicacion.id
                        },

                        data: {

                            estado_envio:
                                numeroIntentos === 0
                                    ? 'pendiente'
                                    : 'reintento_programado',

                            numero_intentos: numeroIntentos,

                            proximo_intento_en: ahora,

                            actualizado_en: ahora
                        }
                    });
                }


                return;
            }


            // -------------------------------------------------------------
            // 10.5. Registrar un fallo confirmado
            // -------------------------------------------------------------
            if (resultado.estado === 'fallido') {


                // Una respuesta sin referencia no puede invalidar una aceptación conocida
                if (
                    referencia === null &&
                    (
                        intento.referencia_proveedor !== null ||
                        intento.aceptado_por_brevo_en !== null
                    )
                ) {
                    return;
                }


                await tx.intentos_envio.update({

                    where: {
                        id: intento.id
                    },

                    data: {

                        estado: 'fallido',

                        referencia_proveedor:
                            referencia ??
                            intento.referencia_proveedor,

                        finalizado_en: ahora,

                        proxima_consulta_en: null,

                        codigo_error:
                            resultado.codigoError
                    }
                });


                if (!actualizarComunicacion) {
                    return;
                }


                // Comprobar si queda algún intento pendiente de resolución
                const intentoPendiente =
                    await tx.intentos_envio.findFirst({

                        where: {

                            comunicacion_id:
                                comunicacion.id,

                            finalizado_en: null
                        },

                        select: {
                            id: true
                        }
                    });


                if (intentoPendiente) {

                    await tx.comunicaciones_lote.update({

                        where: {
                            id: comunicacion.id
                        },

                        data: {

                            estado_envio: 'pendiente_confirmacion',

                            proximo_intento_en: null,

                            actualizado_en: ahora
                        }
                    });


                    return;
                }


                // Comprobar si quedan intentos disponibles según el modo de funcionamiento habilitado
                const permiteReintento =
                    comunicacion.numero_intentos <
                    this.maximoIntentosComunicaciones;


                // Respetar un intervalo mínimo de 24 horas desde el inicio del intento anterior
                const proximoIntento =
                    permiteReintento

                        ? new Date(
                            Math.max(
                                ahora.getTime(),
                                intento.iniciado_en.getTime() +
                                INTERVALO_REINTENTOS_DESPEDIDA_MS
                            )
                        )

                        : null;


                await tx.comunicaciones_lote.update({

                    where: {
                        id: comunicacion.id
                    },

                    data: {

                        estado_envio:
                            permiteReintento
                                ? 'reintento_programado'
                                : 'fallido_definitivo',

                        referencia_proveedor:
                            referencia ??
                            intento.referencia_proveedor,

                        proximo_intento_en:
                            proximoIntento,

                        actualizado_en: ahora
                    }
                });
            }

        }, {

            isolationLevel: 'ReadCommitted'
        });
    }

    // -------------------------------------------------------------
    // 11. Comprobar la disponibilidad de los envíos mediante Brevo
    // -------------------------------------------------------------
    // Compartir el bloqueo persistente con los avisos de seguridad para evitar continuar solicitando envíos cuando Brevo limita el consumo.
    private async enviosComunicacionesDisponibles(): Promise<boolean> {


        if (
            !this.procesamientoDespedidasHabilitado() ||
            Date.now() < this.bloqueoLocalEnviosHasta
        ) {
            return false;
        }


        try {

            const bloqueo =
                await this.cuotasBrevoService.obtenerBloqueoActivo(
                    'bloqueo_envios_avisos'
                );


            return bloqueo === null;

        } catch {

            this.logger.warn(
                'No se ha podido comprobar la disponibilidad de los envíos mediante Brevo.'
            );


            return false;
        }
    }


    // -------------------------------------------------------------
    // 12. Bloquear temporalmente los envíos ante un rechazo HTTP 429
    // -------------------------------------------------------------
    private async bloquearEnviosComunicacionesTemporalmente(): Promise<void> {


        this.bloqueoLocalEnviosHasta = Math.max(

            this.bloqueoLocalEnviosHasta,

            Date.now() + BREVO_BLOQUEO_HTTP_429_MS
        );


        try {

            const bloqueadoHasta =
                await this.cuotasBrevoService.registrarBloqueoTemporal(
                    'bloqueo_envios_avisos'
                );


            this.bloqueoLocalEnviosHasta = Math.max(

                this.bloqueoLocalEnviosHasta,

                bloqueadoHasta.getTime()
            );

        } catch {

            this.logger.error(
                'No se ha podido registrar el bloqueo persistente de los envíos.'
            );
        }
    }


    // -------------------------------------------------------------
    // 13. Ejecutar un intento previamente reservado
    // -------------------------------------------------------------
    // Realizar la petición a Brevo fuera de las transacciones de Postgre.
    // No ejecutar automáticamente una segunda petición cuando el resultado de la primera sea incierto.
    // Registrar la aceptación del proveedor independientemente de la confirmación posterior de entrega.
    private async ejecutarIntentoComunicacionReservado(

        reserva: ReservaComunicacionDespedida

    ): Promise<boolean> {


        let datos: DatosEnvioComunicacionDespedida | null;


        try {

            if (!await this.enviosComunicacionesDisponibles()) {

                await this.registrarResultadoIntentoComunicacion(
                    reserva,
                    {
                        estado: 'no_ejecutado'
                    }
                );


                return false;
            }


            datos =
                await this.comprobarIntentoComunicacionReservado(
                    reserva
                );


            if (
                datos === null ||
                !this.procesamientoDespedidasHabilitado() ||
                Date.now() < this.bloqueoLocalEnviosHasta
            ) {

                await this.registrarResultadoIntentoComunicacion(
                    reserva,
                    {
                        estado: 'no_ejecutado'
                    }
                );


                return false;
            }

        } catch {

            // En este punto aun no se ha solicitado ningún envío a Brevo
            try {

                await this.registrarResultadoIntentoComunicacion(
                    reserva,
                    {
                        estado: 'no_ejecutado'
                    }
                );

            } catch {

                this.logger.error(
                    'No se ha podido cancelar una reserva de comunicación no ejecutada.'
                );
            }


            return false;
        }


        let referenciaProveedor: string;


        try {

            referenciaProveedor =
                await this.correoService.enviarComunicacionDespedida(
                    datos
                );

        } catch (error) {


            try {

                if (
                    error instanceof ErrorEnvioAvisoActivacion &&
                    error.tipo === 'fallo_confirmado'
                ) {


                    // Un rechazo HTTP 429 obliga a detener temporalmente los siguientes envíos
                    if (error.codigoError === 'BREVO_HTTP_429') {


                        await this.bloquearEnviosComunicacionesTemporalmente();


                        await this.registrarResultadoIntentoComunicacion(
                            reserva,
                            {
                                estado: 'no_ejecutado'
                            }
                        );


                        return false;
                    }


                    if (
                        error.codigoError ===
                        'ENVIO_DESPEDIDAS_DESHABILITADO'
                    ) {

                        await this.registrarResultadoIntentoComunicacion(
                            reserva,
                            {
                                estado: 'no_ejecutado'
                            }
                        );


                        return false;
                    }


                    await this.registrarResultadoIntentoComunicacion(
                        reserva,
                        {
                            estado: 'fallido',
                            codigoError: error.codigoError
                        }
                    );

                } else {


                    // Una interrupción de la petición no demuestra que el correo no haya sido enviado
                    await this.registrarResultadoIntentoComunicacion(
                        reserva,
                        {
                            estado: 'incierto',

                            codigoError:
                                error instanceof ErrorEnvioAvisoActivacion
                                    ? error.codigoError
                                    : 'BREVO_RESULTADO_INCIERTO'
                        }
                    );
                }

            } catch {

                this.logger.error(
                    'No se ha podido registrar el resultado de un intento de comunicación.'
                );


                return false;
            }


            return true;
        }


        // Registrar la aceptación sin realizar una nueva petición de envío
        try {

            await this.registrarResultadoIntentoComunicacion(
                reserva,
                {
                    estado: 'aceptado',
                    referenciaProveedor
                }
            );

        } catch {

            this.logger.error(
                'Brevo ha aceptado una comunicación cuya aceptación no se ha podido registrar.'
            );


            // Conservar la incertidumbre si falla el registro posterior a la aceptación
            try {

                await this.registrarResultadoIntentoComunicacion(
                    reserva,
                    {
                        estado: 'incierto',
                        codigoError: 'BREVO_ACEPTACION_NO_REGISTRADA'
                    }
                );

            } catch {

                this.logger.error(
                    'No se ha podido conservar el resultado incierto de la comunicación.'
                );
            }


            return false;
        }


        return true;
    }


    // -------------------------------------------------------------
    // 14. Ejecutar las comunicaciones pendientes
    // -------------------------------------------------------------
    // Comprobar la disponibilidad del proveedor antes de reservar cada intento.
    // Detener el lote ante incidencias técnicas que puedan afectar al control de los envíos.
    private async ejecutarComunicacionesPendientes(): Promise<void> {


        if (!await this.enviosComunicacionesDisponibles()) {
            return;
        }


        const comunicaciones =
            await this.obtenerComunicacionesPendientes();


        for (const comunicacion of comunicaciones) {


            if (!await this.enviosComunicacionesDisponibles()) {
                break;
            }


            try {

                const reserva =
                    await this.reservarIntentoComunicacion(

                        comunicacion.solicitudes_activacion.administrador_id,

                        comunicacion.solicitud_id,

                        comunicacion.id
                    );


                if (reserva === null) {
                    continue;
                }


                const continuar =
                    await this.ejecutarIntentoComunicacionReservado(
                        reserva
                    );


                if (!continuar) {
                    break;
                }

            } catch {

                this.logger.error(
                    'No se ha podido ejecutar una comunicación pendiente.'
                );


                break;
            }
        }
    }

    // -------------------------------------------------------------
    // 15. Recuperar los intentos interrumpidos durante su ejecución
    // -------------------------------------------------------------
    // Una reserva antigua puede corresponder a una petición que Brevo haya aceptado.
    // No devolver automáticamente estas comunicaciones a la cola de envíos.
    // Conservar su resultado incierto hasta poder comprobar los eventos del proveedor.
    private async recuperarIntentosComunicacionesInterrumpidos(): Promise<void> {


        const ahora =
            await this.obtenerHoraPostgre();


        const fechaLimite =
            new Date(
                ahora.getTime() -
                BREVO_TIEMPO_RECUPERACION_INTENTO_MS
            );


        const intentos =
            await this.prisma.intentos_envio.findMany({

                where: {

                    estado: 'en_proceso',

                    referencia_proveedor: null,

                    aceptado_por_brevo_en: null,

                    entregado_en: null,

                    finalizado_en: null,

                    iniciado_en: {
                        lte: fechaLimite
                    },

                    comunicaciones_lote: {

                        solicitudes_activacion: {

                            finalizada_en: null,

                            cancelada_en: null
                        }
                    }
                },

                orderBy: [
                    {
                        iniciado_en: 'asc'
                    },
                    {
                        id: 'asc'
                    }
                ],

                take: 50,

                select: {

                    id: true,

                    comunicacion_id: true,

                    comunicaciones_lote: {

                        select: {

                            solicitud_id: true,

                            solicitudes_activacion: {

                                select: {
                                    administrador_id: true
                                }
                            }
                        }
                    }
                }
            });


        for (const intento of intentos) {


            try {

                await this.registrarResultadoIntentoComunicacion(

                    {

                        administradorId:
                            intento.comunicaciones_lote
                                .solicitudes_activacion
                                .administrador_id,

                        solicitudId:
                            intento.comunicaciones_lote
                                .solicitud_id,

                        comunicacionId:
                            intento.comunicacion_id,

                        intentoId:
                            intento.id
                    },

                    {
                        estado: 'incierto',
                        codigoError: 'INTENTO_INTERRUMPIDO'
                    },

                    true
                );

            } catch {

                this.logger.error(
                    'No se ha podido recuperar un intento de comunicación interrumpido.'
                );
            }
        }
    }

    // -------------------------------------------------------------
    // 16. Programar la siguiente consulta de un intento no resuelto
    // -------------------------------------------------------------
    // Conservar el resultado incierto sin autorizar un nuevo envío.
    // No modificar intentos que hayan sido resueltos mediante otro procedimiento.
    private async programarConsultaIntentoComunicacion(

        intentoId: string,

        consultarDesde: Date | null = null

    ): Promise<void> {


        const ahora =
            await this.obtenerHoraPostgre();


        // Espaciar las consultas posteriores para limitar el consumo de la API de Brevo
        const intervaloConsultaMs =
            15 * 60 * 1000;


        const siguienteConsulta =
            new Date(
                Math.max(

                    ahora.getTime() +
                    intervaloConsultaMs,

                    consultarDesde?.getTime() ?? 0
                )
            );


        await this.prisma.intentos_envio.updateMany({

            where: {

                id: intentoId,

                finalizado_en: null,

                estado: {
                    in: [
                        'aceptado_brevo',
                        'pendiente_confirmacion',
                        'incierto'
                    ]
                }
            },

            data: {
                proxima_consulta_en:
                    siguienteConsulta
            }
        });
    }


    // -------------------------------------------------------------
    // 17. Resolver las comunicaciones pendientes de confirmación
    // -------------------------------------------------------------
    // Consultar los eventos utilizando la referencia de Brevo o el identificador interno del intento.
    // No considerar la ausencia de eventos como prueba de que el correo no ha sido enviado.
    // Las consultas aplazadas no consumen intentos de envío de comunicaciones.
    private async resolverComunicacionesPendientesConfirmacion(): Promise<void> {


        const ahora =
            await this.obtenerHoraPostgre();


        const intentos =
            await this.prisma.intentos_envio.findMany({

                where: {

                    estado: {
                        in: [
                            'aceptado_brevo',
                            'pendiente_confirmacion',
                            'incierto'
                        ]
                    },

                    finalizado_en: null,

                    entregado_en: null,

                    OR: [
                        {
                            proxima_consulta_en: null
                        },
                        {
                            proxima_consulta_en: {
                                lte: ahora
                            }
                        }
                    ],

                    comunicaciones_lote: {

                        solicitudes_activacion: {

                            finalizada_en: null,

                            cancelada_en: null
                        }
                    }
                },

                orderBy: [
                    {
                        proxima_consulta_en: {
                            sort: 'asc',
                            nulls: 'first'
                        }
                    },
                    {
                        iniciado_en: 'asc'
                    },
                    {
                        id: 'asc'
                    }
                ],

                take: 25,

                select: {

                    id: true,

                    comunicacion_id: true,

                    referencia_proveedor: true,

                    iniciado_en: true,

                    comunicaciones_lote: {

                        select: {

                            solicitud_id: true,

                            destinatario_correo: true,

                            solicitudes_activacion: {

                                select: {
                                    administrador_id: true
                                }
                            }
                        }
                    }
                }
            });


        for (const intento of intentos) {


            if (!this.procesamientoDespedidasHabilitado()) {
                break;
            }


            if (
                ahora.getTime() -
                intento.iniciado_en.getTime() <
                BREVO_ESPERA_MINIMA_CONFIRMACION_MS
            ) {
                continue;
            }


            const reserva: ReservaComunicacionDespedida = {

                administradorId:
                    intento.comunicaciones_lote
                        .solicitudes_activacion
                        .administrador_id,

                solicitudId:
                    intento.comunicaciones_lote
                        .solicitud_id,

                comunicacionId:
                    intento.comunicacion_id,

                intentoId:
                    intento.id
            };


            try {


                const resultado =
                    await this.correoService
                        .consultarResultadoComunicacionDespedida(

                            intento.id,

                            intento.referencia_proveedor,

                            intento.comunicaciones_lote
                                .destinatario_correo
                        );


                switch (resultado.estado) {


                    case 'entregado':

                        await this.registrarResultadoIntentoComunicacion(
                            reserva,
                            {

                                estado: 'entregado',

                                referenciaProveedor:
                                    resultado.referenciaProveedor,

                                entregadoEn:
                                    resultado.entregadoEn
                            }
                        );

                        break;


                    case 'fallo_confirmado':

                        await this.registrarResultadoIntentoComunicacion(
                            reserva,
                            {

                                estado: 'fallido',

                                referenciaProveedor:
                                    resultado.referenciaProveedor,

                                codigoError:
                                    resultado.codigoError
                            }
                        );

                        break;


                    case 'sin_confirmar':

                        await this.programarConsultaIntentoComunicacion(
                            intento.id
                        );

                        break;


                    case 'consulta_aplazada':

                        await this.programarConsultaIntentoComunicacion(

                            intento.id,

                            resultado.consultarDesde
                        );


                        // Detener las consultas cuando exista un problema general de disponibilidad o consumo
                        if (

                            resultado.motivo ===
                            'cuota_consultas_no_disponible' ||

                            resultado.motivo ===
                            'control_consumo_no_disponible' ||

                            resultado.motivo ===
                            'limite_frecuencia_brevo' ||

                            resultado.motivo ===
                            'periodo_consulta_caducado'

                        ) {
                            return;
                        }

                        break;
                }

            } catch {

                this.logger.error(
                    'No se ha podido comprobar el resultado de una comunicación.'
                );


                try {

                    await this.programarConsultaIntentoComunicacion(
                        intento.id
                    );

                } catch {

                    this.logger.error(
                        'No se ha podido programar la siguiente consulta de confirmación.'
                    );


                    return;
                }
            }
        }
    }

    // -------------------------------------------------------------
    // 18. Procesar un evento de comunicación registrado por Brevo
    // -------------------------------------------------------------
    // Reutilizar el procedimiento transaccional de registro de resultados.
    // Comprobar que el evento corresponde a un intento de comunicación personal.
    // Marcar el evento como procesado únicamente cuando su resultado haya quedado registrado.
    async procesarEventoComunicacionBrevoRegistrado(

        eventoId: string

    ): Promise<void> {

        const evento =
            await this.prisma.eventos_brevo.findUnique({

                where: {
                    id: eventoId
                }
            });

        if (

            !evento ||

            evento.procesado_en !== null ||

            evento.tipo_comunicacion !==
            'comunicacion_despedida' ||

            evento.intento_comunicacion_id === null

        ) {
            return;
        }

        const intento =
            await this.prisma.intentos_envio.findUnique({

                where: {

                    id: evento.intento_comunicacion_id
                },

                include: {

                    comunicaciones_lote: {

                        select: {

                            solicitud_id: true,

                            solicitudes_activacion: {

                                select: {
                                    administrador_id: true
                                }
                            }
                        }
                    }
                }
            });

        if (!intento) {
            return;
        }

        if (

            intento.estado === 'cancelado' ||

            intento.codigo_error === 'BREVO_HTTP_429' ||

            (

                intento.referencia_proveedor !== null &&

                intento.referencia_proveedor !==
                evento.referencia_proveedor
            )

        ) {

            throw new Error(
                'El evento de Brevo no es coherente con el intento de comunicación.'
            );
        }

        const reserva: ReservaComunicacionDespedida = {

            administradorId:

                intento.comunicaciones_lote
                    .solicitudes_activacion
                    .administrador_id,

            solicitudId:

                intento.comunicaciones_lote
                    .solicitud_id,

            comunicacionId:

                intento.comunicacion_id,

            intentoId:

                intento.id
        };

        // Comprobar el tipo de evento y aplicar la transición correspondiente
        switch (evento.tipo_evento) {

            case 'request':


                await this.registrarResultadoIntentoComunicacion(

                    reserva,

                    {

                        estado: 'aceptado',

                        referenciaProveedor:
                            evento.referencia_proveedor
                    }
                );

                break;

            case 'delivered':

                await this.registrarResultadoIntentoComunicacion(

                    reserva,

                    {

                        estado: 'entregado',

                        referenciaProveedor:
                            evento.referencia_proveedor,

                        entregadoEn:
                            evento.ocurrido_en
                    }
                );

                break;

            case 'hardbounce':

            case 'blocked':

            case 'invalid':

                await this.registrarResultadoIntentoComunicacion(

                    reserva,

                    {

                        estado: 'fallido',

                        referenciaProveedor:
                            evento.referencia_proveedor,

                        codigoError:
                            `BREVO_${evento.tipo_evento.toUpperCase()}`
                    }
                );

                break;

            default:

                throw new Error(
                    'El tipo de evento de comunicación no está contemplado.'
                );
        }

        // Comprobar que el resultado correspondiente al evento ha quedado registrado
        const intentoActualizado =
            await this.prisma.intentos_envio.findUnique({

                where: {
                    id: intento.id
                },

                select: {

                    estado: true,

                    referencia_proveedor: true,

                    aceptado_por_brevo_en: true,

                    entregado_en: true,

                    finalizado_en: true
                }
            });

        if (!intentoActualizado) {
            return;
        }

        const referenciaCoincidente =

            intentoActualizado.referencia_proveedor ===
            evento.referencia_proveedor;

        const entregaRegistrada =

            intentoActualizado.estado === 'entregado' &&

            intentoActualizado.entregado_en !== null;

        const falloRegistrado =

            intentoActualizado.estado === 'fallido' &&

            intentoActualizado.finalizado_en !== null;

        let resultadoRegistrado = false;

        switch (evento.tipo_evento) {

            case 'request':

                // Un evento de aceptación puede llegar después de la entrega o del fallo definitivo del mismo intento
                resultadoRegistrado =

                    referenciaCoincidente &&

                    (

                        intentoActualizado.aceptado_por_brevo_en !== null ||

                        entregaRegistrada ||

                        falloRegistrado
                    );

                break;

            case 'delivered':

                resultadoRegistrado =

                    referenciaCoincidente &&

                    entregaRegistrada;

                break;

            case 'hardbounce':

            case 'blocked':

            case 'invalid':

                resultadoRegistrado =

                    referenciaCoincidente &&

                    (

                        falloRegistrado ||

                        entregaRegistrada
                    );

                break;
        }

        if (!resultadoRegistrado) {

            throw new Error(
                'No se ha podido confirmar el procesamiento del evento de comunicación.'
            );
        }

        // Registrar la finalización del procesamiento sin sobrescribir una fecha establecida por otro proceso
        await this.prisma.eventos_brevo.updateMany({

            where: {

                id: eventoId,

                procesado_en: null
            },

            data: {

                procesado_en:
                    await this.obtenerHoraPostgre()
            }
        });
    }


    // -------------------------------------------------------------
    // 19. Recuperar eventos pendientes de comunicaciones de despedida
    // -------------------------------------------------------------
    // Recuperar los eventos que ya han sido registrados cuyo procesamiento ha quedado interrumpido.
    // No solicitar nuevos envíos ni consumir cuota de consultas de eventos de Brevo.
    private async recuperarEventosComunicacionesBrevoPendientes(): Promise<void> {
        const eventos =
            await this.prisma.eventos_brevo.findMany({

                where: {

                    tipo_comunicacion:
                        'comunicacion_despedida',

                    procesado_en: null
                },

                orderBy: [

                    {
                        recibido_en: 'asc'
                    },

                    {
                        id: 'asc'
                    }
                ],

                take: 100,

                select: {
                    id: true
                }
            });

        for (const evento of eventos) {
            try {

                await this.procesarEventoComunicacionBrevoRegistrado(
                    evento.id
                );

            } catch {

                this.logger.warn(
                    'No se ha podido recuperar un evento pendiente de comunicación.'
                );
            }
        }
    }

    // -------------------------------------------------------------
    // 20. Invalidar las autorizaciones vinculadas a una cuenta finalizada
    // -------------------------------------------------------------
    // Revocar las asignaciones propias del administrador e inhabilitar su actuación como lanzador de otras cuentas.
    // Conservar las asignaciones y sus intervenciones históricas.
    // Ejecutar estas operaciones dentro de la misma transacción que finaliza la cuenta.
    private async invalidarAutorizacionesPorCierre(

        tx: Prisma.TransactionClient,

        administradorId: string,

        ahora: Date

    ): Promise<void> {


        // Actualizar las asignaciones vigentes y registrar el cambio en su historial
        await tx.$executeRaw`

            WITH anteriores AS (

                SELECT

                    a.id,

                    a.estado,

                    CASE

                        WHEN a.administrador_id =
                            ${administradorId}::uuid

                        THEN 'revocada'

                        ELSE 'inhabilitada'

                    END AS estado_nuevo

                FROM public.asignaciones_lanzadores AS a

                JOIN public.lanzadores AS l
                    ON l.id = a.lanzador_id

                WHERE a.estado IN (
                    'pendiente',
                    'aceptada'
                )

                AND (

                    a.administrador_id =
                        ${administradorId}::uuid

                    OR l.usuario_id =
                        ${administradorId}::uuid
                )

                ORDER BY a.id

                FOR UPDATE OF a

            ), cambios AS (

                UPDATE public.asignaciones_lanzadores AS a

                SET

                    estado = anteriores.estado_nuevo,

                    fecha_revocacion = CASE

                        WHEN anteriores.estado_nuevo =
                            'revocada'

                        THEN ${ahora}

                        ELSE a.fecha_revocacion

                    END,

                    updated_at = ${ahora}

                FROM anteriores

                WHERE a.id = anteriores.id

                RETURNING

                    a.id,

                    anteriores.estado AS estado_anterior,

                    a.estado AS estado_nuevo
            )

            INSERT INTO public.historial_asignaciones (

                asignacion_id,

                actor_usuario_id,

                evento,

                estado_anterior,

                estado_nuevo,

                descripcion

            )

            SELECT

                id,

                NULL,

                CASE

                    WHEN estado_nuevo = 'inhabilitada'

                    THEN 'autorizacion_inhabilitada'

                    WHEN estado_anterior = 'pendiente'

                    THEN 'invitacion_retirada'

                    ELSE 'autorizacion_revocada'

                END,

                estado_anterior,

                estado_nuevo,

                'Finalización de la cuenta de administrador.'

            FROM cambios

        `;

        // Recuperar todas las asignaciones vinculadas a la cuenta, incluidas las que ya no estaban vigentes
        const asignaciones =
            await tx.$queryRaw<Array<{
                id: string;
            }>>`

                SELECT a.id

                FROM public.asignaciones_lanzadores AS a

                JOIN public.lanzadores AS l
                    ON l.id = a.lanzador_id

                WHERE

                    a.administrador_id =
                        ${administradorId}::uuid

                    OR l.usuario_id =
                        ${administradorId}::uuid

            `;

        const asignacionIds =
            asignaciones.map(
                asignacion => asignacion.id
            );

        if (asignacionIds.length > 0) {

            // Invalidar las invitaciones que todavía no se han utilizado
            await tx.invitaciones_lanzadores.updateMany({

                where: {

                    asignacion_id: {
                        in: asignacionIds
                    },

                    fecha_utilizacion: null,

                    fecha_invalidacion: null
                },

                data: {

                    fecha_invalidacion: ahora
                }
            });

            // Invalidar los códigos y las credenciales de verificación de las invitaciones afectadas
            await tx.verificaciones_invitaciones_lanzadores.updateMany({

                where: {

                    invitaciones_lanzadores: {

                        asignacion_id: {
                            in: asignacionIds
                        }
                    },

                    fecha_utilizacion: null,

                    fecha_invalidacion: null
                },

                data: {

                    fecha_invalidacion: ahora
                }
            });

            // Invalidar las credenciales de acceso vinculadas a las asignaciones afectadas
            await tx.credenciales_acceso_lanzadores.updateMany({

                where: {

                    asignacion_id: {
                        in: asignacionIds
                    },

                    utilizado_en: null,

                    invalidado_en: null
                },

                data: {

                    invalidado_en: ahora
                }
            });

            // Revocar las sesiones vinculadas a las asignaciones afectadas
            await tx.sesiones_lanzadores.updateMany({

                where: {

                    asignacion_id: {
                        in: asignacionIds
                    },

                    revocado_en: null
                },

                data: {

                    revocado_en: ahora
                }
            });
        }

        // Localizar la identidad del administrador finalizado si también actuaba como lanzador
        const lanzadores =
            await tx.lanzadores.findMany({

                where: {

                    usuario_id: administradorId
                },

                select: {

                    id: true
                }
            });

        const lanzadorIds =
            lanzadores.map(
                lanzador => lanzador.id
            );

        if (lanzadorIds.length > 0) {

            // Invalidar también las credenciales de verificación y selección que todavía no tienen una asignación concreta
            await tx.credenciales_acceso_lanzadores.updateMany({

                where: {

                    lanzador_id: {
                        in: lanzadorIds
                    },

                    utilizado_en: null,

                    invalidado_en: null
                },

                data: {

                    invalidado_en: ahora
                }
            });

            // Revocar cualquier sesión restante del administrador finalizado como lanzador
            await tx.sesiones_lanzadores.updateMany({

                where: {

                    lanzador_id: {
                        in: lanzadorIds
                    },

                    revocado_en: null
                },

                data: {

                    revocado_en: ahora
                }
            });
        }

        // Eliminar cualquier bloqueo de edición que pudiera permanecer asociado a la cuenta finalizada
        await tx.bloqueos_edicion_cuentas.deleteMany({

            where: {

                cuenta_id: administradorId
            }
        });
    }


    // -------------------------------------------------------------
    // 20.1. Comprobar los datos identificativos congelados
    // -------------------------------------------------------------
    // Comprobar que se han conservado los seis datos necesarios para el histórico mínimo:
    // Nombre y mail del administrador, nombre y mail del primer lanzador, nombre y mail del segundo lanzador.
    // No recuperar ni actualizar estos datos a partir de las cuentas o identidades actuales.
    private async comprobarDatosHistoricoCierre(
        tx: Prisma.TransactionClient,
        solicitudId: string,
        administradorId: string
    ): Promise<void> {

        const [resultado] =
            await tx.$queryRaw<Array<{
                valido: boolean;
            }>>`

                SELECT EXISTS (

                    SELECT 1

                    FROM public.solicitudes_activacion AS solicitud

                    WHERE solicitud.id =
                        ${solicitudId}::uuid

                    AND solicitud.administrador_id =
                        ${administradorId}::uuid

                    AND jsonb_typeof(
                        solicitud.datos_historico_cierre
                    ) = 'object'

                    AND NOT (
                        solicitud.datos_historico_cierre
                        ? 'candidatos'
                    )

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

                        WHERE

                            jsonb_typeof(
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

                ) AS valido

            `;

        if (resultado?.valido !== true) {

            throw new Error(
                'La solicitud no dispone de los datos históricos congelados necesarios.'
            );
        }
    }


    // -------------------------------------------------------------
    // 21. Comprobar y finalizar una solicitud de activación
    // -------------------------------------------------------------
    // Finalizar únicamente solicitudes cuyo procesamiento haya sido autorizado.
    // No cerrar mientras existan comunicaciones, intentos o eventos pendientes de resolución.
    // Registrar la finalización de la solicitud y de la cuenta dentro de una única transacción.
    private async revisarCierreSolicitud(

        solicitudId: string,

        administradorId: string

    ): Promise<void> {


        // Mantener deshabilitada la finalización mientras el procesamiento automático no esté autorizado
        if (!this.procesamientoDespedidasHabilitado()) {
            return;
        }

        await this.prisma.$transaction(async tx => {


            // Mantener el orden de bloqueo utilizado por el procesamiento de comunicaciones
            const cuentas =
                await bloquearFilasCuentas(
                    tx,
                    administradorId
                );


            const administrador =
                cuentas.find(
                    cuenta =>
                        cuenta.id === administradorId
                );


            if (

                !administrador ||

                administrador.rol !== 'administrador' ||

                administrador.estado !== 'activa'

            ) {
                return;
            }

            // Bloquear la solicitud antes de comprobar el resultado del lote
            await tx.$queryRaw`

                SELECT id

                FROM public.solicitudes_activacion

                WHERE id = ${solicitudId}::uuid

                    AND administrador_id =
                        ${administradorId}::uuid

                FOR UPDATE

            `;

            const solicitud =
                await tx.solicitudes_activacion.findFirst({

                    where: {

                        id: solicitudId,

                        administrador_id: administradorId
                    },

                    select: {

                        id: true,

                        estado: true,

                        asignacion_validador_id: true,

                        validada_en: true,

                        procesar_desde: true,

                        procesamiento_iniciado_en: true,

                        administrador_nombre_congelado: true,

                        cancelada_en: true,

                        finalizada_en: true,

                        envios_detenidos_en: true
                    }
                });


            // No finalizar solicitudes canceladas, detenidas, pendientes de validación o que todavía no han comenzado a procesarse
            if (

                !solicitud ||

                solicitud.envios_detenidos_en !== null ||

                ![
                    'en_procesamiento',
                    'con_incidencias'
                ].includes(solicitud.estado) ||

                solicitud.asignacion_validador_id === null ||

                solicitud.validada_en === null ||

                solicitud.procesar_desde === null ||

                solicitud.procesamiento_iniciado_en === null ||

                solicitud.cancelada_en !== null ||

                solicitud.finalizada_en !== null ||

                !solicitud.administrador_nombre_congelado?.trim()

            ) {
                return;
            }

            const ahora =
                await this.obtenerHoraPostgre(tx);


            // Comprobar nuevamente que se ha respetado el periodo mínimo de seguridad antes del procesamiento
            if (

                solicitud.procesar_desde.getTime() <

                solicitud.validada_en.getTime() +
                PERIODO_SEGURIDAD_MS ||

                solicitud.procesamiento_iniciado_en.getTime() <

                solicitud.procesar_desde.getTime() ||

                solicitud.procesamiento_iniciado_en.getTime() >

                ahora.getTime()

            ) {

                this.logger.error(
                    'No se puede finalizar una solicitud con fechas de procesamiento incoherentes.'
                );

                return;
            }

            // Comprobar los estados de las comunicaciones y la existencia de resultados pendientes o incoherentes
            const [resultado] =
                await tx.$queryRaw<Array<{

                    hayPendientes: boolean;

                    hayIncidencias: boolean;

                    hayFallosDefinitivos: boolean;

                    hayIntentosAbiertos: boolean;

                    hayEventosPendientes: boolean;

                    hayIncoherencias: boolean;

                }>>`

                    SELECT

                        EXISTS (

                            SELECT 1

                            FROM public.comunicaciones_lote AS c

                            WHERE c.solicitud_id =
                                ${solicitudId}::uuid

                            AND c.estado_envio NOT IN (
                                'entregado',
                                'fallido_definitivo'
                            )

                        ) AS "hayPendientes",


                        EXISTS (

                            SELECT 1

                            FROM public.comunicaciones_lote AS c

                            WHERE c.solicitud_id =
                                ${solicitudId}::uuid

                            AND c.estado_envio IN (
                                'reintento_programado',
                                'pendiente_confirmacion',
                                'fallido_definitivo'
                            )

                        ) AS "hayIncidencias",


                        EXISTS (

                            SELECT 1

                            FROM public.comunicaciones_lote AS c

                            WHERE c.solicitud_id =
                                ${solicitudId}::uuid

                            AND c.estado_envio =
                                'fallido_definitivo'

                        ) AS "hayFallosDefinitivos",


                        EXISTS (

                            SELECT 1

                            FROM public.intentos_envio AS i

                            JOIN public.comunicaciones_lote AS c
                                ON c.id = i.comunicacion_id

                            WHERE c.solicitud_id =
                                ${solicitudId}::uuid

                            AND (

                                i.finalizado_en IS NULL

                                OR i.estado NOT IN (
                                    'entregado',
                                    'fallido',
                                    'cancelado'
                                )
                            )

                        ) AS "hayIntentosAbiertos",


                        EXISTS (

                            SELECT 1

                            FROM public.eventos_brevo AS e

                            JOIN public.intentos_envio AS i
                                ON i.id = e.intento_comunicacion_id

                            JOIN public.comunicaciones_lote AS c
                                ON c.id = i.comunicacion_id

                            WHERE c.solicitud_id =
                                ${solicitudId}::uuid

                            AND e.procesado_en IS NULL

                        ) AS "hayEventosPendientes",


                        EXISTS (

                            SELECT 1

                            FROM public.comunicaciones_lote AS c

                            WHERE c.solicitud_id =
                                ${solicitudId}::uuid

                            AND (

                                (

                                    c.estado_envio IN (
                                        'entregado',
                                        'fallido_definitivo'
                                    )

                                    AND c.proximo_intento_en
                                        IS NOT NULL
                                )

                                OR

                                (

                                    c.estado_envio = 'entregado'

                                    AND (

                                        c.entregado_en IS NULL

                                        OR NOT EXISTS (

                                            SELECT 1

                                            FROM public.intentos_envio AS i

                                            WHERE i.comunicacion_id = c.id

                                            AND i.estado = 'entregado'

                                            AND i.entregado_en IS NOT NULL

                                            AND i.finalizado_en IS NOT NULL
                                        )
                                    )
                                )

                                OR

                                (

                                    c.estado_envio =
                                        'fallido_definitivo'

                                    AND (

                                        c.numero_intentos <
                                            ${this.maximoIntentosComunicaciones}

                                        OR EXISTS (

                                            SELECT 1

                                            FROM public.intentos_envio AS i

                                            WHERE i.comunicacion_id = c.id

                                            AND i.estado = 'entregado'
                                        )

                                        OR (

                                            SELECT COUNT(*)

                                            FROM public.intentos_envio AS i

                                            WHERE i.comunicacion_id = c.id

                                            AND i.estado = 'fallido'

                                            AND i.finalizado_en IS NOT NULL

                                            AND i.codigo_error
                                                IS DISTINCT FROM
                                                'BREVO_HTTP_429'

                                        ) < c.numero_intentos
                                    )
                                )
                            )

                        ) AS "hayIncoherencias"

                `;

            if (!resultado) {
                return;
            }

            // Mantener la cuenta restringida mientras existan resultados pendientes de resolución
            if (

                resultado.hayPendientes ||

                resultado.hayIntentosAbiertos ||

                resultado.hayEventosPendientes ||

                resultado.hayIncoherencias

            ) {

                // Registrar la existencia de incidencias sin cerrar la solicitud ni modificar el estado de la cuenta
                if (

                    solicitud.estado === 'en_procesamiento' &&

                    (

                        resultado.hayIncidencias ||

                        resultado.hayIncoherencias
                    )

                ) {

                    await tx.solicitudes_activacion.update({

                        where: {

                            id: solicitud.id
                        },

                        data: {

                            estado: 'con_incidencias'
                        }
                    });

                    await tx.auditoria_operaciones_cuentas.create({

                        data: {

                            cuenta_afectada_id:
                                administradorId,

                            actor_id: null,

                            rol_actor: 'sistema',

                            accion:
                                'registrar_incidencias_despedida',

                            resultado: 'realizada',

                            campos_modificados: [
                                'estado'
                            ],

                            fecha_evento: ahora
                        }
                    });
                }

                if (resultado.hayIncoherencias) {

                    this.logger.error(
                        'Se ha impedido el cierre de una solicitud por incoherencias en el resultado de sus comunicaciones.'
                    );
                }

                return;
            }

            // Determinar los estados finales en función del resultado completo del lote
            const estadoSolicitud =

                resultado.hayFallosDefinitivos

                    ? 'completada_con_incidencias'

                    : 'completada';


            const estadoCuenta =

                resultado.hayFallosDefinitivos

                    ? 'finalizada_con_incidencias'

                    : 'finalizada';

            // Verificar la existencia de los datos históricos originales sin modificar su contenido
            await this.comprobarDatosHistoricoCierre(
                tx,
                solicitud.id,
                administradorId
            );

            // Finalizar la solicitud utilizando la fecha real del cierre
            await tx.solicitudes_activacion.update({

                where: {

                    id: solicitud.id
                },

                data: {

                    estado: estadoSolicitud,

                    finalizada_en: ahora
                }
            });


            // Finalizar la cuenta sin eliminar todavía sus datos ni su identidad en Supabase Auth
            const cuentaActualizada =
                await tx.cuentas.update({

                    where: {

                        id: administradorId
                    },

                    data: {

                        estado: estadoCuenta,

                        fecha_cierre: ahora,

                        fecha_suspension: null,

                        motivo_suspension: null,

                        version: {
                            increment: 1
                        }
                    },

                    select: {

                        version: true
                    }
                });


            // Invalidar las autorizaciones y sesiones vinculadas a la cuenta finalizada
            await this.invalidarAutorizacionesPorCierre(

                tx,

                administradorId,

                ahora
            );


            // Registrar la finalización sin incluir nombres, correos ni contenido de las comunicaciones
            await tx.auditoria_operaciones_cuentas.create({

                data: {

                    cuenta_afectada_id:
                        administradorId,

                    actor_id: null,

                    rol_actor: 'sistema',

                    accion:
                        'finalizar_cuenta_despedida',

                    resultado: 'realizada',

                    motivo_codigo:

                        resultado.hayFallosDefinitivos

                            ? 'fallos_definitivos_envio'

                            : 'procesamiento_completado',

                    campos_modificados: [

                        'estado',

                        'fecha_cierre',

                        'finalizada_en',

                        'asignaciones_lanzadores',

                        'version'
                    ],

                    version_anterior:
                        administrador.version,

                    version_nueva:
                        cuentaActualizada.version,

                    fecha_evento: ahora
                }
            });

        }, {

            isolationLevel: 'ReadCommitted'
        });
    }


    // -------------------------------------------------------------
    // 22. Revisar las solicitudes pendientes de finalización
    // -------------------------------------------------------------
    // Revisar las solicitudes que han comenzado su procesamiento sin incluir las canceladas o finalizadas.
    // Utilizar una paginación estable para impedir que las solicitudes con incidencias permanentes bloqueen la revisión de las restantes.
    // Cada solicitud se comprueba y finaliza de manera independiente.
    private async revisarCierresPendientes(): Promise<void> {

        if (!this.procesamientoDespedidasHabilitado()) {
            return;
        }

        let ultimoId: string | null = null;

        while (this.procesamientoDespedidasHabilitado()) {

            const solicitudes: Array<{
                id: string;
                administrador_id: string;
            }> =
                await this.prisma.solicitudes_activacion.findMany({

                    where: {

                        estado: {

                            in: [

                                'en_procesamiento',

                                'con_incidencias'
                            ]
                        },

                        procesamiento_iniciado_en: {
                            not: null
                        },

                        cancelada_en: null,

                        finalizada_en: null,

                        envios_detenidos_en: null,

                        cuentas: {

                            rol: 'administrador',

                            estado: 'activa'
                        },

                        ...(ultimoId === null

                            ? {}

                            : {

                                id: {

                                    gt: ultimoId
                                }
                            })
                    },

                    orderBy: {

                        id: 'asc'
                    },

                    take: 25,

                    select: {

                        id: true,

                        administrador_id: true
                    }
                });

            if (solicitudes.length === 0) {
                break;
            }

            for (const solicitud of solicitudes) {

                if (!this.procesamientoDespedidasHabilitado()) {
                    return;
                }

                try {

                    await this.revisarCierreSolicitud(

                        solicitud.id,

                        solicitud.administrador_id
                    );

                } catch {

                    this.logger.error(
                        'No se ha podido completar la revisión del cierre de una solicitud de despedida.'
                    );
                }
            }

            ultimoId =
                solicitudes[solicitudes.length - 1].id;


            if (solicitudes.length < 25) {
                break;
            }
        }
    }

    // -------------------------------------------------------------
    // 23. Ejecutar el ciclo completo de procesamiento de despedidas
    // -------------------------------------------------------------
    // Recuperar primero los resultados registrados y los intentos interrumpidos.
    // Comprobar las confirmaciones pendientes antes de autorizar nuevos envíos.
    // Preparar los lotes cuyo periodo de seguridad haya finalizado.
    // Revisar el cierre de las solicitudes antes y después de ejecutar los envíos pendientes.
    // La ejecución periódica se solicitará desde Supabase Cron mediante una ruta protegida de NestJS.
    async procesarComunicacionesDespedida(): Promise<void> {

        if (

            !this.procesamientoDespedidasHabilitado() ||

            this.procesamientoEnCurso

        ) {
            return;
        }

        // Impedir que coincidan dos ciclos de procesamiento dentro de la misma instancia
        this.procesamientoEnCurso = true;


        try {

            // Recuperar los eventos de Brevo previamente registrados
            await this.recuperarEventosComunicacionesBrevoPendientes();

            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Recuperar los intentos cuya ejecución haya quedado interrumpida
            await this.recuperarIntentosComunicacionesInterrumpidos();

            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Consultar los resultados pendientes de confirmación
            await this.resolverComunicacionesPendientesConfirmacion();

            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Autorizar los lotes cuyo periodo de seguridad haya finalizado
            await this.prepararLotesPendientes();


            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Finalizar las solicitudes que ya estén resueltas, incluidos los lotes vacíos
            await this.revisarCierresPendientes();

            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Ejecutar las comunicaciones pendientes de envío o reintento
            await this.ejecutarComunicacionesPendientes();

            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Recuperar los eventos registrados durante los nuevos envíos
            await this.recuperarEventosComunicacionesBrevoPendientes();

            if (!this.procesamientoDespedidasHabilitado()) {
                return;
            }

            // Revisar nuevamente las solicitudes que puedan finalizar
            await this.revisarCierresPendientes();

        } catch {

            // No registrar datos personales ni contenido de las comunicaciones en los logs
            this.logger.error(
                'No se ha podido completar el ciclo de procesamiento de comunicaciones de despedida.'
            );

        } finally {

            // Permitir una nueva ejecución aunque el ciclo anterior haya terminado con una incidencia
            this.procesamientoEnCurso = false;
        }
    }


    // -------------------------------------------------------------
    // 24. Detener el inicio de nuevas operaciones durante el cierre
    // -------------------------------------------------------------
    onModuleDestroy(): void {

        this.servicioDetenido = true;
    }


}





