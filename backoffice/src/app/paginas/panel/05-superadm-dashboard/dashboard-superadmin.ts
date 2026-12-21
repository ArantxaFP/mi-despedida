import { Component, inject, OnInit, signal, OnDestroy } from '@angular/core';
import { Autenticacion } from '../../../servicios/autenticacion';
import { RouterLink } from '@angular/router';
import { configuracionBackend } from '../../../configuracion/backend';

interface ResumenSuperadministracion {
    cuentasActivas: number;
    superadministradoresActivos: number;
    superadministradoresEliminados: number;
    activaciones: {
        total: number;
        pendientesValidacion: number;
        periodoSeguridad: number;
        enProcesamiento: number;
        conIncidencias: number;
        enviosDetenidos: number;
    };
}

@Component({
    selector: 'app-dashboard-superadmin',
    standalone: true,
    imports: [RouterLink],
    templateUrl: './dashboard-superadmin.html',
    styleUrl: './dashboard-superadmin.scss'
})
export class DashboardSuperadmin implements OnInit, OnDestroy {

    private readonly autenticacion = inject(Autenticacion);

    readonly nombreSaludo = signal('');

    // Datos estadísticos del inicio dashboard de superadministración
    readonly resumen = signal<ResumenSuperadministracion | null>(null);
    readonly cargandoResumen = signal(false);
    readonly errorResumen = signal('');

    // Fecha de la última consulta completada correctamente
    readonly ultimaActualizacionResumen = signal('');

    // Controlar las consultas y la actualización automática del dashboard
    private componenteDestruido = false;

    private consultaResumenActiva: AbortController | null = null;

    private readonly intervaloActualizacionMs = 30_000;

    private readonly tiempoMaximoConsultaMs = 60_000;

    private temporizadorActualizacion:
        ReturnType<typeof setInterval> | null = null;

    // Mostrar la fecha de actualización en la zona horaria de Barcelona
    private readonly formatoFecha =
        new Intl.DateTimeFormat('es-ES', {
            timeZone: 'Europe/Madrid',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23'
        });

    // Actualizar el resumen únicamente mientras la pestaña permanece visible
    private readonly alCambiarVisibilidad = (): void => {

        if (
            !this.componenteDestruido &&
            document.visibilityState === 'visible'
        ) {
            void this.actualizarResumen();

        }
    };

    ngOnInit(): void {

        // Saludo personalizado
        void this.autenticacion.obtenerNombreParaSaludo()
            .then(datos => {
                if (datos) {
                    this.nombreSaludo.set(datos.nombre);
                }
            })
            .catch(() => {

            });

        void this.actualizarResumen();

        document.addEventListener(
            'visibilitychange',
            this.alCambiarVisibilidad
        );

        this.temporizadorActualizacion =
            setInterval(
                this.alCambiarVisibilidad,
                this.intervaloActualizacionMs
            );
    }

    // Consultar los recuentos autorizados
    async actualizarResumen(): Promise<void> {

        if (
            this.componenteDestruido ||
            this.cargandoResumen()
        ) {
            return;
        }

        const controlador = new AbortController();

        this.consultaResumenActiva = controlador;

        this.cargandoResumen.set(true);
        this.errorResumen.set('');

        // Limitar el tiempo de espera para evitar bloquear futuras consultas
        const temporizadorConsulta = window.setTimeout(() => {

            if (
                !this.componenteDestruido &&
                this.consultaResumenActiva === controlador
            ) {

                controlador.abort();

                this.consultaResumenActiva = null;

                this.resumen.set(null);
                this.ultimaActualizacionResumen.set('');

                this.errorResumen.set(
                    'La consulta ha superado el tiempo máximo de espera. Vuelve a actualizar.'
                );

                this.cargandoResumen.set(false);
            }

        }, this.tiempoMaximoConsultaMs);

        try {

            const token =
                await this.autenticacion.obtenerTokenAcceso();

            if (
                this.componenteDestruido ||
                this.consultaResumenActiva !== controlador ||
                controlador.signal.aborted
            ) {
                return;
            }

            if (!token) {
                throw new Error(
                    'Tu sesión ha caducado. Vuelve a iniciar sesión.'
                );
            }

            const respuesta = await fetch(
                `${configuracionBackend.url}/cuentas/superadmin/resumen`,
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

                if (
                    respuesta.status === 401 ||
                    respuesta.status === 403
                ) {
                    throw new Error(
                        'No tienes permisos para consultar este resumen.'
                    );
                }

                throw new Error(
                    'No se ha podido consultar el resumen de la plataforma.'
                );
            }

            const datos: ResumenSuperadministracion =
                await respuesta.json();

            // Descartar respuestas de consultas anteriores
            if (
                this.componenteDestruido ||
                this.consultaResumenActiva !== controlador
            ) {
                return;
            }

            if (!datos?.activaciones) {
                throw new Error(
                    'El servidor ha devuelto un resumen no válido.'
                );
            }

            // No mostrar cifras incorrectas ante una respuesta inesperada
            const cifras = [
                datos.cuentasActivas,
                datos.superadministradoresActivos,
                datos.superadministradoresEliminados,
                datos.activaciones.total,
                datos.activaciones.pendientesValidacion,
                datos.activaciones.periodoSeguridad,
                datos.activaciones.enProcesamiento,
                datos.activaciones.conIncidencias,
                datos.activaciones.enviosDetenidos
            ];

            if (
                !cifras.every(
                    valor => Number.isSafeInteger(valor) && valor >= 0
                )
            ) {
                throw new Error(
                    'El servidor ha devuelto un resumen no válido.'
                );
            }

            // Comprobar que todas las solicitudes pertenecen a una única categoría
            const totalActivaciones =
                datos.activaciones.pendientesValidacion +
                datos.activaciones.periodoSeguridad +
                datos.activaciones.enProcesamiento +
                datos.activaciones.conIncidencias +
                datos.activaciones.enviosDetenidos;

            if (totalActivaciones !== datos.activaciones.total) {
                throw new Error(
                    'El recuento de las solicitudes de activación no es válido.'
                );
            }

            this.resumen.set(datos);

            this.ultimaActualizacionResumen.set(
                this.formatoFecha.format(new Date())
            );

        } catch (error) {

            if (
                !this.componenteDestruido &&
                this.consultaResumenActiva === controlador
            ) {

                // Retirar las cifras cuando no se puede comprobar su vigencia
                this.resumen.set(null);
                this.ultimaActualizacionResumen.set('');

                this.errorResumen.set(
                    error instanceof Error
                        ? error.message
                        : 'No se ha podido cargar el resumen.'
                );
            }

        } finally {

            window.clearTimeout(temporizadorConsulta);

            if (this.consultaResumenActiva === controlador) {

                this.consultaResumenActiva = null;

                this.cargandoResumen.set(false);
            }
        }
    }

    // Detener las consultas automáticas al abandonar el dashboard
    ngOnDestroy(): void {

        this.componenteDestruido = true;

        document.removeEventListener(
            'visibilitychange',
            this.alCambiarVisibilidad
        );

        if (this.temporizadorActualizacion !== null) {

            clearInterval(
                this.temporizadorActualizacion
            );

            this.temporizadorActualizacion = null;
        }

        this.consultaResumenActiva?.abort();

        this.consultaResumenActiva = null;

        this.resumen.set(null);
        this.ultimaActualizacionResumen.set('');
    }
}