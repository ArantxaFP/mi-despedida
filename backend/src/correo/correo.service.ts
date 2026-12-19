import { Injectable, InternalServerErrorException, Logger, ServiceUnavailableException, BadGatewayException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BrevoClient, BrevoError, BrevoTimeoutError } from '@getbrevo/brevo';
import { BREVO_TIMEOUT_ENVIO_SEGUNDOS, BREVO_TIMEOUT_CONSULTA_SEGUNDOS, BREVO_MAX_REINTENTOS_SDK, BREVO_TIEMPO_MINIMO_CONSULTA_MS } from '../configuracion/tiempos-brevo';
import { CuotasBrevoService } from './cuotas-brevo.service';

// Tipos de avisos de seguridad enviados al administrador
export type TipoAvisoActivacion =
    | 'solicitud_activacion'
    | 'confirmacion_activacion'
    | 'reactivacion_periodo_seguridad';

// Clasificación de los errores producidos al solicitar el envío de un aviso de activación mediante Brevo
export type TipoErrorEnvioAvisoActivacion =
    | 'fallo_confirmado'
    | 'resultado_incierto';


// Error específico para comunicar al servicio de avisos el resultado de la petición realizada a Brevo.
// No incluye respuestas completas del proveedor ni información personal del destinatario.
export class ErrorEnvioAvisoActivacion extends Error {

    constructor(
        public readonly tipo: TipoErrorEnvioAvisoActivacion,
        public readonly codigoError: string
    ) {

        super(codigoError);

        this.name = 'ErrorEnvioAvisoActivacion';
    }
}

// Resultado de la consulta de los eventos de un intento de envío de un aviso de activación mediante Brevo.
// No incluye contenido del correo ni datos del destinatario.
// Una consulta aplazada no equivale a una ausencia de confirmación de entrega.
export type ResultadoConsultaAvisoBrevo =
    | {
        estado: 'entregado';
        referenciaProveedor: string;
        entregadoEn: Date;
    }
    | {
        estado: 'fallo_confirmado';
        referenciaProveedor: string;
        codigoError: string;
    }
    | {
        estado: 'sin_confirmar';
    }
    | {
        estado: 'consulta_aplazada';

        motivo:
        | 'cuota_consultas_no_disponible'
        | 'control_consumo_no_disponible'
        | 'limite_frecuencia_brevo'
        | 'periodo_consulta_caducado'
        | 'plazo_conservacion_correo_agotado'
        | 'consulta_tecnica_no_disponible'
        | 'consulta_incompleta';

        consultarDesde: Date | null;
    };

// Datos congelados de una comunicación de despedida destinada a una única persona
export type DatosEnvioComunicacionDespedida = {

    intentoId: string;

    nombreAdministrador: string;

    nombreDestinatario: string;

    correoDestinatario: string;

    mensajeGeneral: string;

    mensajePrivado: string | null;

    informacionCeremonia: string | null;
};

// Datos de una consulta recibida desde el formulario de contacto general
export type DatosEnvioContacto = {
    nombre: string;
    email: string;
    telefono: string;
    asunto: string;
    mensaje: string;
    correoDestinatario: string;
    urgente: boolean;
};

@Injectable()
export class CorreoService {

    private readonly logger = new Logger(CorreoService.name);
    private readonly brevo: BrevoClient;
    private readonly remitenteEmail: string;
    private readonly remitenteNombre: string;

    constructor(
        private readonly config: ConfigService,

        // Control persistente del consumo de Brevo
        private readonly cuotasBrevoService: CuotasBrevoService
    ) {

        this.brevo = new BrevoClient({
            apiKey: this.config.getOrThrow<string>('BREVO_API_KEY'),

            // Los reintentos son gestionados exclusivamente por el backend de Mi despedida
            maxRetries: BREVO_MAX_REINTENTOS_SDK
        });

        this.remitenteEmail =
            this.config.getOrThrow<string>('BREVO_REMITENTE_EMAIL');

        this.remitenteNombre =
            this.config.get<string>('BREVO_REMITENTE_NOMBRE')
            ?? 'Mi despedida';
    }

    // --------------------------------------------------
    // Escapar caracteres especiales para contenido HTML
    // --------------------------------------------------

    private escaparHtml(valor: string): string {
        return valor
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }


    // --------------------------------------------------
    // Enviar una consulta del formulario de contacto
    // --------------------------------------------------
    // La aceptación del correo por Brevo no supone una confirmación de entrega.
    // No registrar datos personales ni el contenido de la consulta en los logs.
    async enviarFormularioContacto(datos: DatosEnvioContacto): Promise<string> {

        const asunto = datos.urgente
            ? `Mi despedida - URGENTE - ${datos.asunto}`
            : `Mi despedida - Contacto - ${datos.asunto}`;

        const nombreSeguro = this.escaparHtml(datos.nombre);
        const emailSeguro = this.escaparHtml(datos.email);
        const telefonoSeguro = this.escaparHtml(datos.telefono || 'No facilitado');
        const asuntoSeguro = this.escaparHtml(datos.asunto);
        const mensajeSeguro = this.escaparHtml(datos.mensaje).replace(/\r\n|\r|\n/g, '<br>');

        const avisoUrgente = datos.urgente
            ? `<p style="padding:16px;background-color:#fff0eb;border-left:4px solid #ffa38c;">
            <strong>ATENCIÓN: Solicitud urgente para frenar un envío.</strong>
            Esta consulta requiere revisión prioritaria por parte de superadministración.
            Su recepción no modifica automáticamente ninguna activación.
           </p>`
            : '';

        const htmlContent = `
        <!DOCTYPE html>
        <html lang="es">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>${asuntoSeguro}</title>
        </head>
        <body style="margin:0;padding:24px 12px;background-color:#f5f7fa;font-family:Arial,Helvetica,sans-serif;color:#273244;font-size:15px;line-height:1.7;">
            <div style="max-width:600px;margin:0 auto;padding:32px 28px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">

                <h1 style="margin:0 0 24px;color:#071d49;font-size:24px;">Mi despedida</h1>
                <h2 style="color:#071d49;font-size:20px;">Nueva consulta de contacto</h2>

                ${avisoUrgente}

                <p><strong>Asunto:</strong> ${asuntoSeguro}</p>
                <p><strong>Nombre y apellidos:</strong> ${nombreSeguro}</p>
                <p><strong>Correo electrónico:</strong> ${emailSeguro}</p>
                <p><strong>Teléfono de contacto:</strong> ${telefonoSeguro}</p>

                <hr style="border:0;border-top:1px solid #e5e7eb;margin:28px 0;">

                <h2 style="color:#071d49;font-size:18px;">Mensaje</h2>
                <p>${mensajeSeguro}</p>

                <hr style="border:0;border-top:1px solid #e5e7eb;margin:28px 0;">

                <p style="font-size:13px;color:#667085;">
                    La persona que ha enviado esta consulta ha aceptado la política de privacidad
                    y ha superado la verificación de seguridad del formulario.
                </p>

                <p style="font-size:13px;color:#667085;">
                    Los datos han sido facilitados por la persona remitente.
                    Su identidad y la titularidad del correo electrónico no han sido verificadas.
                </p>

                <p style="font-size:13px;color:#667085;">
                    Puedes responder directamente a este correo para contactar con la persona remitente.
                </p>

            </div>
        </body>
        </html>
    `;

        const textContent = [
            'Mi despedida - Nueva consulta de contacto',
            ...(datos.urgente ? [
                'ATENCIÓN: Solicitud urgente para frenar un envío.',
                'Esta consulta no modifica automáticamente ninguna activación.'
            ] : []),
            `Asunto: ${datos.asunto}`,
            `Nombre y apellidos: ${datos.nombre}`,
            `Correo electrónico: ${datos.email}`,
            `Teléfono de contacto: ${datos.telefono || 'No facilitado'}`,
            `Mensaje:\n${datos.mensaje}`,
            'La persona remitente ha aceptado la política de privacidad y ha superado la verificación de seguridad.',
            'Su identidad y la titularidad de su correo electrónico no han sido verificadas.'
        ].join('\n\n');

        try {
            const resultado = await this.brevo.transactionalEmails.sendTransacEmail({
                sender: {
                    name: this.remitenteNombre,
                    email: this.remitenteEmail
                },
                to: [{
                    email: datos.correoDestinatario
                }],
                replyTo: {
                    email: datos.email
                },
                subject: asunto,
                htmlContent,
                textContent,
                tags: [
                    'formulario-contacto',
                    datos.urgente ? 'contacto-urgente' : 'contacto-general'
                ]
            }, {
                timeoutInSeconds: BREVO_TIMEOUT_ENVIO_SEGUNDOS,
                maxRetries: 0
            });

            if (typeof resultado.messageId !== 'string' || !resultado.messageId.trim()) {
                throw new ErrorEnvioAvisoActivacion(
                    'resultado_incierto',
                    'BREVO_SIN_REFERENCIA'
                );
            }

            return resultado.messageId;

        } catch (error) {

            // Diferenciar un rechazo confirmado de un resultado de envío incierto
            const errorClasificado = this.clasificarErrorEnvioAvisoActivacion(error);

            this.logger.warn(
                `Formulario de contacto. Resultado: ${errorClasificado.tipo}. Código: ${errorClasificado.codigoError}.`
            );

            if (errorClasificado.tipo === 'fallo_confirmado') {
                throw new ServiceUnavailableException('No se ha podido solicitar el envío de la consulta.');
            }

            throw new BadGatewayException('No se ha podido confirmar el envío de la consulta.');
        }
    }

