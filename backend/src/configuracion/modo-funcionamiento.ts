import { ConfigService } from '@nestjs/config';

// Mi despedida dispone de dos modos de funcionamiento:
// MVP:
// Versión adaptada a las restricciones operativas de la infraestructura gratuita. Objetivo: reducir el riesgo de que quede bloqueado el testeo por límite de consumo de Brevo, priorizando el registro y la verificación de las cuentas de administrador.
// COMPLETO:
// Versión que contempla todos los intentos definidos en los requisitos funcionales del proyecto.
// El modo MVP es el predeterminado por seguridad para evitar un consumo excesivo de los recursos gratuitos disponibles.

export type ModoFuncionamiento =
    | 'MVP'
    | 'COMPLETO';


// Definir los parámetros que pueden variar según el modo de funcionamiento de la aplicación
export interface ConfiguracionModoFuncionamiento {

    readonly modo: ModoFuncionamiento;

    readonly maximoIntentosAutomaticosAvisos: number;

    readonly maximoIntentosTotalesAvisos: number | null;

    readonly maximoIntentosComunicacionesDespedida: number;

    readonly maximoAvisosSeguridadDiarios: number | null;

    readonly maximoIntentosNotificacionesAdministrador: number;

    readonly maximoNotificacionesOrdinariasDiarias: number | null;
}


// --------------------------------------------------
// 1. Modo MVP para servicios free limitados 
// --------------------------------------------------

const CONFIGURACION_MVP:
    ConfiguracionModoFuncionamiento = Object.freeze({

        modo: 'MVP',

        // Primer intento y un único reintento automático
        maximoIntentosAutomaticosAvisos: 2,

        // Límite conjunto de intentos automáticos y manuales
        maximoIntentosTotalesAvisos: 2,

        // Primer intento y un único reintento por cada comunicación de despedida
        maximoIntentosComunicacionesDespedida: 2,

        // Límite diario global de avisos de seguridad.
        // Incluye intentos automáticos y manuales.
        maximoAvisosSeguridadDiarios: 50,

        // Un único intento por cada notificación ordinaria
        maximoIntentosNotificacionesAdministrador: 1,

        // Límite diario independiente de los avisos de seguridad
        maximoNotificacionesOrdinariasDiarias: 20

    });


// --------------------------------------------------
// 2. Modo COMPLETO con infraestructura dimensionada
// --------------------------------------------------

const CONFIGURACION_COMPLETA:
    ConfiguracionModoFuncionamiento = Object.freeze({

        modo: 'COMPLETO',

        // Ocho intentos automáticos por aviso de seguridad
        maximoIntentosAutomaticosAvisos: 8,

        // No aplicar el límite conjunto específico del MVP.
        // Los intentos manuales estarán sujetos a sus correspondientes condiciones de autorización.
        maximoIntentosTotalesAvisos: null,

        // Siete intentos por comunicación de despedida
        maximoIntentosComunicacionesDespedida: 7,

        // No aplicar el límite diario específico del MVP.
        // La versión completa deberá disponer de un control de cuota adecuado a su infraestructura.
        maximoAvisosSeguridadDiarios: null,

        // Primer intento y un único reintento tras un fallo confirmado
        maximoIntentosNotificacionesAdministrador: 2,

        // No aplicar el límite diario específico del MVP
        maximoNotificacionesOrdinariasDiarias: null
    });




// --------------------------------------------------
// 3. Obtener el modo de funcionamiento configurado
// --------------------------------------------------
// Si no se ha configurado expresamente un modo, utilizar el MVP por defecto.
// No admitir valores desconocidos.
// Una configuración incorrecta no debe provocar la activación accidental del modo completo.

export function obtenerConfiguracionModoFuncionamiento(
    config: ConfigService
): ConfiguracionModoFuncionamiento {

    const modo =
        config.get<string>('MODO_FUNCIONAMIENTO')
        ?? 'MVP';


    if (modo === 'MVP') {
        return CONFIGURACION_MVP;
    }


    if (modo === 'COMPLETO') {
        return CONFIGURACION_COMPLETA;
    }


    throw new Error(
        'El modo de funcionamiento configurado no es válido. ' +
        'Debe ser MVP o COMPLETO.'
    );
}