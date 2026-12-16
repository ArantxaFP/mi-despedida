import { Component, computed, input, output, signal, effect } from '@angular/core';
import { DatePipe } from '@angular/common';

import type { RespuestaEstadoActivacion, DatosSolicitudActivacion } from '../acceso-lanzador/acceso-lanzador';

// Datos que Nest ha autorizado para la sesión actual
export interface SesionEspacioLanzador {
    administradorId: string;
    administradorNombre: string;
    caducaEn: string;
}

@Component({
    selector: 'app-espacio-lanzador',
    imports: [DatePipe],
    templateUrl: './espacio-lanzador.html',
    styleUrl: './espacio-lanzador.scss'
})
export class EspacioLanzador {

    // La sesión se obtiene y valida en el componente de acceso
    readonly sesion = input.required<SesionEspacioLanzador>();

    // Estado de activación obtenido y validado por el componente de acceso
    readonly estadoActivacion =
        input<RespuestaEstadoActivacion | null>(null);

    // Estado de la consulta a Nest
    readonly cargandoEstado = input(false);
    readonly errorEstado = input('');

    // Fecha y hora de la última consulta realizada correctamente
    readonly ultimaActualizacion = input<Date | null>(null);

    // Solicitar al componente de acceso una actualización manual
    readonly actualizarEstado = output<void>();

    // Estados de las operaciones de activación proporcionados por el componente de acceso
    readonly procesandoActivacion = input(false);
    readonly mensajeActivacion = input('');
    readonly errorActivacion = input('');

    // Operaciones que se trasladan al componente responsable de las peticiones al backend
    readonly solicitarActivacion = output<DatosSolicitudActivacion>();
    readonly confirmarActivacion = output<string>();

    // Estado de la renuncia proporcionado por el componente de acceso
    readonly renunciando = input(false);

    // Trasladar la confirmación de renuncia al componente de acceso
    readonly renunciarAutorizacion = output<boolean>();

    // Datos introducidos en los formularios de activación
    readonly mensajeGeneral = signal('');
    readonly informacionCeremonia = signal('');

    readonly confirmaSolicitud = signal(false);
    readonly confirmaValidacion = signal(false);
    readonly confirmaRenuncia = signal(false);

    // Identificar el contexto del formulario para no reutilizar confirmaciones de otra solicitud
    private readonly contextoFormulario = computed(() => {

        const datos = this.estadoActivacion();

        return [
            this.sesion().administradorId,
            datos?.accionOrientativa ?? '',
            datos?.estado ?? '',
            datos?.enviosDetenidos ?? false,
            datos?.solicitud?.id ?? ''
        ].join('|');
    });

    // Identificar si se puede iniciar una nueva activación tras una detención
    readonly nuevaActivacionTrasDetencion = computed(() => {

        const datos = this.estadoActivacion();

        return !!datos && datos.activacionEnCurso === true && datos.enviosDetenidos === true &&
            ['en_procesamiento', 'con_incidencias'].includes(datos.estado) && !!datos.solicitud?.id;
    });

    // Comprobar si se puede mostrar el formulario del primer lanzador
    readonly puedeSolicitar = computed(() => {

        const datos = this.estadoActivacion();

        if (!datos || datos.accionOrientativa !== 'solicitar' ||
            datos.disponeLanzadoresNecesarios !== true) {
            return false;
        }

        const activacionOrdinaria = datos.estado === 'sin_activacion' && datos.activacionEnCurso === false && datos.enviosDetenidos === false && datos.solicitud === null;

        return activacionOrdinaria || this.nuevaActivacionTrasDetencion();
    });


    // Comprobar si se puede mostrar el formulario del segundo lanzador
    readonly puedeConfirmar = computed(() => {

        const datos = this.estadoActivacion();

        return (
            datos?.accionOrientativa === 'confirmar' &&
            datos.estado === 'pendiente_validacion' &&
            datos.activacionEnCurso === true &&
            datos.esSolicitante === false &&
            datos.solicitud !== null &&
            datos.revisionConfirmacion !== null &&
            datos.revisionConfirmacion !== undefined &&
            datos.revisionConfirmacion.solicitudId === datos.solicitud.id
        );
    });

    // Deshabilitar las operaciones mientras no se dispone de información actualizada
    readonly accionesBloqueadas = computed(() =>

        this.cargandoEstado() ||
        this.procesandoActivacion() ||
        this.renunciando() ||
        !!this.errorEstado()
    );


    // Impedir operaciones simultáneas durante la renuncia
    readonly renunciaBloqueada = computed(() =>

        this.cargandoEstado() ||
        this.procesandoActivacion() ||
        this.renunciando()
    );

    // Exigir la confirmación expresa de la renuncia por seguridad
    readonly renunciaValida = computed(() =>

        !this.renunciaBloqueada() &&
        this.confirmaRenuncia()
    );

