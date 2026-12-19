import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { CorreoService, ErrorEnvioAvisoActivacion, type ResultadoConsultaAvisoBrevo } from './correo.service';
import { CuotasBrevoService } from './cuotas-brevo.service';
import { obtenerUrlBackofficeAutomatica } from '../configuracion/urls-backoffice';
import { obtenerConfiguracionModoFuncionamiento, type ConfiguracionModoFuncionamiento } from '../configuracion/modo-funcionamiento';
import {
    BREVO_INTERVALO_REINTENTOS_NOTIFICACIONES_MS, BREVO_PLAZO_CONSERVACION_CORREO_NOTIFICACIONES_MS, BREVO_ESPERA_MINIMA_CONFIRMACION_MS, BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS, BREVO_MARGEN_AUTORIZACION_ENVIO_MS, BREVO_BLOQUEO_HTTP_429_MS, BREVO_TIEMPO_RECUPERACION_INTENTO_MS, BREVO_INTERVALO_CONSULTAS_NOTIFICACIONES_MS, BREVO_TIEMPO_MINIMO_CONSULTA_MS
} from '../configuracion/tiempos-brevo';
import { createHash } from 'node:crypto';

import { bloquearCuentaActiva } from '../cuentas/bloqueo-cuentas';
import { comprobarAccesoPrivadoPermitido } from '../cuentas/acceso-privado-cuentas';
import { caducarAsignacionPendiente } from '../invitaciones-lanzadores/caducidad-invitaciones-lanzadores';

// Datos necesarios para autorizar un intento reservado
type ReservaEnvioNotificacionAdministrador = {
    notificacionId: string;
    intentoId: string;
    periodoFinCuota: Date | null;
};


// Resultado de la petición de envío realizada a Brevo
type ResultadoEnvioNotificacionAdministrador =
    | {
        tipo: 'aceptado';
        referenciaProveedor: string;
    }
    | {
        tipo: 'fallo_confirmado' | 'resultado_incierto';
        codigoError: string;
    };


// Datos operativos de un evento transaccional previamente normalizado
type EventoNotificacionAdministradorBrevo = {

    tipoEvento: string;

    referenciaProveedor: string;

    correoDestinatario: string;

    etiquetas: string[];

    ocurridoEn: Date;
};


// Resultado de la identificación de un intento de notificación
type IdentificacionEventoNotificacion =
    | {
        estado: 'no_identificado' | 'incompatible';
    }
    | {
        estado: 'identificado';
        notificacionId: string;
        intentoId: string;
    };


// Resultados verificados mediante eventos o consultas a Brevo
type ResultadoNotificacionVerificado =
    | {
        estado: 'aceptado';
        referenciaProveedor: string;
    }
    | {
        estado: 'entregado';
        referenciaProveedor: string;
        entregadoEn: Date;
    }
    | {
        estado: 'fallo_confirmado';
        referenciaProveedor: string;
        codigoError: string;
    };


// Datos necesarios para consultar el resultado de un intento previamente reservado
type ReservaConsultaNotificacionAdministrador = {

    notificacionId: string;

    intentoId: string;

    referenciaProveedor: string | null;

    correoDestinatario: string;

    limiteConservacion: Date;

    fechaReserva: Date | null;
};

@Injectable()
export class NotificacionesAdministradorService {

    private readonly logger = new Logger(
        NotificacionesAdministradorService.name
    );

    private readonly configuracionModo:
        ConfiguracionModoFuncionamiento;

    // Protección temporal adicional mientras se registra el bloqueo en Postgre
    private bloqueoLocalEnviosHasta = 0;

