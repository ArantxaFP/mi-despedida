import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';

import { obtenerConfiguracionModoFuncionamiento, type ConfiguracionModoFuncionamiento } from '../configuracion/modo-funcionamiento';

import { BREVO_TIEMPO_RECUPERACION_INTENTO_MS, BREVO_MAX_CONSULTAS_EVENTOS_POR_HORA, BREVO_MARGEN_CIERRE_CUOTA_CONSULTAS_MS, BREVO_BLOQUEO_HTTP_429_MS } from '../configuracion/tiempos-brevo';

// --------------------------------------------------
// Tipos de resultados del control de cuota
// --------------------------------------------------
// Diferenciar una reserva autorizada de una reserva rechazada por agotamiento del límite disponible
export type ResultadoReservaCuotaBrevo =
    | {
        autorizada: true;
        consumo: number | null;
        limite: number | null;
        periodoFin: Date | null;
    }
    | {
        autorizada: false;
        limite: number;
        periodoFin: Date;
    };


// Recursos de Brevo que pueden quedar bloqueados temporalmente de forma independiente
export type TipoBloqueoBrevo =
    | 'bloqueo_envios_avisos'
    | 'bloqueo_consultas_eventos';


@Injectable()
export class CuotasBrevoService {

    // Configuración correspondiente al modo de funcionamiento activo de Mi despedida
    private readonly configuracionModo:
        ConfiguracionModoFuncionamiento;


    // Identificador del consumo de avisos de seguridad dirigidos a las cuentas administradoras
    private readonly tipoConsumoAvisosSeguridad =
        'avisos_seguridad_diarios';


    // Identificador del consumo diario de notificaciones ordinarias dirigidas a las cuentas administradoras
    private readonly tipoConsumoNotificacionesOrdinarias =
        'notificaciones_ordinarias_diarias';


    // Identificador del consumo de peticiones de consulta de eventos de entrega mediante la API de Brevo
    private readonly tipoConsumoConsultasEventos =
        'consultas_eventos_horarias';


    constructor(
        private readonly prisma: PrismaService,
        private readonly config: ConfigService
    ) {

        this.configuracionModo =
            obtenerConfiguracionModoFuncionamiento(
                this.config
            );
    }


    // --------------------------------------------------
    // 1. Obtener el periodo diario de contabilización
    // --------------------------------------------------
    // Utilizar la fecha y hora de PostgreSQL como referencia común para todas las instancias del backend.
    // Los periodos diarios se calculan en UTC.
    // No dependen de la zona horaria de Render, del ordenador local ni del navegador del usuario.
    private async obtenerPeriodoDiario(
        tx: Prisma.TransactionClient
    ): Promise<{
        periodoInicio: Date;
        periodoFin: Date;
    }> {

        const resultado =
            await tx.$queryRaw<{
                periodo_inicio: Date;
                periodo_fin: Date;
            }[]>`

                SELECT
                    (
                        date_trunc(
                            'day',
                            CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
                        ) AT TIME ZONE 'UTC'
                    ) AS periodo_inicio,

                    (
                        (
                            date_trunc(
                                'day',
                                CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
                            ) + interval '1 day'
                        ) AT TIME ZONE 'UTC'
                    ) AS periodo_fin

            `;


        const periodo = resultado[0];


        // Si Postgre no devuelve un periodo válido, impedir la reserva de cuota
        if (
            !periodo ||
            !(periodo.periodo_inicio instanceof Date) ||
            !(periodo.periodo_fin instanceof Date) ||
            !Number.isFinite(
                periodo.periodo_inicio.getTime()
            ) ||
            !Number.isFinite(
                periodo.periodo_fin.getTime()
            ) ||
            periodo.periodo_fin.getTime() <=
            periodo.periodo_inicio.getTime()
        ) {

            throw new Error(
                'No se ha podido obtener un periodo ' +
                'válido de consumo de Brevo.'
            );
        }


        return {
            periodoInicio: periodo.periodo_inicio,
            periodoFin: periodo.periodo_fin
        };
    }


