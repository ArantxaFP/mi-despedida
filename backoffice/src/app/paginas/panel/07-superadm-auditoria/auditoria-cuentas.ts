import { Component, inject, OnInit, signal, OnDestroy } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';

import { Autenticacion } from '../../../servicios/autenticacion';
import { configuracionBackend } from '../../../configuracion/backend';

type EstadoActivacionCuenta =
    | 'pendiente_validacion'
    | 'periodo_seguridad'
    | 'en_procesamiento'
    | 'con_incidencias';

// Datos identificativos de la cuenta que se está consultando
interface CuentaAuditada {
    id: string;
    nombre: string | null;
    apellidos: string | null;
    correo: string | null;
    rol: string;
    estado: string;
    accesoRestringido: boolean;
    estadoActivacion: EstadoActivacionCuenta | null;
    solicitudId: string | null;
    enviosDetenidosEn: string | null;
}

// La auditoría registra operaciones, nunca valores personales modificados
interface RegistroAuditoria {
    id: string;
    actor_id: string | null;
    rol_actor: string | null;
    accion: string;
    resultado: string;
    campos_modificados: string[];
    motivo_codigo: string | null;
    version_anterior: number | null;
    version_nueva: number | null;
    fecha_evento: string;
}

interface RespuestaAuditoria {
    cuenta: CuentaAuditada;
    registros: RegistroAuditoria[];
    total: number;
    pagina: number;
    tamanoPagina: number;
    totalPaginas: number;
}

@Component({
    selector: 'app-auditoria-cuentas',
    standalone: true,
    imports: [DatePipe, RouterLink],
    templateUrl: './auditoria-cuentas.html',
    styleUrl: './auditoria-cuentas.scss'
})

export class AuditoriaCuentas implements OnInit, OnDestroy {

    private readonly autenticacion = inject(Autenticacion);
    private readonly ruta = inject(ActivatedRoute);

    private cuentaId = '';

    // Controlar las consultas pendientes y los cambios de cuenta
    private componenteDestruido = false;
    private suscripcionRuta: Subscription | null = null;
    private consultaActiva: AbortController | null = null;


    // Actualizar la auditoría periódicamente mientras la pantalla permanece visible
    private readonly intervaloActualizacionMs = 30_000;
    private readonly tiempoMaximoConsultaMs = 60_000;
    private temporizadorActualizacion:
        ReturnType<typeof setInterval> | null = null;


    private readonly alCambiarVisibilidad = (): void => {

        if (
            !this.componenteDestruido &&
            document.visibilityState === 'visible'
        ) {

            void this.cargarAuditoria(this.pagina());
        }
    };

    readonly cuenta = signal<CuentaAuditada | null>(null);
    readonly registros = signal<RegistroAuditoria[]>([]);

    readonly cargando = signal(false);
    readonly error = signal('');

    readonly pagina = signal(1);
    readonly total = signal(0);
    readonly totalPaginas = signal(1);

    ngOnInit(): void {

        // Obtener la cuenta seleccionada desde la ruta de superadministración
        this.suscripcionRuta = this.ruta.paramMap.subscribe(parametros => {

            const cuentaId = parametros.get('id');

            // Invalidar cualquier consulta perteneciente a la cuenta anterior
            this.consultaActiva?.abort();
            this.consultaActiva = null;

            this.cargando.set(false);
            this.error.set('');

            this.limpiarDatosAuditoria();

            this.cuentaId = cuentaId ?? '';

            if (!this.cuentaId) {

                this.error.set(
                    'No se ha identificado la cuenta que deseas consultar.'
                );

                return;
            }

            void this.cargarAuditoria(1);
        });

        document.addEventListener(
            'visibilitychange',
            this.alCambiarVisibilidad
        );


        this.temporizadorActualizacion = setInterval(
            this.alCambiarVisibilidad,
            this.intervaloActualizacionMs
        );
    }

    // Retirar la información cuando deja de estar disponible o cambia la cuenta consultada
    private limpiarDatosAuditoria(): void {
        this.cuenta.set(null);
        this.registros.set([]);
        this.pagina.set(1);
        this.total.set(0);
        this.totalPaginas.set(1);
    }