    // Validar los datos del formulario de solicitud
    readonly solicitudValida = computed(() =>

        this.puedeSolicitar() &&
        !this.accionesBloqueadas() &&
        this.mensajeGeneral().trim().length > 0 &&
        this.mensajeGeneral().length <= 5000 &&
        this.informacionCeremonia().length <= 5000 &&
        this.confirmaSolicitud()
    );

    // Validar la confirmación expresa del segundo lanzador
    readonly confirmacionValida = computed(() =>

        this.puedeConfirmar() &&
        !this.accionesBloqueadas() &&
        this.confirmaValidacion()
    );

    constructor() {

        // Limpiar los formularios cuando cambia el administrador, la solicitud o la acción disponible
        effect(() => {

            this.contextoFormulario();

            this.mensajeGeneral.set('');
            this.informacionCeremonia.set('');

            this.confirmaSolicitud.set(false);
            this.confirmaValidacion.set(false);
            this.confirmaRenuncia.set(false);
        });
    }

    // Trasladar la solicitud al componente que administra la sesión

    enviarSolicitud(): void {

        if (!this.solicitudValida()) {
            return;
        }

        const solicitudDetenidaId = this.nuevaActivacionTrasDetencion() ? this.estadoActivacion()?.solicitud?.id : undefined;

        if (this.nuevaActivacionTrasDetencion() && !solicitudDetenidaId) {
            return;
        }

        const datos: DatosSolicitudActivacion = {
            mensajeGeneral: this.mensajeGeneral().trim(),
            informacionCeremonia: this.informacionCeremonia().trim(),
            ...(solicitudDetenidaId ? { solicitudDetenidaId } : {}),
            confirmaSolicitud: true
        };

        // Exigir una nueva confirmación expresa si es necesario repetir la operación
        this.confirmaSolicitud.set(false);

        this.solicitarActivacion.emit(datos);
    }

    // Trasladar la confirmación al componente que administra la sesión
    enviarConfirmacion(): void {

        const solicitudId =
            this.estadoActivacion()?.solicitud?.id;

        if (
            !this.confirmacionValida() ||
            !solicitudId
        ) {

            return;
        }

        // Exigir una nueva confirmación expresa si es necesario repetir la operación
        this.confirmaValidacion.set(false);

        this.confirmarActivacion.emit(solicitudId);
    }


    // Trasladar la renuncia al componente que administra la sesión
    enviarRenuncia(): void {

        if (!this.renunciaValida()) {
            return;
        }

        // Exigir una nueva confirmación expresa si es necesario repetir la operación
        this.confirmaRenuncia.set(false);

        this.renunciarAutorizacion.emit(true);
    }


    // Nombre del estado de activación que se mostrará al lanzador
    readonly tituloEstado = computed(() => {

        const datos = this.estadoActivacion();

        if (!datos) {
            return 'Estado no disponible';
        }

        if (datos.enviosDetenidos) {
            return 'Activación detenida';
        }

        switch (datos.estado) {

            case 'sin_activacion':
                return 'Sin activación';

            case 'pendiente_validacion':
                return 'Pendiente de validación';

            case 'periodo_seguridad':
                return 'En periodo de seguridad';

            case 'en_procesamiento':
                return 'En procesamiento';

            case 'con_incidencias':
                return 'Con incidencias';

            default:
                return 'Estado no disponible';
        }
    });


    // Explicación del estado según la situación actual del lanzador
    readonly descripcionEstado = computed(() => {

        const datos = this.estadoActivacion();

        if (!datos) {
            return 'Todavía no se dispone de información sobre la activación.';
        }

        if (datos.enviosDetenidos) {
            return 'El procesamiento de esta despedida ha sido detenido por un superadministrador. No se autorizarán nuevos envíos ni reintentos de esta activación. Para iniciar otra despedida será necesario presentar una nueva solicitud y obtener la confirmación de otro lanzador autorizado.';
        }

        switch (datos.estado) {

            case 'sin_activacion':

                if (datos.ultimaSolicitud?.estado === 'cancelada') {
                    return 'La última solicitud de activación fue cancelada. ' +
                        'Actualmente no existe ninguna activación en curso.';
                }

                return 'Actualmente no existe ninguna activación en curso.';

            case 'pendiente_validacion':

                if (datos.esSolicitante) {
                    return 'Has solicitado la activación. ' +
                        'Está pendiente de confirmación por otro contacto lanzador autorizado.';
                }

                return 'Otro contacto lanzador ha solicitado la activación. ' +
                    'La solicitud está pendiente de confirmación.';

            // En caso de estar en modo MVP, el período de 24 horas podría ampliarse en función de cuándo tocase hacer el envio, por ello se habla de mínimo de 24 horas
            case 'periodo_seguridad':

                return 'La activación ha sido confirmada. ' +
                    'El procesamiento de las comunicaciones de esta despedida no podrá iniciarse hasta que haya transcurrido el periodo mínimo de seguridad de 24 horas.';

            case 'en_procesamiento':

                return 'Se está procesando la activación.';

            case 'con_incidencias':

                return 'La activación presenta incidencias y todavía no ha finalizado.';

            default:

                return 'No se ha podido interpretar el estado de activación.';
        }
    });

}