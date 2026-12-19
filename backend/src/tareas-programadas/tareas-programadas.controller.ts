import { Controller, Post, Headers, HttpCode, HttpStatus, UnauthorizedException, ServiceUnavailableException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import { AvisosActivacionDespedidaService } from '../avisos-activacion-despedida/avisos-activacion-despedida.service';
import { ComunicacionesDespedidaService } from '../comunicaciones-despedida/comunicaciones-despedida.service';
import { RetencionDatosService } from '../retencion-datos-historico/retencion-datos.service';
import { NotificacionesAdministradorService } from '../correo/notificaciones-administrador.service';

// -------------------------------------------------------------
// Programación externa y optimización de recursos del MVP
// -------------------------------------------------------------
// Supabase Cron realiza las comprobaciones periódicas directamente sobre Postgre para evitar peticiones innecesarias al backend.
// El backend solo recibe peticiones programadas cuando existen operaciones pendientes cuyo plazo de ejecución se ha alcanzado.
// En el MVP, las comprobaciones ordinarias se realizan cada minuto entre las 07:00 am y las 02:00 am del día siguiente, utilizando la zona horaria de Barcelona.
// Durante la pausa nocturna se realiza una comprobación extraordinaria a las 03:30 am para reducir el retraso de las operaciones pendientes.
// La retención de datos se comprueba diariamente a las 03:00 am y solo genera peticiones al backend cuando existen registros vencidos.
// La limpieza del historial técnico de Cron se ejecuta directamente en Postgre a las 03:30 am y no requiere la intervención del backend.
// Estas restricciones horarias se aplican para optimizar el consumo de recursos de los planes gratuitos de Supabase y Render.
// La programación externa no modifica los periodos mínimos de seguridad ni los intervalos mínimos entre reintentos.
// El horario de procesamiento programado no restringe el acceso a la aplicación ni la recepción de webhooks de Brevo.
// La configuración horaria reside en Supabase Cron y no en este controlador.
// En el modo completo se podría eliminar la pausa nocturna para permitir el procesamiento continuo durante las 24 horas del día.

@Controller('tareas-programadas')
export class TareasProgramadasController {

    private readonly logger = new Logger(
        TareasProgramadasController.name
    );

    constructor(

        private readonly config: ConfigService,

        private readonly avisosActivacionDespedidaService:
            AvisosActivacionDespedidaService,

        private readonly comunicacionesDespedidaService:
            ComunicacionesDespedidaService,

        private readonly retencionDatosService:
            RetencionDatosService,

        private readonly notificacionesAdministradorService:
            NotificacionesAdministradorService


    ) { }

    // Comprobar el secreto utilizado para autorizar las tareas programadas
    private comprobarAutorizacion(
        secretoRecibido: string | undefined
    ): void {

        const secretoConfigurado =

            this.config.get<string>(
                'TAREAS_PROGRAMADAS_SECRET'
            );

        // Denegar el acceso cuando el servidor no tenga un secreto válido configurado
        if (

            !secretoConfigurado ||

            !/^[a-f0-9]{64}$/i.test(
                secretoConfigurado
            )

        ) {

            throw new ServiceUnavailableException(
                'Las tareas programadas no están configuradas.'
            );
        }

        if (

            typeof secretoRecibido !== 'string' ||

            !/^[a-f0-9]{64}$/i.test(
                secretoRecibido
            )

        ) {

            throw new UnauthorizedException(
                'La tarea programada no está autorizada.'
            );
        }

        // Comparar los secretos sin revelar su contenido ni utilizar comparaciones de duración variable
        const secretoValido = timingSafeEqual(

            Buffer.from(
                secretoConfigurado,
                'hex'
            ),

            Buffer.from(
                secretoRecibido,
                'hex'
            )
        );


        if (!secretoValido) {

            throw new UnauthorizedException(
                'La tarea programada no está autorizada.'
            );
        }
    }


    // Solicitar la ejecución de los ciclos de avisos de seguridad, comunicaciones de despedida y notificaciones ordinarias
    @Post('procesar-despedidas')
    @HttpCode(HttpStatus.ACCEPTED)
    procesarDespedidas(

        @Headers('x-tareas-programadas-secret')
        secreto: string | undefined

    ) {

        this.comprobarAutorizacion(secreto);

        const avisosHabilitados =

            this.config.get<string>(
                'AVISOS_ACTIVACION_AUTOMATICOS'
            ) === 'true';

        const comunicacionesHabilitadas =

            this.config.get<string>(
                'COMUNICACIONES_DESPEDIDA_AUTOMATICAS'
            ) === 'true';


        const notificacionesHabilitadas =

            this.config.get<string>(
                'NOTIFICACIONES_ADMINISTRADOR_AUTOMATICAS'
            ) === 'true';

        // Iniciar solo los ciclos habilitados en la configuración del servidor
        if (avisosHabilitados) {

            void this.avisosActivacionDespedidaService
                .procesarAvisosActivacion()
                .catch(() => {

                    this.logger.error(
                        'No se ha podido ejecutar la tarea programada de avisos.'
                    );
                });
        }

        if (comunicacionesHabilitadas) {

            void this.comunicacionesDespedidaService
                .procesarComunicacionesDespedida()
                .catch(() => {

                    this.logger.error(
                        'No se ha podido ejecutar la tarea programada de comunicaciones.'
                    );
                });
        }


        if (notificacionesHabilitadas) {

            void this.notificacionesAdministradorService
                .procesarNotificacionesAdministrador()
                .catch(() => {

                    this.logger.error(
                        'No se ha podido ejecutar la tarea programada de notificaciones ordinarias.'
                    );
                });
        }



        // Confirmar la recepción de la petición sin afirmar que los envíos o cierres hayan finalizado
        return {

            estado:

                avisosHabilitados ||
                    comunicacionesHabilitadas ||
                    notificacionesHabilitadas

                    ? 'comprobacion_solicitada'

                    : 'procesamiento_deshabilitado',

            avisosHabilitados,

            comunicacionesHabilitadas,

            notificacionesHabilitadas
        };
    }

    // Solicitar la ejecución del ciclo de conservación y eliminación de datos
    @Post('procesar-retencion')
    @HttpCode(HttpStatus.ACCEPTED)
    procesarRetencion(

        @Headers('x-tareas-programadas-secret')
        secreto: string | undefined

    ) {

        this.comprobarAutorizacion(secreto);


        const purgaHabilitada =

            this.config.get<string>(
                'PURGA_DATOS_AUTOMATICA'
            ) === 'true';

        // Ejecutar la retención únicamente cuando esté expresamente habilitada en la configuración del servidor
        if (purgaHabilitada) {

            void this.retencionDatosService
                .procesarRetencionDatos()
                .catch(() => {

                    this.logger.error(
                        'No se ha podido ejecutar la tarea programada de retención.'
                    );
                });
        }

        // Confirmar la recepción de la petición sin afirmar que las eliminaciones hayan finalizado
        return {

            estado:

                purgaHabilitada

                    ? 'comprobacion_solicitada'

                    : 'procesamiento_deshabilitado',

            purgaHabilitada
        };
    }

}