    // Detener las actualizaciones y cancelar las consultas pendientes al abandonar la pantalla
    ngOnDestroy(): void {

        this.componenteDestruido = true;
        this.suscripcionRuta?.unsubscribe();
        this.suscripcionRuta = null;

        document.removeEventListener(
            'visibilitychange',
            this.alCambiarVisibilidad
        );

        if (this.temporizadorActualizacion !== null) {

            clearInterval(this.temporizadorActualizacion);

            this.temporizadorActualizacion = null;
        }

        this.consultaActiva?.abort();
        this.consultaActiva = null;
        this.limpiarDatosAuditoria();
    }

    // Consultar los registros de una única cuenta
    async cargarAuditoria(paginaSolicitada = 1): Promise<void> {

        if (
            this.componenteDestruido ||
            this.cargando() ||
            !this.cuentaId ||
            !Number.isSafeInteger(paginaSolicitada) ||
            paginaSolicitada < 1
        ) {

            return;
        }

        const cuentaIdConsultada = this.cuentaId;
        const controlador = new AbortController();
        this.consultaActiva = controlador;
        let paginaCorreccion: number | null = null;

        this.cargando.set(true);
        this.error.set('');

        const temporizadorConsulta = window.setTimeout(() => {

            controlador.abort();

            // Invalidar la consulta aunque la obtención del token todavía no haya terminado
            if (
                !this.componenteDestruido &&
                this.consultaActiva === controlador
            ) {

                this.consultaActiva = null;
                this.limpiarDatosAuditoria();
                this.error.set(
                    'La consulta ha superado el tiempo máximo de espera. Vuelve a actualizar.'
                );
                this.cargando.set(false);
            }

        }, this.tiempoMaximoConsultaMs);


        try {

            const token =
                await this.autenticacion.obtenerTokenAcceso();

            if (
                this.componenteDestruido ||
                this.consultaActiva !== controlador
            ) {

                return;
            }

            if (controlador.signal.aborted) {

                throw new Error(
                    'Se ha superado el tiempo máximo de consulta.'
                );
            }

            if (!token) {
                throw new Error(
                    'Tu sesión ha caducado. Vuelve a iniciar sesión.'
                );
            }

            // Nest comprueba los permisos y filtra por cuenta en Postgre
            const respuesta = await fetch(

                `${configuracionBackend.url}/cuentas/superadmin/cuentas/${encodeURIComponent(cuentaIdConsultada)}/auditoria?pagina=${paginaSolicitada}`,

                {
                    method: 'GET',

                    headers: {
                        Authorization: `Bearer ${token}`
                    },

                    cache: 'no-store',

                    signal: controlador.signal
                }
            );

            if (!respuesta.ok) {

                if (respuesta.status === 404) {
                    throw new Error(
                        'La cuenta seleccionada ya no está disponible.'
                    );
                }

                if (
                    respuesta.status === 401 ||
                    respuesta.status === 403
                ) {
                    throw new Error(
                        'No tienes autorización para consultar esta auditoría.'
                    );
                }

                throw new Error(
                    'No se ha podido consultar el historial de esta cuenta.'
                );
            }

            const datos: RespuestaAuditoria =
                await respuesta.json();

            // Descartar respuestas de consultas anteriores o de componentes destruidos
            if (
                this.componenteDestruido ||
                this.consultaActiva !== controlador ||
                this.cuentaId !== cuentaIdConsultada
            ) {

                return;
            }

            // Comprobar la estructura de la respuesta antes de mostrar la información
            if (
                !datos ||
                !datos.cuenta ||
                datos.cuenta.id !== cuentaIdConsultada ||
                typeof datos.cuenta.estado !== 'string' ||
                typeof datos.cuenta.accesoRestringido !== 'boolean' ||

                (
                    datos.cuenta.enviosDetenidosEn !== null &&
                    (
                        typeof datos.cuenta.enviosDetenidosEn !== 'string' ||
                        !Number.isFinite(
                            Date.parse(datos.cuenta.enviosDetenidosEn)
                        )
                    )
                ) ||

                (
                    datos.cuenta.estadoActivacion !== null &&
                    ![
                        'pendiente_validacion',
                        'periodo_seguridad',
                        'en_procesamiento',
                        'con_incidencias'
                    ].includes(datos.cuenta.estadoActivacion)
                ) ||

                !Array.isArray(datos.registros) ||

                !Number.isSafeInteger(datos.total) ||
                datos.total < 0 ||

                !Number.isSafeInteger(datos.pagina) ||
                datos.pagina !== paginaSolicitada ||

                !Number.isSafeInteger(datos.totalPaginas) ||
                datos.totalPaginas < 1 ||

                datos.tamanoPagina !== 50
            ) {
                throw new Error(
                    'El servidor ha devuelto una respuesta no válida.'
                );
            }

            // Consultar la última página disponible si la página solicitada ha desaparecido
            if (datos.pagina > datos.totalPaginas) {
                paginaCorreccion = datos.totalPaginas;
                this.limpiarDatosAuditoria();

                return;
            }

            // Aplicar también en el frontend las restricciones de privacidad de la cuenta
            const accesoRestringido =

                datos.cuenta.accesoRestringido ||
                datos.cuenta.estadoActivacion !== null ||
                datos.cuenta.enviosDetenidosEn !== null ||
                datos.cuenta.estado === 'finalizada' ||
                datos.cuenta.estado === 'finalizada_con_incidencias';

            const cuentaActualizada: CuentaAuditada =

                accesoRestringido

                    ? {
                        ...datos.cuenta,
                        accesoRestringido: true,
                        nombre: null,
                        apellidos: null,
                        correo: null
                    }

                    : datos.cuenta;

            // Actualizar únicamente cuando la consulta se completa correctamente
            this.cuenta.set(cuentaActualizada);
            this.registros.set(datos.registros);
            this.pagina.set(datos.pagina);
            this.total.set(datos.total);
            this.totalPaginas.set(datos.totalPaginas);


        } catch (error) {

            if (
                !this.componenteDestruido &&
                this.consultaActiva === controlador
            ) {

                // No conservar información cuya disponibilidad ya no se ha podido comprobar
                this.limpiarDatosAuditoria();

                this.error.set(

                    controlador.signal.aborted
                        ? 'La consulta ha superado el tiempo máximo de espera. Vuelve a actualizar.'
                        : error instanceof Error
                            ? error.message
                            : 'No se ha podido cargar la auditoría.'
                );
            }

        } finally {

            window.clearTimeout(temporizadorConsulta);

            // Una consulta anterior no debe modificar los indicadores de una consulta nueva
            if (this.consultaActiva === controlador) {
                this.consultaActiva = null;
                this.cargando.set(false);

                if (
                    !this.componenteDestruido &&
                    paginaCorreccion !== null
                ) {

                    void this.cargarAuditoria(paginaCorreccion);
                }
            }
        }
    }