    // Impedir ejecuciones simultáneas en una misma instancia del backend
    private procesamientoEnCurso = false;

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
    }

    // Tipos de notificación que disponen de una plantilla de correo
    private readonly tiposNotificacionConPlantilla =
        new Set<string>([
            'renuncia_lanzador',
            'invitacion_caducada',
            'perdida_minimo_lanzadores'
        ]);


    // --------------------------------------------------
    // 1. Comprobaciones comunes
    // --------------------------------------------------

    // Obtener la hora de Postgre como referencia común para todas las instancias del backend
    private async obtenerHoraActual(
        tx: Prisma.TransactionClient
    ): Promise<Date> {

        const [resultado] = await tx.$queryRaw<{
            ahora: Date;
        }[]>`
            SELECT clock_timestamp() AS ahora
        `;

        return resultado.ahora;
    }


    // Bloquear primero la cuenta y después la notificación para coordinar las operaciones concurrentes
    private async obtenerNotificacionBloqueada(
        tx: Prisma.TransactionClient,
        notificacionId: string
    ) {

        const notificacion =
            await tx.notificaciones_administrador.findUnique({
                where: {
                    id: notificacionId
                },
                select: {
                    administrador_id: true
                }
            });

        if (!notificacion) {
            return null;
        }

        await tx.$queryRaw`
            SELECT id
            FROM public.cuentas
            WHERE id = ${notificacion.administrador_id}::uuid
            FOR UPDATE
        `;

        await tx.$queryRaw`
            SELECT id
            FROM public.notificaciones_administrador
            WHERE id = ${notificacionId}::uuid
            FOR UPDATE
        `;

        return tx.notificaciones_administrador.findUnique({
            where: {
                id: notificacionId
            }
        });
    }


    // Obtener el plazo común de conservación del correo sin reiniciarlo en los reintentos
    private async obtenerLimiteConservacionCorreo(
        tx: Prisma.TransactionClient,
        notificacionId: string
    ): Promise<Date | null> {

        const primerIntento =
            await tx.intentos_envio_notificaciones_administrador.findFirst({
                where: {
                    notificacion_id: notificacionId,
                    numero_intento: 1
                },
                select: {
                    iniciado_en: true
                }
            });

        if (!primerIntento) {
            return null;
        }

        return new Date(
            primerIntento.iniciado_en.getTime() +
            BREVO_PLAZO_CONSERVACION_CORREO_NOTIFICACIONES_MS
        );
    }


    // Obtener exclusivamente los datos vigentes de una cuenta habilitada para recibir notificaciones ordinarias
    private async obtenerDestinatarioHabilitado(
        tx: Prisma.TransactionClient,
        administradorId: string
    ) {

        const administrador = await tx.cuentas.findUnique({
            where: {
                id: administradorId
            },
            select: {
                nombre: true,
                correo: true,
                rol: true,
                estado: true,
                users: {
                    select: {
                        email: true,
                        email_confirmed_at: true
                    }
                }
            }
        });

        if (
            !administrador ||
            administrador.rol !== 'administrador' ||
            [
                'baja',
                'finalizada',
                'finalizada_con_incidencias'
            ].includes(administrador.estado)
        ) {
            return {
                estado: 'cancelar'
            } as const;
        }

        if (
            administrador.estado !== 'activa' ||
            !administrador.users.email_confirmed_at ||
            !administrador.users.email ||
            administrador.users.email.trim().toLowerCase() !==
            administrador.correo
        ) {
            return {
                estado: 'aplazar'
            } as const;
        }

        // No enviar notificaciones ordinarias mientras exista una activación de despedida en curso
        const activacion = await tx.solicitudes_activacion.findFirst({
            where: {
                administrador_id: administradorId,
                estado: {
                    in: [
                        'pendiente_validacion',
                        'periodo_seguridad',
                        'en_procesamiento',
                        'con_incidencias'
                    ]
                }
            },
            select: {
                id: true
            }
        });

        if (activacion) {
            return {
                estado: 'aplazar'
            } as const;
        }

        return {
            estado: 'habilitado',
            nombre: administrador.nombre,
            correo: administrador.correo
        } as const;
    }

    // --------------------------------------------------
    // 2. Reservar el intento de envío de una notificación
    // --------------------------------------------------
    // Registrar la reserva antes de contactar con Brevo para impedir envíos simultáneos
    private async reservarNotificacionPendiente(
        notificacionId: string
    ): Promise<ReservaEnvioNotificacionAdministrador | null> {

        return this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    notificacionId
                );

            if (
                !notificacion ||
                !this.tiposNotificacionConPlantilla.has(
                    notificacion.tipo_notificacion
                ) ||
                ![
                    'pendiente',
                    'reintento_programado'
                ].includes(notificacion.estado_envio)
            ) {
                return null;
            }

            const ahora = await this.obtenerHoraActual(tx);

            // Comprobar que se ha alcanzado la fecha mínima del siguiente intento
            if (
                notificacion.estado_envio === 'reintento_programado' &&
                (
                    !notificacion.proximo_intento_en ||
                    notificacion.proximo_intento_en.getTime() >
                    ahora.getTime()
                )
            ) {
                return null;
            }

            const intentos =
                await tx.intentos_envio_notificaciones_administrador.findMany({
                    where: {
                        notificacion_id: notificacion.id
                    },
                    orderBy: {
                        numero_intento: 'asc'
                    },
                    select: {
                        numero_intento: true,
                        estado: true,
                        iniciado_en: true,
                        finalizado_en: true
                    }
                });

            const ultimoIntento =
                intentos[intentos.length - 1];

            // Impedir otro intento si no existe un fallo anterior confirmado
            if (
                ultimoIntento &&
                ultimoIntento.estado !== 'fallido'
            ) {
                return null;
            }

            if (
                notificacion.estado_envio === 'pendiente' &&
                intentos.length !== 0
            ) {
                return null;
            }

            if (
                notificacion.estado_envio === 'reintento_programado' &&
                (
                    !ultimoIntento ||
                    !ultimoIntento.finalizado_en ||
                    ultimoIntento.finalizado_en.getTime() +
                    BREVO_INTERVALO_REINTENTOS_NOTIFICACIONES_MS >
                    ahora.getTime()
                )
            ) {
                return null;
            }

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacion.id
                );

            // No iniciar nuevos intentos cuando se ha agotado su número máximo o el plazo de conservación
            if (
                intentos.length >=
                this.configuracionModo.maximoIntentosNotificacionesAdministrador ||
                (
                    intentos.length > 0 &&
                    limiteConservacion === null
                ) ||
                (
                    limiteConservacion !== null &&
                    ahora.getTime() +
                    BREVO_MARGEN_AUTORIZACION_ENVIO_MS >=
                    limiteConservacion.getTime()
                )
            ) {

                await tx.notificaciones_administrador.update({
                    where: {
                        id: notificacion.id
                    },
                    data: {
                        estado_envio: 'fallido',
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });

                return null;
            }

            const destinatario =
                await this.obtenerDestinatarioHabilitado(
                    tx,
                    notificacion.administrador_id
                );

            if (destinatario.estado === 'cancelar') {

                await tx.notificaciones_administrador.update({
                    where: {
                        id: notificacion.id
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

            if (destinatario.estado !== 'habilitado') {
                return null;
            }

            // Reservar la cuota específica de notificaciones ordinarias
            const cuota =
                await this.cuotasBrevoService.reservarNotificacionOrdinaria(
                    tx
                );

            if (!cuota.autorizada) {
                return null;
            }

            const iniciadoEn =
                await this.obtenerHoraActual(tx);

            // Registrar individualmente el intento y conservar temporalmente su destinatario
            const intento =
                await tx.intentos_envio_notificaciones_administrador.create({
                    data: {
                        notificacion_id: notificacion.id,
                        numero_intento:
                            (ultimoIntento?.numero_intento ?? 0) + 1,
                        estado: 'en_proceso',
                        iniciado_en: iniciadoEn,
                        correo_destinatario: destinatario.correo
                    },
                    select: {
                        id: true
                    }
                });

            await tx.notificaciones_administrador.update({
                where: {
                    id: notificacion.id
                },
                data: {
                    estado_envio: 'en_procesamiento',
                    proximo_intento_en: null,
                    actualizado_en: iniciadoEn
                }
            });

            return {
                notificacionId: notificacion.id,
                intentoId: intento.id,
                periodoFinCuota: cuota.periodoFin
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 3. Autorizar el envío reservado
    // --------------------------------------------------

    // Cancelar una reserva que todavía no ha autorizado ninguna petición externa
    private async cancelarReservaNoAutorizada(
        tx: Prisma.TransactionClient,
        reserva: ReservaEnvioNotificacionAdministrador,
        ahora: Date,
        codigoError: string
    ): Promise<void> {

        const cancelacion =
            await tx.intentos_envio_notificaciones_administrador.updateMany({
                where: {
                    id: reserva.intentoId,
                    notificacion_id: reserva.notificacionId,
                    estado: 'en_proceso',
                    autorizado_en: null
                },
                data: {
                    estado: 'cancelado',
                    codigo_error: codigoError,
                    finalizado_en: ahora,
                    correo_destinatario: null
                }
            });

        if (cancelacion.count !== 1) {
            return;
        }

        await tx.notificaciones_administrador.updateMany({
            where: {
                id: reserva.notificacionId,
                estado_envio: 'en_procesamiento'
            },
            data: {
                estado_envio: 'cancelado',
                cancelado_en: ahora,
                actualizado_en: ahora
            }
        });
    }


    // Comprobar las condiciones vigentes inmediatamente antes de autorizar la petición externa
    private async autorizarEnvioNotificacion(
        reserva: ReservaEnvioNotificacionAdministrador
    ) {

        return this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    reserva.notificacionId
                );

            if (!notificacion) {
                return null;
            }

            const intento =
                await tx.intentos_envio_notificaciones_administrador.findFirst({
                    where: {
                        id: reserva.intentoId,
                        notificacion_id: reserva.notificacionId,
                        estado: 'en_proceso',
                        autorizado_en: null
                    }
                });

            if (!intento) {
                return null;
            }

            const destinatario =
                await this.obtenerDestinatarioHabilitado(
                    tx,
                    notificacion.administrador_id
                );

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacion.id
                );

            // Comprobar el bloqueo de envíos mediante la misma transacción
            const [bloqueo] = await tx.$queryRaw<{
                activo: boolean;
            }[]>`
                SELECT EXISTS (
                    SELECT 1
                    FROM public.cuotas_consumo_brevo
                    WHERE tipo_consumo = 'bloqueo_envios_avisos'
                    AND periodo_inicio = '1970-01-01T00:00:00Z'::timestamptz
                    AND periodo_fin > clock_timestamp()
                ) AS activo
            `;

            const ahora = await this.obtenerHoraActual(tx);

            if (
                notificacion.estado_envio !== 'en_procesamiento' ||
                destinatario.estado !== 'habilitado' ||
                destinatario.correo !== intento.correo_destinatario ||
                !limiteConservacion ||
                bloqueo.activo ||
                ahora.getTime() < this.bloqueoLocalEnviosHasta ||
                ahora.getTime() >=
                intento.iniciado_en.getTime() +
                BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS ||
                ahora.getTime() +
                BREVO_MARGEN_AUTORIZACION_ENVIO_MS >=
                limiteConservacion.getTime() ||
                (
                    reserva.periodoFinCuota !== null &&
                    ahora.getTime() +
                    BREVO_MARGEN_AUTORIZACION_ENVIO_MS >=
                    reserva.periodoFinCuota.getTime()
                )
            ) {

                await this.cancelarReservaNoAutorizada(
                    tx,
                    reserva,
                    ahora,
                    'ENVIO_NO_AUTORIZADO'
                );

                return null;
            }

            const autorizacion =
                await tx.intentos_envio_notificaciones_administrador.updateMany({
                    where: {
                        id: intento.id,
                        estado: 'en_proceso',
                        autorizado_en: null
                    },
                    data: {
                        autorizado_en: ahora
                    }
                });

            if (autorizacion.count !== 1) {
                return null;
            }

            return {
                notificacionId: notificacion.id,
                intentoId: intento.id,
                tipoNotificacion: notificacion.tipo_notificacion,
                correo: destinatario.correo,
                nombre: destinatario.nombre
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


    // --------------------------------------------------
    // 4. Registrar el resultado de la petición de envío
    // --------------------------------------------------
    private async registrarResultadoEnvio(
        reserva: ReservaEnvioNotificacionAdministrador,
        resultado: ResultadoEnvioNotificacionAdministrador
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    reserva.notificacionId
                );

            if (!notificacion) {
                return;
            }

            const intento =
                await tx.intentos_envio_notificaciones_administrador.findFirst({
                    where: {
                        id: reserva.intentoId,
                        notificacion_id: reserva.notificacionId,
                        autorizado_en: {
                            not: null
                        }
                    }
                });

            if (
                !intento ||
                ![
                    'en_proceso',
                    'incierto'
                ].includes(intento.estado)
            ) {
                return;
            }

            const ahora = await this.obtenerHoraActual(tx);

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacion.id
                );

            const fechaConsulta = new Date(
                ahora.getTime() +
                BREVO_ESPERA_MINIMA_CONFIRMACION_MS
            );

            const notificacionCerrada = [
                'entregado',
                'cancelado'
            ].includes(notificacion.estado_envio);

            const proximaConsulta =
                !notificacionCerrada &&
                    limiteConservacion !== null &&
                    ahora.getTime() < limiteConservacion.getTime()
                    ? intento.estado === 'incierto'
                        ? intento.proxima_consulta_en
                        : fechaConsulta.getTime() < limiteConservacion.getTime()
                            ? fechaConsulta
                            : null
                    : null;

            // Registrar la aceptación de Brevo sin considerarla una entrega efectiva
            if (resultado.tipo === 'aceptado') {

                if (
                    intento.referencia_proveedor !== null &&
                    intento.referencia_proveedor !==
                    resultado.referenciaProveedor
                ) {

                    this.logger.warn(
                        'La referencia de Brevo no coincide con la registrada.'
                    );

                    return;
                }

                const plazoAgotado =
                    limiteConservacion === null ||
                    ahora.getTime() >= limiteConservacion.getTime();

                await tx.intentos_envio_notificaciones_administrador.update({
                    where: {
                        id: intento.id
                    },
                    data: {
                        estado:
                            plazoAgotado
                                ? 'incierto'
                                : 'aceptado_brevo',
                        aceptado_por_brevo_en:
                            intento.aceptado_por_brevo_en ?? ahora,
                        referencia_proveedor:
                            resultado.referenciaProveedor,
                        codigo_error:
                            plazoAgotado
                                ? 'PLAZO_CONSERVACION_CORREO_AGOTADO'
                                : null,
                        proxima_consulta_en: proximaConsulta
                    }
                });

                if (!notificacionCerrada) {

                    await tx.notificaciones_administrador.update({
                        where: {
                            id: notificacion.id
                        },
                        data: {
                            estado_envio:
                                plazoAgotado
                                    ? 'incierto'
                                    : 'aceptado_por_brevo',
                            actualizado_en: ahora
                        }
                    });
                }

                return;
            }

            // No sustituir una aceptación previamente conocida por un error de la petición
            if (
                intento.referencia_proveedor !== null ||
                intento.aceptado_por_brevo_en !== null
            ) {
                return;
            }

            const codigoError =
                /^[A-Z0-9_]{1,60}$/.test(resultado.codigoError)
                    ? resultado.codigoError
                    : 'BREVO_ERROR_NO_CLASIFICADO';

            // No programar otro envío cuando se desconoce el resultado del intento
            if (resultado.tipo === 'resultado_incierto') {

                await tx.intentos_envio_notificaciones_administrador.update({
                    where: {
                        id: intento.id
                    },
                    data: {
                        estado: 'incierto',
                        codigo_error: codigoError,
                        proxima_consulta_en: proximaConsulta
                    }
                });

                if (!notificacionCerrada) {

                    await tx.notificaciones_administrador.update({
                        where: {
                            id: notificacion.id
                        },
                        data: {
                            estado_envio: 'incierto',
                            actualizado_en: ahora
                        }
                    });
                }

                return;
            }

            // Registrar el fallo confirmado del intento
            await tx.intentos_envio_notificaciones_administrador.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'fallido',
                    codigo_error: codigoError,
                    finalizado_en: ahora,
                    proxima_consulta_en: null
                }
            });

            if (notificacionCerrada) {
                return;
            }

            const fechaReintento = new Date(
                ahora.getTime() +
                BREVO_INTERVALO_REINTENTOS_NOTIFICACIONES_MS
            );

            const reintentoPermitido =
                intento.numero_intento <
                this.configuracionModo.maximoIntentosNotificacionesAdministrador &&
                limiteConservacion !== null &&
                fechaReintento.getTime() +
                BREVO_MARGEN_AUTORIZACION_ENVIO_MS <
                limiteConservacion.getTime();

            await tx.notificaciones_administrador.update({
                where: {
                    id: notificacion.id
                },
                data: {
                    estado_envio:
                        reintentoPermitido
                            ? 'reintento_programado'
                            : 'fallido',
                    proximo_intento_en:
                        reintentoPermitido
                            ? fechaReintento
                            : null,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 5. Enviar una notificación ordinaria al administrador
    // --------------------------------------------------
    // No mantener abierta una transacción de Postgre durante la comunicación con Brevo
    // Un fallo de envío no modifica el acontecimiento que ha generado la notificación
    async enviarNotificacionPendiente(
        notificacionId: string
    ): Promise<void> {

        // Impedir los envíos automáticos de notificaciones cuando no estén expresamente habilitados
        if (!this.procesamientoAutomaticoHabilitado()) {
            return;
        }

        if (Date.now() < this.bloqueoLocalEnviosHasta) {
            return;
        }

        const bloqueo =
            await this.cuotasBrevoService.obtenerBloqueoActivo(
                'bloqueo_envios_avisos'
            );

        if (bloqueo !== null) {
            return;
        }

        // Obtener la URL correspondiente al entorno sin utilizar datos enviados por el navegador
        const enlace = new URL(
            '/acceso',
            obtenerUrlBackofficeAutomatica(this.config)
        ).toString();

        const reserva =
            await this.reservarNotificacionPendiente(
                notificacionId
            );

        if (!reserva) {
            return;
        }

        const intento =
            await this.autorizarEnvioNotificacion(reserva);

        if (!intento) {
            return;
        }

        let referenciaProveedor: string;

        try {

            // Seleccionar la plantilla correspondiente al tipo de notificación
            switch (intento.tipoNotificacion) {

                case 'renuncia_lanzador':
                case 'invitacion_caducada':
                case 'perdida_minimo_lanzadores':

                    referenciaProveedor =
                        await this.correoService.enviarNotificacionAdministrador(
                            intento.tipoNotificacion,
                            intento.correo,
                            intento.nombre,
                            enlace,
                            intento.notificacionId,
                            intento.intentoId
                        );

                    break;

                default:

                    throw new ErrorEnvioAvisoActivacion(
                        'fallo_confirmado',
                        'TIPO_NOTIFICACION_INVALIDO'
                    );
            }

        } catch (error) {

            const errorClasificado =
                error instanceof ErrorEnvioAvisoActivacion
                    ? error
                    : new ErrorEnvioAvisoActivacion(
                        'resultado_incierto',
                        'BREVO_ERROR_NO_CLASIFICADO'
                    );

            // Respetar las restricciones de frecuencia comunicadas por Brevo
            if (
                errorClasificado.codigoError === 'BREVO_HTTP_429'
            ) {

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
                        'No se ha podido registrar el bloqueo persistente de Brevo.'
                    );
                }
            }

            await this.registrarResultadoEnvio(
                reserva,
                {
                    tipo: errorClasificado.tipo,
                    codigoError: errorClasificado.codigoError
                }
            );

            return;
        }

        // Registrar el resultado sin volver a solicitar el envío
        await this.registrarResultadoEnvio(
            reserva,
            {
                tipo: 'aceptado',
                referenciaProveedor
            }
        );
    }

    // --------------------------------------------------
    // 6. Recuperar intentos de envío interrumpidos
    // --------------------------------------------------

    // Resolver individualmente un intento interrumpido sin solicitar otro envío a Brevo
    private async recuperarIntentoInterrumpido(
        notificacionId: string,
        intentoId: string
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    notificacionId
                );

            if (!notificacion) {
                return;
            }

            // Recuperar el estado actualizado del intento después de bloquear la notificación
            const intento =
                await tx.intentos_envio_notificaciones_administrador.findFirst({
                    where: {
                        id: intentoId,
                        notificacion_id: notificacionId,
                        estado: 'en_proceso'
                    },
                    select: {
                        id: true,
                        iniciado_en: true,
                        autorizado_en: true
                    }
                });

            if (!intento) {
                return;
            }

            const ahora =
                await this.obtenerHoraActual(tx);

            // Comprobar nuevamente que ha transcurrido el plazo de recuperación
            if (
                ahora.getTime() -
                intento.iniciado_en.getTime() <
                BREVO_TIEMPO_RECUPERACION_INTENTO_MS
            ) {
                return;
            }

            // Cancelar los intentos que nunca llegaron a autorizar una petición de envío
            if (intento.autorizado_en === null) {

                await this.cancelarReservaNoAutorizada(
                    tx,
                    {
                        notificacionId,
                        intentoId,
                        periodoFinCuota: null
                    },
                    ahora,
                    'RESERVA_INTERRUMPIDA'
                );

                return;
            }

            // Obtener el plazo común de conservación del correo correspondiente al primer intento
            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacionId
                );

            // Respetar el tiempo mínimo de espera desde la autorización del envío
            const fechaConsulta = new Date(
                Math.max(
                    ahora.getTime(),
                    intento.autorizado_en.getTime() +
                    BREVO_ESPERA_MINIMA_CONFIRMACION_MS
                )
            );

            // No programar consultas cuando la notificación ya está resuelta o ha vencido el plazo de conservación
            const proximaConsulta =
                notificacion.estado_envio === 'en_procesamiento' &&
                    limiteConservacion !== null &&
                    fechaConsulta.getTime() <
                    limiteConservacion.getTime()
                    ? fechaConsulta
                    : null;

            // Registrar la incertidumbre sin establecer una fecha de finalización definitiva
            await tx.intentos_envio_notificaciones_administrador.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'incierto',
                    codigo_error: 'RESULTADO_BREVO_INCIERTO',
                    proxima_consulta_en: proximaConsulta
                }
            });

            // Conservar los estados de entrega o cancelación previamente registrados
            await tx.notificaciones_administrador.updateMany({
                where: {
                    id: notificacionId,
                    estado_envio: 'en_procesamiento'
                },
                data: {
                    estado_envio: 'incierto',
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


    // Recuperar los intentos que permanecen en proceso durante un tiempo superior al previsto
    private async recuperarIntentosInterrumpidos(): Promise<void> {

        const ahora =
            await this.obtenerHoraActual(this.prisma);

        const limiteRecuperacion = new Date(
            ahora.getTime() -
            BREVO_TIEMPO_RECUPERACION_INTENTO_MS
        );

        // Recuperar los intentos correspondientes a cuentas que hayan cambiado de estado
        const intentos =
            await this.prisma.intentos_envio_notificaciones_administrador.findMany({
                where: {
                    estado: 'en_proceso',
                    iniciado_en: {
                        lte: limiteRecuperacion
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

                // Limitar el número de intentos recuperados en cada ejecución
                take: 50,

                select: {
                    id: true,
                    notificacion_id: true
                }
            });

        // Resolver cada intento independientemente para que un error no impida recuperar los demás
        for (const intento of intentos) {

            try {

                await this.recuperarIntentoInterrumpido(
                    intento.notificacion_id,
                    intento.id
                );

            } catch {

                this.logger.warn(
                    'No se ha podido recuperar un intento interrumpido de notificación al administrador.'
                );
            }
        }
    }

    // --------------------------------------------------
    // 7. Identificar los eventos de notificaciones ordinarias
    // --------------------------------------------------
    // Localizar el intento mediante su referencia de Brevo o su etiqueta individual
    // No consultar el correo temporal del destinatario
    async identificarIntentoNotificacionEventoBrevo(
        evento: EventoNotificacionAdministradorBrevo
    ): Promise<IdentificacionEventoNotificacion> {

        const formatoUuid =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        const identificadores = Array.from(
            new Set(
                evento.etiquetas
                    .filter(etiqueta => etiqueta.startsWith('intento-'))
                    .map(etiqueta =>
                        etiqueta.substring('intento-'.length).toLowerCase()
                    )
            )
        );

        // No procesar eventos con identificadores de intento contradictorios
        if (
            identificadores.length > 1 ||
            identificadores.some(id => !formatoUuid.test(id))
        ) {
            return {
                estado: 'incompatible'
            };
        }

        const candidatos =
            await this.prisma.intentos_envio_notificaciones_administrador.findMany({
                where: {
                    OR: [
                        {
                            referencia_proveedor: evento.referenciaProveedor
                        },
                        {
                            id: {
                                in: identificadores
                            }
                        }
                    ]
                },
                select: {
                    id: true,
                    notificacion_id: true,
                    referencia_proveedor: true
                },
                take: 2
            });

        if (candidatos.length === 0) {
            return {
                estado: 'no_identificado'
            };
        }

        if (candidatos.length !== 1) {
            return {
                estado: 'incompatible'
            };
        }

        const intento = candidatos[0];

        // Comprobar que la referencia, las etiquetas y el intento registrado son compatibles
        if (
            evento.etiquetas.includes('aviso-activacion') ||
            evento.etiquetas.includes('comunicacion-despedida') ||
            (
                identificadores.length === 1 &&
                identificadores[0] !== intento.id
            ) ||
            (
                intento.referencia_proveedor !== null &&
                intento.referencia_proveedor !== evento.referenciaProveedor
            )
        ) {
            return {
                estado: 'incompatible'
            };
        }

        const identificadoresNotificacion = Array.from(
            new Set(
                evento.etiquetas
                    .filter(etiqueta =>
                        etiqueta.startsWith('notificacion-') &&
                        etiqueta !== 'notificacion-administrador'
                    )
                    .map(etiqueta =>
                        etiqueta.substring('notificacion-'.length).toLowerCase()
                    )
            )
        );

        // Comprobar la etiqueta de la notificación cuando Brevo la proporciona
        if (
            identificadoresNotificacion.length > 1 ||
            (
                identificadoresNotificacion.length === 1 &&
                identificadoresNotificacion[0] !== intento.notificacion_id
            )
        ) {
            return {
                estado: 'incompatible'
            };
        }

        return {
            estado: 'identificado',
            notificacionId: intento.notificacion_id,
            intentoId: intento.id
        };
    }

    // --------------------------------------------------
    // 8. Aplicar un resultado verificado de Brevo
    // --------------------------------------------------
    // Aplicar los resultados dentro de una transacción con la notificación previamente bloqueada
    private async aplicarResultadoNotificacionVerificado(
        tx: Prisma.TransactionClient,
        notificacionId: string,
        intentoId: string,
        resultado: ResultadoNotificacionVerificado,
        ahora: Date,
        limiteConservacion: Date
    ): Promise<boolean> {

        if (ahora.getTime() >= limiteConservacion.getTime()) {
            return false;
        }

        const notificacion =
            await tx.notificaciones_administrador.findUnique({
                where: {
                    id: notificacionId
                }
            });

        const intento =
            await tx.intentos_envio_notificaciones_administrador.findFirst({
                where: {
                    id: intentoId,
                    notificacion_id: notificacionId
                }
            });

        if (
            !notificacion ||
            !intento ||
            !intento.autorizado_en ||
            intento.estado === 'cancelado' ||
            intento.codigo_error === 'BREVO_HTTP_429' ||
            (
                intento.referencia_proveedor !== null &&
                intento.referencia_proveedor !== resultado.referenciaProveedor
            )
        ) {
            return false;
        }


        // --------------------------------------------------
        // 8.1. Registrar una entrega confirmada
        // --------------------------------------------------

        if (resultado.estado === 'entregado') {

            const margenTemporalMs = 5 * 60 * 1000;

            if (
                !Number.isFinite(resultado.entregadoEn.getTime()) ||
                resultado.entregadoEn.getTime() <
                intento.autorizado_en.getTime() - margenTemporalMs ||
                resultado.entregadoEn.getTime() >
                ahora.getTime() + margenTemporalMs ||
                resultado.entregadoEn.getTime() >=
                limiteConservacion.getTime()
            ) {
                return false;
            }

            // Conservar la primera fecha de entrega conocida del intento
            const fechaEntregaIntento =
                intento.entregado_en !== null &&
                    intento.entregado_en.getTime() <=
                    resultado.entregadoEn.getTime()
                    ? intento.entregado_en
                    : resultado.entregadoEn;

            await tx.intentos_envio_notificaciones_administrador.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'entregado',
                    referencia_proveedor: resultado.referenciaProveedor,
                    aceptado_por_brevo_en:
                        intento.aceptado_por_brevo_en ?? fechaEntregaIntento,
                    entregado_en: fechaEntregaIntento,
                    finalizado_en:
                        intento.estado === 'entregado'
                            ? intento.finalizado_en ?? ahora
                            : ahora,
                    codigo_error: null,
                    proxima_consulta_en: null
                }
            });

            // Conservar la cancelación de una notificación sin eliminar la entrega registrada en su historial
            if (notificacion.estado_envio !== 'cancelado') {

                const fechaEntregaNotificacion =
                    notificacion.entregado_en !== null &&
                        notificacion.entregado_en.getTime() <=
                        fechaEntregaIntento.getTime()
                        ? notificacion.entregado_en
                        : fechaEntregaIntento;

                await tx.notificaciones_administrador.update({
                    where: {
                        id: notificacion.id
                    },
                    data: {
                        estado_envio: 'entregado',
                        entregado_en: fechaEntregaNotificacion,
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });
            }

            // Cancelar cualquier otro intento reservado que todavía no haya autorizado un envío
            await tx.intentos_envio_notificaciones_administrador.updateMany({
                where: {
                    notificacion_id: notificacion.id,
                    estado: 'en_proceso',
                    autorizado_en: null
                },
                data: {
                    estado: 'cancelado',
                    codigo_error: 'NOTIFICACION_YA_ENTREGADA',
                    finalizado_en: ahora,
                    correo_destinatario: null
                }
            });

            // Detener las consultas pendientes de los demás intentos de la notificación
            await tx.intentos_envio_notificaciones_administrador.updateMany({
                where: {
                    notificacion_id: notificacion.id,
                    proxima_consulta_en: {
                        not: null
                    }
                },
                data: {
                    proxima_consulta_en: null
                }
            });

            return true;
        }


        // --------------------------------------------------
        // 8.2. Proteger los resultados definitivos
        // --------------------------------------------------

        // Una aceptación o un fallo posterior no pueden sustituir una entrega confirmada
        if (intento.estado === 'entregado') {
            return true;
        }

        // Conservar un fallo confirmado sin reiniciar su plazo de reintento
        if (intento.estado === 'fallido') {

            if (intento.referencia_proveedor === null) {

                await tx.intentos_envio_notificaciones_administrador.update({
                    where: {
                        id: intento.id
                    },
                    data: {
                        referencia_proveedor: resultado.referenciaProveedor,
                        aceptado_por_brevo_en:
                            intento.aceptado_por_brevo_en ?? ahora
                    }
                });
            }

            return true;
        }

        const ultimoIntento =
            await tx.intentos_envio_notificaciones_administrador.findFirst({
                where: {
                    notificacion_id: notificacion.id
                },
                orderBy: {
                    numero_intento: 'desc'
                },
                select: {
                    id: true
                }
            });

        // Modificar el estado general únicamente cuando se está gestionando el último intento vigente
        const actualizarNotificacion =
            ultimoIntento?.id === intento.id &&
            [
                'en_procesamiento',
                'aceptado_por_brevo',
                'incierto'
            ].includes(notificacion.estado_envio);


        // --------------------------------------------------
        // 8.3. Registrar la aceptación de Brevo
        // --------------------------------------------------

        if (resultado.estado === 'aceptado') {

            // No reiniciar el plazo de consulta cuando la aceptación ya está registrada
            if (intento.estado === 'aceptado_brevo') {
                return true;
            }

            const fechaConsulta = new Date(
                ahora.getTime() +
                BREVO_ESPERA_MINIMA_CONFIRMACION_MS
            );

            await tx.intentos_envio_notificaciones_administrador.update({
                where: {
                    id: intento.id
                },
                data: {
                    estado: 'aceptado_brevo',
                    referencia_proveedor: resultado.referenciaProveedor,
                    aceptado_por_brevo_en:
                        intento.aceptado_por_brevo_en ?? ahora,
                    codigo_error: null,
                    proxima_consulta_en:
                        actualizarNotificacion
                            ? intento.estado === 'incierto'
                                ? intento.proxima_consulta_en
                                : fechaConsulta.getTime() < limiteConservacion.getTime()
                                    ? fechaConsulta
                                    : null
                            : null
                }
            });

            if (actualizarNotificacion) {

                await tx.notificaciones_administrador.update({
                    where: {
                        id: notificacion.id
                    },
                    data: {
                        estado_envio: 'aceptado_por_brevo',
                        actualizado_en: ahora
                    }
                });
            }

            return true;
        }


        // --------------------------------------------------
        // 8.4. Registrar un fallo confirmado
        // --------------------------------------------------

        const codigoError =
            /^[A-Z0-9_]{1,60}$/.test(resultado.codigoError)
                ? resultado.codigoError
                : 'BREVO_ERROR_NO_CLASIFICADO';

        await tx.intentos_envio_notificaciones_administrador.update({
            where: {
                id: intento.id
            },
            data: {
                estado: 'fallido',
                referencia_proveedor: resultado.referenciaProveedor,
                aceptado_por_brevo_en:
                    intento.aceptado_por_brevo_en ?? ahora,
                codigo_error: codigoError,
                finalizado_en: ahora,
                proxima_consulta_en: null
            }
        });

        if (!actualizarNotificacion) {
            return true;
        }

        const fechaReintento = new Date(
            ahora.getTime() +
            BREVO_INTERVALO_REINTENTOS_NOTIFICACIONES_MS
        );

        // Aplicar los límites del modo de funcionamiento sin superar el plazo común de conservación
        const reintentoPermitido =
            intento.numero_intento <
            this.configuracionModo.maximoIntentosNotificacionesAdministrador &&
            fechaReintento.getTime() +
            BREVO_MARGEN_AUTORIZACION_ENVIO_MS <
            limiteConservacion.getTime();

        await tx.notificaciones_administrador.update({
            where: {
                id: notificacion.id
            },
            data: {
                estado_envio:
                    reintentoPermitido
                        ? 'reintento_programado'
                        : 'fallido',
                proximo_intento_en:
                    reintentoPermitido
                        ? fechaReintento
                        : null,
                actualizado_en: ahora
            }
        });

        return true;
    }

    // --------------------------------------------------
    // 9. Verificar y registrar un evento de Brevo
    // --------------------------------------------------
    // Registrar el evento y actualizar los estados mediante una única transacción de Postgre
    // No conservar el correo recibido ni el contenido completo del webhook
    async procesarEventoNotificacionBrevo(
        evento: EventoNotificacionAdministradorBrevo,
        notificacionId: string,
        intentoId: string
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    notificacionId
                );

            if (!notificacion) {
                return;
            }

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacionId
                );

            const horaComprobacion =
                await this.obtenerHoraActual(tx);

            // Impedir la verificación de nuevos eventos cuando ha vencido el plazo de conservación
            if (
                !limiteConservacion ||
                horaComprobacion.getTime() >=
                limiteConservacion.getTime()
            ) {
                return;
            }

            // Comparar directamente el correo recibido con el correo temporal mientras continúa vigente
            const [verificacion] = await tx.$queryRaw<{
                valido: boolean;
            }[]>`

                SELECT EXISTS (

                    SELECT 1

                    FROM public.intentos_envio_notificaciones_administrador AS intento

                    JOIN public.intentos_envio_notificaciones_administrador AS primero

                        ON primero.notificacion_id = intento.notificacion_id
                        AND primero.numero_intento = 1

                    WHERE intento.id = ${intentoId}::uuid

                    AND intento.notificacion_id = ${notificacionId}::uuid

                    AND intento.autorizado_en IS NOT NULL

                    AND intento.correo_destinatario =
                        ${evento.correoDestinatario}

                    AND clock_timestamp() <
                        primero.iniciado_en +
                        (
                            ${BREVO_PLAZO_CONSERVACION_CORREO_NOTIFICACIONES_MS}::integer *
                            interval '1 millisecond'
                        )

                ) AS valido

            `;

            if (!verificacion?.valido) {
                return;
            }

            const intento =
                await tx.intentos_envio_notificaciones_administrador.findFirst({
                    where: {
                        id: intentoId,
                        notificacion_id: notificacionId
                    },
                    select: {
                        autorizado_en: true
                    }
                });

            const ahora =
                await this.obtenerHoraActual(tx);

            const margenTemporalMs = 5 * 60 * 1000;

            // Comprobar la coherencia temporal del evento recibido
            if (
                !intento?.autorizado_en ||
                !Number.isFinite(evento.ocurridoEn.getTime()) ||
                evento.ocurridoEn.getTime() <
                intento.autorizado_en.getTime() - margenTemporalMs ||
                evento.ocurridoEn.getTime() >
                ahora.getTime() + margenTemporalMs ||
                evento.ocurridoEn.getTime() >=
                limiteConservacion.getTime() ||
                ahora.getTime() >= limiteConservacion.getTime()
            ) {
                return;
            }

            // Generar una clave para impedir registros duplicados del mismo evento
            const claveEvento = createHash('sha256')
                .update(
                    JSON.stringify([
                        'notificacion_administrador',
                        intentoId,
                        evento.referenciaProveedor,
                        evento.tipoEvento,
                        evento.ocurridoEn.toISOString()
                    ])
                )
                .digest('hex');

            const eventoExistente =
                await tx.eventos_brevo.findUnique({
                    where: {
                        clave_idempotencia: claveEvento
                    },
                    select: {
                        id: true
                    }
                });

            if (eventoExistente) {
                return;
            }

            // Interpretar solo los eventos que permiten determinar el resultado del intento
            let resultado: ResultadoNotificacionVerificado;

            switch (evento.tipoEvento) {

                case 'request':

                    resultado = {
                        estado: 'aceptado',
                        referenciaProveedor: evento.referenciaProveedor
                    };

                    break;

                case 'delivered':

                    resultado = {
                        estado: 'entregado',
                        referenciaProveedor: evento.referenciaProveedor,
                        entregadoEn: evento.ocurridoEn
                    };

                    break;

                case 'hardbounce':
                case 'blocked':
                case 'invalid':

                    resultado = {
                        estado: 'fallo_confirmado',
                        referenciaProveedor: evento.referenciaProveedor,
                        codigoError:
                            `BREVO_${evento.tipoEvento.toUpperCase()}`
                    };

                    break;

                default:

                    return;
            }

            const aplicado =
                await this.aplicarResultadoNotificacionVerificado(
                    tx,
                    notificacionId,
                    intentoId,
                    resultado,
                    ahora,
                    limiteConservacion
                );

            if (!aplicado) {
                return;
            }

            // Registrar el evento junto a los cambios de estado confirmados en la misma transacción
            await tx.eventos_brevo.create({
                data: {
                    clave_idempotencia: claveEvento,
                    tipo_comunicacion: 'notificacion_administrador',
                    intento_notificacion_id: intentoId,
                    referencia_proveedor: evento.referenciaProveedor,
                    tipo_evento: evento.tipoEvento,
                    ocurrido_en: evento.ocurridoEn,
                    recibido_en: ahora,
                    procesado_en: await this.obtenerHoraActual(tx)
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // --------------------------------------------------
    // 10. Consultar las confirmaciones pendientes de Brevo
    // --------------------------------------------------

    // Reservar una consulta para impedir que distintas instancias procesen simultáneamente el mismo intento
    private async reservarConsultaNotificacion(
        notificacionId: string,
        intentoId: string
    ): Promise<ReservaConsultaNotificacionAdministrador | null> {

        return this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    notificacionId
                );

            if (!notificacion) {
                return null;
            }

            const ahora =
                await this.obtenerHoraActual(tx);

            const intento =
                await tx.intentos_envio_notificaciones_administrador.findFirst({
                    where: {
                        id: intentoId,
                        notificacion_id: notificacionId,
                        estado: {
                            in: [
                                'aceptado_brevo',
                                'incierto'
                            ]
                        },
                        autorizado_en: {
                            not: null
                        },
                        proxima_consulta_en: {
                            lte: ahora
                        }
                    },
                    select: {
                        id: true,
                        referencia_proveedor: true
                    }
                });

            if (!intento) {
                return null;
            }

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacionId
                );

            // Detener las consultas cuando la notificación está resuelta o no queda tiempo suficiente
            if (
                ![
                    'aceptado_por_brevo',
                    'incierto'
                ].includes(notificacion.estado_envio) ||
                !limiteConservacion ||
                ahora.getTime() +
                BREVO_TIEMPO_MINIMO_CONSULTA_MS >=
                limiteConservacion.getTime()
            ) {

                await tx.intentos_envio_notificaciones_administrador.update({
                    where: {
                        id: intento.id
                    },
                    data: {
                        proxima_consulta_en: null
                    }
                });

                return null;
            }

            // Obtener el correo temporal exclusivamente mientras continúa vigente
            const [destinatario] = await tx.$queryRaw<{
                correo_destinatario: string;
            }[]>`

                SELECT correo_destinatario

                FROM public.intentos_envio_notificaciones_administrador

                WHERE id = ${intento.id}::uuid

                AND notificacion_id = ${notificacionId}::uuid

                AND correo_destinatario IS NOT NULL

                AND clock_timestamp() +
                    (
                        ${BREVO_TIEMPO_MINIMO_CONSULTA_MS}::integer *
                        interval '1 millisecond'
                    )
                    < ${limiteConservacion}::timestamptz

            `;

            if (!destinatario) {

                await tx.intentos_envio_notificaciones_administrador.update({
                    where: {
                        id: intento.id
                    },
                    data: {
                        proxima_consulta_en: null
                    }
                });

                return null;
            }

            // Reservar anticipadamente la siguiente fecha de consulta
            const siguienteConsulta = new Date(
                ahora.getTime() +
                BREVO_INTERVALO_CONSULTAS_NOTIFICACIONES_MS
            );

            const fechaReserva =
                siguienteConsulta.getTime() +
                    BREVO_TIEMPO_MINIMO_CONSULTA_MS <
                    limiteConservacion.getTime()
                    ? siguienteConsulta
                    : null;

            await tx.intentos_envio_notificaciones_administrador.update({
                where: {
                    id: intento.id
                },
                data: {
                    proxima_consulta_en: fechaReserva
                }
            });

            return {
                notificacionId,
                intentoId,
                referenciaProveedor: intento.referencia_proveedor,
                correoDestinatario: destinatario.correo_destinatario,
                limiteConservacion,
                fechaReserva
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // Registrar el resultado de una consulta sin sobrescribir los eventos confirmados durante su ejecución
    private async registrarResultadoConsultaNotificacion(
        reserva: ReservaConsultaNotificacionAdministrador,
        resultado: ResultadoConsultaAvisoBrevo
    ): Promise<void> {

        // Mantener la siguiente consulta programada cuando no se ha obtenido información concluyente
        if (
            resultado.estado === 'sin_confirmar' ||
            (
                resultado.estado === 'consulta_aplazada' &&
                resultado.consultarDesde === null &&
                resultado.motivo !== 'plazo_conservacion_correo_agotado'
            )
        ) {
            return;
        }

        await this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    reserva.notificacionId
                );

            if (!notificacion) {
                return;
            }

            const ahora =
                await this.obtenerHoraActual(tx);

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    reserva.notificacionId
                );

            if (
                !limiteConservacion ||
                ahora.getTime() >= limiteConservacion.getTime()
            ) {
                return;
            }

            // Reprogramar una consulta aplazada sin interpretarla como un fallo de entrega
            if (resultado.estado === 'consulta_aplazada') {

                let siguienteConsulta: Date | null = null;

                if (
                    resultado.motivo !==
                    'plazo_conservacion_correo_agotado' &&
                    resultado.consultarDesde !== null &&
                    Number.isFinite(resultado.consultarDesde.getTime()) &&
                    [
                        'aceptado_por_brevo',
                        'incierto'
                    ].includes(notificacion.estado_envio)
                ) {

                    const fechaConsulta = new Date(
                        Math.max(
                            resultado.consultarDesde.getTime(),
                            ahora.getTime() +
                            BREVO_ESPERA_MINIMA_CONFIRMACION_MS
                        )
                    );

                    if (
                        fechaConsulta.getTime() +
                        BREVO_TIEMPO_MINIMO_CONSULTA_MS <
                        limiteConservacion.getTime()
                    ) {
                        siguienteConsulta = fechaConsulta;
                    }
                }

                // No modificar una programación que haya sido sustituida durante la consulta
                await tx.intentos_envio_notificaciones_administrador.updateMany({
                    where: {
                        id: reserva.intentoId,
                        notificacion_id: reserva.notificacionId,
                        estado: {
                            in: [
                                'aceptado_brevo',
                                'incierto'
                            ]
                        },
                        proxima_consulta_en: reserva.fechaReserva
                    },
                    data: {
                        proxima_consulta_en: siguienteConsulta
                    }
                });

                return;
            }

            // Comprobar que el correo utilizado durante la consulta continúa vigente
            const [verificacion] = await tx.$queryRaw<{
                valido: boolean;
            }[]>`
    
                    SELECT EXISTS (
    
                        SELECT 1
    
                        FROM public.intentos_envio_notificaciones_administrador
    
                        WHERE id = ${reserva.intentoId}::uuid
    
                        AND notificacion_id = ${reserva.notificacionId}::uuid
    
                        AND correo_destinatario = ${reserva.correoDestinatario}
    
                        AND clock_timestamp() <
                            ${limiteConservacion}::timestamptz
    
                    ) AS valido
    
                `;

            if (!verificacion?.valido) {
                return;
            }

            // Reutilizar el procedimiento común de registro de resultados verificados
            await this.aplicarResultadoNotificacionVerificado(
                tx,
                reserva.notificacionId,
                reserva.intentoId,
                resultado,
                await this.obtenerHoraActual(tx),
                limiteConservacion
            );

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // Consultar individualmente el resultado de un intento sin mantener abierta una transacción de Postgre
    private async consultarNotificacionPendiente(
        notificacionId: string,
        intentoId: string
    ): Promise<boolean> {

        const reserva =
            await this.reservarConsultaNotificacion(
                notificacionId,
                intentoId
            );

        if (!reserva) {
            return true;
        }

        // Reutilizar la consulta de Brevo que incorpora el control de cuotas y del plazo de conservación
        const resultado =
            await this.correoService
                .consultarResultadoNotificacionAdministrador(
                    reserva.intentoId,
                    reserva.referenciaProveedor,
                    reserva.correoDestinatario,
                    reserva.limiteConservacion
                );

        await this.registrarResultadoConsultaNotificacion(
            reserva,
            resultado
        );

        // Detener el lote cuando las consultas están temporalmente bloqueadas o no disponen de cuota
        if (
            resultado.estado === 'consulta_aplazada' &&
            [
                'cuota_consultas_no_disponible',
                'control_consumo_no_disponible',
                'limite_frecuencia_brevo',
                'periodo_consulta_caducado',
                'consulta_tecnica_no_disponible'
            ].includes(resultado.motivo)
        ) {
            return false;
        }

        return true;
    }

    // Recuperar las consultas pendientes cuyo plazo de ejecución ya se ha alcanzado
    private async procesarConfirmacionesPendientes(): Promise<void> {

        const bloqueo =
            await this.cuotasBrevoService.obtenerBloqueoActivo(
                'bloqueo_consultas_eventos'
            );

        if (bloqueo !== null) {
            return;
        }

        const ahora =
            await this.obtenerHoraActual(this.prisma);

        const intentos =
            await this.prisma.intentos_envio_notificaciones_administrador.findMany({
                where: {
                    estado: {
                        in: [
                            'aceptado_brevo',
                            'incierto'
                        ]
                    },
                    proxima_consulta_en: {
                        lte: ahora
                    }
                },
                orderBy: [
                    {
                        proxima_consulta_en: 'asc'
                    },
                    {
                        id: 'asc'
                    }
                ],

                // Limitar las consultas ordinarias procesadas en cada ejecución
                take: 20,

                select: {
                    id: true,
                    notificacion_id: true
                }
            });

        for (const intento of intentos) {

            try {

                const continuar =
                    await this.consultarNotificacionPendiente(
                        intento.notificacion_id,
                        intento.id
                    );

                if (!continuar) {
                    break;
                }

            } catch {

                this.logger.warn(
                    'No se ha podido consultar el resultado de una notificación ordinaria.'
                );
            }
        }
    }


    // --------------------------------------------------
    // 10.1. Procesamiento automático de notificaciones ordinarias
    // --------------------------------------------------

    // Comprobar si se ha habilitado expresamente el procesamiento automático
    private procesamientoAutomaticoHabilitado(): boolean {

        return this.config.get<string>(
            'NOTIFICACIONES_ADMINISTRADOR_AUTOMATICAS'
        ) === 'true';
    }


    // Localizar y registrar las invitaciones caducadas sin depender del acceso del administrador a su cuenta
    private async procesarCaducidadesPendientes(): Promise<void> {

        const ahora =
            await this.obtenerHoraActual(this.prisma);

        const asignaciones =
            await this.prisma.$queryRaw<{
                id: string;
                administrador_id: string;
            }[]>`

            SELECT
                asignacion.id,
                asignacion.administrador_id

            FROM public.asignaciones_lanzadores AS asignacion

            JOIN public.cuentas AS cuenta
                ON cuenta.id = asignacion.administrador_id

            WHERE asignacion.estado = 'pendiente'

            AND asignacion.fecha_caducidad <= ${ahora}::timestamptz

            AND cuenta.rol = 'administrador'

            AND cuenta.estado = 'activa'

            AND NOT EXISTS (

                SELECT 1

                FROM public.solicitudes_activacion AS solicitud

                WHERE solicitud.administrador_id =
                    cuenta.id

                AND solicitud.estado IN (
                    'pendiente_validacion',
                    'periodo_seguridad',
                    'en_procesamiento',
                    'con_incidencias'
                )
            )

            ORDER BY
                asignacion.fecha_caducidad,
                asignacion.id

            LIMIT 50

        `;

        // Procesar cada caducidad de forma independiente
        for (const asignacion of asignaciones) {

            if (!this.procesamientoAutomaticoHabilitado()) {
                return;
            }

            try {

                await this.prisma.$transaction(async tx => {

                    // Coordinar la caducidad con las operaciones que modifican el estado de la cuenta
                    await bloquearCuentaActiva(
                        tx,
                        asignacion.administrador_id
                    );

                    await comprobarAccesoPrivadoPermitido(
                        tx,
                        asignacion.administrador_id
                    );

                    const horaActual =
                        await this.obtenerHoraActual(tx);

                    await caducarAsignacionPendiente(
                        tx,
                        asignacion.administrador_id,
                        asignacion.id,
                        horaActual
                    );

                }, {
                    isolationLevel: 'ReadCommitted'
                });

            } catch {

                this.logger.warn(
                    'No se ha podido completar el procesamiento de una invitación caducada.'
                );
            }
        }
    }


    // Localizar las notificaciones pendientes cuyo plazo de ejecución se ha alcanzado
    private async procesarEnviosPendientes(): Promise<void> {

        if (Date.now() < this.bloqueoLocalEnviosHasta) {
            return;
        }

        const bloqueo =
            await this.cuotasBrevoService.obtenerBloqueoActivo(
                'bloqueo_envios_avisos'
            );

        if (bloqueo !== null) {
            return;
        }

        const ahora =
            await this.obtenerHoraActual(this.prisma);

        const limiteReintento = new Date(
            ahora.getTime() -
            BREVO_INTERVALO_REINTENTOS_NOTIFICACIONES_MS
        );

        // Seleccionar únicamente las notificaciones que pueden requerir una actuación del backend
        const notificaciones =
            await this.prisma.$queryRaw<{
                id: string;
            }[]>`

            SELECT notificacion.id

            FROM public.notificaciones_administrador AS notificacion

            JOIN public.cuentas AS cuenta
                ON cuenta.id = notificacion.administrador_id

            LEFT JOIN auth.users AS usuario
                ON usuario.id = cuenta.id

            LEFT JOIN LATERAL (
                SELECT intento.estado, intento.finalizado_en
                FROM public.intentos_envio_notificaciones_administrador AS intento
                WHERE intento.notificacion_id = notificacion.id
                ORDER BY intento.numero_intento DESC
                LIMIT 1
            ) AS ultimo ON true

            WHERE notificacion.tipo_notificacion IN (
                'renuncia_lanzador',
                'invitacion_caducada',
                'perdida_minimo_lanzadores'
            )

            AND (
                (
                    notificacion.estado_envio = 'pendiente'
                    AND ultimo.estado IS NULL
                )

                OR

                (
                    notificacion.estado_envio = 'reintento_programado'
                    AND notificacion.proximo_intento_en <= ${ahora}::timestamptz
                    AND ultimo.estado = 'fallido'
                    AND ultimo.finalizado_en <= ${limiteReintento}::timestamptz
                )
            )

            AND (
                cuenta.rol <> 'administrador'

                OR cuenta.estado IN (
                    'baja',
                    'finalizada',
                    'finalizada_con_incidencias'
                )

                OR (
                    cuenta.rol = 'administrador'
                    AND cuenta.estado = 'activa'
                    AND usuario.email_confirmed_at IS NOT NULL
                    AND lower(btrim(usuario.email)) = cuenta.correo

                    AND NOT EXISTS (
                        SELECT 1

                        FROM public.solicitudes_activacion AS solicitud

                        WHERE solicitud.administrador_id = cuenta.id

                        AND solicitud.estado IN (
                            'pendiente_validacion',
                            'periodo_seguridad',
                            'en_procesamiento',
                            'con_incidencias'
                        )
                    )
                )
            )

            ORDER BY
                COALESCE(
                    notificacion.proximo_intento_en,
                    notificacion.creado_en
                ),
                notificacion.id

            LIMIT 20

        `;

        // Procesar cada notificación de forma independiente
        for (const notificacion of notificaciones) {

            if (
                !this.procesamientoAutomaticoHabilitado() ||
                Date.now() < this.bloqueoLocalEnviosHasta
            ) {
                return;
            }

            try {

                await this.enviarNotificacionPendiente(
                    notificacion.id
                );

            } catch {

                this.logger.error(
                    'No se ha podido procesar una notificación ordinaria al administrador.'
                );
            }
        }
    }


    // Ejecutar un ciclo completo de recuperación, confirmación y envío de notificaciones ordinarias
    async procesarNotificacionesAdministrador(): Promise<void> {

        if (
            this.procesamientoEnCurso ||
            !this.procesamientoAutomaticoHabilitado()
        ) {
            return;
        }

        this.procesamientoEnCurso = true;

        try {

            // Recuperar los intentos interrumpidos antes de iniciar nuevos envíos
            await this.recuperarIntentosInterrumpidos();

            if (!this.procesamientoAutomaticoHabilitado()) {
                return;
            }

            // Consultar las confirmaciones pendientes de Brevo
            await this.procesarConfirmacionesPendientes();

            if (!this.procesamientoAutomaticoHabilitado()) {
                return;
            }

            // Registrar las invitaciones que han superado su plazo de validez
            await this.procesarCaducidadesPendientes();

            if (!this.procesamientoAutomaticoHabilitado()) {
                return;
            }

            // Procesar las notificaciones pendientes de envío o reintento
            await this.procesarEnviosPendientes();

        } finally {

            // Permitir otra ejecución aunque se haya producido un error durante el procesamiento
            this.procesamientoEnCurso = false;
        }
    }




    // --------------------------------------------------
    // 11. Eliminar los correos temporales vencidos
    // --------------------------------------------------

    // Resolver conjuntamente los intentos de una notificación cuyo plazo de conservación ha terminado
    private async eliminarCorreoTemporalVencido(
        notificacionId: string
    ): Promise<void> {

        await this.prisma.$transaction(async tx => {

            const notificacion =
                await this.obtenerNotificacionBloqueada(
                    tx,
                    notificacionId
                );

            if (!notificacion) {
                return;
            }

            const limiteConservacion =
                await this.obtenerLimiteConservacionCorreo(
                    tx,
                    notificacionId
                );

            const ahora = await this.obtenerHoraActual(tx);

            // Comprobar nuevamente el vencimiento después de bloquear la notificación
            if (
                limiteConservacion !== null &&
                ahora.getTime() < limiteConservacion.getTime()
            ) {
                return;
            }

            // Consultar únicamente los datos necesarios para resolver los intentos
            const intentos =
                await tx.intentos_envio_notificaciones_administrador.findMany({
                    where: {
                        notificacion_id: notificacionId
                    },
                    select: {
                        id: true,
                        estado: true,
                        autorizado_en: true
                    }
                });

            if (intentos.length === 0) {
                return;
            }

            const reservaSinAutorizar = intentos.find(
                intento =>
                    intento.estado === 'en_proceso' &&
                    intento.autorizado_en === null
            );

            // Cancelar una reserva que no llegó a autorizar ninguna petición de envío
            if (reservaSinAutorizar) {

                await this.cancelarReservaNoAutorizada(
                    tx,
                    {
                        notificacionId,
                        intentoId: reservaSinAutorizar.id,
                        periodoFinCuota: null
                    },
                    ahora,
                    'PLAZO_CONSERVACION_CORREO_AGOTADO'
                );
            }

            // Mantener como inciertos los intentos autorizados que carecen de un resultado definitivo
            await tx.intentos_envio_notificaciones_administrador.updateMany({
                where: {
                    notificacion_id: notificacionId,
                    estado: {
                        in: [
                            'en_proceso',
                            'aceptado_brevo'
                        ]
                    },
                    autorizado_en: {
                        not: null
                    }
                },
                data: {
                    estado: 'incierto',
                    codigo_error: 'PLAZO_CONSERVACION_CORREO_AGOTADO',
                    proxima_consulta_en: null
                }
            });

            // Eliminar todos los correos temporales y las consultas pendientes sin borrar los intentos
            await tx.intentos_envio_notificaciones_administrador.updateMany({
                where: {
                    notificacion_id: notificacionId,
                    OR: [
                        {
                            correo_destinatario: {
                                not: null
                            }
                        },
                        {
                            proxima_consulta_en: {
                                not: null
                            }
                        }
                    ]
                },
                data: {
                    correo_destinatario: null,
                    proxima_consulta_en: null
                }
            });

            // Impedir nuevos envíos sin modificar las entregas, fallos o cancelaciones ya registrados
            await tx.notificaciones_administrador.updateMany({
                where: {
                    id: notificacionId,
                    estado_envio: {
                        in: [
                            'en_procesamiento',
                            'aceptado_por_brevo',
                            'reintento_programado'
                        ]
                    }
                },
                data: {
                    estado_envio:
                        notificacion.estado_envio === 'reintento_programado'
                            ? 'fallido'
                            : 'incierto',
                    proximo_intento_en: null,
                    actualizado_en: ahora
                }
            });

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


    // Localizar las notificaciones vencidas sin recuperar sus direcciones de correo
    async eliminarCorreosTemporalesVencidos(puedeContinuar: () => boolean): Promise<void> {

        const ahora = await this.obtenerHoraActual(this.prisma);

        const limiteInicio = new Date(
            ahora.getTime() -
            BREVO_PLAZO_CONSERVACION_CORREO_NOTIFICACIONES_MS
        );

        let ultimoId: string | null = null;

        // Procesar en lotes para no cargar todos los registros en memoria
        while (puedeContinuar()) {

            const notificaciones: Array<{
                notificacion_id: string;
            }> = await this.prisma.$queryRaw<{
                notificacion_id: string;
            }[]>`

            SELECT notificacion.id AS notificacion_id

            FROM public.notificaciones_administrador AS notificacion

            LEFT JOIN public.intentos_envio_notificaciones_administrador AS primero
                ON primero.notificacion_id = notificacion.id
                AND primero.numero_intento = 1

            WHERE (
                primero.id IS NULL
                OR primero.iniciado_en <= ${limiteInicio}::timestamptz
            )

            AND (
                ${ultimoId}::uuid IS NULL
                OR notificacion.id > ${ultimoId}::uuid
            )

            AND EXISTS (
                SELECT 1
                FROM public.intentos_envio_notificaciones_administrador AS intento
                WHERE intento.notificacion_id = notificacion.id
                AND (
                    intento.correo_destinatario IS NOT NULL
                    OR intento.proxima_consulta_en IS NOT NULL
                    OR intento.estado IN ('en_proceso', 'aceptado_brevo')
                    OR notificacion.estado_envio IN (
                        'en_procesamiento',
                        'aceptado_por_brevo',
                        'reintento_programado'
                    )
                )
            )

            ORDER BY notificacion.id
            LIMIT 50

        `;

            if (notificaciones.length === 0) {
                return;
            }

            for (const notificacion of notificaciones) {

                if (!puedeContinuar()) {
                    return;
                }

                try {

                    await this.eliminarCorreoTemporalVencido(
                        notificacion.notificacion_id
                    );

                } catch {

                    this.logger.error(
                        'No se ha podido eliminar el correo temporal de una notificación ordinaria.'
                    );
                }
            }

            // Continuar a partir del último registro localizado sin repetir los anteriores
            ultimoId =
                notificaciones[notificaciones.length - 1].notificacion_id;
        }
    }
}