    // --------------------------------------------------
    // 2. Reservar una unidad de cuota
    // --------------------------------------------------
    // Crear el registro de consumo cuando todavía no existe o incrementar el contador cuando ya existe.
    // La comprobación del límite y el incremento se realizan mediante una única operación atómica de Postgre.
    // Dos procesos simultáneos no pueden consumir la misma última unidad de cuota disponible.
    // Si no existe cuota suficiente, Postgre no modifica el contador ni autoriza la reserva.
    private async reservarUnidadCuota(
        tx: Prisma.TransactionClient,
        tipoConsumo: string,
        periodoInicio: Date,
        periodoFin: Date,
        limite: number,

        // Margen de seguridad correspondiente al recurso cuyo consumo se está reservando
        margenSeguridadMs: number =
            BREVO_TIEMPO_RECUPERACION_INTENTO_MS

    ): Promise<ResultadoReservaCuotaBrevo> {
        // No admitir configuraciones de cuota incorrectas
        if (
            !Number.isInteger(limite) ||
            limite <= 0
        ) {

            throw new Error(
                'El límite de consumo de Brevo no es válido.'
            );
        }



        // Comprobar que el margen de seguridad correspondiente al recurso de Brevo es válido
        if (
            !Number.isSafeInteger(margenSeguridadMs) ||
            margenSeguridadMs < 0 ||
            margenSeguridadMs > 2147483647 ||
            margenSeguridadMs >=
            periodoFin.getTime() - periodoInicio.getTime()
        ) {

            throw new Error(
                'El margen de seguridad del periodo ' +
                'de consumo de Brevo no es válido.'
            );
        }

        const resultado =
            await tx.$queryRaw<{
                consumo: number;
                periodo_fin: Date;
            }[]>`

                INSERT INTO public.cuotas_consumo_brevo AS cuota (
                    tipo_consumo,
                    periodo_inicio,
                    periodo_fin,
                    consumo,
                    creado_en,
                    actualizado_en
                )

                SELECT
                    ${tipoConsumo}::varchar(60),
                    ${periodoInicio}::timestamptz,
                    ${periodoFin}::timestamptz,
                    1,
                    clock_timestamp(),
                    clock_timestamp()

                WHERE

                    clock_timestamp() >=
                    ${periodoInicio}::timestamptz
                
                AND
                
                    clock_timestamp() <
                    (
                        ${periodoFin}::timestamptz -
                        (
                            ${margenSeguridadMs}::integer *
                            interval '1 millisecond'
                        )
                    )

                ON CONFLICT (
                    tipo_consumo,
                    periodo_inicio
                )

                DO UPDATE SET

                    consumo = cuota.consumo + 1,

                    actualizado_en = clock_timestamp()

                WHERE

                    cuota.consumo < ${limite}::integer

                    AND

                    cuota.periodo_fin =
                    ${periodoFin}::timestamptz

                    AND
                    clock_timestamp() <
                    (
                        cuota.periodo_fin -
                        (
                            ${margenSeguridadMs}::integer *
                            interval '1 millisecond'
                        )
                    )

                RETURNING
                    consumo,
                    periodo_fin

            `;


        const reserva = resultado[0];


        // Si Postgre no devuelve ninguna fila, no se ha autorizado la reserva.
        // Puede deberse al agotamiento de la cuota o a que el periodo haya finalizado mientras se estaba preparando la operación.
        if (!reserva) {

            return {
                autorizada: false,
                limite,
                periodoFin
            };
        }


        // La cuota ya ha quedado reservada en Postgre
        return {
            autorizada: true,
            consumo: reserva.consumo,
            limite,
            periodoFin: reserva.periodo_fin
        };
    }



    // --------------------------------------------------
    // 3. Reservar cuota para un aviso de seguridad
    // --------------------------------------------------
    // Aplicar el límite diario global correspondiente al modo de funcionamiento de Mi despedida.
    // Este método se utilizará tanto para los intentos automáticos como para los futuros intentos manuales.
    // Permite reutilizar una transacción iniciada desde otro servicio para reservar la cuota y el intento de envío de forma conjunta.
    // Si no se proporciona una transacción, se crea una transacción independiente.
    // La reserva no confirma que Brevo haya aceptado ni entregado el correo.
    async reservarAvisoSeguridad(
        tx?: Prisma.TransactionClient
    ): Promise<ResultadoReservaCuotaBrevo> {

        const limite =
            this.configuracionModo
                .maximoAvisosSeguridadDiarios;


        // El modo completo no aplica la restricción diaria específica del MVP.
        // Esto no elimina las restricciones generales del proveedor de correo.
        if (limite === null) {

            return {
                autorizada: true,
                consumo: null,
                limite: null,
                periodoFin: null
            };
        }


        // Si no se proporciona una transacción, crear una transacción independiente
        if (!tx) {

            return this.prisma.$transaction(
                transaccion =>
                    this.reservarAvisoSeguridad(
                        transaccion
                    ),
                {
                    isolationLevel: 'ReadCommitted'
                }
            );
        }


        // Obtener el periodo de consumo utilizando la misma transacción que realizará la reserva
        const periodo =
            await this.obtenerPeriodoDiario(tx);


        // Reservar la cuota dentro de la transacción
        return this.reservarUnidadCuota(
            tx,
            this.tipoConsumoAvisosSeguridad,
            periodo.periodoInicio,
            periodo.periodoFin,
            limite
        );
    }



