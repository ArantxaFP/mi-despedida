import { Component, OnInit, OnDestroy, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Router } from '@angular/router';

import { Autenticacion, EstadoDespedidaAdministrador } from '../../servicios/autenticacion';

@Component({
    selector: 'app-estado-despedida',
    standalone: true,
    imports: [DatePipe],
    templateUrl: './estado-despedida.html',
    styleUrl: './estado-despedida.scss'
})

export class EstadoDespedida implements OnInit, OnDestroy {

    private readonly autenticacion = inject(Autenticacion);
    private readonly router = inject(Router);

    readonly estadoDespedida =
        signal<EstadoDespedidaAdministrador | null>(null);

    readonly cargando = signal(false);
    readonly cancelando = signal(false);
    readonly cerrandoSesion = signal(false);

    readonly confirmaCancelacion = signal(false);

    readonly mensajeError = signal('');
    readonly mensajeOperacion = signal('');

    readonly ultimaActualizacion = signal<Date | null>(null);

    private destruido = false;

    // Invalidar las consultas pendientes cuando se inicia el cierre de sesión
    private versionConsultaEstado = 0;

    private intervaloEstado?: number;

    private readonly intervaloEstadoMs = 30_000;

    // Mostrar el estado de activación mediante una denominación comprensible para el administrador
    readonly etiquetaEstado = computed(() => {

        const datos = this.estadoDespedida();

        if (datos?.enviosDetenidos === true) {
            return 'Activación detenida';
        }

        switch (datos?.estado) {

            case 'pendiente_validacion':
                return 'Pendiente de segunda validación';

            case 'periodo_seguridad':
                return 'En periodo de seguridad';

            case 'en_procesamiento':
                return 'En procesamiento';

            case 'con_incidencias':
                return 'En procesamiento con incidencias';

            default:
                return 'Estado pendiente de consulta';
        }
    });


    // La autorización definitiva para cancelar siempre corresponde al backend
    readonly permiteCancelar = computed(() => {

        const datos = this.estadoDespedida();

        return (
            datos?.activacionEnCurso === true &&
            datos.enviosDetenidos === false &&
            datos.permiteCancelar === true &&
            datos.solicitud !== null &&
            datos.solicitud.procesamiento_iniciado_en === null &&
            [
                'pendiente_validacion',
                'periodo_seguridad'
            ].includes(datos.estado)
        );
    });


    // Actualizar el estado cuando el administrador vuelve a la pestaña
    private readonly alCambiarVisibilidad = (): void => {

        if (document.visibilityState === 'visible') {
            void this.actualizarEstado();
        }
    };


    // -------------------------------------------------------------
    // 1. Inicialización de la pantalla
    // -------------------------------------------------------------
    ngOnInit(): void {

        void this.actualizarEstado();

        // Consultar periódicamente el estado únicamente mientras la pestaña está visible
        this.intervaloEstado = window.setInterval(
            this.alCambiarVisibilidad,
            this.intervaloEstadoMs
        );

        document.addEventListener(
            'visibilitychange',
            this.alCambiarVisibilidad
        );
    }


    // -------------------------------------------------------------
    // 2. Consulta del estado de la cuenta y de la activación
    // -------------------------------------------------------------
    async actualizarEstado(): Promise<void> {

        if (
            this.destruido ||
            this.cargando() ||
            this.cancelando() ||
            this.cerrandoSesion()
        ) {
            return;
        }

        const version = ++this.versionConsultaEstado;

        this.cargando.set(true);
        this.mensajeError.set('');

        try {

            // Comprobar primero que el administrador conserva una cuenta activa
            const acceso =
                await this.autenticacion.obtenerMiAcceso();

            if (
                this.destruido ||
                this.cerrandoSesion() ||
                version !== this.versionConsultaEstado
            ) {
                return;
            }

            // No interpretar un fallo de conexión como una activación cancelada
            if (!acceso) {

                throw new Error(
                    'No se ha podido verificar el acceso a tu cuenta.'
                );
            }


            if (
                acceso.rol !== 'administrador' ||
                acceso.estado !== 'activa'
            ) {

                this.estadoDespedida.set(null);

                await this.salirPorEstadoCuenta(acceso.estado);

                return;
            }


            // Recuperar el panel ordinario únicamente cuando NestJS confirma que ya no existe una restricción
            if (acceso.accesoRestringido === false) {

                this.estadoDespedida.set(null);

                await this.router.navigateByUrl(
                    '/panel/dashboard',
                    {
                        replaceUrl: true
                    }
                );

                return;
            }


            if (acceso.accesoRestringido !== true) {

                throw new Error(
                    'No se ha podido confirmar el estado de acceso.'
                );
            }


            const datos =
                await this.autenticacion.consultarEstadoMiDespedida();

            if (
                this.destruido ||
                this.cerrandoSesion() ||
                version !== this.versionConsultaEstado
            ) {
                return;
            }


            // Una cancelación o un cambio concurrente puede producirse entre las dos consultas
            if (
                datos.activacionEnCurso !== true ||
                typeof datos.enviosDetenidos !== 'boolean' ||
                !datos.solicitud ||

                (
                    datos.solicitud.envios_detenidos_en !== null &&
                    (
                        typeof datos.solicitud.envios_detenidos_en !== 'string' ||
                        !Number.isFinite(
                            Date.parse(datos.solicitud.envios_detenidos_en)
                        )
                    )
                ) ||

                datos.enviosDetenidos !==
                (datos.solicitud.envios_detenidos_en !== null) ||

                ![
                    'pendiente_validacion',
                    'periodo_seguridad',
                    'en_procesamiento',
                    'con_incidencias'
                ].includes(datos.estado)
            ) {

                throw new Error(
                    'El estado de la activación ha cambiado. Actualiza la información.'
                );
            }

            // Invalidar una confirmación anterior si cambia la solicitud o su estado
            const anterior = this.estadoDespedida();

            if (
                anterior?.solicitud?.id !== datos.solicitud.id ||
                anterior?.estado !== datos.estado ||
                anterior?.enviosDetenidos !== datos.enviosDetenidos ||
                !datos.permiteCancelar
            ) {

                this.confirmaCancelacion.set(false);
            }


            this.estadoDespedida.set(datos);

            this.ultimaActualizacion.set(new Date());

        } catch (error) {

            if (
                this.destruido ||
                this.cerrandoSesion() ||
                version !== this.versionConsultaEstado
            ) {
                return;
            }

            // Ocultar la información anterior cuando no se puede verificar el estado actualizado
            this.estadoDespedida.set(null);
            this.confirmaCancelacion.set(false);

            this.mensajeError.set(
                error instanceof Error
                    ? error.message
                    : 'No se ha podido consultar el estado de tu despedida.'
            );

        } finally {

            this.cargando.set(false);
        }
    }