    // Enviar al administrador un aviso de renuncia sin identificar al contacto lanzador.
    // La aceptación de Brevo no garantiza la entrega efectiva del correo.
    async enviarAvisoRenunciaLanzador(
        correo: string,
        nombre: string,
        enlace: string,
        notificacionId: string,
        intentoId: string
    ): Promise<string> {

        return this.enviarNotificacionAdministrador(
            'renuncia_lanzador',
            correo,
            nombre,
            enlace,
            notificacionId,
            intentoId
        );
    }


    // Enviar una notificación sin identificar a los contactos lanzadores por mantener la privacidad en contenido del mail
    async enviarNotificacionAdministrador(
        tipoNotificacion:
            | 'renuncia_lanzador'
            | 'invitacion_caducada'
            | 'perdida_minimo_lanzadores',
        correo: string,
        nombre: string,
        enlace: string,
        notificacionId: string,
        intentoId: string
    ): Promise<string> {

        // Seleccionar el contenido correspondiente al acontecimiento que ha generado la notificación
        const contenido = {

            renuncia_lanzador: {
                mensaje:
                    'Te informamos de que uno de tus contactos lanzadores ha renunciado voluntariamente a su autorización.',
                etiqueta: 'aviso-renuncia-lanzador'
            },

            invitacion_caducada: {
                mensaje:
                    'Te informamos de que una de las invitaciones enviadas a tus contactos lanzadores ha caducado.',
                etiqueta: 'aviso-invitacion-caducada'
            },

            perdida_minimo_lanzadores: {
                mensaje:
                    'Te informamos de que actualmente tu despedida no dispone del mínimo de dos contactos lanzadores habilitados.',
                etiqueta: 'aviso-perdida-minimo-lanzadores'
            }

        }[tipoNotificacion];

        // Validar el identificador interno utilizado para correlacionar los eventos de Brevo
        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
                .test(notificacionId)
        ) {
            throw new ErrorEnvioAvisoActivacion(
                'fallo_confirmado',
                'IDENTIFICADOR_NOTIFICACION_INVALIDO'
            );
        }

