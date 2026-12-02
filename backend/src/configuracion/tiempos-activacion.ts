// Configuración de los tiempos funcionales del proceso de activación de una despedida

const SEGUNDO_MS = 1000;
const MINUTO_MS = 60 * SEGUNDO_MS;
const HORA_MS = 60 * MINUTO_MS;


// Duración del periodo de seguridad desde la segunda validación de una solicitud de activación
export const PERIODO_SEGURIDAD_MS = 24 * HORA_MS;


// Intervalo entre los intentos de envío de las comunicaciones de despedida
export const INTERVALO_REINTENTOS_DESPEDIDA_MS = 24 * HORA_MS;