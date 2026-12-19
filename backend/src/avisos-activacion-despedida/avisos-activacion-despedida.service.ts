import { Injectable, Logger, OnModuleInit, OnModuleDestroy, BadRequestException, ForbiddenException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { CorreoService, ErrorEnvioAvisoActivacion, type TipoAvisoActivacion } from '../correo/correo.service';
import { CuotasBrevoService } from '../correo/cuotas-brevo.service';
import { obtenerUrlBackofficeAutomatica } from '../configuracion/urls-backoffice';
import { bloquearFilasCuentas } from '../cuentas/bloqueo-cuentas';
import { createHash } from 'node:crypto';
import { NotificacionesAdministradorService } from '../correo/notificaciones-administrador.service';

import {
    BREVO_ESPERA_MINIMA_CONFIRMACION_MS, BREVO_ESPERA_ULTIMA_CONFIRMACION_MS, BREVO_TIEMPO_RECUPERACION_INTENTO_MS, BREVO_TIMEOUT_ENVIO_SEGUNDOS,
    BREVO_BLOQUEO_HTTP_429_MS, BREVO_MARGEN_AUTORIZACION_ENVIO_MS, BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS
} from '../configuracion/tiempos-brevo';

import { obtenerConfiguracionModoFuncionamiento, type ConfiguracionModoFuncionamiento } from '../configuracion/modo-funcionamiento';

import { ComunicacionesDespedidaService } from '../comunicaciones-despedida/comunicaciones-despedida.service';

// --------------------------------------------------
// Datos necesarios para ejecutar un intento reservado
// --------------------------------------------------
// Los intentos automáticos y manuales utilizarán la misma estructura para solicitar el envío de un aviso.
// La reserva se realiza previamente en PostgreSQL y no implica que el envío haya sido autorizado definitivamente.
type ReservaEnvioAvisoActivacion = {
    avisoId: string;
    intentoId: string;
    periodoFinCuota: Date | null;
};


// Resultado operativo del procesamiento de un intento reservado
type ResultadoProcesamientoIntentoAviso =
    | 'procesado'
    | 'no_ejecutado'
    | 'aplazado'
    | 'detener_lote';


// Datos operativos necesarios para identificar y procesar un evento transaccional de Brevo
type EventoTransaccionalBrevo = {

    tipoEvento: string;

    referenciaProveedor: string;

    correoDestinatario: string;

    etiquetas: string[];

    ocurridoEn: Date;
};


@Injectable()
export class AvisosActivacionDespedidaService
    implements OnModuleInit, OnModuleDestroy {

    private readonly logger = new Logger(
        AvisosActivacionDespedidaService.name
    );

    // --------------------------------------------------
    // Control de la ejecución automática del servicio
    // --------------------------------------------------

    // Impedir ejecuciones simultáneas del procesamiento automático dentro de una misma instancia del backend
    private procesamientoEnCurso = false;


    // Impedir el inicio de nuevas operaciones cuando se está cerrando el servicio
    private servicioDetenido = false;


    // Conservar el bloqueo local de envíos cuando no se haya podido registrar el bloqueo temporal en Postgre
    private bloqueoLocalEnviosHasta = 0;


    // Tiempo máximo permitido entre la reserva de un intento y su autorización definitiva
    private readonly antiguedadMaximaReservaMs =
        BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS;


    // Margen de seguridad entre la autorización del envío y la recuperación de un intento interrumpido
    private readonly margenAutorizacionEnvioMs =
        BREVO_MARGEN_AUTORIZACION_ENVIO_MS;

    // Configuración operativa correspondiente al modo de funcionamiento activo de Mi despedida
    private readonly configuracionModo:
        ConfiguracionModoFuncionamiento;

    constructor(
        private readonly prisma: PrismaService,
        private readonly correoService: CorreoService,
        private readonly config: ConfigService,

        // Servicio de control persistente del consumo de Brevo
        private readonly cuotasBrevoService: CuotasBrevoService,

        private readonly comunicacionesDespedidaService: ComunicacionesDespedidaService,

        private readonly notificacionesAdministradorService: NotificacionesAdministradorService

    ) {
        // Obtener y validar el modo de funcionamiento.
        // Si no está configurado, utilizará el MVP por defecto.
        this.configuracionModo =
            obtenerConfiguracionModoFuncionamiento(
                this.config
            );


        // Registrar únicamente el modo de funcionamiento activo, sin mostrar credenciales ni datos personales
        this.logger.log(
            'Modo de funcionamiento de los avisos de activación: ' +
            this.configuracionModo.modo
        );
    }

    // --------------------------------------------------
    // Obtener la fecha y hora de referencia de PostgreSQL
    // --------------------------------------------------
    // Utilizar la hora de Postgre como referencia común para las operaciones que dependen de plazos.
    // Se puede reutilizar una transacción existente cuando sea necesario realizar la comprobación bajo bloqueo.
    private async obtenerHoraPostgre(
        tx?: Prisma.TransactionClient
    ): Promise<Date> {

        const cliente = tx ?? this.prisma;

        const resultado = await cliente.$queryRaw<{
            ahora: Date;
        }[]>`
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




    // --------------------------------------------------
    // 1. Programación de los intentos automáticos
    // --------------------------------------------------

    // Estados de los avisos que permiten preparar un nuevo intento automático de envío
    private readonly estadosAvisosPendientes = [
        'pendiente',
        'reintento_programado'
    ];

    // Estados de las solicitudes durante los cuales pueden existir avisos de seguridad pendientes
    private readonly estadosSolicitudesConAvisos = [
        'pendiente_validacion',
        'periodo_seguridad'
    ];

    // Unidad de tiempo utilizada para calcular el calendario de los intentos automáticos
    private readonly minutoMs = 60 * 1000;


    // Tiempo mínimo de espera de confirmación de un intento.
    // Evita que después de una interrupción del backend, varios intentos atrasados se ejecuten inmediatamente.
    // Se obtiene de la configuración centralizada de Brevo.
    private readonly esperaMinimaConfirmacionMs =
        BREVO_ESPERA_MINIMA_CONFIRMACION_MS;


    // Tiempo de espera de confirmación después del último intento automático o de un intento manual cuando
    // ya no quedan intentos automáticos disponibles
    private readonly esperaUltimaConfirmacionMs =
        BREVO_ESPERA_ULTIMA_CONFIRMACION_MS;


    // Tiempo mínimo antes de considerar que un intento de envío en proceso podría haber sido interrumpido.
    // Se calcula automáticamente en tiempos-brevo.ts a partir del timeout de envío y del margen adicional de recuperación.
    // Si cambia el timeout de envío a Brevo, este tiempo se ajustará automáticamente.
    private readonly tiempoRecuperacionIntentoMs =
        BREVO_TIEMPO_RECUPERACION_INTENTO_MS;


    // Código interno que identifica un aviso cuyo plazo de confirmación se ha agotado sin constancia de entrega
    private readonly codigoPlazoConfirmacionAgotado =
        'PLAZO_CONFIRMACION_AGOTADO';

    // Calendario completo de los ocho intentos automáticos.
    // Los tiempos se calculan desde el primer intento automático de envío.
    // En el modo MVP solo se utilizan los intervalos permitidos por los límites de intentos automáticos y totales configurados.
    // Durante la primera hora se realizan cuatro intentos: uno cada 15 minutos.
    // Después se realizan cuatro intentos adicionales: uno cada dos horas,
    // comenzando dos horas después de finalizar la primera hora.
    // Irían de esta forma: 
    // Intento 1 - Inmediato | Intento 2 - 15 minutos después de activación 
    // Intento 3 - 30 minutos después del primero | Intento 4 - 45 minutos después del primero | 
    // Intento 5 - 3 horas después del primer aviso | Intento 6 - 5 horas después del primero
    // Intento 7 - 7 horas después del primero | Intento 8 y último  - 9 horas después del primer aviso

    private readonly intervalosIntentosAutomaticosMinutos = [
        0,
        15,
        30,
        45,
        180,
        300,
        420,
        540
    ];


    // Número máximo de intentos automáticos por aviso.
    // El modo MVP permite dos intentos automáticos.
    // El modo completo permite los ocho intentos definidos en el calendario funcional.
    // El límite nunca puede superar el número de intervalos implementados.
    // El límite conjunto de intentos automáticos y manuales se comprobará adicionalmente antes de reservar cada intento.

    private get maximoIntentosAutomaticos(): number {

        return Math.min(
            this.configuracionModo
                .maximoIntentosAutomaticosAvisos,

            this.intervalosIntentosAutomaticosMinutos.length
        );
    }

    // Comprobar si todavía quedan intentos de envío disponibles
    // teniendo en cuenta el límite conjunto de intentos
    // automáticos y manuales.
    //
    // En el modo MVP se permiten dos intentos totales.
    // En el modo completo no se aplica este límite conjunto.

    private quedanIntentosTotalesDisponibles(
        numeroIntentosAutomaticos: number,
        numeroIntentosManuales: number
    ): boolean {

        // No admitir contadores incorrectos.
        // Ante una inconsistencia, impedir nuevos envíos.
        if (
            !Number.isInteger(numeroIntentosAutomaticos) ||
            !Number.isInteger(numeroIntentosManuales) ||
            numeroIntentosAutomaticos < 0 ||
            numeroIntentosManuales < 0
        ) {
            return false;
        }


        const maximoIntentosTotales =
            this.configuracionModo.maximoIntentosTotalesAvisos;


        // El modo completo no aplica el límite conjunto del MVP.
        if (maximoIntentosTotales === null) {
            return true;
        }


        // Comprobar la suma de los intentos automáticos y manuales.
        return (
            numeroIntentosAutomaticos +
            numeroIntentosManuales
        ) < maximoIntentosTotales;
    }


    // Comprobar si aun se puede realizar un intento automático.
    // Deben cumplirse simultáneamente dos condiciones:
    // 1. No haber agotado los intentos automáticos disponibles.
    // 2. No haber agotado el límite conjunto de intentos automáticos y manuales del modo de funcionamiento.
    private quedanIntentosAutomaticosDisponibles(
        numeroIntentosAutomaticos: number,
        numeroIntentosManuales: number
    ): boolean {

        return (
            this.quedanIntentosTotalesDisponibles(
                numeroIntentosAutomaticos,
                numeroIntentosManuales
            ) &&

            numeroIntentosAutomaticos <
            this.maximoIntentosAutomaticos
        );
    }

    // Calcular la fecha del siguiente intento automático.
    // Devuelve null cuando se ha alcanzado el máximo de intentos automáticos o el límite conjunto de intentos automáticos y manuales del modo de funcionamiento.
    // MVP: dos intentos totales.
    // COMPLETO: ocho intentos automáticos.
    // Los intervalos no se acumulan sobre el último intento, se calculan desde el primero.

    private calcularProximoIntentoAutomatico(
        primerIntentoEn: Date,
        numeroIntentosAutomaticosRealizados: number,
        numeroIntentosManualesRealizados: number
    ): Date | null {

        // Comprobar los límites antes de calcular la fecha del próximo intento automático
        if (
            !this.quedanIntentosAutomaticosDisponibles(
                numeroIntentosAutomaticosRealizados,
                numeroIntentosManualesRealizados
            )
        ) {
            return null;
        }


        const minutos =
            this.intervalosIntentosAutomaticosMinutos[
            numeroIntentosAutomaticosRealizados
            ];


        return new Date(
            primerIntentoEn.getTime() +
            minutos * this.minutoMs
        );
    }

    // Calcular hasta cuándo se tiene que esperar la confirmación de entrega de un intento antes de permitir otro envío.
    // El plazo se calcula a partir del calendario de intentos automáticos, la fecha real del último intento y los límites del modo de funcionamiento.
    private calcularLimiteEsperaConfirmacion(
        primerIntentoEn: Date | null,
        numeroIntentosAutomaticos: number,
        numeroIntentosManuales: number,
        ultimoIntentoEn: Date
    ): Date {

        // Si se han agotado los intentos automáticos o el límite conjunto de intentos del MVP, conceder un último margen de confirmación.
        if (
            !this.quedanIntentosAutomaticosDisponibles(
                numeroIntentosAutomaticos,
                numeroIntentosManuales
            )
        ) {

            return new Date(
                ultimoIntentoEn.getTime() +
                this.esperaUltimaConfirmacionMs
            );
        }


        // Si todavía quedan intentos disponibles, recuperar la fecha prevista del siguiente intento automático
        const proximoIntento =
            this.calcularProximoIntentoAutomatico(
                primerIntentoEn ?? ultimoIntentoEn,
                numeroIntentosAutomaticos,
                numeroIntentosManuales
            );


        // Garantizar un margen mínimo de espera después del último intento ejecutado
        const limiteMinimo =
            ultimoIntentoEn.getTime() +
            this.esperaMinimaConfirmacionMs;


        // Utilizar la fecha más tardía para evitar que los intentos atrasados se ejecuten consecutivamente
        return new Date(
            Math.max(
                proximoIntento?.getTime() ?? limiteMinimo,
                limiteMinimo
            )
        );
    }


    // --------------------------------------------------
    // 2. Recuperar avisos pendientes de envío automático
    // --------------------------------------------------
    // Esta consulta únicamente identifica posibles avisos pendientes de envío o reintento.
    // No reserva los avisos ni registra intentos.
    // Antes de enviar cada aviso será necesario comprobar nuevamente sus condiciones dentro de una transacción.
    private async obtenerAvisosPendientes() {

        const ahora = await this.obtenerHoraPostgre();

        // Obtener el límite conjunto de intentos correspondiente al modo de funcionamiento
        const maximoIntentosTotales =
            this.configuracionModo.maximoIntentosTotalesAvisos;


        return this.prisma.avisos_activacion_administrador.findMany({
            where: {

                estado_envio: {
                    in: this.estadosAvisosPendientes
                },

                numero_intentos_automaticos: {
                    lt: this.maximoIntentosAutomaticos
                },


                // En el MVP, recuperar exclusivamente avisos que todavía dispongan de intentos totales.
                // Generar las combinaciones permitidas de intentos automáticos y manuales según el límite configurado.
                // En el modo COMPLETO no aplicar este filtro.
                ...(maximoIntentosTotales === null
                    ? {}
                    : {
                        OR: Array.from(
                            {
                                length: maximoIntentosTotales
                            },
                            (_, numeroIntentosAutomaticos) => ({

                                numero_intentos_automaticos:
                                    numeroIntentosAutomaticos,

                                numero_intentos_manuales: {
                                    lt:
                                        maximoIntentosTotales -
                                        numeroIntentosAutomaticos
                                }
                            })
                        )
                    }),


                proximo_intento_en: {
                    lte: ahora
                },

                cancelado_en: null,

                entregado_en: null,

                solicitudes_activacion: {

                    estado: {
                        in: this.estadosSolicitudesConAvisos
                    },

                    cuentas: {
                        rol: 'administrador',
                        estado: 'activa'
                    }
                }
            },

            // Procesar primero los avisos cuya fecha de envío pendiente sea más antigua
            orderBy: [
                {
                    proximo_intento_en: 'asc'
                },
                {
                    creado_en: 'asc'
                },
                {
                    id: 'asc'
                }
            ],

            // Limitar el número de avisos recuperados en cada consulta
            take: 50,

            // Recuperar exclusivamente los identificadores.
            // Los datos del administrador se comprobarán al preparar cada intento de envío.
            select: {
                id: true,
                solicitud_id: true
            }
        });
    }

    // --------------------------------------------------
    // 3. Reservar un intento automático o manual de envío
    // --------------------------------------------------
    // Registrar el intento en PostgreSQL antes de solicitar el envío a Brevo.
    // La reserva debe realizarse dentro de una transacción para impedir que dos procesos preparen simultáneamente un intento de envío del mismo aviso.
    private async reservarIntentoEnvio(
        avisoId: string,
        tipoIntento: 'automatico' | 'manual' = 'automatico',
        actorId: string | null = null
    ) {

        // Los intentos manuales requieren un id y los automáticos no pueden tener un actor id asociado
        if (
            (tipoIntento === 'manual' && !actorId) ||
            (tipoIntento === 'automatico' && actorId !== null)
        ) {
            throw new ForbiddenException(
                'El actor del intento de envío no es válido.'
            );
        }

        return this.prisma.$transaction(async tx => {

            // Obtener la cuenta administradora y la solicitud a las que pertenece el aviso
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return null;
            }

            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Bloquear las cuentas implicadas siguiendo un orden estable para reducir el riesgo de interbloqueos
            const cuentasIds = Array.from(
                new Set(
                    actorId === null
                        ? [administradorId]
                        : [administradorId, actorId]
                )
            ).sort();

            const cuentasBloqueadas = [];

            for (const cuentaId of cuentasIds) {

                const filasBloqueadas =
                    await bloquearFilasCuentas(
                        tx,
                        cuentaId
                    );

                cuentasBloqueadas.push(...filasBloqueadas);
            }


            // Comprobar nuevamente los permisos del superadministrador dentro de la transacción.
            // El rol y el estado del actor podrían haber cambiado desde la comprobación inicial de la sesión.
            if (tipoIntento === 'manual') {

                const actorBloqueado =
                    cuentasBloqueadas.find(
                        cuenta => cuenta.id === actorId
                    );

                if (
                    !actorBloqueado ||
                    actorBloqueado.rol !== 'superadministrador' ||
                    actorBloqueado.estado !== 'activa'
                ) {
                    throw new ForbiddenException(
                        'No tienes permisos para realizar un reintento manual.'
                    );
                }
            }


            // Recuperar la cuenta administradora después de obtener los bloqueos
            const administradorBloqueado =
                cuentasBloqueadas.find(
                    cuenta => cuenta.id === administradorId
                );


            // Comprobar que la cuenta administradora continúa habilitada para recibir avisos de seguridad
            if (
                !administradorBloqueado ||
                administradorBloqueado.rol !== 'administrador' ||
                administradorBloqueado.estado !== 'activa'
            ) {
                return null;
            }












            // Bloquear la solicitud de activación
            await tx.$queryRaw`
            SELECT id
            FROM public.solicitudes_activacion
            WHERE id = ${avisoInicial.solicitud_id}::uuid
            FOR UPDATE
        `;


            // Bloquear el aviso para impedir que otro proceso reserve simultáneamente un intento de envío
            await tx.$queryRaw`
            SELECT id
            FROM public.avisos_activacion_administrador
            WHERE id = ${avisoId}::uuid
            FOR UPDATE
        `;


            // Recuperar nuevamente el aviso después de obtener los bloqueos y comprobar su estado actualizado
            const aviso =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        id: true,
                        solicitud_id: true,
                        tipo_aviso: true,
                        secuencia: true,
                        estado_envio: true,
                        numero_intentos_automaticos: true,
                        numero_intentos_manuales: true,
                        primer_intento_en: true,
                        proximo_intento_en: true,
                        entregado_en: true,
                        cancelado_en: true,

                        solicitudes_activacion: {
                            select: {
                                administrador_id: true,
                                estado: true,
                                cuentas: {
                                    select: {
                                        nombre: true,
                                        correo: true,
                                        rol: true,
                                        estado: true
                                    }
                                }
                            }
                        }
                    }
                });

            const ahora = await this.obtenerHoraPostgre(tx);



            // Comprobar las condiciones comunes de los intentos automáticos y manuales
            if (
                !aviso ||
                aviso.solicitud_id !== avisoInicial.solicitud_id ||
                aviso.solicitudes_activacion.administrador_id !== administradorId ||
                aviso.cancelado_en !== null ||
                aviso.entregado_en !== null ||
                aviso.estado_envio === 'cancelado' ||
                aviso.estado_envio === 'entregado' ||
                aviso.estado_envio === 'en_proceso'
            ) {
                return null;
            }


            // Aplicar las condiciones específicas correspondientes al tipo de intento
            if (tipoIntento === 'automatico') {

                if (
                    !this.estadosAvisosPendientes.includes(aviso.estado_envio) ||
                    !this.quedanIntentosAutomaticosDisponibles(
                        aviso.numero_intentos_automaticos,
                        aviso.numero_intentos_manuales
                    ) ||
                    aviso.proximo_intento_en === null ||
                    aviso.proximo_intento_en.getTime() > ahora.getTime()
                ) {
                    return null;
                }

            } else {

                // Permitir reintentos manuales únicamente sobre avisos que ya presentan un fallo o una confirmación pendiente
                if (
                    ![
                        'reintento_programado',
                        'pendiente_confirmacion',
                        'fallido_definitivo',
                        'aceptado_brevo'
                    ].includes(aviso.estado_envio)
                ) {
                    throw new ConflictException(
                        'El estado actual del aviso no permite solicitar un reintento manual.'
                    );
                }


                // Aplicar el límite conjunto de intentos automáticos y manuales correspondiente al modo de funcionamiento
                if (
                    !this.quedanIntentosTotalesDisponibles(
                        aviso.numero_intentos_automaticos,
                        aviso.numero_intentos_manuales
                    )
                ) {
                    throw new ConflictException(
                        'Se ha alcanzado el número máximo de intentos de envío permitidos.'
                    );
                }


                // Impedir un nuevo envío mientras exista otro intento en proceso
                const intentoEnProceso =
                    await tx.intentos_envio_avisos_activacion.findFirst({
                        where: {
                            aviso_id: avisoId,
                            estado: 'en_proceso',
                            finalizado_en: null
                        },
                        select: {
                            id: true
                        }
                    });

                if (intentoEnProceso) {

                    throw new ConflictException(
                        'Ya existe un intento de envío en proceso para este aviso.'
                    );
                }


                // Evitar reintentos manuales consecutivos y permitir que Brevo comunique el resultado del intento anterior
                const intentoReciente =
                    await tx.intentos_envio_avisos_activacion.findFirst({
                        where: {
                            aviso_id: avisoId,
                            iniciado_en: {
                                gt: new Date(
                                    ahora.getTime() - this.esperaMinimaConfirmacionMs
                                )
                            }
                        },
                        select: {
                            id: true
                        }
                    });

                if (intentoReciente) {

                    throw new ConflictException(
                        'El último intento es muy reciente. Aún debe transcurrir el plazo mínimo de espera.'
                    );
                }
            }


            // Comprobar nuevamente el estado de la solicitud y de la cuenta administradora
            const solicitud = aviso.solicitudes_activacion;
            const administrador = solicitud.cuentas;

            if (
                !this.estadosSolicitudesConAvisos.includes(
                    solicitud.estado
                ) ||
                administrador.rol !== 'administrador' ||
                administrador.estado !== 'activa'
            ) {
                return null;
            }


            // Comprobar el tipo de aviso y su correspondencia con el estado actual de la activación
            const tipoAviso = aviso.tipo_aviso;

            if (
                tipoAviso !== 'solicitud_activacion' &&
                tipoAviso !== 'confirmacion_activacion' &&
                tipoAviso !== 'reactivacion_periodo_seguridad'
            ) {
                return null;
            }

            // No enviar un aviso indicando que la solicitud está pendiente cuando ya ha sido confirmada
            if (
                tipoAviso === 'solicitud_activacion' &&
                solicitud.estado !== 'pendiente_validacion'
            ) {

                await tx.avisos_activacion_administrador.update({
                    where: {
                        id: aviso.id
                    },
                    data: {
                        estado_envio: 'cancelado',
                        cancelado_en: ahora,
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });

                return null;
            }


            // Los avisos de confirmación y reactivación solo corresponden al periodo de seguridad
            if (
                tipoAviso !== 'solicitud_activacion' &&
                solicitud.estado !== 'periodo_seguridad'
            ) {
                return null;
            }


            // Comprobar que no existe un aviso de seguridad posterior que sustituya al aviso actual
            if (tipoAviso !== 'solicitud_activacion') {

                const avisoPosterior =
                    await tx.avisos_activacion_administrador.findFirst({
                        where: {
                            solicitud_id: aviso.solicitud_id,
                            tipo_aviso:
                                'reactivacion_periodo_seguridad',

                            ...(tipoAviso ===
                                'reactivacion_periodo_seguridad'
                                ? {
                                    secuencia: {
                                        gt: aviso.secuencia
                                    }
                                }
                                : {})
                        },
                        select: {
                            id: true
                        }
                    });

                if (avisoPosterior) {

                    await tx.avisos_activacion_administrador.update({
                        where: {
                            id: aviso.id
                        },
                        data: {
                            estado_envio: 'cancelado',
                            cancelado_en: ahora,
                            proximo_intento_en: null,
                            actualizado_en: ahora
                        }
                    });

                    return null;
                }
            }


            // Reservar una unidad de la cuota global de Brevo antes de crear el intento de envío.
            // La reserva se realiza dentro de la misma transacción que registra el intento y actualiza los contadores.
            // Si no existe cuota disponible, conservar el aviso pendiente sin consumir ninguno de sus intentos.
            const reservaCuota =
                await this.cuotasBrevoService
                    .reservarAvisoSeguridad(tx);


            if (!reservaCuota.autorizada) {

                return {
                    cuotaAgotada: true as const,
                    periodoFin: reservaCuota.periodoFin
                };
            }

            // Calcular el número correlativo del intento en base al último registro existente en Postgre
            // Los intentos automáticos y manuales comparten una numeración histórica.
            // Los intentos cancelados antes de contactar con Brevo conservan su numeración histórica, pero no consumen ninguno de los intentos efectivos disponibles según los límites del modo de funcionamiento activo.
            // Dada la importancia del hecho de enviar los mensajes de despedida, hay que intentar al máximo que se pueda frenar el proceso en caso de ser necesario 

            const ultimoIntento =
                await tx.intentos_envio_avisos_activacion.findFirst({
                    where: {
                        aviso_id: aviso.id
                    },
                    orderBy: {
                        numero_intento: 'desc'
                    },
                    select: {
                        numero_intento: true
                    }
                });

            const numeroIntento =
                (ultimoIntento?.numero_intento ?? 0) + 1;


            // Registrar el intento antes de contactar con Brevo
            const intento =
                await tx.intentos_envio_avisos_activacion.create({
                    data: {
                        aviso_id: aviso.id,
                        numero_intento: numeroIntento,
                        tipo_intento: tipoIntento,
                        actor_id: actorId,
                        correo_destinatario: administrador.correo,
                        estado: 'en_proceso',
                        iniciado_en: ahora
                    },
                    select: {
                        id: true,
                        numero_intento: true
                    }
                });


            // Actualizar el aviso para indicar que ya existe un intento de envío en proceso
            await tx.avisos_activacion_administrador.update({
                where: {
                    id: aviso.id
                },
                data: {
                    estado_envio: 'en_proceso',

                    // Incrementar exclusivamente el contador correspondiente al tipo de intento
                    numero_intentos_automaticos: {
                        increment: tipoIntento === 'automatico' ? 1 : 0
                    },

                    numero_intentos_manuales: {
                        increment: tipoIntento === 'manual' ? 1 : 0
                    },

                    // Mantener como referencia temporal el primer intento automático de envío
                    primer_intento_en:
                        tipoIntento === 'automatico'
                            ? aviso.primer_intento_en ?? ahora
                            : aviso.primer_intento_en,





                    proximo_intento_en: null,

                    actualizado_en: ahora
                }
            });

            // Registrar la autorización del reintento manual en la misma transacción que reserva el intento y la cuota
            if (tipoIntento === 'manual' && actorId !== null) {

                await tx.auditoria_operaciones_cuentas.create({
                    data: {
                        cuenta_afectada_id: administradorId,
                        actor_id: actorId,
                        rol_actor: 'superadministrador',
                        accion: 'reservar_reintento_manual_aviso',
                        resultado: 'realizada',
                        campos_modificados: [
                            'estado_envio',
                            'numero_intentos_manuales'
                        ],
                        fecha_evento: ahora
                    }
                });
            }


            // Devolver solo los datos necesarios para preparar el envío fuera de la transacción
            return {

                // Se ha autorizado la reserva de cuota.
                cuotaAgotada: false as const,

                // Fecha de finalización del periodo al que pertenece la cuota reservada
                periodoFinCuota: reservaCuota.periodoFin,

                avisoId: aviso.id,
                solicitudId: aviso.solicitud_id,
                administradorId,
                intentoId: intento.id,
                numeroIntento: intento.numero_intento,
                tipoAviso,
                correo: administrador.correo,
                nombre: administrador.nombre
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 4. Comprobar la vigencia del aviso antes del envío
    // --------------------------------------------------

    // Comprobar que el aviso sigue correspondiendo al estado actual de la solicitud de activación.
    // Este método también se podrá reutilizar posteriormente durante la gestión de los intentos manuales.
    private async comprobarVigenciaAviso(
        tx: Prisma.TransactionClient,
        avisoId: string
    ): Promise<boolean> {

        const aviso =
            await tx.avisos_activacion_administrador.findUnique({
                where: {
                    id: avisoId
                },
                select: {
                    id: true,
                    solicitud_id: true,
                    tipo_aviso: true,
                    secuencia: true,
                    estado_envio: true,
                    entregado_en: true,
                    cancelado_en: true,

                    solicitudes_activacion: {
                        select: {
                            estado: true,
                            cuentas: {
                                select: {
                                    rol: true,
                                    estado: true
                                }
                            }
                        }
                    }
                }
            });


        // Comprobar que el aviso existe y no ha sido cancelado ni entregado anteriormente
        if (
            !aviso ||
            aviso.cancelado_en !== null ||
            aviso.entregado_en !== null ||
            aviso.estado_envio === 'cancelado' ||
            aviso.estado_envio === 'entregado'
        ) {
            return false;
        }


        const solicitud = aviso.solicitudes_activacion;
        const administrador = solicitud.cuentas;


        // No autorizar nuevos envíos si la cuenta administradora no está activa
        if (
            administrador.rol !== 'administrador' ||
            administrador.estado !== 'activa'
        ) {
            return false;
        }


        // Los avisos de solicitud solo son válidos mientras esté pendiente la segunda validación
        if (aviso.tipo_aviso === 'solicitud_activacion') {

            return solicitud.estado === 'pendiente_validacion';

        }


        // Comprobar los tipos restantes de aviso
        if (
            aviso.tipo_aviso !== 'confirmacion_activacion' &&
            aviso.tipo_aviso !== 'reactivacion_periodo_seguridad'
        ) {
            return false;
        }


        // Los avisos de confirmación y reactivación únicamente son válidos durante el periodo de seguridad
        if (solicitud.estado !== 'periodo_seguridad') {
            return false;
        }


        // Comprobar si existe un aviso de reactivación posterior que haya sustituido al aviso actual
        const avisoPosterior =
            await tx.avisos_activacion_administrador.findFirst({
                where: {
                    solicitud_id: aviso.solicitud_id,

                    tipo_aviso:
                        'reactivacion_periodo_seguridad',

                    ...(aviso.tipo_aviso ===
                        'reactivacion_periodo_seguridad'
                        ? {
                            secuencia: {
                                gt: aviso.secuencia
                            }
                        }
                        : {})
                },
                select: {
                    id: true
                }
            });


        // El aviso únicamente será vigente si no existe otro aviso de seguridad que lo haya sustituido
        return avisoPosterior === null;
    }


    // --------------------------------------------------
    // 5. Comprobar el intento reservado antes del envío
    // --------------------------------------------------

    // Comprobar que el intento reservado sigue autorizado y recuperar los datos actualizados del administrador.
    // Esta comprobación no realiza ningún envío mediante Brevo, es solo consulta comprobación.
    private async comprobarIntentoReservado(
        avisoId: string,
        intentoId: string
    ) {

        return this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora relacionadas con el aviso
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return null;
            }


            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el mismo orden de bloqueo utilizado durante la reserva del intento:
            // cuenta, solicitud, aviso e intento
            const cuentasBloqueadas =
                await bloquearFilasCuentas(
                    tx,
                    administradorId
                );

            const administradorBloqueado =
                cuentasBloqueadas.find(
                    cuenta => cuenta.id === administradorId
                );


            if (
                !administradorBloqueado ||
                administradorBloqueado.rol !== 'administrador' ||
                administradorBloqueado.estado !== 'activa'
            ) {
                return null;
            }


            // Bloquear la solicitud de activación
            await tx.$queryRaw`
            SELECT id
            FROM public.solicitudes_activacion
            WHERE id = ${avisoInicial.solicitud_id}::uuid
            FOR UPDATE
        `;


            // Bloquear el aviso de seguridad
            await tx.$queryRaw`
            SELECT id
            FROM public.avisos_activacion_administrador
            WHERE id = ${avisoId}::uuid
            FOR UPDATE
        `;


            // Bloquear el intento concreto de envío
            await tx.$queryRaw`
            SELECT id
            FROM public.intentos_envio_avisos_activacion
            WHERE id = ${intentoId}::uuid
            AND aviso_id = ${avisoId}::uuid
            FOR UPDATE
        `;


            // Comprobar nuevamente la vigencia del aviso
            const avisoVigente =
                await this.comprobarVigenciaAviso(
                    tx,
                    avisoId
                );

            if (!avisoVigente) {
                return null;
            }


            // Recuperar los datos actualizados del intento, del aviso y de la cuenta administradora
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        numero_intento: true,
                        estado: true,
                        iniciado_en: true,
                        correo_destinatario: true,
                        referencia_proveedor: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,

                        avisos_activacion_administrador: {
                            select: {
                                solicitud_id: true,
                                tipo_aviso: true,
                                estado_envio: true,
                                numero_intentos_automaticos: true,
                                numero_intentos_manuales: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true,

                                        cuentas: {
                                            select: {
                                                nombre: true,
                                                correo: true
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                });


            // Comprobar que el intento existe, pertenece a ese aviso y no se ha registrado su respuesta
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.estado !== 'en_proceso' ||
                intento.referencia_proveedor !== null ||
                intento.aceptado_por_brevo_en !== null ||
                intento.entregado_en !== null ||
                intento.finalizado_en !== null
            ) {
                return null;
            }

            // Comprobar la antigüedad de la reserva utilizando la hora de Postgre.
            // No autorizar el envío si no queda margen suficiente antes de que el intento pueda recuperarse como interrumpido.

            const ahora = await this.obtenerHoraPostgre(tx);

            const antiguedadReservaMs =
                ahora.getTime() - intento.iniciado_en.getTime();

            if (
                antiguedadReservaMs < 0 ||
                antiguedadReservaMs >= this.antiguedadMaximaReservaMs
            ) {
                return null;
            }

            const aviso =
                intento.avisos_activacion_administrador;

            const solicitud =
                aviso.solicitudes_activacion;

            const administrador =
                solicitud.cuentas;

            // Comprobar que los contadores del aviso no superan los límites del modo de funcionamiento activo.
            // El intento que se está comprobando ya se encuentra reservado y contabilizado.
            // Por este motivo, alcanzar exactamente el máximo permitido no impide ejecutar el intento reservado.

            const maximoIntentosTotales =
                this.configuracionModo.maximoIntentosTotalesAvisos;


            if (
                aviso.numero_intentos_automaticos >
                this.maximoIntentosAutomaticos ||

                (
                    maximoIntentosTotales !== null &&

                    (
                        aviso.numero_intentos_automaticos +
                        aviso.numero_intentos_manuales
                    ) > maximoIntentosTotales
                )
            ) {
                return null;
            }


            // Comprobar que el aviso sigue estando en proceso y pertenece a la solicitud y cuenta bloqueada
            if (
                aviso.estado_envio !== 'en_proceso' ||
                aviso.solicitud_id !== avisoInicial.solicitud_id ||
                solicitud.administrador_id !== administradorId
            ) {
                return null;
            }


            // Comprobar que el intento corresponde al último intento reservado para este aviso.
            // La numeración histórica es independiente de los contadores de intentos efectivos de envío.
            const ultimoIntento =
                await tx.intentos_envio_avisos_activacion.findFirst({
                    where: {
                        aviso_id: avisoId
                    },
                    orderBy: {
                        numero_intento: 'desc'
                    },
                    select: {
                        id: true
                    }
                });

            if (
                !ultimoIntento ||
                ultimoIntento.id !== intento.id
            ) {
                return null;
            }


            // Comprobar que el correo del admin no ha cambiado desde la reserva del intento
            if (
                intento.correo_destinatario !== administrador.correo
            ) {
                return null;
            }


            // Comprobar el tipo de aviso para garantizar su compatibilidad con el servicio de correo
            const tipoAviso = aviso.tipo_aviso;

            if (
                tipoAviso !== 'solicitud_activacion' &&
                tipoAviso !== 'confirmacion_activacion' &&
                tipoAviso !== 'reactivacion_periodo_seguridad'
            ) {
                return null;
            }


            // Devolver los datos necesarios para solicitar posteriormente el envío mediante Brevo
            return {
                avisoId,
                intentoId: intento.id,
                solicitudId: aviso.solicitud_id,
                administradorId,
                numeroIntento: intento.numero_intento,
                tipoAviso: tipoAviso as TipoAvisoActivacion,
                correo: administrador.correo,
                nombre: administrador.nombre,
                iniciadoEn: intento.iniciado_en
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // Comprobar si existen intentos sin resolver
    // --------------------------------------------------
    // Un aviso no debe declararse definitivamente fallido mientras exista algún intento cuya entrega todavía no se haya podido confirmar o descartar.
    // Esta comprobación contempla todos los intentos históricos asociados al aviso.
    // Debe ejecutarse dentro de la transacción que mantiene bloqueado el aviso correspondiente.
    private async existenIntentosSinResolver(
        tx: Prisma.TransactionClient,
        avisoId: string
    ): Promise<boolean> {

        const intentoPendiente =
            await tx.intentos_envio_avisos_activacion.findFirst({
                where: {

                    aviso_id: avisoId,

                    estado: {
                        in: [
                            'en_proceso',
                            'aceptado_brevo',
                            'pendiente_confirmacion',
                            'incierto'
                        ]
                    },

                    entregado_en: null,

                    finalizado_en: null
                },

                select: {
                    id: true
                }
            });


        return intentoPendiente !== null;
    }

    // --------------------------------------------------
    // 6. Resolver un intento reservado sin envío efectivo
    // --------------------------------------------------
    // Este método solo debe utilizarse cuando existe certeza de que no se ha producido un envío efectivo.
    // Puede deberse a que no se ha contactado con Brevo o a que el proveedor ha rechazado expresamente la petición por restricciones temporales de frecuencia.
    // No utilizar este método cuando exista incertidumbre sobre la aceptación de la petición por Brevo.
    // Se conserva el historial de intentos y la cuota reservada, pero se recupera el intento efectivo.
    private async resolverIntentoNoEjecutado(
        avisoId: string,
        intentoId: string,

        motivo:
            | 'ENVIO_NO_EJECUTADO'
            | 'BREVO_HTTP_429' =
            'ENVIO_NO_EJECUTADO',

        aplazarHasta: Date | null = null

    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora relacionadas con el aviso
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return;
            }

            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el orden habitual de bloqueo: cuenta, solicitud, aviso e intento
            await bloquearFilasCuentas(
                tx,
                administradorId
            );

            await tx.$queryRaw`
            SELECT id
            FROM public.solicitudes_activacion
            WHERE id = ${avisoInicial.solicitud_id}::uuid
            FOR UPDATE
        `;

            await tx.$queryRaw`
            SELECT id
            FROM public.avisos_activacion_administrador
            WHERE id = ${avisoId}::uuid
            FOR UPDATE
        `;

            await tx.$queryRaw`
            SELECT id
            FROM public.intentos_envio_avisos_activacion
            WHERE id = ${intentoId}::uuid
            AND aviso_id = ${avisoId}::uuid
            FOR UPDATE
        `;


            // Recuperar los datos actualizados del intento
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        numero_intento: true,
                        tipo_intento: true,
                        estado: true,
                        referencia_proveedor: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,

                        avisos_activacion_administrador: {
                            select: {
                                id: true,
                                solicitud_id: true,
                                estado_envio: true,
                                tipo_aviso: true,
                                secuencia: true,
                                numero_intentos_automaticos: true,
                                numero_intentos_manuales: true,
                                primer_intento_en: true,
                                entregado_en: true,
                                cancelado_en: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true,
                                        estado: true,
                                        cuentas: {
                                            select: {
                                                rol: true,
                                                estado: true
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                });


            // No modificar intentos que ya estén resueltos o que tengan constancia de aceptación por Brevo
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.estado !== 'en_proceso' ||
                intento.referencia_proveedor !== null ||
                intento.aceptado_por_brevo_en !== null ||
                intento.entregado_en !== null ||
                intento.finalizado_en !== null
            ) {
                return;
            }


            const aviso =
                intento.avisos_activacion_administrador;

            const solicitud =
                aviso.solicitudes_activacion;

            const administrador =
                solicitud.cuentas;

            const ahora = new Date();


            // Comprobar que los registros recuperados se corresponden con la cuenta y solicitud bloqueadas
            if (
                aviso.solicitud_id !== avisoInicial.solicitud_id ||
                solicitud.administrador_id !== administradorId
            ) {
                return;
            }


            // Comprobar que se está resolviendo el último intento registrado para este aviso
            const ultimoIntento =
                await tx.intentos_envio_avisos_activacion.findFirst({
                    where: {
                        aviso_id: avisoId
                    },
                    orderBy: {
                        numero_intento: 'desc'
                    },
                    select: {
                        id: true
                    }
                });

            if (
                !ultimoIntento ||
                ultimoIntento.id !== intento.id
            ) {
                return;
            }


            // Comprobar si el aviso ha sido sustituido por un aviso de reactivación posterior
            const avisoPosterior =
                aviso.tipo_aviso !== 'solicitud_activacion'
                    ? await tx.avisos_activacion_administrador.findFirst({
                        where: {
                            solicitud_id: aviso.solicitud_id,
                            tipo_aviso:
                                'reactivacion_periodo_seguridad',

                            ...(aviso.tipo_aviso ===
                                'reactivacion_periodo_seguridad'
                                ? {
                                    secuencia: {
                                        gt: aviso.secuencia
                                    }
                                }
                                : {})
                        },
                        select: {
                            id: true
                        }
                    })
                    : null;


            // Comprobar si el tipo de aviso corresponde al estado actual de la solicitud
            const correspondeEstadoSolicitud =
                (
                    aviso.tipo_aviso === 'solicitud_activacion' &&
                    solicitud.estado === 'pendiente_validacion'
                )
                ||
                (
                    (
                        aviso.tipo_aviso ===
                        'confirmacion_activacion' ||
                        aviso.tipo_aviso ===
                        'reactivacion_periodo_seguridad'
                    ) &&
                    solicitud.estado === 'periodo_seguridad'
                );


            // Determinar si el aviso ya ha sido entregado
            const avisoEntregado =
                aviso.estado_envio === 'entregado' ||
                aviso.entregado_en !== null;


            // Determinar si el aviso debe cancelarse definitivamente
            const cancelarAviso =
                aviso.cancelado_en !== null ||
                aviso.estado_envio === 'cancelado' ||
                administrador.rol !== 'administrador' ||
                ![
                    'activa',
                    'suspendida',
                    'pendiente_verificacion'
                ].includes(administrador.estado) ||
                !correspondeEstadoSolicitud ||
                avisoPosterior !== null;


            // Registrar el resultado del intento reservado.
            // Si no se ha contactado con Brevo, registrar el intento como cancelado.
            // Si Brevo ha rechazado temporalmente la petición, conservar el rechazo en el historial de intentos.
            // Ninguno de estos casos consume un intento efectivo de envío.
            await tx.intentos_envio_avisos_activacion.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado:
                        motivo === 'BREVO_HTTP_429'
                            ? 'fallido'
                            : 'cancelado',

                    finalizado_en: ahora,

                    codigo_error: motivo
                }
            });


            // Devolver el intento reservado al contador disponible.
            // Existe constancia de que no se ha realizado un envío efectivo.
            // La numeración histórica y la cuota reservada se conservan para mantener la trazabilidad y respetar los límites de consumo de Brevo.           
            const intentosAutomaticos =
                Math.max(
                    0,
                    aviso.numero_intentos_automaticos -
                    (intento.tipo_intento === 'automatico' ? 1 : 0)
                );

            const intentosManuales =
                Math.max(
                    0,
                    aviso.numero_intentos_manuales -
                    (intento.tipo_intento === 'manual' ? 1 : 0)
                );


            // Si el aviso ya ha sido entregado, conservar su estado.
            // No programar ningún intento adicional.
            if (avisoEntregado) {

                await tx.avisos_activacion_administrador.update({
                    where: {
                        id: avisoId
                    },
                    data: {
                        numero_intentos_automaticos: intentosAutomaticos,
                        numero_intentos_manuales: intentosManuales,
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });

                return;
            }


            // Si el aviso ya no es válido, cancelar definitivamente sus futuros envíos
            if (cancelarAviso) {

                await tx.avisos_activacion_administrador.update({
                    where: {
                        id: avisoId
                    },
                    data: {
                        estado_envio: 'cancelado',
                        numero_intentos_automaticos: intentosAutomaticos,
                        numero_intentos_manuales: intentosManuales,
                        cancelado_en: aviso.cancelado_en ?? ahora,
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });

                return;
            }


            // Si no se ha realizado ningún intento automático efectivo, reiniciar la referencia temporal
            const primerIntentoEn =
                intentosAutomaticos === 0
                    ? null
                    : aviso.primer_intento_en;


            // Recuperar la fecha prevista del siguiente intento.
            // Utilizar los contadores actualizados después de descontar el intento reservado que no se ha llegado a ejecutar.
            const fechaPrevistaIntento =
                this.calcularProximoIntentoAutomatico(
                    primerIntentoEn ?? ahora,
                    intentosAutomaticos,
                    intentosManuales
                );


            // Si existe una restricción temporal de Brevo, respetar tanto el calendario funcional como la fecha de finalización del bloqueo.
            // No programar el siguiente intento antes de que se cumplan ambas condiciones.
            const proximoIntentoEn =
                fechaPrevistaIntento === null
                    ? null
                    : new Date(
                        Math.max(
                            fechaPrevistaIntento.getTime(),

                            ahora.getTime(),

                            aplazarHasta?.getTime() ?? 0
                        )
                    );


            // Si no quedan intentos automáticos disponibles, comprobar si todavía existe algún intento anterior pendiente de confirmación de entrega
            const hayIntentosSinResolver =
                proximoIntentoEn === null &&
                await this.existenIntentosSinResolver(
                    tx,
                    avisoId
                );


            // Si el aviso sigue vigente, devolverlo al estado correspondiente para que pueda recuperarse después
            await tx.avisos_activacion_administrador.update({
                where: {
                    id: avisoId
                },
                data: {
                    estado_envio:
                        proximoIntentoEn === null

                            ? hayIntentosSinResolver
                                ? 'pendiente_confirmacion'
                                : 'fallido_definitivo'

                            : intentosAutomaticos === 0
                                ? 'pendiente'
                                : 'reintento_programado',
                    numero_intentos_automaticos: intentosAutomaticos,
                    numero_intentos_manuales: intentosManuales,

                    primer_intento_en: primerIntentoEn,
                    proximo_intento_en: proximoIntentoEn,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 7. Registrar la aceptación de un envío por Brevo
    // --------------------------------------------------

    // Brevo ha aceptado la petición de envío y ha devuelto el identificador del mensaje
    // No significa que el administrador haya recibido el aviso. 
    private async registrarAceptacionBrevo(
        avisoId: string,
        intentoId: string,
        referenciaProveedor: string
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return;
            }

            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el orden habitual de bloqueo: cuenta, solicitud, aviso e intento
            await bloquearFilasCuentas(
                tx,
                administradorId
            );

            await tx.$queryRaw`
            SELECT id
            FROM public.solicitudes_activacion
            WHERE id = ${avisoInicial.solicitud_id}::uuid
            FOR UPDATE
        `;

            await tx.$queryRaw`
            SELECT id
            FROM public.avisos_activacion_administrador
            WHERE id = ${avisoId}::uuid
            FOR UPDATE
        `;

            await tx.$queryRaw`
            SELECT id
            FROM public.intentos_envio_avisos_activacion
            WHERE id = ${intentoId}::uuid
            AND aviso_id = ${avisoId}::uuid
            FOR UPDATE
        `;


            // Recuperar el intento y el estado actualizado del aviso
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        estado: true,
                        referencia_proveedor: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,
                        codigo_error: true,

                        avisos_activacion_administrador: {
                            select: {
                                solicitud_id: true,
                                estado_envio: true,
                                cancelado_en: true,
                                entregado_en: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true
                                    }
                                }
                            }
                        }
                    }
                });


            // Comprobar que el intento se corresponde con ese aviso
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.avisos_activacion_administrador.solicitud_id !==
                avisoInicial.solicitud_id ||
                intento.avisos_activacion_administrador
                    .solicitudes_activacion.administrador_id !==
                administradorId
            ) {
                return;
            }


            // Evitar sobrescribir una referencia diferente que ya estuviera registrada
            if (
                intento.referencia_proveedor !== null &&
                intento.referencia_proveedor !== referenciaProveedor
            ) {

                this.logger.error(
                    'Conflicto en la referencia de Brevo de un ' +
                    'intento de envío de aviso de activación.'
                );

                throw new Error(
                    'La referencia del proveedor no coincide ' +
                    'con la referencia registrada.'
                );
            }


            const ahora = new Date();


            // Registrar la aceptación de Brevo sin sobrescribir estados posteriores que ya hayan sido registrados
            await tx.intentos_envio_avisos_activacion.update({
                where: {
                    id: intento.id
                },
                data: {

                    referencia_proveedor: referenciaProveedor,

                    aceptado_por_brevo_en:
                        intento.aceptado_por_brevo_en ?? ahora,

                    // Registrar la aceptación posterior de Brevo sin sobrescribir los estados definitivos del intento
                    estado:
                        [
                            'en_proceso',
                            'incierto',
                            'pendiente_confirmacion'
                        ].includes(intento.estado)
                            ? 'aceptado_brevo'
                            : intento.estado,

                    // Eliminar el código de incertidumbre cuando Brevo confirma la aceptación, salvo que ya se hubiese agotado el plazo final de confirmación
                    codigo_error:
                        intento.codigo_error ===
                            this.codigoPlazoConfirmacionAgotado
                            ? intento.codigo_error
                            : [
                                'en_proceso',
                                'incierto',
                                'pendiente_confirmacion'
                            ].includes(intento.estado)
                                ? null
                                : undefined
                }
            });


            const aviso =
                intento.avisos_activacion_administrador;


            // Si el aviso ya ha sido cancelado o entregado, conservar su estado actual.
            // La aceptación de Brevo se registra en el historial del intento, pero no reactiva un aviso cancelado.
            if (
                aviso.cancelado_en !== null ||
                aviso.entregado_en !== null ||
                aviso.estado_envio === 'cancelado' ||
                aviso.estado_envio === 'entregado'
            ) {
                return;
            }


            // Comprobar que se está gestionando el último intento registrado para este aviso
            const ultimoIntento =
                await tx.intentos_envio_avisos_activacion.findFirst({
                    where: {
                        aviso_id: avisoId
                    },
                    orderBy: {
                        numero_intento: 'desc'
                    },
                    select: {
                        id: true
                    }
                });

            if (
                !ultimoIntento ||
                ultimoIntento.id !== intento.id
            ) {
                return;
            }


            // Actualizar el aviso si todavía está pendiente de resolver la petición a Brevo o de recibir una confirmación.
            // Permitir registrar una aceptación posterior a un resultado incierto.
            if (
                ![
                    'en_proceso',
                    'pendiente_confirmacion',
                    'aceptado_brevo'
                ].includes(aviso.estado_envio) ||
                intento.finalizado_en !== null ||
                intento.entregado_en !== null ||
                intento.codigo_error ===
                this.codigoPlazoConfirmacionAgotado ||
                ![
                    'en_proceso',
                    'incierto',
                    'pendiente_confirmacion',
                    'aceptado_brevo'
                ].includes(intento.estado)
            ) {
                return;
            }


            await tx.avisos_activacion_administrador.update({
                where: {
                    id: avisoId
                },
                data: {
                    estado_envio: 'aceptado_brevo',
                    proximo_intento_en: null,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


    // --------------------------------------------------
    // 8. Registrar un resultado incierto de envío
    // --------------------------------------------------
    // Este método se utiliza cuando se ha solicitado un envío a Brevo, pero no se ha podido confirmar el resultado.
    // No se puede asegurar que Brevo no haya aceptado el envío.
    // El intento se contabiliza porque se ha realizado una petición al proveedor.
    // Se conserva la posibilidad de recibir posteriormente una confirmación de entrega mediante los eventos de Brevo por si acaso.
    private async registrarResultadoInciertoBrevo(
        avisoId: string,
        intentoId: string,
        recuperarInterrumpido = false
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return;
            }

            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el orden habitual de bloqueo: cuenta, solicitud, aviso e intento
            await bloquearFilasCuentas(
                tx,
                administradorId
            );

            await tx.$queryRaw`
            SELECT id
            FROM public.solicitudes_activacion
            WHERE id = ${avisoInicial.solicitud_id}::uuid
            FOR UPDATE
        `;

            await tx.$queryRaw`
            SELECT id
            FROM public.avisos_activacion_administrador
            WHERE id = ${avisoId}::uuid
            FOR UPDATE
        `;

            await tx.$queryRaw`
            SELECT id
            FROM public.intentos_envio_avisos_activacion
            WHERE id = ${intentoId}::uuid
            AND aviso_id = ${avisoId}::uuid
            FOR UPDATE
        `;


            // Recuperar los datos actualizados del intento
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        estado: true,
                        iniciado_en: true,
                        referencia_proveedor: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,

                        avisos_activacion_administrador: {
                            select: {
                                solicitud_id: true,
                                estado_envio: true,
                                numero_intentos_automaticos: true,
                                primer_intento_en: true,
                                entregado_en: true,
                                cancelado_en: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true
                                    }
                                }
                            }
                        }
                    }
                });


            // Comprobar que el intento existe y se corresponde con el aviso, solicitud y administrador bloqueados
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.avisos_activacion_administrador.solicitud_id !==
                avisoInicial.solicitud_id ||
                intento.avisos_activacion_administrador
                    .solicitudes_activacion.administrador_id !==
                administradorId
            ) {
                return;
            }


            // No sobrescribir un resultado que ya haya sido confirmado anteriormente
            if (
                intento.estado !== 'en_proceso' ||
                intento.referencia_proveedor !== null ||
                intento.aceptado_por_brevo_en !== null ||
                intento.entregado_en !== null ||
                intento.finalizado_en !== null
            ) {
                return;
            }


            const ahora = await this.obtenerHoraPostgre(tx);


            // Cuando el método se ejecuta desde el proceso de recuperación, comprobar nuevamente la antigüedad del intento después de obtener los bloqueos.
            // No recuperar un intento cuyo plazo de ejecución todavía no haya finalizado.
            if (
                recuperarInterrumpido &&
                ahora.getTime() - intento.iniciado_en.getTime() <
                this.tiempoRecuperacionIntentoMs
            ) {
                return;
            }


            // Registrar el resultado incierto del intento.
            // No reducir los contadores de intentos.
            // No establecer una fecha de finalización definitiva, porque todavía podría recibirse un evento de Brevo.
            await tx.intentos_envio_avisos_activacion.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'incierto',
                    codigo_error: 'RESULTADO_BREVO_INCIERTO'
                }
            });


            const aviso =
                intento.avisos_activacion_administrador;


            // Si el aviso ya ha sido cancelado o entregado, conservar su estado y no programar nuevos envíos
            if (
                aviso.cancelado_en !== null ||
                aviso.entregado_en !== null ||
                aviso.estado_envio === 'cancelado' ||
                aviso.estado_envio === 'entregado'
            ) {
                return;
            }


            // Comprobar quese está gestionando el último intento registrado para este aviso
            const ultimoIntento =
                await tx.intentos_envio_avisos_activacion.findFirst({
                    where: {
                        aviso_id: avisoId
                    },
                    orderBy: {
                        numero_intento: 'desc'
                    },
                    select: {
                        id: true
                    }
                });

            if (
                !ultimoIntento ||
                ultimoIntento.id !== intento.id ||
                aviso.estado_envio !== 'en_proceso'
            ) {
                return;
            }


            // Mantener el aviso pendiente de confirmación
            await tx.avisos_activacion_administrador.update({
                where: {
                    id: avisoId
                },
                data: {
                    estado_envio: 'pendiente_confirmacion',
                    proximo_intento_en: null,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 9. Registrar un fallo confirmado de envío
    // --------------------------------------------------
    // Este método se utiliza cuando existe constancia de que el intento de envío ha fallado.
    // No se debe utilizar cuando el resultado de Brevo sea incierto.
    // Los intentos fallidos se contabilizan como intentos efectivos.
    private async registrarFalloConfirmadoBrevo(
        avisoId: string,
        intentoId: string,
        codigoError: string
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return;
            }

            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el orden habitual de bloqueo: cuenta, solicitud, aviso e intento
            await bloquearFilasCuentas(
                tx,
                administradorId
            );

            await tx.$queryRaw`
                SELECT id
                FROM public.solicitudes_activacion
                WHERE id = ${avisoInicial.solicitud_id}::uuid
                FOR UPDATE
            `;

            await tx.$queryRaw`
                SELECT id
                FROM public.avisos_activacion_administrador
                WHERE id = ${avisoId}::uuid
                FOR UPDATE
            `;

            await tx.$queryRaw`
                SELECT id
                FROM public.intentos_envio_avisos_activacion
                WHERE id = ${intentoId}::uuid
                AND aviso_id = ${avisoId}::uuid
                FOR UPDATE
            `;


            // Recuperar los datos actualizados del intento, del aviso, de la solicitud y de la cuenta
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        estado: true,
                        tipo_intento: true,
                        entregado_en: true,
                        finalizado_en: true,

                        avisos_activacion_administrador: {
                            select: {
                                solicitud_id: true,
                                tipo_aviso: true,
                                secuencia: true,
                                estado_envio: true,
                                numero_intentos_automaticos: true,
                                numero_intentos_manuales: true,
                                primer_intento_en: true,
                                entregado_en: true,
                                cancelado_en: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true,
                                        estado: true,

                                        cuentas: {
                                            select: {
                                                rol: true,
                                                estado: true
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                });


            // Comprobar que el intento existe y corresponde al aviso, solicitud y administrador bloqueados
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.avisos_activacion_administrador.solicitud_id !==
                avisoInicial.solicitud_id ||
                intento.avisos_activacion_administrador
                    .solicitudes_activacion.administrador_id !==
                administradorId
            ) {
                return;
            }


            // No sobrescribir intentos entregados, cancelados o cuyo fallo ya haya sido registrado
            if (
                intento.entregado_en !== null ||
                intento.finalizado_en !== null ||
                ![
                    'en_proceso',
                    'aceptado_brevo',
                    'pendiente_confirmacion',
                    'incierto'
                ].includes(intento.estado)
            ) {
                return;
            }


            const ahora = new Date();

            const aviso =
                intento.avisos_activacion_administrador;

            const solicitud =
                aviso.solicitudes_activacion;

            const administrador =
                solicitud.cuentas;


            // Guardar solo un código de error interno.
            // No almacenar respuestas completas del proveedor, direcciones de correo ni otros datos personales por seguridad y privacidad de datos.
            const codigoErrorSeguro =
                /^[A-Z][A-Z0-9_]{0,99}$/.test(codigoError)
                    ? codigoError
                    : 'FALLO_CONFIRMADO_BREVO';


            // Registrar el fallo del intento.
            // Los contadores no se modifican porque la petición de envío ya se ha realizado.
            await tx.intentos_envio_avisos_activacion.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'fallido',
                    finalizado_en: ahora,
                    codigo_error: codigoErrorSeguro
                }
            });


            // Si el aviso ya ha sido cancelado o entregado, conservar su estado y no programar nuevos envíos
            if (
                aviso.cancelado_en !== null ||
                aviso.entregado_en !== null ||
                aviso.estado_envio === 'cancelado' ||
                aviso.estado_envio === 'entregado'
            ) {
                return;
            }


            // Comprobar que el fallo corresponde al último intento registrado para este aviso
            // Comprobar si el fallo corresponde al último intento.

            // Los fallos de intentos anteriores también pueden permitir resolver definitivamente el estado del aviso,
            // pero nunca deben alterar un envío actualmente en proceso ni modificar un reintento que ya esté programado.
            const ultimoIntento =
                await tx.intentos_envio_avisos_activacion.findFirst({
                    where: {
                        aviso_id: avisoId
                    },
                    orderBy: {
                        numero_intento: 'desc'
                    },
                    select: {
                        id: true
                    }
                });


            if (!ultimoIntento) {
                return;
            }


            // Si se está registrando el fallo de un intento anterior, comprobar si corresponde resolver definitivamente el aviso
            if (ultimoIntento.id !== intento.id) {

                // No alterar avisos que tengan otro envío en proceso o un reintento previamente programado
                if (
                    aviso.estado_envio !== 'pendiente_confirmacion' &&
                    aviso.estado_envio !== 'aceptado_brevo'
                ) {
                    return;
                }


                // No declarar un fallo definitivo si todavía quedan intentos automáticos disponibles
                if (
                    this.quedanIntentosAutomaticosDisponibles(
                        aviso.numero_intentos_automaticos,
                        aviso.numero_intentos_manuales
                    )
                ) {
                    return;
                }


                // Comprobar todos los intentos históricos
                const hayIntentosSinResolver =
                    await this.existenIntentosSinResolver(
                        tx,
                        avisoId
                    );


                if (hayIntentosSinResolver) {
                    return;
                }


                // Si todos los intentos ya están resueltos y no quedan intentos automáticos, continuar con las comprobaciones de vigencia y resolución del aviso
            }

            // Comprobar que el aviso todavía está pendiente de resolver el resultado de un envío
            if (
                ![
                    'en_proceso',
                    'aceptado_brevo',
                    'pendiente_confirmacion'
                ].includes(aviso.estado_envio)
            ) {
                return;
            }


            // Comprobar si existe un aviso de reactivación posterior que haya sustituido al aviso actual
            const avisoPosterior =
                aviso.tipo_aviso !== 'solicitud_activacion'
                    ? await tx.avisos_activacion_administrador.findFirst({
                        where: {
                            solicitud_id: aviso.solicitud_id,

                            tipo_aviso:
                                'reactivacion_periodo_seguridad',

                            ...(aviso.tipo_aviso ===
                                'reactivacion_periodo_seguridad'
                                ? {
                                    secuencia: {
                                        gt: aviso.secuencia
                                    }
                                }
                                : {})
                        },
                        select: {
                            id: true
                        }
                    })
                    : null;


            // Comprobar que el tipo de aviso se corresponde von el estado actual de la solicitud
            const correspondeEstadoSolicitud =
                (
                    aviso.tipo_aviso === 'solicitud_activacion' &&
                    solicitud.estado === 'pendiente_validacion'
                )
                ||
                (
                    (
                        aviso.tipo_aviso ===
                        'confirmacion_activacion' ||
                        aviso.tipo_aviso ===
                        'reactivacion_periodo_seguridad'
                    ) &&
                    solicitud.estado === 'periodo_seguridad'
                );


            // Las cuentas suspendidas o pendientes de verificación no pueden recibir nuevos avisos automáticamente.
            // No se cancela un aviso por encontrarse en uno de esos estados.
            const cancelarAviso =
                administrador.rol !== 'administrador' ||
                ![
                    'activa',
                    'suspendida',
                    'pendiente_verificacion'
                ].includes(administrador.estado) ||
                !correspondeEstadoSolicitud ||
                avisoPosterior !== null;


            // Cancelar definitivamente los futuros envíos cuando el aviso ya no corresponda a la activación
            if (cancelarAviso) {

                await tx.avisos_activacion_administrador.update({
                    where: {
                        id: avisoId
                    },
                    data: {
                        estado_envio: 'cancelado',
                        cancelado_en: ahora,
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });

                return;
            }


            // Calcular el siguiente intento automático.
            // En el modo MVP se aplica el límite conjunto de intentos automáticos y manuales.
            // En el modo COMPLETO los intentos manuales no consumen ninguno de los ocho intentos automáticos.
            const proximoIntentoEn =
                this.calcularProximoIntentoAutomatico(
                    aviso.primer_intento_en ?? ahora,
                    aviso.numero_intentos_automaticos,
                    aviso.numero_intentos_manuales
                );



            // Si no quedan intentos automáticos disponibles, comprobar todos los intentos históricos antes de declarar un fallo definitivo
            if (proximoIntentoEn === null) {

                const hayIntentosSinResolver =
                    await this.existenIntentosSinResolver(
                        tx,
                        avisoId
                    );


                await tx.avisos_activacion_administrador.update({
                    where: {
                        id: avisoId
                    },
                    data: {

                        estado_envio:
                            hayIntentosSinResolver
                                ? 'pendiente_confirmacion'
                                : 'fallido_definitivo',

                        proximo_intento_en: null,

                        actualizado_en: ahora
                    }
                });


                return;
            }


            // Si todavía quedan intentos automáticos, programar el siguiente envío.
            // Si su fecha prevista ya ha pasado, quedará disponible para la siguiente ejecución del servicio.
            await tx.avisos_activacion_administrador.update({
                where: {
                    id: avisoId
                },
                data: {
                    estado_envio: 'reintento_programado',
                    proximo_intento_en: proximoIntentoEn,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 10. Resolver la espera de confirmación de un aviso
    // --------------------------------------------------

    // Si ha transcurrido el plazo de espera sin confirmación de entrega, permitir el siguiente intento automático.
    // La ausencia de confirmación no se considera un fallo confirmado.
    // Se prioriza la recepción del aviso de seguridad, aunque exista la posibilidad de recibir correos duplicados.
    private async resolverEsperaConfirmacion(
        avisoId: string,
        intentoId: string
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return;
            }


            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el orden habitual de bloqueo: cuenta, solicitud, aviso e intento
            await bloquearFilasCuentas(
                tx,
                administradorId
            );

            await tx.$queryRaw`
                SELECT id
                FROM public.solicitudes_activacion
                WHERE id = ${avisoInicial.solicitud_id}::uuid
                FOR UPDATE
            `;

            await tx.$queryRaw`
                SELECT id
                FROM public.avisos_activacion_administrador
                WHERE id = ${avisoId}::uuid
                FOR UPDATE
            `;

            await tx.$queryRaw`
                SELECT id
                FROM public.intentos_envio_avisos_activacion
                WHERE id = ${intentoId}::uuid
                AND aviso_id = ${avisoId}::uuid
                FOR UPDATE
            `;


            // Recuperar los datos actualizados después de obtener los bloqueos
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        estado: true,
                        iniciado_en: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,
                        codigo_error: true,

                        avisos_activacion_administrador: {
                            select: {
                                solicitud_id: true,
                                estado_envio: true,
                                numero_intentos_automaticos: true,
                                numero_intentos_manuales: true,
                                primer_intento_en: true,
                                entregado_en: true,
                                cancelado_en: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true
                                    }
                                }
                            }
                        }
                    }
                });


            // Comprobar la correspondencia entre el intento, el aviso, la solicitud y la cuenta administradora
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.avisos_activacion_administrador.solicitud_id !==
                avisoInicial.solicitud_id ||
                intento.avisos_activacion_administrador
                    .solicitudes_activacion.administrador_id !==
                administradorId
            ) {
                return;
            }


            const aviso =
                intento.avisos_activacion_administrador;


            // No modificar avisos cancelados o entregados
            if (
                aviso.cancelado_en !== null ||
                aviso.entregado_en !== null ||
                ![
                    'aceptado_brevo',
                    'pendiente_confirmacion'
                ].includes(aviso.estado_envio)
            ) {
                return;
            }


            // El intento debe seguir sin confirmación de entrega.
            // No modificar intentos que ya tengan un resultado definitivo.
            if (
                intento.entregado_en !== null ||
                intento.finalizado_en !== null ||
                ![
                    'aceptado_brevo',
                    'pendiente_confirmacion',
                    'incierto'
                ].includes(intento.estado)
            ) {
                return;
            }


            // No resolver nuevamente un plazo que ya se hubiera registrado como agotado
            if (
                intento.codigo_error ===
                this.codigoPlazoConfirmacionAgotado
            ) {
                return;
            }


            // Comprobar si todavía quedan intentos automáticos
            // disponibles según el modo de funcionamiento activo.

            const quedanIntentosAutomaticos =
                this.quedanIntentosAutomaticosDisponibles(
                    aviso.numero_intentos_automaticos,
                    aviso.numero_intentos_manuales
                );


            // Si todavía quedan intentos disponibles, solo el último intento registrado puede autorizar la programación de un nuevo envío.
            // Si no quedan intentos disponibles, también se permite resolver el plazo de espera de los intentos históricos pendientes de confirmación.
            if (quedanIntentosAutomaticos) {

                const ultimoIntento =
                    await tx.intentos_envio_avisos_activacion.findFirst({
                        where: {
                            aviso_id: avisoId
                        },
                        orderBy: {
                            numero_intento: 'desc'
                        },
                        select: {
                            id: true
                        }
                    });


                if (
                    !ultimoIntento ||
                    ultimoIntento.id !== intento.id
                ) {
                    return;
                }
            }

            // Comprobar que el aviso sigue vigente y que la cuenta administradora está activa
            const avisoVigente =
                await this.comprobarVigenciaAviso(
                    tx,
                    avisoId
                );

            if (!avisoVigente) {
                return;
            }


            // Calcular el límite de espera utilizando la fecha de aceptación, si existe, o la fecha de inicio del intento cuando su resultado sea incierto
            const referenciaTemporal =
                intento.aceptado_por_brevo_en ??
                intento.iniciado_en;




            const limiteEspera =
                this.calcularLimiteEsperaConfirmacion(
                    aviso.primer_intento_en,
                    aviso.numero_intentos_automaticos,
                    aviso.numero_intentos_manuales,
                    referenciaTemporal
                );


            const ahora = new Date();


            // No programar un nuevo envío antes de que haya transcurrido el plazo correspondiente
            if (
                ahora.getTime() <
                limiteEspera.getTime()
            ) {
                return;
            }


            // Si se han agotado los intentos automáticos o el límite conjunto de intentos del modo MVP,
            // agotar el plazo sin declarar falsamente un fallo confirmado de entrega.

            if (!quedanIntentosAutomaticos) {

                // Conservar el estado del intento y la posibilidad de recibir posteriormente un evento de Brevo
                await tx.intentos_envio_avisos_activacion.update({
                    where: {
                        id: intento.id
                    },
                    data: {
                        codigo_error:
                            this.codigoPlazoConfirmacionAgotado
                    }
                });


                // No quedan reintentos automáticos disponibles.
                // El aviso sigue sin confirmación de entrega.
                await tx.avisos_activacion_administrador.update({
                    where: {
                        id: avisoId
                    },
                    data: {
                        estado_envio: 'pendiente_confirmacion',
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });

                return;
            }


            // Todavía quedan intentos automáticos disponibles.
            // Conservar el estado y la incertidumbre del intento anterior para poder correlacionar eventos tardíos.
            // Programar el siguiente intento sin modificar el contador hasta que se reserve el nuevo envío.
            await tx.avisos_activacion_administrador.update({
                where: {
                    id: avisoId
                },
                data: {
                    estado_envio: 'reintento_programado',
                    proximo_intento_en: ahora,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


    // --------------------------------------------------
    // 11. Recuperar avisos pendientes de confirmación
    // --------------------------------------------------
    // Identificar los avisos cuyo último intento sigue pendiente de confirmación y ha superado su plazo de espera.
    // Esta consulta no modifica los estados de Postgre.
    // Las condiciones deberán comprobarse otra vez dentro de la transacción correspondiente.
    private async obtenerAvisosPendientesConfirmacion() {

        const ahora = new Date();

        // Recuperar los avisos pendientes de confirmación
        const avisos =
            await this.prisma.avisos_activacion_administrador.findMany({
                where: {

                    estado_envio: {
                        in: [
                            'aceptado_brevo',
                            'pendiente_confirmacion'
                        ]
                    },

                    entregado_en: null,

                    cancelado_en: null,

                    solicitudes_activacion: {

                        estado: {
                            in: this.estadosSolicitudesConAvisos
                        },

                        cuentas: {
                            rol: 'administrador',
                            estado: 'activa'
                        }
                    }
                },

                orderBy: [
                    {
                        actualizado_en: 'asc'
                    },
                    {
                        id: 'asc'
                    }
                ],

                select: {
                    id: true,
                    numero_intentos_automaticos: true,
                    numero_intentos_manuales: true,
                    primer_intento_en: true
                }
            });


        // Preparar exclusivamente los avisos que han superado su plazo de espera
        const avisosPendientes: {
            avisoId: string;
            intentoId: string;
            referenciaProveedor: string | null;
            correoDestinatario: string;
            limiteEspera: Date;
        }[] = [];


        for (const aviso of avisos) {


            // Comprobar si todavía quedan intentos automáticos
            // disponibles para este aviso.

            const quedanIntentosAutomaticos =
                this.quedanIntentosAutomaticosDisponibles(
                    aviso.numero_intentos_automaticos,
                    aviso.numero_intentos_manuales
                );


            // Identificar los avisos que tienen intentos pendientes de confirmación cuyo plazo de espera ya ha finalizado.
            // Si todavía quedan intentos automáticos disponibles, utilizar el último intento registrado para gestionar el calendario de nuevos envíos.
            // Si se han agotado los intentos automáticos, recuperar también los intentos históricos pendientes.
            // Esta consulta no modifica los estados de Postgre.
            // Las condiciones deberán comprobarse otra vez dentro de la transacción correspondiente.
            const ultimoIntento =
                await this.prisma.intentos_envio_avisos_activacion.findFirst({
                    where: {

                        aviso_id: aviso.id,

                        ...(
                            quedanIntentosAutomaticos
                                ? {}
                                : {

                                    estado: {
                                        in: [
                                            'aceptado_brevo',
                                            'pendiente_confirmacion',
                                            'incierto'
                                        ]
                                    },

                                    entregado_en: null,

                                    finalizado_en: null,

                                    OR: [
                                        {
                                            codigo_error: null
                                        },
                                        {
                                            codigo_error: {
                                                not:
                                                    this.codigoPlazoConfirmacionAgotado
                                            }
                                        }
                                    ]
                                }
                        )
                    },

                    orderBy: {
                        numero_intento: 'desc'
                    },

                    select: {
                        id: true,
                        estado: true,
                        iniciado_en: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,
                        referencia_proveedor: true,
                        correo_destinatario: true,
                        codigo_error: true
                    }
                });


            // Excluir los intentos que ya estén resueltos o no correspondan a una confirmación pendiente
            if (
                !ultimoIntento ||
                ultimoIntento.entregado_en !== null ||
                ultimoIntento.finalizado_en !== null ||
                ![
                    'aceptado_brevo',
                    'pendiente_confirmacion',
                    'incierto'
                ].includes(ultimoIntento.estado)
            ) {
                continue;
            }


            // No consultar repetidamente un intento cuyo plazo final de confirmación ya se haya registrado como agotado.
            // Se mantiene la posibilidad de resolverlo posteriormente mediante un webhook.
            if (
                ultimoIntento.codigo_error ===
                this.codigoPlazoConfirmacionAgotado
            ) {
                continue;
            }




            // Utilizar la fecha de aceptación de Brevo cuando exista o la fecha de inicio del intento si su resultado todavía es incierto
            const referenciaTemporal =
                ultimoIntento.aceptado_por_brevo_en ??
                ultimoIntento.iniciado_en;


            // Calcular el límite de espera aplicando el calendario de intentos y las restricciones del modo de funcionamiento

            const limiteEspera =
                this.calcularLimiteEsperaConfirmacion(
                    aviso.primer_intento_en,
                    aviso.numero_intentos_automaticos,
                    aviso.numero_intentos_manuales,
                    referenciaTemporal
                );


            // No recuperar avisos cuyo plazo de espera aun no haya finalizado
            if (
                limiteEspera.getTime() >
                ahora.getTime()
            ) {
                continue;
            }


            // Conservar solo los datos necesarios para consultar y resolver el intento
            avisosPendientes.push({
                avisoId: aviso.id,
                intentoId: ultimoIntento.id,
                referenciaProveedor:
                    ultimoIntento.referencia_proveedor,
                correoDestinatario:
                    ultimoIntento.correo_destinatario,
                limiteEspera
            });
        }


        // Procesar primero los avisos cuyo plazo de confirmación haya finalizado antes
        avisosPendientes.sort(
            (a, b) =>
                a.limiteEspera.getTime() -
                b.limiteEspera.getTime()
        );


        // Limitar el número de avisos que se resolverán en cada ejecución del servicio
        return avisosPendientes.slice(0, 50);
    }


    // --------------------------------------------------
    // 13. Registrar una entrega confirmada por Brevo
    // --------------------------------------------------
    // Registrar la entrega efectiva de un aviso de seguridad.
    // Este método puede utilizarse tanto desde la consulta directa a Brevo como desde el gestor de webhooks.
    // La entrega confirmada de cualquier intento permite detener los futuros envíos del mismo aviso.
    // Se admiten confirmaciones tardías, incluso después de haber agotado los intentos automáticos.
    // La prioridad es intentar la comunicación para dar la información a tiempo de poderlo cancelar.
    // No se modifica el periodo de seguridad de la activación.
    private async registrarEntregaConfirmadaBrevo(
        avisoId: string,
        intentoId: string,
        referenciaProveedor: string,
        correoDestinatario: string,
        entregadoEn: Date
    ): Promise<void> {

        // Comprobar que la referencia y la fecha de entrega recibidas son válidas
        if (
            typeof referenciaProveedor !== 'string' ||
            referenciaProveedor.trim().length === 0 ||
            !(entregadoEn instanceof Date) ||
            !Number.isFinite(entregadoEn.getTime())
        ) {
            return;
        }


        await this.prisma.$transaction(async tx => {

            // Identificar la solicitud y la cuenta administradora
            const avisoInicial =
                await tx.avisos_activacion_administrador.findUnique({
                    where: {
                        id: avisoId
                    },
                    select: {
                        solicitud_id: true,
                        solicitudes_activacion: {
                            select: {
                                administrador_id: true
                            }
                        }
                    }
                });

            if (!avisoInicial) {
                return;
            }


            const administradorId =
                avisoInicial.solicitudes_activacion.administrador_id;


            // Mantener el orden habitual de bloqueo: cuenta, solicitud, aviso e intento
            await bloquearFilasCuentas(
                tx,
                administradorId
            );

            await tx.$queryRaw`
                SELECT id
                FROM public.solicitudes_activacion
                WHERE id = ${avisoInicial.solicitud_id}::uuid
                FOR UPDATE
            `;

            await tx.$queryRaw`
                SELECT id
                FROM public.avisos_activacion_administrador
                WHERE id = ${avisoId}::uuid
                FOR UPDATE
            `;

            await tx.$queryRaw`
                SELECT id
                FROM public.intentos_envio_avisos_activacion
                WHERE id = ${intentoId}::uuid
                AND aviso_id = ${avisoId}::uuid
                FOR UPDATE
            `;


            // Recuperar los datos actualizados del intento y del aviso después de obtener los bloqueos
            const intento =
                await tx.intentos_envio_avisos_activacion.findUnique({
                    where: {
                        id: intentoId
                    },
                    select: {
                        id: true,
                        aviso_id: true,
                        estado: true,
                        correo_destinatario: true,
                        referencia_proveedor: true,
                        iniciado_en: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true,

                        avisos_activacion_administrador: {
                            select: {
                                solicitud_id: true,
                                estado_envio: true,
                                entregado_en: true,
                                cancelado_en: true,

                                solicitudes_activacion: {
                                    select: {
                                        administrador_id: true
                                    }
                                }
                            }
                        }
                    }
                });


            // Comprobar que el intento corresponde al aviso, a la solicitud y a la cuenta bloqueados
            if (
                !intento ||
                intento.aviso_id !== avisoId ||
                intento.avisos_activacion_administrador.solicitud_id !==
                avisoInicial.solicitud_id ||
                intento.avisos_activacion_administrador
                    .solicitudes_activacion.administrador_id !==
                administradorId
            ) {
                return;
            }


            // Comprobar que el destinatario del evento corresponde al correo registrado en el intento.
            // No utilizar el correo actual del administrador, porque podría haber cambiado posteriormente.
            if (
                intento.correo_destinatario.trim().toLowerCase() !==
                correoDestinatario.trim().toLowerCase()
            ) {

                this.logger.warn(
                    'El destinatario del evento de entrega ' +
                    'no coincide con el intento registrado.'
                );

                return;
            }


            // No sobrescribir una referencia del proveedor diferente de la que ya estuviera registrada
            if (
                intento.referencia_proveedor !== null &&
                intento.referencia_proveedor !== referenciaProveedor
            ) {

                this.logger.warn(
                    'Conflicto en la referencia de Brevo ' +
                    'de una confirmación de entrega.'
                );

                return;
            }


            // Un intento cancelado antes de contactar con Brevo no debería recibir una confirmación de entrega.
            // No modificarlo automáticamente si esto ocurre.
            if (intento.estado === 'cancelado') {

                this.logger.warn(
                    'Se ha recibido una confirmación de entrega ' +
                    'asociada a un intento cancelado.'
                );

                return;
            }


            const ahora = new Date();


            // Conservar la primera fecha de entrega conocida cuando se reciben varios eventos del mismo mensaje
            const fechaEntregaIntento =
                intento.entregado_en !== null &&
                    intento.entregado_en.getTime() <=
                    entregadoEn.getTime()
                    ? intento.entregado_en
                    : entregadoEn;


            // Registrar la entrega efectiva del intento.
            // Una entrega confirmada tiene prioridad sobre un resultado incierto o un fallo anterior.
            await tx.intentos_envio_avisos_activacion.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'entregado',

                    referencia_proveedor:
                        referenciaProveedor,

                    aceptado_por_brevo_en:
                        intento.aceptado_por_brevo_en ??
                        fechaEntregaIntento,

                    entregado_en:
                        fechaEntregaIntento,

                    finalizado_en:
                        intento.estado === 'entregado'
                            ? intento.finalizado_en ?? ahora
                            : ahora,

                    codigo_error: null
                }
            });


            const aviso =
                intento.avisos_activacion_administrador;


            // Si el aviso ya estaba cancelado, conservar su estado de cancelación.
            // La entrega se registra en el historial del intento, pero no reactiva el aviso ni la solicitud.
            if (
                aviso.cancelado_en !== null ||
                aviso.estado_envio === 'cancelado'
            ) {
                return;
            }


            // Conservar la primera fecha de entrega conocida entre todos los intentos del mismo aviso
            const fechaEntregaAviso =
                aviso.entregado_en !== null &&
                    aviso.entregado_en.getTime() <=
                    fechaEntregaIntento.getTime()
                    ? aviso.entregado_en
                    : fechaEntregaIntento;


            // Si el aviso ya está correctamente registrado como entregado, evitar una actualización innecesaria
            if (
                aviso.estado_envio === 'entregado' &&
                aviso.entregado_en !== null &&
                aviso.entregado_en.getTime() ===
                fechaEntregaAviso.getTime()
            ) {
                return;
            }


            // Registrar la entrega del aviso y detener todos sus futuros intentos automáticos.
            // No es necesario que la entrega sea del último intento realizado.
            // No se modifican los contadores de intentos ni las fechas de la solicitud de activación.
            await tx.avisos_activacion_administrador.update({
                where: {
                    id: avisoId
                },
                data: {
                    estado_envio: 'entregado',

                    entregado_en:
                        fechaEntregaAviso,

                    proximo_intento_en: null,

                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


    // --------------------------------------------------
    // 14. Resolver los resultados consultados en Brevo
    // --------------------------------------------------
    // Recuperar los avisos cuyo plazo de confirmación ha finalizado y consultar el resultado de los intentos mediante Brevo.
    // Se comprueban también los intentos anteriores que aún no tengan un resultado definitivo, porque cualquiera de ellos podría haber sido entregado.
    // Si no se puede confirmar la entrega, se permite continuar con el calendario de intentos automáticos.
    // Este método no realiza envios, solo se usa para el conteo de resultados.

    private async resolverAvisosPendientesConfirmacion(): Promise<void> {

        const avisos =
            await this.obtenerAvisosPendientesConfirmacion();


        // Procesar individualmente cada aviso.
        // Un error en un aviso no impide gestionar los demás.
        for (const aviso of avisos) {

            try {

                // Recuperar todos los intentos del aviso cuyo resultado todavía no sea definitivo.
                // Un intento anterior podría haberse entregado aunque ya se haya realizado otro envío.
                const intentosPendientes =
                    await this.prisma.intentos_envio_avisos_activacion.findMany({
                        where: {
                            aviso_id: aviso.avisoId,

                            estado: {
                                in: [
                                    'aceptado_brevo',
                                    'pendiente_confirmacion',
                                    'incierto'
                                ]
                            },

                            entregado_en: null,

                            finalizado_en: null,

                            // No volver a consultar automáticamente los intentos cuyo plazo final de confirmación se haya agotado.
                            // Los eventos tardíos podrán seguir registrándose mediante el mecanismo de webhooks.

                            OR: [
                                {
                                    codigo_error: null
                                },
                                {
                                    codigo_error: {
                                        not: this.codigoPlazoConfirmacionAgotado
                                    }
                                }
                            ]
                        },

                        orderBy: {
                            numero_intento: 'desc'
                        },

                        select: {
                            id: true,
                            referencia_proveedor: true,
                            correo_destinatario: true
                        }
                    });


                let entregaConfirmada = false;


                // Consultar los intentos pendientes empezando por el más reciente
                for (const intento of intentosPendientes) {

                    // Comprobar que el aviso no haya sido cancelado o entregado mientras se estaba procesando la consulta anterior
                    const avisoActual =
                        await this.prisma.avisos_activacion_administrador.findUnique({
                            where: {
                                id: aviso.avisoId
                            },

                            select: {
                                estado_envio: true,
                                entregado_en: true,
                                cancelado_en: true
                            }
                        });


                    if (
                        !avisoActual ||
                        avisoActual.entregado_en !== null ||
                        avisoActual.cancelado_en !== null ||
                        avisoActual.estado_envio === 'entregado' ||
                        avisoActual.estado_envio === 'cancelado'
                    ) {
                        break;
                    }


                    // Consultar los eventos de Brevo asociados al intento concreto
                    const resultado =
                        await this.correoService
                            .consultarResultadoAvisoActivacion(
                                intento.id,
                                intento.referencia_proveedor,
                                intento.correo_destinatario
                            );

                    // Si no ha sido posible realizar o completar la consulta por restricciones de consumo, interrumpir la resolución de este lote.
                    // No programar un nuevo envío basándose en una consulta que no se ha podido completar.
                    // Los intentos conservan su estado y podrán recuperarse posteriormente.

                    if (resultado.estado === 'consulta_aplazada') {

                        this.logger.warn(
                            'Se ha aplazado la resolución de avisos ' +
                            'pendientes de confirmación de Brevo. ' +
                            'Motivo: ' + resultado.motivo + '.'
                        );

                        return;
                    }


                    // Si Brevo confirma la entrega de cualquiera de los intentos, registrar la entrega y detener los futuros envíos del aviso
                    if (resultado.estado === 'entregado') {

                        await this.registrarEntregaConfirmadaBrevo(
                            aviso.avisoId,
                            intento.id,
                            resultado.referenciaProveedor,
                            intento.correo_destinatario,
                            resultado.entregadoEn
                        );


                        // Comprobar que la entrega ha quedado efectivamente registrada en Postgre
                        const intentoActualizado =
                            await this.prisma.intentos_envio_avisos_activacion.findUnique({
                                where: {
                                    id: intento.id
                                },

                                select: {
                                    estado: true,
                                    entregado_en: true
                                }
                            });


                        if (
                            intentoActualizado?.estado === 'entregado' &&
                            intentoActualizado.entregado_en !== null
                        ) {
                            entregaConfirmada = true;
                            break;
                        }

                        continue;
                    }


                    // Si Brevo confirma un fallo, registrar primero la referencia del proveedor si todavía no se conocía
                    if (resultado.estado === 'fallo_confirmado') {

                        if (intento.referencia_proveedor === null) {

                            await this.registrarAceptacionBrevo(
                                aviso.avisoId,
                                intento.id,
                                resultado.referenciaProveedor
                            );
                        }


                        // Registrar el fallo del intento
                        await this.registrarFalloConfirmadoBrevo(
                            aviso.avisoId,
                            intento.id,
                            resultado.codigoError
                        );
                    }


                    // Si el resultado sigue sin confirmar, conservar el intento para permitir recibir posteriormente eventos de Brevo
                }


                // Si se ha confirmado alguna entrega, no resolver el aviso como pendiente ni programar otro intento.
                if (entregaConfirmada) {
                    continue;
                }


                // Si no se ha podido confirmar la entrega, comprobar si corresponde permitir otro intento
                await this.resolverEsperaConfirmacion(
                    aviso.avisoId,
                    aviso.intentoId
                );


            } catch {

                // Registrar el problema operativo sin incluir datos personales, contenido de correos ni respuestas completas de Brevo
                this.logger.warn(
                    'No se ha podido resolver el resultado ' +
                    'de un aviso de activación pendiente ' +
                    'de confirmación.'
                );
            }
        }
    }


    // --------------------------------------------------
    // Procedimientos comunes de ejecución de avisos
    // --------------------------------------------------
    // Obtener la URL del backoffice utilizada en los avisos de seguridad
    private obtenerEnlaceAvisos(): string {

        const frontendUrl =
            obtenerUrlBackofficeAutomatica(this.config);

        return new URL('/', frontendUrl).toString();
    }


    // Comprobar si se pueden realizar peticiones de envío de avisos de seguridad a Brevo.
    // El bloqueo local complementa el bloqueo persistente cuando PostgreSQL no permite guardar una restricción comunicada por Brevo.
    private async enviosAvisosDisponibles(): Promise<boolean> {

        if (
            this.servicioDetenido ||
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
                'No se ha podido comprobar el bloqueo de envíos de Brevo.'
            );

            return false;
        }
    }


    // Registrar una restricción temporal de Brevo tanto en memoria como en Postgre.
    // El bloqueo local se aplica inmediatamente y el persistente permite compartir la restricción con las demás instancias del backend.
    private async bloquearEnviosAvisosTemporalmente(): Promise<Date> {

        let bloqueadoHasta = new Date(
            Date.now() + BREVO_BLOQUEO_HTTP_429_MS
        );

        this.bloqueoLocalEnviosHasta = Math.max(
            this.bloqueoLocalEnviosHasta,
            bloqueadoHasta.getTime()
        );

        try {

            bloqueadoHasta =
                await this.cuotasBrevoService.registrarBloqueoTemporal(
                    'bloqueo_envios_avisos'
                );

            this.bloqueoLocalEnviosHasta = Math.max(
                this.bloqueoLocalEnviosHasta,
                bloqueadoHasta.getTime()
            );

        } catch {

            this.logger.error(
                'No se ha podido registrar el bloqueo persistente de envíos de Brevo.'
            );
        }

        return new Date(this.bloqueoLocalEnviosHasta);
    }


    // Resolver un intento que no ha producido un envío efectivo sin devolver la cuota previamente reservada
    private async resolverIntentoSinEnvioSeguro(
        reserva: ReservaEnvioAvisoActivacion,
        motivo: 'ENVIO_NO_EJECUTADO' | 'BREVO_HTTP_429' = 'ENVIO_NO_EJECUTADO',
        aplazarHasta: Date | null = null
    ): Promise<void> {

        try {

            await this.resolverIntentoNoEjecutado(
                reserva.avisoId,
                reserva.intentoId,
                motivo,
                aplazarHasta
            );

        } catch {

            this.logger.error(
                'No se ha podido resolver un intento de aviso sin envío efectivo.'
            );
        }
    }


    // Ejecutar un intento de envío previamente reservado.
    // Este procedimiento se utiliza tanto para los intentos automáticos como para los intentos manuales.
    // No crea reservas, no modifica directamente los límites del modo de funcionamiento y no solicita reintentos al SDK de Brevo.

    private async ejecutarIntentoReservado(
        reserva: ReservaEnvioAvisoActivacion,
        enlace: string
    ): Promise<ResultadoProcesamientoIntentoAviso> {

        // Comprobar la disponibilidad general del servicio antes de contactar con Brevo
        if (!await this.enviosAvisosDisponibles()) {

            await this.resolverIntentoSinEnvioSeguro(reserva);

            return 'detener_lote';
        }


        // Comprobar que la reserva de cuota todavía dispone de tiempo suficiente para realizar la petición
        try {

            if (
                reserva.periodoFinCuota !== null &&
                !await this.cuotasBrevoService.comprobarVigenciaReserva(
                    reserva.periodoFinCuota,
                    this.margenAutorizacionEnvioMs
                )
            ) {

                await this.resolverIntentoSinEnvioSeguro(reserva);

                return 'detener_lote';
            }

        } catch {

            await this.resolverIntentoSinEnvioSeguro(reserva);

            return 'detener_lote';
        }


        // Comprobar nuevamente el bloqueo de envíos antes de recuperar los datos definitivos del intento
        if (!await this.enviosAvisosDisponibles()) {

            await this.resolverIntentoSinEnvioSeguro(reserva);

            return 'detener_lote';
        }


        // Recuperar los datos actualizados del intento y comprobar su vigencia dentro de una transacción
        let intento: Awaited<
            ReturnType<AvisosActivacionDespedidaService['comprobarIntentoReservado']>
        >;

        try {

            intento = await this.comprobarIntentoReservado(
                reserva.avisoId,
                reserva.intentoId
            );

        } catch {

            await this.resolverIntentoSinEnvioSeguro(reserva);

            return 'detener_lote';
        }


        // No contactar con Brevo si el intento ya no se encuentra autorizado
        if (!intento) {

            await this.resolverIntentoSinEnvioSeguro(reserva);

            return 'no_ejecutado';
        }


        // No iniciar el envío si el servicio se ha detenido o se ha registrado un bloqueo local durante la preparación
        if (
            this.servicioDetenido ||
            Date.now() < this.bloqueoLocalEnviosHasta
        ) {

            await this.resolverIntentoSinEnvioSeguro(reserva);

            return 'detener_lote';
        }


        let referenciaProveedor: string;


        // Realizar una única petición de envío al proveedor
        try {

            referenciaProveedor =
                await this.correoService.enviarAvisoActivacionAdministrador(
                    intento.correo,
                    intento.nombre,
                    intento.tipoAviso,
                    enlace,
                    intento.intentoId
                );

        } catch (error) {

            // Los rechazos temporales de frecuencia conservan la cuota consumida, pero no agotan un intento efectivo de envío
            if (
                error instanceof ErrorEnvioAvisoActivacion &&
                error.tipo === 'fallo_confirmado' &&
                error.codigoError === 'BREVO_HTTP_429'
            ) {

                const bloqueadoHasta =
                    await this.bloquearEnviosAvisosTemporalmente();

                await this.resolverIntentoSinEnvioSeguro(
                    reserva,
                    'BREVO_HTTP_429',
                    bloqueadoHasta
                );

                return 'detener_lote';
            }


            // Diferenciar los fallos confirmados de los resultados inciertos
            try {

                if (
                    error instanceof ErrorEnvioAvisoActivacion &&
                    error.tipo === 'fallo_confirmado'
                ) {

                    await this.registrarFalloConfirmadoBrevo(
                        intento.avisoId,
                        intento.intentoId,
                        error.codigoError
                    );

                } else {

                    await this.registrarResultadoInciertoBrevo(
                        intento.avisoId,
                        intento.intentoId
                    );
                }

            } catch {

                this.logger.error(
                    'No se ha podido registrar el resultado del intento de envío.'
                );

                return 'detener_lote';
            }

            return 'procesado';
        }


        // Registrar la aceptación de la petición sin interpretarla como una confirmación de entrega
        try {

            await this.registrarAceptacionBrevo(
                intento.avisoId,
                intento.intentoId,
                referenciaProveedor
            );

        } catch {

            this.logger.error(
                'Brevo ha aceptado un aviso de activación, pero no se ha podido registrar su aceptación.'
            );


            // Conservar el resultado incierto para permitir su recuperación mediante la referencia o la etiqueta del intento
            try {

                await this.registrarResultadoInciertoBrevo(
                    intento.avisoId,
                    intento.intentoId
                );

            } catch {

                this.logger.error(
                    'No se ha podido conservar el resultado incierto del aviso de activación.'
                );
            }

            return 'detener_lote';
        }

        return 'procesado';
    }


    // --------------------------------------------------
    // 15. Ejecutar los intentos automáticos de envío
    // --------------------------------------------------
    // Recuperar los avisos pendientes de envío y ejecutar individualmente sus intentos automáticos.
    // La reserva se realiza antes de contactar con Brevo.
    // Las condiciones de seguridad se comprueban nuevamente antes de solicitar el envío.
    // Este método es para gestionar avisos de seguridad dirigidos al administrador.
    // No realiza envíos de comunicaciones de despedida.


    private async ejecutarAvisosPendientes(): Promise<void> {

        // Obtener la URL del backoffice antes de reservar intentos de envío.
        // Si existe un problema de configuración, no consumir intentos ni solicitar envíos a Brevo.

        let enlace: string;

        try {

            enlace = this.obtenerEnlaceAvisos();

        } catch {

            this.logger.error(
                'No se ha podido obtener la URL del backoffice para los avisos de activación.'
            );

            return;
        }


        // Comprobar si los envíos de avisos de seguridad se encuentran temporalmente bloqueados.
        // No reservar nuevos intentos ni consumir cuota mientras permanezca activo el bloqueo.

        if (!await this.enviosAvisosDisponibles()) {
            return;
        }


        // Recuperar los avisos pendientes de envío automático cuyo momento de ejecución ya haya llegado
        const avisos = await this.obtenerAvisosPendientes();


        // Procesar individualmente cada aviso.
        // Un problema en un aviso no debe impedir gestionar los demás avisos, salvo cuando exista una restricción general de envío.
        for (const aviso of avisos) {

            if (!await this.enviosAvisosDisponibles()) {
                break;
            }

            try {

                // Reservar el intento mediante una transacción para impedir reservas simultáneas del mismo aviso
                const reserva =
                    await this.reservarIntentoEnvio(
                        aviso.id,
                        'automatico'
                    );


                // Otro proceso podría haber reservado, entregado o cancelado previamente el aviso
                if (!reserva) {
                    continue;
                }


                // Detener el lote cuando se haya agotado la cuota global de avisos de seguridad
                if (reserva.cuotaAgotada) {

                    this.logger.warn(
                        'No hay cuota disponible para nuevos avisos de seguridad de Brevo.'
                    );

                    break;
                }


                // Ejecutar el intento mediante el procedimiento común de envío de avisos
                const resultado =
                    await this.ejecutarIntentoReservado(
                        reserva,
                        enlace
                    );


                // No continuar realizando peticiones cuando exista una restricción general o un problema operativo
                if (resultado === 'detener_lote') {
                    break;
                }

            } catch {

                // Registrar únicamente información operativa sin incluir datos personales, credenciales ni contenido de correos
                this.logger.error(
                    'No se ha podido gestionar un intento automático de aviso de activación.'
                );
            }
        }
    }






    // --------------------------------------------------
    // 16. Recuperar intentos de envío interrumpidos
    // --------------------------------------------------
    // Recuperar los intentos que permanecen en proceso durante un tiempo superior al esperado.
    // Una interrupción del backend no permite determinar si se llegó a realizar una petición de envío a Brevo.
    // Los intentos se recuperan como resultados inciertos y no como envíos no ejecutados.
    // Se conserva su numeración histórica, identificador y contabilización.
    // No solicita nuevos envíos a Brevo.
    private async recuperarIntentosInterrumpidos(): Promise<void> {

        // Calcular la fecha límite a partir de la cual un intento en proceso puede considerarse interrumpido
        const ahora = await this.obtenerHoraPostgre();

        const limiteRecuperacion = new Date(
            ahora.getTime() -
            this.tiempoRecuperacionIntentoMs
        );

        // Recuperar los intentos que permanecen en proceso sin constancia de aceptación, entrega o finalización.
        // No limitar la consulta a las cuentas activas.
        // También es necesario conservar el historial de cuentas suspendidas o avisos cancelados.
        const intentos =
            await this.prisma.intentos_envio_avisos_activacion.findMany({
                where: {

                    estado: 'en_proceso',

                    iniciado_en: {
                        lte: limiteRecuperacion
                    },

                    referencia_proveedor: null,

                    aceptado_por_brevo_en: null,

                    entregado_en: null,

                    finalizado_en: null
                },

                orderBy: [
                    {
                        iniciado_en: 'asc'
                    },
                    {
                        id: 'asc'
                    }
                ],

                // Limitar el número de intentos recuperados en cada ejecución del servicio
                take: 50,

                // Recuperar solo los identificadores necesarios para resolver el intento
                select: {
                    id: true,
                    aviso_id: true
                }
            });


        // Resolver individualmente los intentos interrumpidos.
        for (const intento of intentos) {

            try {

                // Reutilizar el procedimiento de registro de resultados inciertos del apartado 8.
                // Vuelve a comprobar el estado actualizado.
                await this.registrarResultadoInciertoBrevo(
                    intento.aviso_id,
                    intento.id,
                    true
                );

            } catch {

                // Un error en un intento no debe impedir la recuperación de los demás intentos.
                // No registrar datos personales ni contenido de los correos por privacidad de datos.
                this.logger.warn(
                    'No se ha podido recuperar un intento ' +
                    'interrumpido de aviso de activación.'
                );
            }
        }
    }

    // --------------------------------------------------
    // 17. Ejecución automática del procesamiento de avisos
    // --------------------------------------------------
    // Comprobar si se ha habilitado expresamente el procesamiento automático de avisos de seguridad.
    // El procesamiento permanece deshabilitado por defecto para evitar envíos durante el desarrollo, las pruebas y las operaciones de mantenimiento.
    private procesamientoAutomaticoHabilitado(): boolean {

        return (

            !this.servicioDetenido &&

            this.config.get<string>(
                'AVISOS_ACTIVACION_AUTOMATICOS'
            ) === 'true'
        );
    }

    // Ejecutar un ciclo completo de gestión de avisos de seguridad.
    // Recuperar primero los intentos interrumpidos, consultar posteriormente las confirmaciones pendientes y finalmente procesar los nuevos envíos.
    // La ejecución de este método no activa solicitudes de despedida ni envía comunicaciones a los destinatarios.
    async procesarAvisosActivacion(): Promise<void> {

        if (
            this.servicioDetenido ||
            this.procesamientoEnCurso ||
            !this.procesamientoAutomaticoHabilitado()
        ) {
            return;
        }


        // Impedir que dos ejecuciones del procesamiento coincidan dentro de la misma instancia del backend
        this.procesamientoEnCurso = true;

        try {

            // Resolver los eventos de Brevo que ya están registrados antes de consultar o solicitar nuevos envíos
            await this.recuperarEventosBrevoPendientes();

            if (this.servicioDetenido) {
                return;
            }


            // Recuperar los intentos que hayan quedado interrumpidos durante una ejecución anterior
            await this.recuperarIntentosInterrumpidos();

            if (this.servicioDetenido) {
                return;
            }


            // Consultar las confirmaciones pendientes antes de reservar nuevos intentos de envío
            await this.resolverAvisosPendientesConfirmacion();

            if (this.servicioDetenido) {
                return;
            }


            // Ejecutar los avisos de seguridad pendientes de envío o reintento
            await this.ejecutarAvisosPendientes();

        } catch {

            this.logger.error(
                'No se ha podido completar el procesamiento automático de avisos de activación.'
            );

        } finally {

            // Permitir la siguiente ejecución aunque se haya producido un error durante el procesamiento
            this.procesamientoEnCurso = false;
        }
    }


    // Comprobar la configuración del procesamiento de avisos al inicializar Nest
    onModuleInit(): void {

        this.servicioDetenido = false;


        if (!this.procesamientoAutomaticoHabilitado()) {

            this.logger.log(
                'Procesamiento automático de avisos de activación deshabilitado.'
            );

            return;
        }

        if (

            !Number.isSafeInteger(this.antiguedadMaximaReservaMs) ||

            this.antiguedadMaximaReservaMs <= 0 ||

            this.antiguedadMaximaReservaMs >=
            this.tiempoRecuperacionIntentoMs

        ) {

            throw new Error(
                'La configuración temporal de los intentos de envío no es válida.'
            );
        }

        this.logger.log(
            'Procesamiento de avisos de activación habilitado mediante tareas programadas externas.'
        );
    }


    // Impedir el inicio de nuevas operaciones durante el cierre del servicio
    onModuleDestroy(): void {

        this.servicioDetenido = true;
    }




    // --------------------------------------------------
    // 18. Recepción y procesamiento de eventos de Brevo
    // --------------------------------------------------


    // Comprobar que un identificador corresponde a un UUID válido
    private esUuidValido(valor: unknown): valor is string {

        return (
            typeof valor === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(valor)
        );
    }


    // Normalizar los tipos de eventos que pueden modificar el estado de un intento.
    // La aceptación de una petición y la entrega efectiva son operaciones diferentes.
    // No considerar las aperturas, los clics ni los retrasos temporales como confirmaciones de entrega o fallos definitivos.

    private normalizarTipoEventoBrevo(
        valor: unknown
    ): string | null {

        if (typeof valor !== 'string') {
            return null;
        }

        const tipo = valor
            .trim()
            .toLowerCase()
            .replace(/[_-]/g, '');

        switch (tipo) {

            case 'request':
            case 'sent':
                return 'request';

            case 'delivered':
                return 'delivered';

            case 'hardbounce':
                return 'hardbounce';

            case 'blocked':
                return 'blocked';

            case 'invalid':
            case 'invalidemail':
                return 'invalid';

            default:
                return null;
        }
    }


    // Obtener las etiquetas de identificación de un evento.
    // Brevo puede incluir las etiquetas en un array o en una representación textual.
    // No utilizar datos del asunto ni del contenido del correo para identificar el intento.

    private obtenerEtiquetasEventoBrevo(
        evento: Record<string, unknown>
    ): string[] {

        const etiquetas = new Set<string>();

        const incorporarEtiquetas = (
            valor: unknown
        ): void => {

            if (Array.isArray(valor)) {

                for (const etiqueta of valor) {

                    if (
                        typeof etiqueta === 'string' &&
                        etiqueta.length <= 255
                    ) {
                        etiquetas.add(etiqueta);
                    }
                }

                return;
            }


            if (
                typeof valor !== 'string' ||
                valor.length > 8192
            ) {
                return;
            }


            try {

                const resultado: unknown = JSON.parse(valor);

                if (Array.isArray(resultado)) {

                    for (const etiqueta of resultado) {

                        if (
                            typeof etiqueta === 'string' &&
                            etiqueta.length <= 255
                        ) {
                            etiquetas.add(etiqueta);
                        }
                    }

                    return;
                }

            } catch {

                // La etiqueta también puede recibirse como un texto individual
            }


            if (valor.length <= 255) {
                etiquetas.add(valor);
            }
        };


        incorporarEtiquetas(evento.tags);

        incorporarEtiquetas(evento.tag);

        return Array.from(etiquetas);
    }


    // Validar los datos operativos recibidos desde Brevo.
    // Utilizar el timestamp del evento en lugar de interpretar fechas textuales dependientes de la zona horaria.
    // No sustituir una fecha de entrega desconocida por la fecha de recepción del webhook.

    private normalizarEventoBrevo(
        contenido: unknown
    ): EventoTransaccionalBrevo | null {

        if (
            contenido === null ||
            typeof contenido !== 'object' ||
            Array.isArray(contenido)
        ) {

            throw new BadRequestException(
                'El formato del evento no es válido.'
            );
        }


        const evento =
            contenido as Record<string, unknown>;


        const tipoEvento =
            this.normalizarTipoEventoBrevo(evento.event);


        // Ignorar los eventos que no intervienen en la resolución del estado de envío
        if (tipoEvento === null) {
            return null;
        }


        const referenciaProveedor =
            evento['message-id'];

        const correoDestinatario =
            evento.email;

        const timestamp =
            evento.ts_event ?? evento.ts;


        if (
            typeof referenciaProveedor !== 'string' ||
            referenciaProveedor.trim().length === 0 ||
            referenciaProveedor.length > 255 ||

            typeof correoDestinatario !== 'string' ||
            correoDestinatario.trim().length === 0 ||
            correoDestinatario.length > 254 ||

            typeof timestamp !== 'number' ||
            !Number.isSafeInteger(timestamp) ||
            timestamp <= 0
        ) {

            throw new BadRequestException(
                'Los datos operativos del evento no son válidos.'
            );
        }


        const ocurridoEn = new Date(timestamp * 1000);


        if (!Number.isFinite(ocurridoEn.getTime())) {

            throw new BadRequestException(
                'La fecha del evento no es válida.'
            );
        }


        return {

            tipoEvento,

            referenciaProveedor:
                referenciaProveedor.trim(),

            correoDestinatario:
                correoDestinatario.trim().toLowerCase(),

            etiquetas:
                this.obtenerEtiquetasEventoBrevo(evento),

            ocurridoEn
        };
    }


    // Identificar los eventos correspondientes a comunicaciones personales mediante la referencia del proveedor o la etiqueta del intento.
    // Comprobar el correo congelado del destinatario y descartar identificadores contradictorios.
    // No asociar automáticamente eventos a intentos cancelados antes de realizar el envío.
    private async identificarIntentoComunicacionEventoBrevo(
        evento: EventoTransaccionalBrevo
    ) {

        const seleccionarIntento = {

            id: true,

            comunicacion_id: true,

            estado: true,

            referencia_proveedor: true,

            iniciado_en: true,

            codigo_error: true,

            comunicaciones_lote: {

                select: {

                    destinatario_correo: true,

                    solicitud_id: true,

                    solicitudes_activacion: {

                        select: {
                            administrador_id: true
                        }
                    }
                }
            }

        } as const;


        const intentoPorReferencia =
            await this.prisma.intentos_envio.findFirst({

                where: {

                    referencia_proveedor:
                        evento.referenciaProveedor
                },

                select: seleccionarIntento
            });


        const identificadores = Array.from(

            new Set(

                evento.etiquetas

                    .filter(
                        etiqueta =>
                            etiqueta.startsWith('intento-')
                    )

                    .map(
                        etiqueta =>
                            etiqueta.substring('intento-'.length)
                    )

                    .filter(
                        identificador =>
                            this.esUuidValido(identificador)
                    )

                    .map(
                        identificador =>
                            identificador.toLowerCase()
                    )
            )
        );


        if (identificadores.length > 1) {

            this.logger.warn(
                'Evento de comunicación con identificadores de intento contradictorios.'
            );

            return null;
        }


        let intento = intentoPorReferencia;


        if (identificadores.length === 1) {


            if (

                intentoPorReferencia !== null &&

                intentoPorReferencia.id !== identificadores[0]

            ) {

                return null;
            }


            if (intento === null) {

                intento =
                    await this.prisma.intentos_envio.findUnique({

                        where: {
                            id: identificadores[0]
                        },

                        select: seleccionarIntento
                    });
            }
        }


        if (!intento) {
            return null;
        }


        // No aceptar eventos identificados expresamente como avisos de seguridad
        if (
            evento.etiquetas.includes('aviso-activacion')
        ) {
            return null;
        }


        if (

            intento.comunicaciones_lote
                .destinatario_correo
                .trim()
                .toLowerCase() !==
            evento.correoDestinatario ||

            (

                intento.referencia_proveedor !== null &&

                intento.referencia_proveedor !==
                evento.referenciaProveedor
            ) ||

            intento.estado === 'cancelado' ||

            intento.codigo_error === 'BREVO_HTTP_429'

        ) {

            this.logger.warn(
                'Evento de Brevo incompatible con el intento de comunicación registrado.'
            );

            return null;
        }


        const ahora =
            await this.obtenerHoraPostgre();


        // Admitir un margen máximo de cinco minutos por posibles diferencias entre los relojes
        const margenTemporalMs =
            5 * this.minutoMs;


        if (

            evento.ocurridoEn.getTime() <

            intento.iniciado_en.getTime() -
            margenTemporalMs ||

            evento.ocurridoEn.getTime() >

            ahora.getTime() +
            margenTemporalMs

        ) {

            this.logger.warn(
                'La fecha del evento de comunicación no es coherente.'
            );

            return null;
        }


        return intento;
    }



    // Identificar el intento al que corresponde un evento de Brevo.
    // Utilizar la referencia del proveedor cuando ya esté registrada.
    // Permitir la recuperación mediante la etiqueta propia del intento cuando no se hubiera podido guardar la respuesta original de Brevo.
    // Comprobar siempre el correo registrado en el intento y no el correo actual de la cuenta administradora.
    private async identificarIntentoEventoBrevo(
        evento: EventoTransaccionalBrevo
    ) {

        const intentoPorReferencia =
            await this.prisma.intentos_envio_avisos_activacion.findFirst({

                where: {
                    referencia_proveedor: evento.referenciaProveedor
                },

                select: {
                    id: true,
                    aviso_id: true,
                    correo_destinatario: true,
                    referencia_proveedor: true,
                    estado: true,
                    iniciado_en: true,
                    codigo_error: true
                }
            });


        const identificadores = evento.etiquetas

            .filter(
                etiqueta => etiqueta.startsWith('intento-')
            )

            .map(
                etiqueta => etiqueta.substring('intento-'.length)
            )

            .filter(
                identificador => this.esUuidValido(identificador)
            );


        const identificadoresUnicos =
            Array.from(new Set(identificadores));


        // No resolver automáticamente eventos que contienen identificadores de intentos contradictorios
        if (identificadoresUnicos.length > 1) {

            this.logger.warn(
                'Se ha recibido un evento de Brevo con identificadores de intento contradictorios.'
            );

            return null;
        }


        let intento = intentoPorReferencia;


        if (identificadoresUnicos.length === 1) {

            const intentoPorEtiqueta =
                await this.prisma.intentos_envio_avisos_activacion.findUnique({

                    where: {
                        id: identificadoresUnicos[0]
                    },

                    select: {
                        id: true,
                        aviso_id: true,
                        correo_destinatario: true,
                        referencia_proveedor: true,
                        estado: true,
                        iniciado_en: true,
                        codigo_error: true
                    }
                });


            if (
                intentoPorReferencia &&
                intentoPorReferencia.id !== identificadoresUnicos[0]
            ) {

                this.logger.warn(
                    'La referencia de Brevo y la etiqueta del intento no coinciden.'
                );

                return null;
            }


            if (!intento) {
                intento = intentoPorEtiqueta;
            }
        }


        // Ignorar los eventos que no correspondan a un intento registrado de aviso de activación
        if (!intento) {
            return null;
        }


        if (
            intento.correo_destinatario.trim().toLowerCase() !==
            evento.correoDestinatario
        ) {

            this.logger.warn(
                'El correo del evento de Brevo no coincide con el intento registrado.'
            );

            return null;
        }


        if (
            intento.referencia_proveedor !== null &&
            intento.referencia_proveedor !== evento.referenciaProveedor
        ) {

            this.logger.warn(
                'La referencia del evento de Brevo no coincide con la referencia registrada.'
            );

            return null;
        }


        // No asociar eventos automáticamente a intentos cancelados antes del envío o rechazados expresamente por restricciones de frecuencia
        if (
            intento.estado === 'cancelado' ||
            intento.codigo_error === 'BREVO_HTTP_429'
        ) {

            this.logger.warn(
                'Se ha recibido un evento asociado a un intento sin envío efectivo.'
            );

            return null;
        }


        // Admitir un pequeño margen de diferencia entre los relojes del proveedor y PostgreSQL
        const margenTemporalMs = 5 * this.minutoMs;

        if (
            evento.ocurridoEn.getTime() <
            intento.iniciado_en.getTime() - margenTemporalMs
        ) {

            this.logger.warn(
                'La fecha del evento de Brevo es anterior al intento registrado.'
            );

            return null;
        }


        return intento;
    }


    // Generar una clave estable para identificar las recepciones duplicadas del mismo evento
    private calcularClaveEventoBrevo(
        evento: EventoTransaccionalBrevo,
        intentoId: string
    ): string {

        return createHash('sha256')

            .update(
                JSON.stringify([
                    'aviso_activacion',
                    intentoId,
                    evento.referenciaProveedor,
                    evento.tipoEvento,
                    evento.ocurridoEn.toISOString()
                ])
            )

            .digest('hex');
    }



    // Registrar un evento de comunicación personal antes de actualizar sus estados.
    // Utilizar una clave independiente de la utilizada para los avisos de seguridad.
    // No almacenar el contenido del correo ni el cuerpo completo del webhook.
    private async registrarEventoComunicacionBrevo(

        evento: EventoTransaccionalBrevo,

        intentoId: string

    ): Promise<string> {


        const claveIdempotencia =
            createHash('sha256')

                .update(

                    JSON.stringify([

                        'comunicacion_despedida',

                        intentoId,

                        evento.referenciaProveedor,

                        evento.tipoEvento,

                        evento.ocurridoEn.toISOString()
                    ])
                )

                .digest('hex');


        const resultado =
            await this.prisma.$queryRaw<Array<{

                id: string;

            }>>`

            INSERT INTO public.eventos_brevo (

                clave_idempotencia,

                tipo_comunicacion,

                intento_comunicacion_id,

                referencia_proveedor,

                tipo_evento,

                ocurrido_en
            )

            VALUES (

                ${claveIdempotencia},

                'comunicacion_despedida',

                ${intentoId}::uuid,

                ${evento.referenciaProveedor},

                ${evento.tipoEvento},

                ${evento.ocurridoEn}::timestamptz
            )

            ON CONFLICT (clave_idempotencia)

            DO UPDATE SET

                clave_idempotencia =
                    EXCLUDED.clave_idempotencia

            RETURNING id

        `;


        const id = resultado[0]?.id;


        if (!this.esUuidValido(id)) {

            throw new Error(
                'No se ha podido registrar el evento de comunicación de Brevo.'
            );
        }


        return id;
    }


    // Registrar el evento antes de intentar actualizar el estado del aviso.
    // Si el evento ya existe, recuperar su identificador sin crear otro registro.
    // Conservar los eventos pendientes cuando se produzca una interrupción durante su procesamiento.
    private async registrarEventoBrevo(
        evento: EventoTransaccionalBrevo,
        intentoId: string
    ): Promise<string> {

        const claveIdempotencia =
            this.calcularClaveEventoBrevo(
                evento,
                intentoId
            );


        const resultado =
            await this.prisma.$queryRaw<{
                id: string;
            }[]>`

        INSERT INTO public.eventos_brevo (

            clave_idempotencia,

            tipo_comunicacion,

            intento_aviso_id,

            referencia_proveedor,

            tipo_evento,

            ocurrido_en

        )

        VALUES (

            ${claveIdempotencia},

            'aviso_activacion',

            ${intentoId}::uuid,

            ${evento.referenciaProveedor},

            ${evento.tipoEvento},

            ${evento.ocurridoEn}::timestamptz

        )

        ON CONFLICT (clave_idempotencia)

        DO UPDATE SET

            clave_idempotencia =
                EXCLUDED.clave_idempotencia

        RETURNING id

    `;


        const id = resultado[0]?.id;


        if (!this.esUuidValido(id)) {

            throw new Error(
                'No se ha podido registrar el evento de Brevo.'
            );
        }


        return id;
    }


    // Procesar un evento previamente registrado en PostgreSQL.
    // Reutilizar los procedimientos existentes de aceptación, entrega y fallo confirmado.
    // Marcar el evento como procesado únicamente después de comprobar el resultado persistido.

    private async procesarEventoBrevoRegistrado(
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
            evento.tipo_comunicacion !== 'aviso_activacion' ||
            evento.intento_aviso_id === null
        ) {
            return;
        }


        const intento =
            await this.prisma.intentos_envio_avisos_activacion.findUnique({

                where: {
                    id: evento.intento_aviso_id
                },

                select: {
                    id: true,
                    aviso_id: true,
                    estado: true,
                    codigo_error: true,
                    correo_destinatario: true,
                    referencia_proveedor: true,
                    entregado_en: true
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
                intento.referencia_proveedor !== evento.referencia_proveedor
            )
        ) {

            throw new Error(
                'El evento de Brevo presenta una inconsistencia con el intento registrado.'
            );
        }


        switch (evento.tipo_evento) {

            case 'request':

                await this.registrarAceptacionBrevo(
                    intento.aviso_id,
                    intento.id,
                    evento.referencia_proveedor
                );

                break;


            case 'delivered':

                await this.registrarEntregaConfirmadaBrevo(
                    intento.aviso_id,
                    intento.id,
                    evento.referencia_proveedor,
                    intento.correo_destinatario,
                    evento.ocurrido_en
                );

                break;


            case 'hardbounce':
            case 'blocked':
            case 'invalid':

                // Una entrega previamente confirmada tiene prioridad sobre un evento de fallo posterior
                if (intento.entregado_en === null) {

                    if (intento.referencia_proveedor === null) {

                        await this.registrarAceptacionBrevo(
                            intento.aviso_id,
                            intento.id,
                            evento.referencia_proveedor
                        );
                    }


                    await this.registrarFalloConfirmadoBrevo(
                        intento.aviso_id,
                        intento.id,
                        `BREVO_${evento.tipo_evento.toUpperCase()}`
                    );
                }

                break;


            default:

                throw new Error(
                    'El tipo de evento registrado no está contemplado.'
                );
        }


        // Comprobar que la operación correspondiente al evento ha quedado registrada en PostgreSQL
        const intentoActualizado =
            await this.prisma.intentos_envio_avisos_activacion.findUnique({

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


        const resultadoRegistrado =

            intentoActualizado.referencia_proveedor ===
            evento.referencia_proveedor &&

            (
                evento.tipo_evento === 'delivered'

                    ? intentoActualizado.estado === 'entregado' &&
                    intentoActualizado.entregado_en !== null

                    : evento.tipo_evento === 'request'

                        ? intentoActualizado.aceptado_por_brevo_en !== null

                        : (
                            intentoActualizado.estado === 'fallido' &&
                            intentoActualizado.finalizado_en !== null
                        ) ||
                        (
                            intentoActualizado.estado === 'entregado' &&
                            intentoActualizado.entregado_en !== null
                        )
            );


        if (!resultadoRegistrado) {

            throw new Error(
                'No se ha podido confirmar el procesamiento del evento de Brevo.'
            );
        }


        // Registrar la finalización sin sobrescribir la fecha establecida por otro procesamiento concurrente
        await this.prisma.eventos_brevo.updateMany({

            where: {
                id: eventoId,
                procesado_en: null
            },

            data: {
                procesado_en: await this.obtenerHoraPostgre()
            }
        });
    }


    // Recibir uno o varios eventos transaccionales autenticados.
    // No registrar información correspondiente a correos que no pertenezcan a los procedimientos de despedida.
    // Conservar los eventos válidos antes de resolver los estados de los intentos.
    async recibirEventosBrevo(
        contenido: unknown
    ): Promise<void> {

        const eventos =
            Array.isArray(contenido)
                ? contenido
                : [contenido];


        if (eventos.length > 100) {

            throw new BadRequestException(
                'El número de eventos recibidos supera el límite permitido.'
            );
        }


        for (const contenidoEvento of eventos) {

            const evento =
                this.normalizarEventoBrevo(contenidoEvento);


            if (!evento) {
                continue;
            }

            // Comprobar si el evento pertenece a una comunicación de despedida
            const intentoComunicacion =
                await this.identificarIntentoComunicacionEventoBrevo(
                    evento
                );

            // Comprobar también si corresponde a un aviso de seguridad
            const intentoAviso =
                await this.identificarIntentoEventoBrevo(
                    evento
                );


            // Comprobar si el evento corresponde a una notificación ordinaria del administrador
            const identificacionNotificacion =
                await this.notificacionesAdministradorService
                    .identificarIntentoNotificacionEventoBrevo(evento);

            const numeroAsociaciones =
                Number(intentoComunicacion !== null) +
                Number(intentoAviso !== null) +
                Number(identificacionNotificacion.estado === 'identificado');

            // No resolver eventos que puedan corresponder a distintos tipos de comunicaciones
            if (
                identificacionNotificacion.estado === 'incompatible' ||
                numeroAsociaciones > 1
            ) {

                this.logger.warn(
                    'Evento de Brevo con una asociación de intentos ambigua o incompatible.'
                );

                continue;
            }

            // Procesar las notificaciones ordinarias mediante su servicio
            if (identificacionNotificacion.estado === 'identificado') {

                await this.notificacionesAdministradorService
                    .procesarEventoNotificacionBrevo(
                        evento,
                        identificacionNotificacion.notificacionId,
                        identificacionNotificacion.intentoId
                    );

                continue;
            }

            // No procesar como otro tipo de comunicación una notificación ordinaria no identificada
            if (
                evento.etiquetas.includes('notificacion-administrador')
            ) {
                continue;
            }



            // Procesar las comunicaciones personales mediante su servicio
            if (intentoComunicacion !== null) {

                const eventoId =
                    await this.registrarEventoComunicacionBrevo(

                        evento,

                        intentoComunicacion.id
                    );


                await this.comunicacionesDespedidaService
                    .procesarEventoComunicacionBrevoRegistrado(
                        eventoId
                    );

                continue;
            }


            // No procesar como aviso de seguridad un evento identificado como comunicación personal
            if (
                evento.etiquetas.includes('comunicacion-despedida')
            ) {
                continue;
            }

            const intento = intentoAviso;


            if (!intento) {
                continue;
            }


            const eventoId =
                await this.registrarEventoBrevo(
                    evento,
                    intento.id
                );


            await this.procesarEventoBrevoRegistrado(eventoId);
        }
    }


    // Recuperar los eventos registrados cuyo procesamiento haya quedado interrumpido.
    // No realizar nuevas peticiones de envío ni nuevas consultas a la API de Brevo.
    // Resolver cada evento de manera independiente para evitar que una incidencia impida procesar los demás.
    private async recuperarEventosBrevoPendientes(): Promise<void> {

        const eventos =
            await this.prisma.eventos_brevo.findMany({

                where: {
                    tipo_comunicacion: 'aviso_activacion',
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

            if (this.servicioDetenido) {
                break;
            }


            try {

                await this.procesarEventoBrevoRegistrado(
                    evento.id
                );

            } catch {

                this.logger.warn(
                    'No se ha podido recuperar un evento pendiente de Brevo.'
                );
            }
        }
    }


    // --------------------------------------------------
    // 19. Gestión de avisos desde superadministración
    // --------------------------------------------------
    // Comprobar que el actor continúa siendo un superadministrador activo antes de acceder a las operaciones privadas
    private async comprobarActorSuperadministrador(
        actorId: string
    ): Promise<void> {

        if (!this.esUuidValido(actorId)) {

            throw new ForbiddenException(
                'El identificador del actor no es válido.'
            );
        }

        const actor = await this.prisma.cuentas.findUnique({
            where: {
                id: actorId
            },
            select: {
                rol: true,
                estado: true
            }
        });

        if (
            !actor ||
            actor.rol !== 'superadministrador' ||
            actor.estado !== 'activa'
        ) {

            throw new ForbiddenException(
                'No tienes permisos para realizar esta operación.'
            );
        }
    }


    // Validar la paginación de las consultas realizadas desde el panel de superadministración
    private obtenerPaginacionSuperadministracion(
        pagina: number,
        tamanoPagina = 50
    ) {

        const desplazamiento =
            (pagina - 1) * tamanoPagina;

        if (
            !Number.isSafeInteger(pagina) ||
            pagina < 1 ||
            !Number.isSafeInteger(desplazamiento)
        ) {

            throw new BadRequestException(
                'La página solicitada no es válida.'
            );
        }

        return {
            pagina,
            tamanoPagina,
            desplazamiento
        };
    }


    // Consultar los avisos de seguridad de la plataforma.
    // Permitir filtrar por cuenta administradora y estado de envío.
    // No devolver mensajes privados, información de ceremonias ni credenciales.
    async listarAvisosSuperadministrador(
        actorId: string,
        pagina = 1,
        estado?: string,
        administradorId?: string
    ) {

        await this.comprobarActorSuperadministrador(actorId);

        const paginacion =
            this.obtenerPaginacionSuperadministracion(pagina);


        const estadosPermitidos = [
            'pendiente',
            'en_proceso',
            'aceptado_brevo',
            'pendiente_confirmacion',
            'reintento_programado',
            'entregado',
            'fallido_definitivo',
            'cancelado'
        ];


        if (
            estado !== undefined &&
            !estadosPermitidos.includes(estado)
        ) {

            throw new BadRequestException(
                'El estado de envío solicitado no es válido.'
            );
        }


        if (
            administradorId !== undefined &&
            !this.esUuidValido(administradorId)
        ) {

            throw new BadRequestException(
                'El identificador del administrador no es válido.'
            );
        }


        const filtro: Prisma.avisos_activacion_administradorWhereInput = {

            ...(estado === undefined
                ? {}
                : {
                    estado_envio: estado
                }),

            solicitudes_activacion: {

                ...(administradorId === undefined
                    ? {}
                    : {
                        administrador_id: administradorId
                    }),

                cuentas: {
                    rol: 'administrador'
                }
            }
        };


        const [total, avisos] =
            await Promise.all([

                this.prisma.avisos_activacion_administrador.count({
                    where: filtro
                }),

                this.prisma.avisos_activacion_administrador.findMany({

                    where: filtro,

                    skip: paginacion.desplazamiento,

                    take: paginacion.tamanoPagina,

                    orderBy: [
                        { creado_en: 'desc' },
                        { id: 'desc' }
                    ],

                    select: {

                        id: true,

                        solicitud_id: true,

                        tipo_aviso: true,

                        secuencia: true,

                        estado_envio: true,

                        numero_intentos_automaticos: true,

                        numero_intentos_manuales: true,

                        primer_intento_en: true,

                        proximo_intento_en: true,

                        entregado_en: true,

                        cancelado_en: true,

                        creado_en: true,

                        actualizado_en: true,

                        solicitudes_activacion: {

                            select: {

                                id: true,

                                estado: true,

                                administrador_id: true,

                                cuentas: {
                                    select: {
                                        id: true,
                                        estado: true
                                    }
                                }
                            }
                        },

                        _count: {
                            select: {
                                intentos_envio_avisos_activacion: true
                            }
                        }
                    }
                })
            ]);


        return {

            modoFuncionamiento: this.configuracionModo.modo,

            maximoIntentosAutomaticos: this.maximoIntentosAutomaticos,

            maximoIntentosTotales:
                this.configuracionModo.maximoIntentosTotalesAvisos,

            registros: avisos.map(aviso => ({

                ...aviso,

                // Conservar la estructura de la respuesta sin exponer los datos personales del administrador
                solicitudes_activacion: {
                    ...aviso.solicitudes_activacion,

                    cuentas: {
                        ...aviso.solicitudes_activacion.cuentas,
                        nombre: null,
                        apellidos: null,
                        correo: null
                    }
                },

                quedanIntentosTotales:
                    this.quedanIntentosTotalesDisponibles(
                        aviso.numero_intentos_automaticos,
                        aviso.numero_intentos_manuales
                    ),

                // La disponibilidad mostrada en Angular es orientativa y deberá comprobarse nuevamente antes de reservar el intento
                permiteSolicitarReintentoManual:

                    [
                        'reintento_programado',
                        'pendiente_confirmacion',
                        'fallido_definitivo',
                        'aceptado_brevo'
                    ].includes(aviso.estado_envio) &&

                    aviso.cancelado_en === null &&

                    aviso.entregado_en === null &&

                    aviso.solicitudes_activacion.cuentas.estado === 'activa' &&

                    (
                        (
                            aviso.tipo_aviso === 'solicitud_activacion' &&
                            aviso.solicitudes_activacion.estado === 'pendiente_validacion'
                        ) ||
                        (
                            [
                                'confirmacion_activacion',
                                'reactivacion_periodo_seguridad'
                            ].includes(aviso.tipo_aviso) &&
                            aviso.solicitudes_activacion.estado === 'periodo_seguridad'
                        )
                    ) &&

                    this.quedanIntentosTotalesDisponibles(
                        aviso.numero_intentos_automaticos,
                        aviso.numero_intentos_manuales
                    )
            })),

            total,

            pagina: paginacion.pagina,

            tamanoPagina: paginacion.tamanoPagina,

            totalPaginas: Math.max(
                1,
                Math.ceil(total / paginacion.tamanoPagina)
            )
        };
    }


    // Consultar el historial de intentos automáticos y manuales de un aviso de seguridad
    async listarIntentosAvisoSuperadministrador(
        actorId: string,
        avisoId: string,
        pagina = 1
    ) {

        await this.comprobarActorSuperadministrador(actorId);

        const paginacion =
            this.obtenerPaginacionSuperadministracion(pagina);


        if (!this.esUuidValido(avisoId)) {

            throw new BadRequestException(
                'El identificador del aviso no es válido.'
            );
        }


        const aviso =
            await this.prisma.avisos_activacion_administrador.findUnique({

                where: {
                    id: avisoId
                },

                select: {
                    id: true,
                    solicitud_id: true,
                    tipo_aviso: true,
                    estado_envio: true,
                    numero_intentos_automaticos: true,
                    numero_intentos_manuales: true,
                    proximo_intento_en: true,
                    entregado_en: true,
                    cancelado_en: true
                }
            });


        if (!aviso) {

            throw new NotFoundException(
                'No se ha encontrado el aviso de seguridad.'
            );
        }


        const filtro = {
            aviso_id: avisoId
        };


        const [total, registros] =
            await Promise.all([

                this.prisma.intentos_envio_avisos_activacion.count({
                    where: filtro
                }),

                this.prisma.intentos_envio_avisos_activacion.findMany({

                    where: filtro,

                    skip: paginacion.desplazamiento,

                    take: paginacion.tamanoPagina,

                    orderBy: {
                        numero_intento: 'desc'
                    },

                    select: {

                        id: true,

                        aviso_id: true,

                        numero_intento: true,

                        tipo_intento: true,

                        actor_id: true,

                        estado: true,

                        referencia_proveedor: true,

                        iniciado_en: true,

                        aceptado_por_brevo_en: true,

                        entregado_en: true,

                        finalizado_en: true,

                        codigo_error: true
                    }
                })
            ]);


        return {

            aviso,

            // No exponer el correo utilizado para enviar cada aviso de seguridad
            registros: registros.map(registro => ({
                ...registro,
                correo_destinatario: null
            })),

            total,

            pagina: paginacion.pagina,

            tamanoPagina: paginacion.tamanoPagina,

            totalPaginas: Math.max(
                1,
                Math.ceil(total / paginacion.tamanoPagina)
            )
        };
    }


    // Consultar los eventos registrados de Brevo asociados a un intento de envío de un aviso de seguridad
    async listarEventosIntentoAvisoSuperadministrador(
        actorId: string,
        intentoId: string,
        pagina = 1
    ) {

        await this.comprobarActorSuperadministrador(actorId);

        const paginacion =
            this.obtenerPaginacionSuperadministracion(pagina);


        if (!this.esUuidValido(intentoId)) {

            throw new BadRequestException(
                'El identificador del intento no es válido.'
            );
        }


        const intento =
            await this.prisma.intentos_envio_avisos_activacion.findUnique({

                where: {
                    id: intentoId
                },

                select: {
                    id: true,
                    aviso_id: true,
                    numero_intento: true,
                    tipo_intento: true,
                    estado: true
                }
            });


        if (!intento) {

            throw new NotFoundException(
                'No se ha encontrado el intento de envío.'
            );
        }


        const filtro = {
            tipo_comunicacion: 'aviso_activacion',
            intento_aviso_id: intentoId
        };


        const [total, registros] =
            await Promise.all([

                this.prisma.eventos_brevo.count({
                    where: filtro
                }),

                this.prisma.eventos_brevo.findMany({

                    where: filtro,

                    skip: paginacion.desplazamiento,

                    take: paginacion.tamanoPagina,

                    orderBy: [
                        { ocurrido_en: 'desc' },
                        { id: 'desc' }
                    ],

                    select: {
                        id: true,
                        tipo_comunicacion: true,
                        intento_aviso_id: true,
                        referencia_proveedor: true,
                        tipo_evento: true,
                        ocurrido_en: true,
                        recibido_en: true,
                        procesado_en: true
                    }
                })
            ]);


        return {

            intento,

            registros,

            total,

            pagina: paginacion.pagina,

            tamanoPagina: paginacion.tamanoPagina,

            totalPaginas: Math.max(
                1,
                Math.ceil(total / paginacion.tamanoPagina)
            )
        };
    }


    // Solicitar un reintento manual de envío de un aviso de seguridad.
    // Reutilizar la reserva transaccional, el control de cuota y el procedimiento común de envío.
    // La identidad del actor procede de una sesión verificada por el backend y no de los datos enviados desde Angular.
    async solicitarReintentoManualSuperadministrador(
        actorId: string,
        avisoId: string
    ) {

        await this.comprobarActorSuperadministrador(actorId);


        if (!this.esUuidValido(avisoId)) {

            throw new BadRequestException(
                'El identificador del aviso no es válido.'
            );
        }


        // Impedir los envíos manuales mientras el procesamiento de avisos permanezca deshabilitado
        if (!this.procesamientoAutomaticoHabilitado()) {

            throw new ServiceUnavailableException(
                'El servicio de envío de avisos de seguridad está deshabilitado.'
            );
        }


        // Comprobar la disponibilidad del servicio antes de consumir un intento o reservar cuota
        if (!await this.enviosAvisosDisponibles()) {

            throw new ServiceUnavailableException(
                'El servicio de envío de avisos no está disponible temporalmente.'
            );
        }


        let enlace: string;

        try {

            enlace = this.obtenerEnlaceAvisos();

        } catch {

            throw new ServiceUnavailableException(
                'La configuración del servicio de avisos no es válida.'
            );
        }


        // Comprobar que existe el aviso solicitado antes de intentar reservarlo
        const aviso =
            await this.prisma.avisos_activacion_administrador.findUnique({

                where: {
                    id: avisoId
                },

                select: {
                    id: true
                }
            });


        if (!aviso) {

            throw new NotFoundException(
                'No se ha encontrado el aviso de seguridad.'
            );
        }


        // Reservar el intento manual bajo los mismos bloqueos y restricciones que utilizan los intentos automáticos
        const reserva =
            await this.reservarIntentoEnvio(
                avisoId,
                'manual',
                actorId
            );


        if (!reserva) {

            throw new ConflictException(
                'El aviso ya no reúne las condiciones necesarias para solicitar un reintento.'
            );
        }


        if (reserva.cuotaAgotada) {

            throw new ServiceUnavailableException({
                mensaje: 'No hay cuota disponible para realizar nuevos envíos de avisos de seguridad.',
                codigo: 'CUOTA_AVISOS_NO_DISPONIBLE',
                disponibleDesde: reserva.periodoFin
            });
        }


        // Utilizar el procedimiento común de envío para evitar diferencias entre los intentos automáticos y manuales
        const resultado =
            await this.ejecutarIntentoReservado(
                reserva,
                enlace
            );


        // Recuperar el estado persistido del intento y del aviso después de completar el procesamiento
        const [intentoActual, avisoActual] =
            await Promise.all([

                this.prisma.intentos_envio_avisos_activacion.findUnique({

                    where: {
                        id: reserva.intentoId
                    },

                    select: {
                        id: true,
                        numero_intento: true,
                        tipo_intento: true,
                        estado: true,
                        codigo_error: true,
                        iniciado_en: true,
                        aceptado_por_brevo_en: true,
                        entregado_en: true,
                        finalizado_en: true
                    }
                }),

                this.prisma.avisos_activacion_administrador.findUnique({

                    where: {
                        id: avisoId
                    },

                    select: {
                        id: true,
                        estado_envio: true,
                        numero_intentos_automaticos: true,
                        numero_intentos_manuales: true,
                        proximo_intento_en: true,
                        entregado_en: true,
                        actualizado_en: true
                    }
                })
            ]);


        if (!intentoActual || !avisoActual) {

            throw new ServiceUnavailableException(
                'No se ha podido recuperar el resultado del intento manual.'
            );
        }


        // Informar del estado real del intento sin interpretar la aceptación de Brevo como una entrega confirmada
        return {

            mensaje: 'Se ha procesado la solicitud de reintento manual.',

            resultado,

            intento: intentoActual,

            aviso: avisoActual
        };
    }

}