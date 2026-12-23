// Tipos de datos que pueden mostrarse en las consultas de superadministración
export type TipoColumnaSuperadmin =
    | 'texto'
    | 'fecha'
    | 'booleano'
    | 'numero';


// Configuración de una columna expresamente autorizada
export interface ColumnaSuperadmin {
    campo: string;
    titulo: string;
    tipo: TipoColumnaSuperadmin;
}


export interface TablaSuperadmin {
    id: string;
    titulo: string;
    descripcion: string;
    ayudaBusqueda: string;
    columnas: readonly ColumnaSuperadmin[];
    camposOcultosListado?: readonly string[];
}


// Facilitar la definición de las columnas sin repetir sus propiedades
function columna(
    campo: string,
    titulo: string,
    tipo: TipoColumnaSuperadmin = 'texto'
): ColumnaSuperadmin {

    return {
        campo,
        titulo,
        tipo
    };
}


// Columnas identificativas comunes a las consultas de asignaciones
const columnasIdentidadAsignacion = [

    columna('administrador_correo', 'Correo del administrador'),

    columna('administrador_nombre', 'Nombre del administrador'),

    columna('lanzador_correo', 'Correo del lanzador'),

    columna('lanzador_nombre', 'Nombre del lanzador')
];


// -------------------------------------------------------------
// Tablas autorizadas para consulta desde superadministración
// -------------------------------------------------------------
// Mostrar solo las columnas definidas en esta configuración.
// No incorporar mensajes privados, hashes, tokens ni credenciales.
// Las autorizaciones de acceso y las consultas a Postgre corresponden a Nest.