    // --------------------------------------------------
    // 3.1. Reservar cuota para una notificación ordinaria
    // --------------------------------------------------
    // Aplicar una cuota diaria independiente de la correspondiente a los avisos de seguridad
    // Realizar la reserva dentro de la misma transacción que registra el intento de envío
    // La reserva de cuota no confirma la aceptación ni la entrega del correo
    async reservarNotificacionOrdinaria(
        tx: Prisma.TransactionClient
    ): Promise<ResultadoReservaCuotaBrevo> {

        const limite =
            this.configuracionModo
                .maximoNotificacionesOrdinariasDiarias;


        // El modo completo no aplica el límite diario específico del MVP
        if (limite === null) {

            return {
                autorizada: true,
                consumo: null,
                limite: null,
                periodoFin: null
            };
        }


        // Obtener el periodo diario mediante la misma transacción
        const periodo =
            await this.obtenerPeriodoDiario(tx);


        // Reservar una unidad de la cuota de notificaciones ordinarias
        return this.reservarUnidadCuota(
            tx,
            this.tipoConsumoNotificacionesOrdinarias,
            periodo.periodoInicio,
            periodo.periodoFin,
            limite
        );
    }


    // --------------------------------------------------
    // 4. Obtener el periodo horario de contabilización
    // --------------------------------------------------
    // Utilizar la hora de PostgreSQL como referencia común para todas las instancias del backend.
    // Cada periodo comienza al inicio de una hora UTC y finaliza al inicio de la hora siguiente.

    private async obtenerPeriodoHorario(
        tx: Prisma.TransactionClient
    ): Promise<{
        periodoInicio: Date;
        periodoFin: Date;
    }> {

        const resultado =
            await tx.$queryRaw<{
                periodo_inicio: Date;
                periodo_fin: Date;
            }[]>`

            SELECT
                (
                    date_trunc(
                        'hour',
                        CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
                    ) AT TIME ZONE 'UTC'
                ) AS periodo_inicio,

                (
                    (
                        date_trunc(
                            'hour',
                            CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
                        ) + interval '1 hour'
                    ) AT TIME ZONE 'UTC'
                ) AS periodo_fin

        `;


        const periodo = resultado[0];


        // Impedir nuevas consultas si no se puede determinar un periodo horario válido
        if (
            !periodo ||
            !(periodo.periodo_inicio instanceof Date) ||
            !(periodo.periodo_fin instanceof Date) ||
            !Number.isFinite(
                periodo.periodo_inicio.getTime()
            ) ||
            !Number.isFinite(
                periodo.periodo_fin.getTime()
            ) ||
            periodo.periodo_fin.getTime() <=
            periodo.periodo_inicio.getTime()
        ) {

            throw new Error(
                'No se ha podido obtener un periodo ' +
                'horario válido de consumo de Brevo.'
            );
        }


        return {
            periodoInicio: periodo.periodo_inicio,
            periodoFin: periodo.periodo_fin
        };
    }



    // --------------------------------------------------
    // 5. Reservar cuota para una consulta de eventos
    // --------------------------------------------------
    // Cada petición individual a la API de Brevo debe disponer de una reserva autorizada.
    // Las consultas paginadas consumen una unidad por cada página solicitada.
    // La reserva se confirma en Postgre antes de contactar con Brevo.
    // No se mantiene abierta la transacción durante la petición al proveedor externo.
    async reservarConsultaEventos():
        Promise<ResultadoReservaCuotaBrevo> {

        return this.prisma.$transaction(
            async tx => {

                // Obtener el periodo horario actual
                const periodo =
                    await this.obtenerPeriodoHorario(tx);


                // Reservar una unidad utilizando el mismo mecanismo atómico de control de consumo
                return this.reservarUnidadCuota(
                    tx,
                    this.tipoConsumoConsultasEventos,
                    periodo.periodoInicio,
                    periodo.periodoFin,
                    BREVO_MAX_CONSULTAS_EVENTOS_POR_HORA,
                    BREVO_MARGEN_CIERRE_CUOTA_CONSULTAS_MS
                );

            },
            {
                isolationLevel: 'ReadCommitted'
            }
        );
    }