        const nombreSeguro = this.escaparHtml(nombre);
        const enlaceSeguro = this.escaparHtml(enlace);
        // Validar el identificador individual del intento de envío
        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
                .test(intentoId)
        ) {

            throw new ErrorEnvioAvisoActivacion(
                'fallo_confirmado',
                'IDENTIFICADOR_INTENTO_INVALIDO'
            );
        }



        const htmlContent = `
            <!DOCTYPE html>
            <html lang="es">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport"
                      content="width=device-width, initial-scale=1.0">
                <title>Aviso sobre tus contactos lanzadores - Mi despedida</title>
            </head>

            <body style="
                margin: 0;
                padding: 24px 12px;
                background-color: #f5f7fa;
                font-family: Arial, Helvetica, sans-serif;
                color: #273244;
                font-size: 15px;
                line-height: 1.7;
            ">

                <div style="
                    max-width: 600px;
                    margin: 0 auto;
                    padding: 32px 28px;
                    background-color: #ffffff;
                    border: 1px solid #e5e7eb;
                    border-radius: 12px;
                ">

                    <h1 style="
                        margin: 0 0 24px;
                        color: #071d49;
                        font-size: 24px;
                        font-weight: 700;
                    ">
                        Mi despedida
                    </h1>

                    <p>Hola, ${nombreSeguro}:</p>

                    <p>
                        ${this.escaparHtml(contenido.mensaje)}
                    </p>

                    <p>
                        Para consultar más información y revisar el estado
                        de tus contactos lanzadores, accede al panel de tu
                        cuenta de Mi Despedida.
                    </p>

                    <p>
                        Recuerda que es necesario que dispongas de un mínimo
                        de <strong>dos contactos lanzadores habilitados</strong>.
                        Comprueba si tu despedida sigue cumpliendo con este requisito.
                    </p>

                    <table role="presentation"
                           cellspacing="0"
                           cellpadding="0"
                           border="0"
                           align="center"
                           style="margin: 28px auto;">
                        <tr>
                            <td align="center"
                                bgcolor="#071d49"
                                style="border-radius: 6px;">

                                <a href="${enlaceSeguro}"
                                   target="_blank"
                                   rel="noopener noreferrer"
                                   style="
                                       display: inline-block;
                                       padding: 14px 26px;
                                       background-color: #071d49;
                                       color: #ffffff;
                                       font-size: 15px;
                                       font-weight: bold;
                                       line-height: 20px;
                                       text-decoration: none;
                                       border-radius: 6px;
                                   ">
                                    Acceder a Mi Despedida
                                </a>

                            </td>
                        </tr>
                    </table>

                    <p>
                        Un saludo cordial,
                    </p>

                    <p>
                        El equipo de Mi Despedida
                    </p>

                    <hr style="
                        border: 0;
                        border-top: 1px solid #e5e7eb;
                        margin: 28px 0 20px;
                    ">

                    <p style="
                        margin-bottom: 0;
                        color: #667085;
                        font-size: 13px;
                        font-style: italic;
                    ">
                        Por favor, no respondas a este mensaje.
                    </p>

                </div>

            </body>
            </html>
        `;

        try {

            const resultado =
                await this.brevo.transactionalEmails.sendTransacEmail({
                    sender: {
                        name: this.remitenteNombre,
                        email: this.remitenteEmail
                    },
                    to: [{
                        email: correo,
                        name: nombre
                    }],
                    subject: 'Mi Despedida | Aviso sobre tus contactos lanzadores',

                    htmlContent,

                    // Versión alternativa de texto plano
                    textContent:
                        `Hola, ${nombre}:\n\n` +
                        `${contenido.mensaje}\n\n` +
                        'Para consultar más información y revisar el estado ' +
                        'de tus contactos lanzadores, accede al panel de tu ' +
                        'cuenta de Mi Despedida.\n\n' +
                        'Recuerda que es necesario que dispongas de un mínimo ' +
                        'de dos contactos lanzadores habilitados. ' +
                        'Comprueba si tu despedida sigue cumpliendo con este requisito.\n\n' +
                        `Acceder a Mi Despedida:\n${enlace}\n\n` +
                        'Un saludo cordial,\n\n' +
                        'El equipo de Mi Despedida\n\n' +
                        'Por favor, no respondas a este mensaje.',

                    tags: [
                        'notificacion-administrador',
                        contenido.etiqueta,
                        `notificacion-${notificacionId}`,
                        `intento-${intentoId}`
                    ]

                }, {
                    timeoutInSeconds: BREVO_TIMEOUT_ENVIO_SEGUNDOS,
                    maxRetries: BREVO_MAX_REINTENTOS_SDK
                });

            if (
                typeof resultado.messageId !== 'string' ||
                resultado.messageId.trim().length === 0 ||
                resultado.messageId.length > 255
            ) {
                throw new ErrorEnvioAvisoActivacion(
                    'resultado_incierto',
                    'BREVO_SIN_REFERENCIA'
                );
            }

            return resultado.messageId.trim();

        } catch (error) {

            // Diferenciar los rechazos confirmados de los resultados inciertos
            const errorClasificado =
                this.clasificarErrorEnvioAvisoActivacion(error);

            // No registrar datos personales ni respuestas completas del proveedor
            this.logger.warn(
                'Notificación ordinaria al administrador. ' +
                `Resultado: ${errorClasificado.tipo}. ` +
                `Código: ${errorClasificado.codigoError}.`
            );

            throw errorClasificado;
        }
    }


    // --------------------------------------------------
    // 1. Enviar una invitación para actuar como lanzador
    // --------------------------------------------------

    async enviarInvitacionLanzador(
        correo: string,
        nombre: string,
        enlace: string
    ): Promise<string> {

        const nombreSeguro = this.escaparHtml(nombre);
        const enlaceSeguro = this.escaparHtml(enlace);

        // Versión HTML del correo con botón de acceso.
        // Los estilos se aplican en línea por compatibilidad con los principales clientes de correo.
        const htmlContent = `
            <!DOCTYPE html>
            <html lang="es">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport"
                      content="width=device-width, initial-scale=1.0">
                <title>Invitación como lanzador - Mi despedida</title>
            </head>

            <body style="
                margin: 0;
                padding: 24px 12px;
                background-color: #f5f7fa;
                font-family: Arial, Helvetica, sans-serif;
                color: #273244;
                font-size: 15px;
                line-height: 1.7;
            ">

                <div style="
                    max-width: 600px;
                    margin: 0 auto;
                    padding: 32px 28px;
                    background-color: #ffffff;
                    border: 1px solid #e5e7eb;
                    border-radius: 12px;
                ">

                    <h1 style="
                        margin: 0 0 24px;
                        color: #071d49;
                        font-size: 24px;
                        font-weight: 700;
                    ">
                        Mi despedida
                    </h1>

                    <p>Hola, ${nombreSeguro}.</p>

                    <p>
                        Has recibido una invitación para actuar
                        como lanzador en Mi despedida.
                    </p>

                    <p>
                        Puedes consultar la invitación
                        pulsando el siguiente botón:
                    </p>

                    <table role="presentation"
                           cellspacing="0"
                           cellpadding="0"
                           border="0"
                           align="center"
                           style="margin: 28px auto;">
                        <tr>
                            <td align="center"
                                bgcolor="#071d49"
                                style="border-radius: 6px;">

                                <a href="${enlaceSeguro}"
                                   target="_blank"
                                   style="
                                       display: inline-block;
                                       padding: 14px 26px;
                                       background-color: #071d49;
                                       color: #ffffff;
                                       font-size: 15px;
                                       font-weight: bold;
                                       line-height: 20px;
                                       text-decoration: none;
                                       border-radius: 6px;
                                   ">
                                    Consultar la invitación
                                </a>

                            </td>
                        </tr>
                    </table>

                    <p>
                        Esta invitación tiene una vigencia de
                        <strong>siete días</strong>.
                        Abrir el enlace no implica aceptarla.
                    </p>

                    <p>
                        Para aceptar o rechazar tendrás que verificar
                        que tienes acceso al correo al que se ha
                        enviado esta invitación.
                    </p>

                    <p>
                        No necesitas registrarte ni crear una
                        cuenta de administrador.
                    </p>

                    <p>
                        Si aceptas, podrás solicitar posteriormente
                        un acceso temporal desde la web de Mi despedida.
                        No necesitarás conservar este correo para ello.
                    </p>

                    <hr style="
                        border: 0;
                        border-top: 1px solid #e5e7eb;
                        margin: 28px 0 20px;
                    ">

                    <p style="
                        margin-bottom: 0;
                        color: #667085;
                        font-size: 13px;
                    ">
                        Si no esperabas este mensaje,
                        puedes ignorarlo.
                    </p>

                </div>

            </body>
            </html>
        `;

        try {
            const resultado =
                await this.brevo.transactionalEmails.sendTransacEmail({
                    sender: {
                        name: this.remitenteNombre,
                        email: this.remitenteEmail
                    },
                    to: [
                        {
                            email: correo,
                            name: nombre
                        }
                    ],
                    subject: 'Mi despedida - Invitación como lanzador',

                    // Versión HTML con botón clicable
                    htmlContent,

                    // Versión alternativa de texto plano
                    textContent:
                        `Hola, ${nombre}.\n\n` +
                        'Has recibido una invitación para actuar como ' +
                        'lanzador en Mi despedida.\n\n' +
                        `Puedes consultar la invitación aquí:\n${enlace}\n\n` +
                        'Esta invitación tiene una vigencia de siete días. ' +
                        'Abrir el enlace no implica aceptarla.\n\n' +
                        'Para aceptar o rechazar tendrás que verificar ' +
                        'que tienes acceso al correo al que se ha enviado ' +
                        'esta invitación.\n\n' +
                        'No necesitas registrarte ni crear una cuenta ' +
                        'de administrador.\n\n' +
                        'Si aceptas, podrás solicitar posteriormente ' +
                        'un acceso temporal desde la web de Mi despedida. ' +
                        'No necesitarás conservar este correo para ello.\n\n' +
                        'Si no esperabas este mensaje, puedes ignorarlo.'
                });

            if (!resultado.messageId) {
                throw new Error(
                    'Brevo no ha devuelto un identificador del mensaje.'
                );
            }

            return resultado.messageId;

        } catch (error) {
            this.logger.error(
                'Error al solicitar el envío de una invitación a Brevo',
                error instanceof Error ? error.message : String(error)
            );

            throw new InternalServerErrorException(
                'No se ha podido solicitar el envío del correo.'
            );
        }
    }

    // --------------------------------------------------
    // 2. Enviar un código de verificación al lanzador
    // --------------------------------------------------

    async enviarCodigoVerificacionLanzador(
        correo: string,
        nombre: string,
        codigo: string
    ): Promise<string> {

        // El código debe tener exactamente ocho dígitos
        if (!/^\d{8}$/.test(codigo)) {
            throw new InternalServerErrorException(
                'No se ha podido preparar el código de verificación.'
            );
        }

        try {
            const resultado =
                await this.brevo.transactionalEmails.sendTransacEmail({
                    sender: {
                        name: this.remitenteNombre,
                        email: this.remitenteEmail
                    },
                    to: [
                        {
                            email: correo,
                            name: nombre
                        }
                    ],
                    subject: 'Mi despedida - Código de verificación',
                    textContent:
                        `Hola, ${nombre}.\n\n` +
                        'Has solicitado verificar tu dirección de correo ' +
                        'para responder a una invitación como lanzador ' +
                        'en Mi despedida.\n\n' +
                        `Tu código de verificación es: ${codigo}\n\n` +
                        'Este código caduca a los 10 minutos.\n\n' +
                        'Introdúcelo en la pantalla donde estás ' +
                        'respondiendo a la invitación.\n\n' +
                        'Verificar tu correo no supone aceptar ' +
                        'automáticamente la invitación. ' +
                        'Después podrás elegir expresamente ' +
                        'si quieres aceptarla o rechazarla.\n\n' +
                        'No compartas este código con nadie.\n\n' +
                        'Si no has solicitado esta verificación, ' +
                        'puedes ignorar el mensaje.'
                });

            if (!resultado.messageId) {
                throw new Error(
                    'Brevo no ha confirmado la solicitud de envío del código.'
                );
            }

            // Solo devolvemos el identificador del mensaje.
            // No devolvemos ni registramos el código.
            return resultado.messageId;

        } catch (error) {
            this.logger.error(
                'Error al solicitar el envío del código de verificación',
                error instanceof Error ? error.message : String(error)
            );

            throw new InternalServerErrorException(
                'No se ha podido solicitar el envío del código de verificación.'
            );
        }
    }


    // --------------------------------------------------
    // 3. Enviar invitación para crear una cuenta de superadministrador
    // --------------------------------------------------

    async enviarInvitacionSuperadministrador(
        correo: string,
        nombre: string,
        enlace: string
    ): Promise<string> {

        const nombreSeguro = this.escaparHtml(nombre);
        const enlaceSeguro = this.escaparHtml(enlace);

        // El enlace original no se guarda en Postgre ni se devuelve al navegador.
        // Supabase controla su utilización y caducidad.
        const htmlContent = `
            <!DOCTYPE html>
            <html lang="es">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <title>Invitación a Mi despedida</title>
            </head>
            <body style="font-family:Arial,sans-serif;line-height:1.6;color:#273244;
                         background-color:#f5f7fa;padding:24px;">
                <div style="max-width:600px;margin:auto;padding:32px;
                            background-color:#ffffff;border-radius:12px;">
                    <h1 style="color:#071d49;">Mi despedida</h1>

                    <p>Hola, ${nombreSeguro}.</p>

                    <p>
                        Has recibido una invitación para incorporarte
                        a Mi despedida como superadministrador.
                    </p>

                    <p>
                        Para verificar tu correo y establecer tu contraseña,
                        utiliza el siguiente enlace:
                    </p>

                    <p>
                        <a href="${enlaceSeguro}"
                           style="display:inline-block;padding:12px 20px;
                                  background-color:#071d49;color:#ffffff;
                                  text-decoration:none;border-radius:6px;">
                            Activar mi cuenta
                        </a>
                    </p>

                    <p>
                        El enlace es de un solo uso y 
                        caduca 1 hora después de su creación.
                    </p>

                    <p>
                        Si no esperabas esta invitación, puedes ignorarla.
                        No compartas este enlace.
                    </p>
                </div>
            </body>
            </html>
        `;

        try {
            const resultado =
                await this.brevo.transactionalEmails.sendTransacEmail({
                    sender: {
                        name: this.remitenteNombre,
                        email: this.remitenteEmail
                    },
                    to: [{
                        email: correo,
                        name: nombre
                    }],
                    subject: 'Mi despedida - Invitación de superadministrador',
                    htmlContent,
                    textContent:
                        `Hola, ${nombre}.\n\n` +
                        'Has sido invitado a Mi despedida como superadministrador.\n' +
                        'Verifica tu correo y establece tu contraseña aquí:\n' +
                        `${enlace}\n\n` +
                        'Este enlace es de un solo uso y ' +
                        'caduca 1 hora después de su creación.\n\n' +
                        'Si no esperabas esta invitación, ignórala.'

                });

            if (!resultado.messageId) {
                throw new Error(
                    'Brevo no ha confirmado la solicitud de envío.'
                );
            }

            // Solo devolver el identificador del envío
            return resultado.messageId;

        } catch (error) {
            this.logger.error(
                'Error al enviar la invitación de superadministrador',
                error instanceof Error ? error.message : String(error)
            );

            throw new InternalServerErrorException(
                'No se ha podido enviar la invitación.'
            );
        }
    }


    // Correos del acceso posterior como lanzador.
    // No confundir con la verificación de una invitación.
    async enviarCodigoAccesoLanzador(
        correo: string,
        nombre: string,
        codigo: string
    ): Promise<string> {
        if (!/^\d{8}$/.test(codigo)) {
            throw new InternalServerErrorException('Código de acceso no válido.');
        }
        try {
            const resultado = await this.brevo.transactionalEmails.sendTransacEmail({
                sender: { name: this.remitenteNombre, email: this.remitenteEmail },
                to: [{ email: correo, name: nombre }],
                subject: 'Mi despedida - Código de acceso como contacto lanzador',
                textContent:
                    `Hola, ${nombre}.\n\n` +
                    'Has solicitado acceder como contacto lanzador a Mi despedida.\n\n' +
                    `Tu código de acceso es: ${codigo}\n\n` +
                    'Este código es de un solo uso y caduca a los 10 minutos.\n' +
                    'Introdúcelo en la pantalla desde la que has solicitado el acceso.\n\n' +
                    'Si tienes autorización para actuar como lanzador de varias personas, ' +
                    'en el siguiente paso podrás seleccionar para quién quieres actuar.\n\n' +
                    'Tu sesión tendrá una duración máxima de una hora.\n\n' +
                    'Acceder como contacto lanzador no inicia ni confirma ninguna activación.\n\n' +
                    'No compartas este código con nadie.\n\n' +
                    'Si no has solicitado este acceso, puedes ignorar este mail.'


            });
            if (!resultado.messageId) throw new Error('Brevo no confirmó el envío.');
            return resultado.messageId;
        } catch (error) {
            this.logger.error('Brevo no confirmó el envío del código de acceso',
                error instanceof Error ? error.message : String(error));
            throw new InternalServerErrorException('No se ha podido enviar el código de acceso.');
        }
    }


    // --------------------------------------------------
    // Clasificar los errores de envío de avisos de activación
    // --------------------------------------------------

    // Distinguir los rechazos confirmados por Brevo de los resultados cuya aceptación se desconoce
    private clasificarErrorEnvioAvisoActivacion(
        error: unknown
    ): ErrorEnvioAvisoActivacion {

        // Si se supera el tiempo de espera, Brevo podría haber recibido y aceptado la petición
        if (error instanceof BrevoTimeoutError) {

            return new ErrorEnvioAvisoActivacion(
                'resultado_incierto',
                'BREVO_TIMEOUT'
            );
        }


        // Comprobar los errores devueltos por la API de Brevo
        if (error instanceof BrevoError) {

            const estadoHttp = error.statusCode;


            // Respuestas que indican un rechazo de la petición.
            // Se utiliza una lista explícita para evitar interpretar como fallo confirmado cualquier error.
            if (
                typeof estadoHttp === 'number' &&
                [
                    400,
                    401,
                    402,
                    403,
                    404,
                    405,
                    413,
                    415,
                    422,
                    429
                ].includes(estadoHttp)
            ) {

                return new ErrorEnvioAvisoActivacion(
                    'fallo_confirmado',
                    `BREVO_HTTP_${estadoHttp}`
                );
            }


            // Los errores internos, tiempos de espera y respuestas no clasificadas 
            // no garantizan que Brevo no haya aceptado el envío.
            return new ErrorEnvioAvisoActivacion(
                'resultado_incierto',

                typeof estadoHttp === 'number'
                    ? `BREVO_HTTP_${estadoHttp}`
                    : 'BREVO_RESULTADO_INCIERTO'
            );
        }


        // Conservar errores específicos ya clasificados
        if (error instanceof ErrorEnvioAvisoActivacion) {

            return error;
        }


        // Errores de conexión, interrupciones u otros resultados que no permitan confirmar el rechazo
        return new ErrorEnvioAvisoActivacion(
            'resultado_incierto',
            'BREVO_ERROR_NO_CLASIFICADO'
        );
    }

    // Enviar avisos de seguridad al administrador durante el proceso de activación de su despedida.
    // Este método solicita el envío a Brevo.
    // La gestión de estados, intentos y reintentos se realiza desde el servicio de avisos de activación.
    // La aceptación de Brevo no implica la entrega efectiva del correo.
    async enviarAvisoActivacionAdministrador(
        correo: string,
        nombre: string,
        tipoAviso: TipoAvisoActivacion,
        enlace: string,
        intentoId: string
    ): Promise<string> {

        // Comprobar que el identificador corresponde a un UUID.
        // Se utilizará para correlacionar los eventos de Brevo con el intento registrado previamente en Postgre.
        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
                .test(intentoId)
        ) {
            throw new InternalServerErrorException(
                'El identificador del intento de envío no es válido.'
            );
        }

        const nombreSeguro = this.escaparHtml(nombre);
        const enlaceSeguro = this.escaparHtml(enlace);

        let asunto: string;
        let titulo: string;
        let contenido: string;
        let instrucciones: string;

        // Preparar el contenido según el tipo de aviso
        switch (tipoAviso) {

            case 'solicitud_activacion':

                asunto =
                    'Mi despedida - Solicitud de activación de tu despedida';

                titulo =
                    'Se ha solicitado la activación de tu despedida';

                contenido =
                    'Uno de tus contactos lanzadores ha solicitado ' +
                    'la activación de tu despedida.';

                instrucciones =
                    'La solicitud todavía está pendiente de confirmación ' +
                    'por otro contacto lanzador autorizado. ' +
                    'Si esta activación no es correcta, accede a tu cuenta ' +
                    'para cancelarla.';

                break;


            case 'confirmacion_activacion':

                asunto =
                    'Mi despedida - Confirmación de activación de tu despedida';

                titulo =
                    'Se ha confirmado la activación de tu despedida';

                contenido =
                    'Un segundo contacto lanzador autorizado ha confirmado ' +
                    'la solicitud de activación de tu despedida.';

                instrucciones =
                    'Desde el momento en que el segundo contacto lanzador ' +
                    'ha confirmado la activación, se ha iniciado un periodo ' +
                    'de seguridad de 24 horas. ' +
                    'Si esta activación no es correcta, accede a tu cuenta ' +
                    'lo antes posible para cancelarla antes de que se inicie ' +
                    'el envío de tus comunicaciones de despedida.';

                break;


            case 'reactivacion_periodo_seguridad':

                asunto =
                    'Mi despedida - Reinicio del periodo de seguridad';

                titulo =
                    'Se ha reiniciado el periodo de seguridad';

                contenido =
                    'Tu cuenta ha sido reactivada después de haber estado ' +
                    'suspendida durante el periodo de seguridad de una ' +
                    'activación de tu despedida.';

                instrucciones =
                    'Se ha reiniciado el periodo de seguridad de la activación. ' +
                    'Si esta activación no es correcta, accede a tu cuenta ' +
                    'lo antes posible para cancelarla antes de que se inicie ' +
                    'el envío de tus comunicaciones de despedida.';
                break;


            default:

                throw new InternalServerErrorException(
                    'El tipo de aviso de activación no es válido.'
                );
        }


        // Escapar el contenido que se incorpora al mail
        const tituloSeguro = this.escaparHtml(titulo);
        const contenidoSeguro = this.escaparHtml(contenido);
        const instruccionesSeguras = this.escaparHtml(instrucciones);


        // No se incluyen contactos destinatarios ni mensajes privados
        const htmlContent = `
        <!DOCTYPE html>
        <html lang="es">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport"
                  content="width=device-width, initial-scale=1.0">
            <title>${tituloSeguro}</title>
        </head>

        <body style="
            margin:0;
            padding:24px 12px;
            background-color:#f5f7fa;
            font-family:Arial,Helvetica,sans-serif;
            color:#273244;
            font-size:15px;
            line-height:1.7;
        ">

            <div style="
                max-width:600px;
                margin:0 auto;
                padding:32px 28px;
                background-color:#ffffff;
                border:1px solid #e5e7eb;
                border-radius:12px;
            ">

                <h1 style="
                    margin:0 0 24px;
                    color:#071d49;
                    font-size:24px;
                ">
                    Mi despedida
                </h1>

                <h2 style="
                    color:#071d49;
                    font-size:20px;
                ">
                    ${tituloSeguro}
                </h2>

                <p>Hola, ${nombreSeguro}.</p>

                <p>${contenidoSeguro}</p>

                <p>${instruccionesSeguras}</p>

                <table role="presentation"
                       cellspacing="0"
                       cellpadding="0"
                       align="center"
                       style="margin:28px auto;">

                    <tr>
                        <td bgcolor="#071d49"
                            style="border-radius:6px;">

                            <a href="${enlaceSeguro}"
                               target="_blank"
                               style="
                                   display:inline-block;
                                   padding:14px 26px;
                                   color:#ffffff;
                                   text-decoration:none;
                                   font-weight:bold;
                               ">
                                Acceder a mi cuenta
                            </a>

                        </td>
                    </tr>

                </table>

                <p>
                    <strong>
                    Si esta activación no es correcta,
                    accede a tu cuenta para cancelarla
                    mientras todavía esté permitido.
                    </strong>
                </p>

                <p>
                    Este aviso es una medida de seguridad
                    de Mi despedida.
                </p>

                <hr style="
                    border:0;
                    border-top:1px solid #e5e7eb;
                    margin:28px 0 20px;
                ">

                <p style="
                    color:#667085;
                    font-size:13px;
                ">
                    No respondas a este correo ni compartas
                    tus credenciales de acceso.
                </p>

            </div>

        </body>
        </html>
    `;


        // Solicitar el envío a Brevo
        try {

            const resultado =
                await this.brevo.transactionalEmails.sendTransacEmail({
                    sender: {
                        name: this.remitenteNombre,
                        email: this.remitenteEmail
                    },
                    to: [{
                        email: correo,
                        name: nombre
                    }],
                    subject: asunto,
                    htmlContent,

                    // Identificar el tipo de comunicación y el intento registrado previamente en Postgre.
                    // Con esto se pueden correlacionar los eventos de Brevo aunque no se reciba la respuesta original de la API.
                    tags: [
                        'aviso-activacion',
                        `intento-${intentoId}`
                    ],

                    // Versión alternativa en texto plano
                    textContent:
                        `Hola, ${nombre}.\n\n` +
                        `${titulo}\n\n` +
                        `${contenido}\n\n` +
                        `${instrucciones}\n\n` +
                        `Accede a tu cuenta:\n${enlace}\n\n` +
                        'Si esta activación no es correcta, accede a tu ' +
                        'cuenta para cancelarla mientras todavía ' +
                        'esté disponible la opción.\n\n' +
                        'Este aviso es una medida de seguridad ' +
                        'de Mi despedida.\n\n' +
                        'No respondas a este correo ni compartas ' +
                        'tus credenciales de acceso.'
                }, {

                    // Limitar el tiempo de espera de la petición a Brevo mediante la configuración centralizada
                    timeoutInSeconds: BREVO_TIMEOUT_ENVIO_SEGUNDOS,

                    // Los reintentos son gestionados exclusivamente por el servicio de avisos de Mi despedida
                    maxRetries: BREVO_MAX_REINTENTOS_SDK
                });

            // Si Brevo no devuelve una referencia válida, no podemos confirmar el resultado de la petición
            if (
                typeof resultado.messageId !== 'string' ||
                resultado.messageId.trim().length === 0
            ) {

                throw new ErrorEnvioAvisoActivacion(
                    'resultado_incierto',
                    'BREVO_SIN_REFERENCIA'
                );
            }


            // Devolver el identificador asignado por Brevo al mensaje.
            // Se almacenará como referencia del proveedor.
            // El UUID incluido en las etiquetas permite correlacionar los eventos incluso si esta respuesta no llega al backend.
            return resultado.messageId;

        } catch (error) {

            // Clasificar el resultado de la petición realizada a Brevo
            const errorClasificado =
                this.clasificarErrorEnvioAvisoActivacion(
                    error
                );


            // Registrar solo información operativa.
            // No guardar datos personales, contenido del correo, credenciales ni respuestas completas del proveedor.
            this.logger.warn(
                `Aviso de activación: ${tipoAviso}. ` +
                `Resultado: ${errorClasificado.tipo}. ` +
                `Código: ${errorClasificado.codigoError}.`
            );


            // Comunicar el resultado al servicio que gestiona los estados, intentos y reintentos
            throw errorClasificado;
        }

    }


    // OJO: método del anterior sistema de acceso mediante enlace.
    // El nuevo acceso unificado utiliza exclusivamente códigos de ocho dígitos.
    // Pendiente de eliminar cuando se comprueben las referencias del proyecto.
    // Recordar quitarlo dentro de unos días
    async enviarEnlaceAccesoLanzador(
        correo: string,
        nombre: string,
        nombreAdministrador: string,
        enlace: string
    ): Promise<string> {
        const nombreSeguro = this.escaparHtml(nombre);
        const titularSeguro = this.escaparHtml(nombreAdministrador);
        const enlaceSeguro = this.escaparHtml(enlace);
        const htmlContent = `
            <div style="max-width:600px;margin:auto;padding:28px;font-family:Arial,sans-serif;color:#273244;line-height:1.6">
                <h1 style="color:#071d49">Mi despedida</h1>
                <p>Hola, ${nombreSeguro}.</p>
                <p>Has solicitado acceder como lanzador de <strong>${titularSeguro}</strong>.</p>
                <p>Utiliza este enlace exclusivo y de un solo uso:</p>
                <p style="margin:28px 0">
                    <a href="${enlaceSeguro}" style="background:#071d49;color:white;padding:14px 22px;border-radius:6px;text-decoration:none">
                        Acceder como lanzador
                    </a>
                </p>
                <p>Este enlace caduca a los <strong>7 días</strong>. Al abrirlo podrás iniciar una sesión temporal de hasta una hora para actuar exclusivamente sobre esta cuenta.</p>
                <p>Acceder no inicia ni confirma automáticamente ningún envío. Esas acciones requieren tu confirmación expresa.</p>
                <p>No podrás consultar los contactos ni los mensajes privados de esta persona.</p>
                <p style="color:#667085;font-size:13px">Si no has solicitado este acceso, puedes ignorar el correo.</p>
            </div>`;
        try {
            const resultado = await this.brevo.transactionalEmails.sendTransacEmail({
                sender: { name: this.remitenteNombre, email: this.remitenteEmail },
                to: [{ email: correo, name: nombre }],
                subject: 'Mi despedida - Tu acceso temporal como lanzador',
                htmlContent,
                textContent:
                    `Hola, ${nombre}.\n\n` +
                    `Puedes acceder como lanzador de ${nombreAdministrador}:\n${enlace}\n\n` +
                    'El enlace es de un solo uso y caduca a los 7 días. ' +
                    'La sesión durará como máximo una hora. ' +
                    'Abrir el enlace no activa ningún envío.\n\n' +
                    'Si no has solicitado el acceso, ignora el mensaje.'
            });
            if (!resultado.messageId) throw new Error('Brevo no confirmó el envío.');
            return resultado.messageId;
        } catch (error) {
            this.logger.error('Brevo no confirmó el envío del enlace de acceso',
                error instanceof Error ? error.message : String(error));
            throw new InternalServerErrorException('No se ha podido enviar el enlace de acceso.');
        }
    }


    // --------------------------------------------------
    // Consultar los eventos de un aviso de activación
    // --------------------------------------------------
    // Consultar la información de Brevo antes de realizar un nuevo intento de envío de un aviso de seguridad.
    // La ausencia de eventos no demuestra que un correo no haya sido entregado.
    async consultarResultadoAvisoActivacion(
        intentoId: string,
        referenciaProveedor: string | null,
        correoDestinatario: string,
        limiteConservacionCorreo: Date | null = null
    ): Promise<ResultadoConsultaAvisoBrevo> {

        // Comprobar el identificador interno del intento
        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
                .test(intentoId)
        ) {
            return {
                estado: 'sin_confirmar'
            };
        }


        const etiquetaIntento =
            `intento-${intentoId}`;


        // Mantener una referencia común para todos los eventos correspondientes al mismo mensaje
        const referenciasEncontradas =
            new Set<string>();


        let entregaConfirmada: Date | null = null;

        let codigoFalloConfirmado: string | null = null;

        // Conservar la incertidumbre si Brevo comunica una entrega cuya fecha no puede interpretarse
        let existeEntregaSinFechaValida = false;

        // Limitar el número de eventos recuperados en cada petición a Brevo
        const limite = 100;


        // Comprobar si la etiqueta de un evento corresponde al intento que estamos consultando
        const contieneEtiquetaIntento = (
            etiqueta: unknown
        ): boolean => {

            if (typeof etiqueta !== 'string') {
                return false;
            }

            if (etiqueta === etiquetaIntento) {
                return true;
            }

            try {

                const etiquetas: unknown =
                    JSON.parse(etiqueta);

                return (
                    Array.isArray(etiquetas) &&
                    etiquetas.includes(etiquetaIntento)
                );

            } catch {

                return false;
            }
        };


        try {

            // Limitar la consulta a diez páginas.
            // Una consulta incompleta no podrá acreditar un fallo definitivo de entrega

            // Comprobar el plazo de conservación del correo antes de reservar cuota para una nueva consulta
            if (
                limiteConservacionCorreo !== null &&

                !await this.cuotasBrevoService
                    .comprobarVigenciaReserva(
                        limiteConservacionCorreo,
                        BREVO_TIEMPO_MINIMO_CONSULTA_MS
                    )
            ) {

                return {
                    estado: 'consulta_aplazada',
                    motivo: 'plazo_conservacion_correo_agotado',
                    consultarDesde: null
                };
            }



            for (
                let pagina = 0;
                pagina < 10;
                pagina++
            ) {

                // Reservar una unidad de cuota antes de cada petición.
                // No realizar consultas a Brevo si Postgre no puede confirmar que existe cuota disponible.
                // Comprobar si Brevo ha establecido anteriormente una restricción temporal para las consultas.
                // No consumir cuota mientras exista un bloqueo activo.
                const bloqueoConsulta =
                    await this.cuotasBrevoService
                        .obtenerBloqueoActivo(
                            'bloqueo_consultas_eventos'
                        );


                if (bloqueoConsulta !== null) {

                    return {
                        estado: 'consulta_aplazada',
                        motivo: 'limite_frecuencia_brevo',
                        consultarDesde: bloqueoConsulta
                    };
                }

                const reservaConsulta =
                    await this.cuotasBrevoService
                        .reservarConsultaEventos()
                        .catch(() => null);


                // Si no se puede comprobar la cuota, aplazar la consulta sin contactar con Brevo
                if (reservaConsulta === null) {

                    this.logger.warn(
                        'No se ha podido verificar la cuota ' +
                        'de consultas de Brevo.'
                    );

                    return {
                        estado: 'consulta_aplazada',
                        motivo: 'control_consumo_no_disponible',
                        consultarDesde: null
                    };
                }


                // Si no existe cuota disponible, interrumpir la consulta sin interpretar la falta de información como un fallo de entrega

                if (!reservaConsulta.autorizada) {

                    return {
                        estado: 'consulta_aplazada',
                        motivo: 'cuota_consultas_no_disponible',
                        consultarDesde: reservaConsulta.periodoFin
                    };
                }

                // Comprobar nuevamente el bloqueo después de reservar la cuota, porque otra instancia podría haber registrado una restricción mientras tanto
                const bloqueoActual =
                    await this.cuotasBrevoService
                        .obtenerBloqueoActivo(
                            'bloqueo_consultas_eventos'
                        );


                if (bloqueoActual !== null) {

                    return {
                        estado: 'consulta_aplazada',
                        motivo: 'limite_frecuencia_brevo',
                        consultarDesde: bloqueoActual
                    };
                }


                // Comprobar que la cuota reservada todavía pertenece a un periodo válido.
                // Las consultas tienen siempre un límite horario, tanto en modo MVP como en el modo COMPLETO.
                if (
                    reservaConsulta.periodoFin === null ||

                    !await this.cuotasBrevoService
                        .comprobarVigenciaReserva(
                            reservaConsulta.periodoFin,
                            BREVO_TIEMPO_MINIMO_CONSULTA_MS
                        )
                ) {

                    return {
                        estado: 'consulta_aplazada',
                        motivo: 'periodo_consulta_caducado',
                        consultarDesde: reservaConsulta.periodoFin
                    };
                }


                // Comprobar otra vez el plazo antes de contactar con Brevo
                if (
                    limiteConservacionCorreo !== null &&

                    !await this.cuotasBrevoService
                        .comprobarVigenciaReserva(
                            limiteConservacionCorreo,
                            BREVO_TIEMPO_MINIMO_CONSULTA_MS
                        )
                ) {

                    return {
                        estado: 'consulta_aplazada',
                        motivo: 'plazo_conservacion_correo_agotado',
                        consultarDesde: null
                    };
                }


                const resultado =
                    await this.brevo.transactionalEmails
                        .getEmailEventReport({

                            // Consultar exclusivamente el destinatario asociado al intento registrado
                            email: correoDestinatario,

                            // Buscar por la referencia del proveedor cuando exista. En caso contrario, utilizar la etiqueta propia del intento
                            ...(referenciaProveedor
                                ? {
                                    messageId: referenciaProveedor
                                }
                                : {
                                    tags: JSON.stringify([
                                        etiquetaIntento
                                    ])
                                }),

                            days: 30,

                            limit: limite,

                            offset: pagina * limite,

                            sort: 'desc'

                        }, {

                            // Aplicar el tiempo máximo de espera configurado para las consultas de eventos de Brevo
                            timeoutInSeconds: BREVO_TIMEOUT_CONSULTA_SEGUNDOS,

                            // No realizar reintentos automáticos desde el SDK.
                            maxRetries: BREVO_MAX_REINTENTOS_SDK
                        });




                const eventos =
                    resultado.events ?? [];


                for (const evento of eventos) {

                    // Comprobar la correspondencia del destinatario
                    if (
                        typeof evento.email !== 'string' ||
                        evento.email.trim().toLowerCase() !==
                        correoDestinatario.trim().toLowerCase()
                    ) {
                        continue;
                    }


                    // No utilizar eventos sin una referencia válida.
                    if (
                        typeof evento.messageId !== 'string' ||
                        evento.messageId.trim().length === 0
                    ) {
                        continue;
                    }


                    // Comprobar la referencia del mensaje si ya estaba registrada en Postgre
                    if (
                        referenciaProveedor &&
                        evento.messageId !== referenciaProveedor
                    ) {
                        continue;
                    }


                    // Si no se conoce la referencia del proveedor, comprobar expresamente la etiqueta del intento
                    if (
                        !referenciaProveedor &&
                        !contieneEtiquetaIntento(evento.tag)
                    ) {
                        continue;
                    }


                    referenciasEncontradas.add(
                        evento.messageId
                    );


                    // Una correlación ambigua no permite confirmar el resultado del intento
                    if (referenciasEncontradas.size > 1) {

                        return {
                            estado: 'sin_confirmar'
                        };
                    }


                    // Normalizar el nombre del evento
                    const tipoEvento =
                        String(evento.event)
                            .toLowerCase();


                    // Registrar la entrega efectiva.
                    // Si existen varios eventos de entrega, conservar la primera fecha válida.
                    if (tipoEvento === 'delivered') {

                        const fechaEntrega =
                            new Date(evento.date);

                        if (!Number.isFinite(fechaEntrega.getTime())) {

                            existeEntregaSinFechaValida = true;

                            continue;
                        }

                        if (
                            Number.isFinite(
                                fechaEntrega.getTime()
                            ) &&
                            (
                                entregaConfirmada === null ||
                                fechaEntrega.getTime() <
                                entregaConfirmada.getTime()
                            )
                        ) {

                            entregaConfirmada =
                                fechaEntrega;
                        }

                        continue;
                    }


                    // Identificar exclusivamente eventos que indiquen un fallo permanente o un rechazo explícito del envío
                    if (
                        tipoEvento === 'hardbounce' ||
                        tipoEvento === 'blocked' ||
                        tipoEvento === 'invalid'
                    ) {

                        codigoFalloConfirmado =
                            `BREVO_${tipoEvento.toUpperCase()}`;
                    }
                }


                // Si se ha recuperado la última página, resolver el resultado de la consulta
                if (eventos.length < limite) {

                    const referenciaEncontrada =
                        Array.from(
                            referenciasEncontradas
                        )[0];


                    if (!referenciaEncontrada) {

                        return {
                            estado: 'sin_confirmar'
                        };
                    }


                    // La constancia de entrega tiene prioridad sobre los eventos de fallo anteriores
                    if (entregaConfirmada !== null) {

                        return {
                            estado: 'entregado',
                            referenciaProveedor:
                                referenciaEncontrada,
                            entregadoEn:
                                entregaConfirmada
                        };
                    }



                    // No considerar fallido un mensaje para el que Brevo ha comunicado una posible entrega
                    if (existeEntregaSinFechaValida) {

                        return {
                            estado: 'sin_confirmar'
                        };
                    }

                    if (codigoFalloConfirmado !== null) {

                        return {
                            estado: 'fallo_confirmado',
                            referenciaProveedor:
                                referenciaEncontrada,
                            codigoError:
                                codigoFalloConfirmado
                        };
                    }


                    return {
                        estado: 'sin_confirmar'
                    };
                }
            }

        } catch (error) {

            // Brevo ha indicado que se ha alcanzado un límite de frecuencia de la API
            if (
                error instanceof BrevoError &&
                error.statusCode === 429
            ) {

                this.logger.warn(
                    'Brevo ha limitado temporalmente ' +
                    'las consultas de eventos de entrega.'
                );


                let bloqueadoHasta: Date | null = null;


                // Registrar el bloqueo en Postgre para que las demás instancias del backend también respeten la restricción
                try {

                    bloqueadoHasta =
                        await this.cuotasBrevoService
                            .registrarBloqueoTemporal(
                                'bloqueo_consultas_eventos'
                            );

                } catch {

                    this.logger.error(
                        'No se ha podido registrar el ' +
                        'bloqueo de consultas de Brevo.'
                    );
                }


                return {
                    estado: 'consulta_aplazada',
                    motivo: 'limite_frecuencia_brevo',
                    consultarDesde: bloqueadoHasta
                };
            }


            // Una consulta que ha fallado por un problema técnico no equivale a una consulta completada sin encontrar confirmación de entrega
            this.logger.warn(
                'No se ha podido completar la consulta ' +
                'del resultado de un aviso de activación.'
            );


            return {
                estado: 'consulta_aplazada',
                motivo: 'consulta_tecnica_no_disponible',
                consultarDesde: null
            };
        }


        // Se ha alcanzado el máximo de páginas permitido sin completar la consulta de eventos.
        // No utilizar información incompleta para programar automáticamente otro envío.
        return {
            estado: 'consulta_aplazada',
            motivo: 'consulta_incompleta',
            consultarDesde: null
        };
    }

    // -------------------------------------------------------------
    // Enviar una comunicación de despedida a un destinatario
    // -------------------------------------------------------------
    // Utilizar exclusivamente los datos congelados durante la preparación del lote.
    // Enviar cada comunicación de manera individual para proteger la privacidad de los destinatarios.
    // La aceptación de la petición por Brevo no supone una confirmación de entrega.
    // Los reintentos se gestionan desde el servicio de comunicaciones de despedida.
    async enviarComunicacionDespedida(
        datos: DatosEnvioComunicacionDespedida
    ): Promise<string> {

        // Impedir el envío si el procesamiento de despedidas no está expresamente habilitado
        if (
            this.config.get<string>(
                'COMUNICACIONES_DESPEDIDA_AUTOMATICAS'
            ) !== 'true'
        ) {

            throw new ErrorEnvioAvisoActivacion(
                'fallo_confirmado',
                'ENVIO_DESPEDIDAS_DESHABILITADO'
            );
        }


        // Comprobar el identificador interno utilizado para correlacionar el intento con Brevo
        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
                .test(datos.intentoId)
        ) {

            throw new ErrorEnvioAvisoActivacion(
                'fallo_confirmado',
                'IDENTIFICADOR_INTENTO_INVALIDO'
            );
        }


        // Validar los datos congelados antes de realizar cualquier petición al proveedor
        if (

            !datos.nombreAdministrador.trim() ||

            !datos.nombreDestinatario.trim() ||

            !datos.mensajeGeneral.trim() ||

            datos.correoDestinatario.length > 254 ||

            !/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/
                .test(datos.correoDestinatario)

        ) {

            throw new ErrorEnvioAvisoActivacion(
                'fallo_confirmado',
                'DATOS_COMUNICACION_INVALIDOS'
            );
        }


        // Escapar el contenido introducido por los usuarios y conservar los saltos de línea
        const prepararTextoHtml = (
            contenido: string
        ): string => {

            return this.escaparHtml(contenido)
                .replace(/\r\n|\r|\n/g, '<br>');
        };


        const nombreAdministradorSeguro =
            this.escaparHtml(datos.nombreAdministrador);


        const nombreDestinatarioSeguro =
            this.escaparHtml(datos.nombreDestinatario);


        const mensajeGeneralSeguro =
            prepararTextoHtml(datos.mensajeGeneral);


        const mensajePrivado =
            datos.mensajePrivado?.trim() || null;


        const informacionCeremonia =
            datos.informacionCeremonia?.trim() || null;


        // Incorporar el mensaje personal solo cuando exista contenido para este destinatario
        const bloqueMensajePrivado =
            mensajePrivado === null

                ? ''

                : `
                <hr style="
                    border:0;
                    border-top:1px solid #e5e7eb;
                    margin:28px 0;
                ">

                <h2 style="
                    color:#071d49;
                    font-size:18px;
                ">
                    Un mensaje personal para ti
                </h2>

                <p>
                    ${prepararTextoHtml(mensajePrivado)}
                </p>
            `;


        // Incorporar la información de la ceremonia solo cuando se haya facilitado
        const bloqueCeremonia =
            informacionCeremonia === null

                ? ''

                : `
                <hr style="
                    border:0;
                    border-top:1px solid #e5e7eb;
                    margin:28px 0;
                ">

                <h2 style="
                    color:#071d49;
                    font-size:18px;
                ">
                    Información de despedida
                </h2>

                <p>
                    ${prepararTextoHtml(informacionCeremonia)}
                </p>
            `;


        const asunto =
            'Mi despedida - Una comunicación para ti';


        const htmlContent = `
        <!DOCTYPE html>
        <html lang="es">

        <head>

            <meta charset="UTF-8">

            <meta name="viewport"
                  content="width=device-width, initial-scale=1.0">

            <title>Mi despedida</title>

        </head>

        <body style="
            margin:0;
            padding:24px 12px;
            background-color:#f5f7fa;
            font-family:Arial,Helvetica,sans-serif;
            color:#273244;
            font-size:15px;
            line-height:1.7;
        ">

            <div style="
                max-width:600px;
                margin:0 auto;
                padding:32px 28px;
                background-color:#ffffff;
                border:1px solid #e5e7eb;
                border-radius:12px;
            ">

                <h1 style="
                    margin:0 0 24px;
                    color:#071d49;
                    font-size:24px;
                ">
                    Mi despedida
                </h1>

                <p>Hola, ${nombreDestinatarioSeguro}.</p>

                <p>
                    Te hacemos llegar esta comunicación de despedida
                    de ${nombreAdministradorSeguro}.
                </p>

                <h2 style="
                    color:#071d49;
                    font-size:18px;
                ">
                    Comunicación de despedida
                </h2>

                <p>${mensajeGeneralSeguro}</p>

                ${bloqueCeremonia}

                ${bloqueMensajePrivado}

                <hr style="
                    border:0;
                    border-top:1px solid #e5e7eb;
                    margin:28px 0 20px;
                ">

                <p style="
                    color:#667085;
                    font-size:13px;
                ">
                    Esta comunicación se ha enviado mediante
                    Mi despedida tras completarse su procedimiento
                    de activación.
                </p>

            </div>

        </body>

        </html>
    `;


        // Preparar una versión alternativa para clientes de correo que no muestran contenido HTML
        const partesTexto = [

            `Hola, ${datos.nombreDestinatario}.`,

            'Te hacemos llegar esta comunicación de despedida de ' +
            `${datos.nombreAdministrador}.`,

            'Comunicación de despedida',

            datos.mensajeGeneral
        ];


        if (informacionCeremonia !== null) {

            partesTexto.push(

                'Información de despedida',

                informacionCeremonia
            );
        }


        if (mensajePrivado !== null) {

            partesTexto.push(

                'Un mensaje personal para ti',

                mensajePrivado
            );
        }


        partesTexto.push(
            'Esta comunicación se ha enviado mediante Mi despedida ' +
            'tras completarse su procedimiento de activación.'
        );


        try {

            const resultado =
                await this.brevo.transactionalEmails.sendTransacEmail({

                    sender: {
                        name: this.remitenteNombre,
                        email: this.remitenteEmail
                    },

                    // Cada petición contiene exclusivamente un destinatario
                    to: [
                        {
                            email: datos.correoDestinatario,
                            name: datos.nombreDestinatario
                        }
                    ],

                    subject: asunto,

                    htmlContent,

                    textContent: partesTexto.join('\n\n'),

                    // Diferenciar las comunicaciones personales de los avisos de seguridad
                    tags: [
                        'comunicacion-despedida',
                        `intento-${datos.intentoId}`
                    ]

                }, {

                    timeoutInSeconds:
                        BREVO_TIMEOUT_ENVIO_SEGUNDOS,

                    maxRetries:
                        BREVO_MAX_REINTENTOS_SDK
                });


            // No interpretar una respuesta sin referencia válida como un fallo confirmado
            if (

                typeof resultado.messageId !== 'string' ||

                resultado.messageId.trim().length === 0 ||

                resultado.messageId.length > 255

            ) {

                throw new ErrorEnvioAvisoActivacion(
                    'resultado_incierto',
                    'BREVO_SIN_REFERENCIA_VALIDA'
                );
            }


            return resultado.messageId.trim();

        } catch (error) {

            const errorClasificado =
                this.clasificarErrorEnvioAvisoActivacion(
                    error
                );


            // No registrar nombres, destinatarios, mensajes privados ni respuestas completas del proveedor
            this.logger.warn(

                'Comunicación de despedida. ' +

                `Resultado: ${errorClasificado.tipo}. ` +

                `Código: ${errorClasificado.codigoError}.`

            );


            throw errorClasificado;
        }
    }

    // Consultar el resultado de una comunicación de despedida mediante el procedimiento común de correlación de eventos.
    // El servicio de comunicaciones aplicará su propia política de resolución de resultados inciertos.
    // Una consulta sin confirmación no autoriza automáticamente otro envío.
    async consultarResultadoComunicacionDespedida(

        intentoId: string,

        referenciaProveedor: string | null,

        correoDestinatario: string

    ): Promise<ResultadoConsultaAvisoBrevo> {

        return this.consultarResultadoAvisoActivacion(

            intentoId,

            referenciaProveedor,

            correoDestinatario

        );
    }

    // Consultar el resultado de una notificación ordinaria mediante el procedimiento común de consulta de eventos
    // Exigir el plazo de conservación correspondiente al primer intento de la notificación
    async consultarResultadoNotificacionAdministrador(
        intentoId: string,
        referenciaProveedor: string | null,
        correoDestinatario: string,
        limiteConservacionCorreo: Date
    ): Promise<ResultadoConsultaAvisoBrevo> {

        // Impedir consultas sin una fecha de finalización válida
        if (
            !(limiteConservacionCorreo instanceof Date) ||
            !Number.isFinite(
                limiteConservacionCorreo.getTime()
            )
        ) {

            return {
                estado: 'consulta_aplazada',
                motivo: 'plazo_conservacion_correo_agotado',
                consultarDesde: null
            };
        }


        return this.consultarResultadoAvisoActivacion(
            intentoId,
            referenciaProveedor,
            correoDestinatario,
            limiteConservacionCorreo
        );
    }

}