export const TABLAS_SUPERADMIN: readonly TablaSuperadmin[] = [

    // -------------------------------------------------------------
    // 1. Contactos lanzadores
    // -------------------------------------------------------------
    {
        id: 'lanzadores',

        titulo: 'Contactos lanzadores',

        descripcion:
            'Consulta las personas registradas como contactos lanzadores, el número total de asignaciones que tienen registradas y cuántas de ellas han sido aceptadas. Desde esta tabla puedes acceder a todas las asignaciones de cada lanzador.',

        ayudaBusqueda:
            'Nombre o correo electrónico del lanzador',

        columnas: [

            columna('correo', 'Correo electrónico'),

            columna('nombre', 'Nombre'),

            columna(
                'totalAsignaciones',
                'Total de asignaciones',
                'numero'
            ),

            columna(
                'asignacionesAceptadas',
                'Asignaciones aceptadas',
                'numero'
            )
        ]
    },


    // -------------------------------------------------------------
    // 2. Asignaciones de lanzadores
    // -------------------------------------------------------------
    {
        id: 'asignaciones_lanzadores',

        titulo: 'Asignaciones de lanzadores',

        descripcion:
            'Consulta las relaciones entre los administradores y sus contactos lanzadores, el estado de cada asignación y las fechas relevantes de las invitaciones o autorizaciones. Un mismo lanzador puede tener asignaciones con diferentes administradores.',

        ayudaBusqueda:
            'Nombre o correo del administrador, nombre o correo del lanzador o estado',

        camposOcultosListado: [
            'fecha_invitacion',
            'fecha_caducidad',
            'fecha_aceptacion',
            'fecha_revocacion',
            'fecha_cambio_estado',
            'created_at',
            'updated_at'
        ],

        columnas: [

            ...columnasIdentidadAsignacion,

            columna('estado', 'Estado'),

            columna('fecha_invitacion', 'Fecha de invitación', 'fecha'),

            columna('fecha_caducidad', 'Caducidad original de la invitación', 'fecha'),

            columna('fecha_aceptacion', 'Fecha de aceptación', 'fecha'),

            columna('fecha_revocacion', 'Fecha de revocación', 'fecha'),

            columna('fecha_cambio_estado', 'Fecha del cambio de estado', 'fecha'),

            columna('created_at', 'Fecha de creación', 'fecha'),

            columna('updated_at', 'Última modificación', 'fecha')
        ]
    },


    // -------------------------------------------------------------
    // 3. Invitaciones de lanzadores
    // -------------------------------------------------------------
    {
        id: 'invitaciones_lanzadores',

        titulo: 'Invitaciones de lanzadores',

        descripcion:
            'Consulta las invitaciones enviadas a los contactos lanzadores, identifica al administrador que las ha solicitado y comprueba su vigencia, utilización y estado de envío sin acceder a sus credenciales de seguridad.',

        ayudaBusqueda:
            'Nombre o correo del administrador, nombre o correo del lanzador o estado de envío',

        camposOcultosListado: [
            'fecha_creacion',
            'fecha_caducidad',
            'fecha_utilizacion',
            'fecha_invalidacion',
            'intentos_verificacion'
        ],

        columnas: [

            ...columnasIdentidadAsignacion,

            columna('estado', 'Estado'),

            columna('estado_envio', 'Estado de envío'),

            columna('fecha_creacion', 'Fecha de creación', 'fecha'),

            columna('fecha_caducidad', 'Fecha de caducidad', 'fecha'),

            columna('fecha_utilizacion', 'Fecha de utilización', 'fecha'),

            columna('fecha_invalidacion', 'Fecha de invalidación', 'fecha'),

            columna('intentos_verificacion', 'Intentos de verificación', 'numero')
        ]
    },


    // -------------------------------------------------------------
    // 4. Verificaciones de invitaciones
    // -------------------------------------------------------------
    {
        id: 'verificaciones_invitaciones_lanzadores',

        titulo: 'Verificaciones de invitaciones',

        descripcion:
            'Consulta los procesos de verificación del correo de los contactos lanzadores, sus resultados, los intentos fallidos y la utilización o caducidad de las credenciales sin acceder a los códigos de seguridad.',

        ayudaBusqueda:
            'Nombre o correo del administrador o del lanzador',

        camposOcultosListado: [
            'fecha_creacion',
            'fecha_caducidad',
            'fecha_verificacion',
            'fecha_caducidad_credencial',
            'fecha_utilizacion',
            'fecha_invalidacion'
        ],

        columnas: [

            ...columnasIdentidadAsignacion,

            columna('estado', 'Estado de verificación'),

            columna('intentos_fallidos', 'Intentos fallidos', 'numero'),

            columna('fecha_creacion', 'Fecha de creación', 'fecha'),

            columna('fecha_caducidad', 'Fecha de caducidad del código', 'fecha'),

            columna('fecha_verificacion', 'Fecha de verificación', 'fecha'),

            columna('fecha_caducidad_credencial', 'Caducidad de la credencial', 'fecha'),

            columna('fecha_utilizacion', 'Fecha de utilización', 'fecha'),

            columna('fecha_invalidacion', 'Fecha de invalidación', 'fecha')
        ]
    },


    // -------------------------------------------------------------
    // 5. Historial de asignaciones
    // -------------------------------------------------------------
    {
        id: 'historial_asignaciones',

        titulo: 'Historial de asignaciones',

        descripcion:
            'Consulta la evolución de las relaciones entre administradores y contactos lanzadores, los cambios de estado y las operaciones registradas sobre sus asignaciones.',

        ayudaBusqueda:
            'Nombre o correo del administrador, del lanzador o del actor, estado o descripción',

        camposOcultosListado: [
            'actor_nombre',
            'actor_correo',
            'evento',
            'descripcion'
        ],

        columnas: [

            ...columnasIdentidadAsignacion,

            columna('estado_anterior', 'Estado anterior'),

            columna('estado_nuevo', 'Estado nuevo'),

            columna('fecha_evento', 'Fecha del cambio', 'fecha'),

            columna('actor_correo', 'Correo del actor'),

            columna('actor_nombre', 'Nombre del actor'),

            columna('evento', 'Evento'),

            columna('descripcion', 'Descripción')
        ]
    },


    // -------------------------------------------------------------
    // 6. Peticiones de activación
    // -------------------------------------------------------------
    {
        id: 'solicitudes_activacion',

        titulo: 'Solicitudes de activación',

        descripcion:
            'Consulta el estado y el historial de las activaciones, las intervenciones registradas y los resultados de envío sin acceder al contenido de los mensajes.',

        ayudaBusqueda:
            'Identificador, administrador, asignación, actor o estado',

        columnas: [

            columna('id', 'Identificador'),

            columna('administrador_id', 'Administrador'),

            columna('estado', 'Estado'),

            columna('asignacion_solicitante_id', 'Asignación solicitante'),

            columna('nombre_lanzador_solicitante', 'Nombre del primer lanzador'),

            columna('correo_lanzador_solicitante', 'Correo del primer lanzador'),

            columna('asignacion_validador_id', 'Asignación validadora'),

            columna('nombre_lanzador_validador', 'Nombre del segundo lanzador'),

            columna('correo_lanzador_validador', 'Correo del segundo lanzador'),

            columna('solicitada_en', 'Fecha de solicitud', 'fecha'),

            columna('validada_en', 'Fecha de confirmación', 'fecha'),

            columna('procesar_desde', 'Fin del periodo de seguridad', 'fecha'),

            columna('procesamiento_iniciado_en', 'Inicio del procesamiento', 'fecha'),

            columna('cancelada_en', 'Fecha de cancelación', 'fecha'),

            columna('cancelada_por_id', 'Actor de la cancelación'),

            columna('cancelada_por_tipo', 'Tipo de actor'),

            columna('motivo_cancelacion', 'Motivo de cancelación'),

            columna('envios_detenidos_en', 'Fecha de detención', 'fecha'),

            columna('envios_detenidos_por_id', 'Actor de la detención'),

            columna('motivo_detencion_envios', 'Motivo de detención'),

            columna('interrumpida_en', 'Fecha de interrupción', 'fecha'),

            columna('tipo_interrupcion', 'Tipo de interrupción'),

            columna('interrumpida_por_id', 'Actor de la interrupción'),

            columna('motivo_interrupcion', 'Motivo de interrupción'),

            columna('solicitud_previa_detenida_id', 'Solicitud anterior detenida'),

            columna('estado_previo_detenido', 'Estado de la solicitud anterior'),

            columna('finalizada_en', 'Fecha de finalización', 'fecha'),

            columna(
                'resumenEnvio.datosDisponibles',
                'Datos operativos disponibles',
                'booleano'
            ),

            columna(
                'resumenEnvio.enviosDetenidos',
                'Envíos detenidos',
                'booleano'
            ),

            columna(
                'resumenEnvio.mensajeGeneralRedactado',
                'Comunicación general redactada',
                'booleano'
            ),

            columna(
                'resumenEnvio.totalContactosDestinatarios',
                'Total de destinatarios',
                'numero'
            ),

            columna(
                'resumenEnvio.totalMensajesPersonales',
                'Total de mensajes personales',
                'numero'
            ),

            columna(
                'resumenEnvio.totalContactosSinMensajePersonal',
                'Destinatarios sin mensaje personal',
                'numero'
            ),

            columna(
                'resumenEnvio.totalComunicacionesEntregadas',
                'Comunicaciones entregadas',
                'numero'
            ),

            columna(
                'resumenEnvio.totalMensajesGeneralesEntregados',
                'Mensajes generales entregados',
                'numero'
            ),

            columna(
                'resumenEnvio.totalMensajesPersonalesEntregados',
                'Mensajes personales entregados',
                'numero'
            ),

            columna(
                'resumenEnvio.totalComunicacionesFallidasDefinitivas',
                'Comunicaciones fallidas definitivamente',
                'numero'
            ),

            columna(
                'resumenEnvio.totalComunicacionesSinEntregaConfirmada',
                'Comunicaciones sin entrega confirmada',
                'numero'
            )
        ]
    },


    // -------------------------------------------------------------
    // 7. Comunicaciones del lote congelado
    // -------------------------------------------------------------
    {
        id: 'comunicaciones_lote',

        titulo: 'Comunicaciones de despedida',

        descripcion:
            'Consulta las comunicaciones de cada lote y su estado de entrega sin recuperar los mensajes privados.',

        ayudaBusqueda:
            'Identificador, solicitud, administrador, destinatario, correo, estado o referencia de Brevo',

        columnas: [

            columna('id', 'Identificador'),

            columna('solicitud_id', 'Solicitud de activación'),

            columna('destinatario_nombre', 'Destinatario'),

            columna('destinatario_correo', 'Correo del destinatario'),

            columna('estado_envio', 'Estado de envío'),

            columna('numero_intentos', 'Número de intentos', 'numero'),

            columna('referencia_proveedor', 'Referencia de Brevo'),

            columna('mensajeGeneralRedactado', 'Mensaje general redactado', 'booleano'),

            columna('mensajePersonalRedactado', 'Mensaje personal redactado', 'booleano'),

            columna('entregaConfirmada', 'Entrega confirmada', 'booleano'),

            columna(
                'entregaMensajeGeneralConfirmada',
                'Entrega del mensaje general confirmada',
                'booleano'
            ),

            columna(
                'entregaMensajePersonalConfirmada',
                'Entrega del mensaje personal confirmada',
                'booleano'
            ),

            columna('creado_en', 'Fecha de creación', 'fecha'),

            columna('proximo_intento_en', 'Próximo intento registrado', 'fecha'),

            columna('aceptado_por_brevo_en', 'Aceptación por Brevo', 'fecha'),

            columna('entregado_en', 'Fecha de entrega', 'fecha'),

            columna('actualizado_en', 'Última modificación', 'fecha'),

            columna(
                'resumenEnvio.enviosDetenidos',
                'Envíos de la despedida detenidos',
                'booleano'
            )
        ]
    },


    // -------------------------------------------------------------
    // 8. Intentos de envío
    // -------------------------------------------------------------
    {
        id: 'intentos_envio',

        titulo: 'Intentos de envío',

        descripcion:
            'Consulta el historial individual de los intentos de envío de las comunicaciones de despedida.',

        ayudaBusqueda:
            'Identificador, comunicación, solicitud, administrador, estado o referencia de Brevo',

        columnas: [

            columna('id', 'Identificador'),

            columna('comunicacion_id', 'Comunicación'),

            columna('numero_intento', 'Número de intento', 'numero'),

            columna('estado', 'Estado'),

            columna('referencia_proveedor', 'Referencia de Brevo'),

            columna('codigo_error', 'Código de error'),

            columna('iniciado_en', 'Inicio del intento', 'fecha'),

            columna('aceptado_por_brevo_en', 'Aceptación por Brevo', 'fecha'),

            columna('entregado_en', 'Fecha de entrega', 'fecha'),

            columna('finalizado_en', 'Fecha de finalización', 'fecha'),

            columna('proxima_consulta_en', 'Próxima comprobación', 'fecha')
        ]
    },


    // -------------------------------------------------------------
    // 9. Eventos de Brevo
    // -------------------------------------------------------------
    {
        id: 'eventos_brevo',

        titulo: 'Eventos de Brevo',

        descripcion:
            'Consulta los eventos registrados por Brevo y su vinculación con los intentos de envío.',

        ayudaBusqueda:
            'Identificador, intento, tipo de comunicación, tipo de evento o referencia de Brevo',

        columnas: [

            columna('id', 'Identificador'),

            columna('tipo_comunicacion', 'Tipo de comunicación'),

            columna('intento_aviso_id', 'Intento de aviso'),

            columna('intento_comunicacion_id', 'Intento de comunicación'),

            columna('referencia_proveedor', 'Referencia de Brevo'),

            columna('tipo_evento', 'Tipo de evento'),

            columna('ocurrido_en', 'Fecha del evento', 'fecha'),

            columna('recibido_en', 'Fecha de recepción', 'fecha'),

            columna('procesado_en', 'Fecha de procesamiento', 'fecha')
        ]
    },


    // -------------------------------------------------------------
    // 10. Histórico de cierre de cuentas
    // -------------------------------------------------------------
    {
        id: 'historico_cierre_cuentas',

        titulo: 'Histórico de cierre de cuentas',

        descripcion:
            'Consulta la información histórica mínima conservada tras la eliminación de los datos de las cuentas finalizadas.',

        ayudaBusqueda:
            'Identificador, nombre, correo o estado final',

        columnas: [

            columna('id', 'Identificador'),

            columna('nombre_administrador', 'Nombre del administrador'),

            columna('correo_administrador', 'Correo del administrador'),

            columna('nombre_lanzador_solicitante', 'Nombre del primer lanzador'),

            columna('correo_lanzador_solicitante', 'Correo del primer lanzador'),

            columna('nombre_lanzador_validador', 'Nombre del segundo lanzador'),

            columna('correo_lanzador_validador', 'Correo del segundo lanzador'),

            columna('estado_final', 'Estado final'),

            columna('fecha_cierre', 'Fecha de cierre', 'fecha'),

            columna('fecha_eliminacion_datos', 'Fecha de eliminación de datos', 'fecha'),

            columna('retencion_legal', 'Retención legal', 'booleano')
        ]
    },


    // -------------------------------------------------------------
    // 11. Contactos destinatarios
    // -------------------------------------------------------------
    {
        id: 'contactos_destinatarios',

        titulo: 'Contactos destinatarios',

        descripcion:
            'Consulta y gestiona los contactos destinatarios de los administradores sin acceder al contenido de sus mensajes personales.',

        ayudaBusqueda:
            'Nombre, correo del destinatario, correo del administrador o identificador',

        camposOcultosListado: [
            'id',
            'administrador_id',
            'solicitudId',
            'fecha_creacion'
        ],

        columnas: [

            columna('id', 'Identificador'),

            columna('administrador_id', 'Identificador del administrador'),

            columna('correoAdministrador', 'Correo del administrador'),

            columna('nombre', 'Nombre del destinatario'),

            columna('correo', 'Correo del destinatario'),

            columna('tieneMensaje', 'Mensaje personal redactado', 'booleano'),

            columna('estadoCuenta', 'Estado de la cuenta'),

            columna('estadoActivacion', 'Estado de activación'),

            columna('solicitudId', 'Solicitud de activación'),

            columna('fecha_creacion', 'Fecha de creación', 'fecha'),

            columna('fecha_actualizacion', 'Última modificación', 'fecha')
        ]
    }
];