    // --------------------------------------------------
    // 6. Comprobar si existe un bloqueo activo de Brevo
    // --------------------------------------------------
    // Consultar PostgreSQL para comprobar si un recurso permanece bloqueado temporalmente.
    // El resultado es compartido por todas las instancias del backend y no depende de variables en memoria.

    async obtenerBloqueoActivo(
        tipoBloqueo: TipoBloqueoBrevo
    ): Promise<Date | null> {

        const resultado =
            await this.prisma.$queryRaw<{
                bloqueado_hasta: Date;
            }[]>`

            SELECT
                periodo_fin AS bloqueado_hasta

            FROM public.cuotas_consumo_brevo

            WHERE

                tipo_consumo =
                ${tipoBloqueo}::varchar(60)

                AND

                periodo_inicio =
                '1970-01-01T00:00:00Z'::timestamptz

                AND

                periodo_fin > clock_timestamp()

            LIMIT 1

        `;


        return resultado[0]?.bloqueado_hasta ?? null;
    }

    // --------------------------------------------------
    // 7. Registrar un bloqueo temporal de Brevo
    // --------------------------------------------------
    // Registrar de forma persistente las restricciones temporales comunicadas por Brevo.
    // Si ya existe un bloqueo, conservar la fecha de finalización más tardía.
    // Una nueva petición no puede reducir la duración de un bloqueo establecido anteriormente.
    async registrarBloqueoTemporal(
        tipoBloqueo: TipoBloqueoBrevo
    ): Promise<Date> {

        const duracionMs =
            BREVO_BLOQUEO_HTTP_429_MS;


        // Validar la duración antes de actualizar Postgre
        if (
            !Number.isSafeInteger(duracionMs) ||
            duracionMs <= 0 ||
            duracionMs > 2147483647
        ) {

            throw new Error(
                'La duración del bloqueo de Brevo ' +
                'no es válida.'
            );
        }


        const resultado =
            await this.prisma.$queryRaw<{
                periodo_fin: Date;
            }[]>`

            INSERT INTO public.cuotas_consumo_brevo AS cuota (
                tipo_consumo,
                periodo_inicio,
                periodo_fin,
                consumo,
                creado_en,
                actualizado_en
            )

            VALUES (
                ${tipoBloqueo}::varchar(60),

                '1970-01-01T00:00:00Z'::timestamptz,

                clock_timestamp() +
                (
                    ${duracionMs}::integer *
                    interval '1 millisecond'
                ),

                0,

                clock_timestamp(),

                clock_timestamp()
            )

            ON CONFLICT (
                tipo_consumo,
                periodo_inicio
            )

            DO UPDATE SET

                periodo_fin = GREATEST(
                    cuota.periodo_fin,
                    EXCLUDED.periodo_fin
                ),

                actualizado_en = clock_timestamp()

            RETURNING
                periodo_fin

        `;


        const bloqueo = resultado[0];


        // No considerar registrado un bloqueo que Postgre no haya confirmado
        if (
            !bloqueo ||
            !(bloqueo.periodo_fin instanceof Date) ||
            !Number.isFinite(
                bloqueo.periodo_fin.getTime()
            )
        ) {

            throw new Error(
                'No se ha podido registrar el bloqueo ' +
                'temporal de Brevo.'
            );
        }


        return bloqueo.periodo_fin;
    }

    // --------------------------------------------------
    // 8. Comprobar la vigencia temporal de una reserva
    // --------------------------------------------------
    // Verificar mediante la hora de Postgre que aún queda tiempo suficiente para iniciar una petición a Brevo dentro del periodo reservado.
    // No se incrementa ni se modifica ningún contador.
    async comprobarVigenciaReserva(
        periodoFin: Date,
        tiempoMinimoMs: number
    ): Promise<boolean> {

        if (
            !(periodoFin instanceof Date) ||
            !Number.isFinite(periodoFin.getTime()) ||
            !Number.isSafeInteger(tiempoMinimoMs) ||
            tiempoMinimoMs < 0 ||
            tiempoMinimoMs > 2147483647
        ) {
            return false;
        }


        const resultado =
            await this.prisma.$queryRaw<{
                vigente: boolean;
            }[]>`

            SELECT

                clock_timestamp() +
                (
                    ${tiempoMinimoMs}::integer *
                    interval '1 millisecond'
                )

                < ${periodoFin}::timestamptz

                AS vigente

        `;


        return resultado[0]?.vigente === true;
    }



}



