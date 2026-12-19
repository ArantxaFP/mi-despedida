// Configuración de tiempos de comunicación con Brevo
// Centralizar los tiempos utilizados en las peticiones a Brevo y en la recuperación de los avisos de seguridad.
// Los tiempos de recuperación dependen del timeout de envío.
// De esta forma, si se modifica el timeout de Brevo, se ajusta automáticamente el plazo de recuperación.
// Estos valores no modifican el periodo de seguridad de las solicitudes de activación ni el calendario funcional de los intentos automáticos.

// Unidades de tiempo
const SEGUNDO_MS = 1000;
const MINUTO_MS = 60 * SEGUNDO_MS;
const HORA_MS = 60 * MINUTO_MS;


// Tiempo máximo de espera de una petición de envío a Brevo.
// No representa el tiempo máximo de entrega del correo.
export const BREVO_TIMEOUT_ENVIO_SEGUNDOS = 30;


// Tiempo máximo de espera de cada petición de consulta de eventos de entrega a Brevo
export const BREVO_TIMEOUT_CONSULTA_SEGUNDOS = 15;


// Deshabilitar los reintentos automáticos del SDK.
// Los reintentos deben ser gestionados exclusivamente por el backend de Mi despedida.
export const BREVO_MAX_REINTENTOS_SDK = 0;


// Margen adicional para recuperar intentos interrumpidos.
// Contempla posibles retrasos en las operaciones del backend, comunicaciones con Postgre e interrupciones del servidor.
const MARGEN_RECUPERACION_MS = 270 * SEGUNDO_MS;


// Tiempo de recuperación de un intento interrumpido.
// Se calcula automáticamente a partir del timeout de envío y del margen adicional de recuperación.
export const BREVO_TIEMPO_RECUPERACION_INTENTO_MS =
    BREVO_TIMEOUT_ENVIO_SEGUNDOS * SEGUNDO_MS +
    MARGEN_RECUPERACION_MS;


// Tiempo mínimo de espera de confirmación de un intento.
// Debe ser como mínimo de dos minutos y superior al timeout de la petición de envío.
export const BREVO_ESPERA_MINIMA_CONFIRMACION_MS =
    Math.max(
        2 * MINUTO_MS,
        BREVO_TIMEOUT_ENVIO_SEGUNDOS * SEGUNDO_MS +
        MINUTO_MS
    );


// Tiempo de espera de confirmación después de agotar los intentos automáticos de un aviso de seguridad
export const BREVO_ESPERA_ULTIMA_CONFIRMACION_MS =
    Math.max(
        120 * MINUTO_MS,
        BREVO_ESPERA_MINIMA_CONFIRMACION_MS
    );



// --------------------------------------------------
// Control del consumo de consultas a la API de Brevo
// --------------------------------------------------
// Límite interno de peticiones de consulta de eventos de entrega durante cada hora UTC.
// Se aplica un límite conservador para reducir el riesgo de superar las restricciones de frecuencia de Brevo.
// Este límite es independiente de los créditos de envío de correos electrónicos.
export const BREVO_MAX_CONSULTAS_EVENTOS_POR_HORA = 100;


// Margen de seguridad antes de finalizar el periodo horario de contabilización de las consultas.
// Se calcula a partir del timeout de consulta y un margen adicional para las operaciones del backend.
export const BREVO_MARGEN_CIERRE_CUOTA_CONSULTAS_MS =
    BREVO_TIMEOUT_CONSULTA_SEGUNDOS * SEGUNDO_MS +
    15 * SEGUNDO_MS;



// --------------------------------------------------
// Bloqueos temporales de las peticiones a Brevo
// --------------------------------------------------

// Tiempo preventivo de bloqueo cuando Brevo devuelve un error HTTP 429 por restricciones de frecuencia.
// El bloqueo se conserva en PostgreSQL para que todas las instancias del backend respeten el mismo plazo.
export const BREVO_BLOQUEO_HTTP_429_MS =
    60 * MINUTO_MS;


// Tiempo mínimo que debe quedar disponible antes del cierre del periodo de consumo para iniciar una petición de consulta a Brevo.
export const BREVO_TIEMPO_MINIMO_CONSULTA_MS =
    BREVO_TIMEOUT_CONSULTA_SEGUNDOS * SEGUNDO_MS;


// --------------------------------------------------
// Coordinación de los procesos de envío y recuperación
// --------------------------------------------------

// Margen adicional entre la autorización de un envío y el momento en que puede recuperarse como interrumpido
export const BREVO_MARGEN_AUTORIZACION_ENVIO_MS =
    BREVO_TIMEOUT_ENVIO_SEGUNDOS * SEGUNDO_MS +
    30 * SEGUNDO_MS;


// Antiguedad máxima permitida para autorizar el envío de un intento previamente reservado
export const BREVO_ANTIGUEDAD_MAXIMA_RESERVA_MS =
    BREVO_TIEMPO_RECUPERACION_INTENTO_MS -
    BREVO_MARGEN_AUTORIZACION_ENVIO_MS;


// Intervalo de ejecución del proceso automático de gestión de avisos de seguridad
export const BREVO_INTERVALO_PROCESAMIENTO_AVISOS_MS =
    60 * SEGUNDO_MS;



// --------------------------------------------------
// Notificaciones ordinarias al administrador
// --------------------------------------------------

// Intervalo mínimo entre un fallo confirmado y un nuevo intento de envío
export const BREVO_INTERVALO_REINTENTOS_NOTIFICACIONES_MS =
    24 * HORA_MS;


// Plazo común de conservación del correo desde el inicio del primer intento de la notificación
export const BREVO_PLAZO_CONSERVACION_CORREO_NOTIFICACIONES_MS =
    7 * 24 * HORA_MS;


// Intervalo entre consultas de confirmación de una notificación ordinaria
export const BREVO_INTERVALO_CONSULTAS_NOTIFICACIONES_MS =
    24 * HORA_MS;