    // -------------------------------------------------------------
    // 3. Cancelación expresa de la activación
    // -------------------------------------------------------------
    async cancelarActivacion(): Promise<void> {

        const solicitud =
            this.estadoDespedida()?.solicitud;

        if (
            this.destruido ||
            this.cargando() ||
            this.cancelando() ||
            this.cerrandoSesion() ||
            !this.permiteCancelar() ||
            !this.confirmaCancelacion() ||
            !solicitud
        ) {
            return;
        }

        this.cancelando.set(true);
        this.mensajeError.set('');
        this.mensajeOperacion.set('');

        let errorCancelacion = '';

        try {

            const resultado =
                await this.autenticacion.cancelarMiDespedida(
                    solicitud.id
                );

            if (this.destruido) {
                return;
            }

            if (
                resultado.estado !== 'cancelada' ||
                resultado.solicitudId !== solicitud.id
            ) {

                throw new Error(
                    'No se ha podido confirmar la cancelación de la activación.'
                );
            }

            // Mostrar el resultado de la cancelación sin asumir que se recupera el acceso ordinario
            this.mensajeOperacion.set(
                resultado.mensaje ||
                'La activación se ha cancelado correctamente.'
            );

        } catch (error) {

            errorCancelacion =
                error instanceof Error
                    ? error.message
                    : 'No se ha podido confirmar la cancelación.';

        } finally {

            this.cancelando.set(false);
            this.confirmaCancelacion.set(false);
        }


        if (this.destruido) {
            return;
        }

        // Consultar de nuevo el estado incluso si se ha perdido la respuesta de la cancelación.
        // No recuperar el acceso ordinario basándose únicamente en una respuesta anterior.
        await this.actualizarEstado();

        if (!this.destruido && errorCancelacion) {

            this.mensajeError.set(errorCancelacion);
        }
    }


    // -------------------------------------------------------------
    // 4. Cierre de sesión
    // -------------------------------------------------------------
    private async salirPorEstadoCuenta(
        estado: string
    ): Promise<void> {

        try {

            await this.autenticacion.cerrarSesion();

        } finally {

            if (!this.destruido) {

                await this.router.navigate(
                    ['/acceso'],
                    {
                        queryParams: {
                            estadoCuenta: estado
                        },
                        replaceUrl: true
                    }
                );
            }
        }
    }

    async cerrarSesion(): Promise<void> {

        if (
            this.destruido ||
            this.cerrandoSesion() ||
            this.cancelando()
        ) {
            return;
        }

        this.versionConsultaEstado++;

        this.cerrandoSesion.set(true);
        this.mensajeError.set('');

        try {

            const { error } =
                await this.autenticacion.cerrarSesion();

            if (error) {
                throw error;
            }

            this.estadoDespedida.set(null);

            await this.router.navigateByUrl(
                '/acceso',
                {
                    replaceUrl: true
                }
            );

        } catch {

            this.mensajeError.set(
                'No se ha podido cerrar la sesión. Inténtalo de nuevo.'
            );

        } finally {

            this.cerrandoSesion.set(false);
        }
    }


    // -------------------------------------------------------------
    // 5. Limpieza al abandonar la pantalla
    // -------------------------------------------------------------
    ngOnDestroy(): void {

        this.destruido = true;

        if (this.intervaloEstado !== undefined) {

            window.clearInterval(this.intervaloEstado);
        }

        document.removeEventListener(
            'visibilitychange',
            this.alCambiarVisibilidad
        );

        this.estadoDespedida.set(null);
        this.confirmaCancelacion.set(false);
    }
}