    // Mostrar el estado operativo de la despedida sin acceder a su contenido pro privacidad de datos
    obtenerTituloEstadoActivacion(
        cuenta: CuentaAuditada
    ): string {

        if (cuenta.estado === 'finalizada') {

            return 'Activación finalizada';
        }

        if (cuenta.estado === 'finalizada_con_incidencias') {

            return 'Activación finalizada con incidencias';
        }

        if (cuenta.enviosDetenidosEn) {
            return 'Envíos detenidos por superadministración';
        }

        switch (cuenta.estadoActivacion) {

            case 'pendiente_validacion':

                return 'Pendiente de validación';


            case 'periodo_seguridad':

                return 'En periodo de seguridad';


            case 'en_procesamiento':

                return 'En procesamiento';


            case 'con_incidencias':

                return 'Con incidencias';


            case null:

                return 'Sin activación';


            default:

                return 'Estado no disponible';
        }
    }

    // Mostrar los códigos internos de operación de forma más legible
    formatearOperacion(operacion: string): string {

        switch (operacion) {

            case 'cancelar_activacion':

                return 'Cancelación de la activación';


            case 'detener_envios_despedida':

                return 'Detención de los envíos de despedida';


            case 'restablecer_acceso_tras_detencion':
                return 'Restablecimiento del acceso tras la detención de la despedida';


            case 'recuperar_detencion_anterior':
                return 'Recuperación de la detención tras cancelar una nueva activación';


            case 'iniciar_procesamiento_despedida':

                return 'Inicio del procesamiento de la despedida';


            case 'registrar_incidencias_despedida':

                return 'Registro de incidencias de la despedida';


            case 'finalizar_cuenta_despedida':

                return 'Finalización de la cuenta tras la despedida';


            case 'suspender_cuenta':

                return 'Suspensión de cuenta';


            case 'reactivar_cuenta':

                return 'Reactivación de cuenta';


            case 'dar_de_baja_cuenta':

                return 'Baja de cuenta';


            case 'recuperar_cuenta':

                return 'Recuperación de cuenta';


            default:

                return operacion.replaceAll('_', ' ');
        }
    }
}