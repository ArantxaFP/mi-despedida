import { Component, inject, OnInit, OnDestroy, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import type { Subscription } from 'rxjs';
import { Autenticacion } from '../../../servicios/autenticacion';
import { configuracionBackend } from '../../../configuracion/backend';

import { TABLAS_SUPERADMIN, type TablaSuperadmin, type ColumnaSuperadmin } from '../../../configuracion/tablas-superadmin';

// Estructura común de las respuestas paginadas de Nest
interface RespuestaConsultaSuperadmin {
    registros: unknown[];
    total: number;
    pagina: number;
    tamanoPagina: number;
    totalPaginas: number;
}

// Conservar exclusivamente los valores autorizados para su presentación
interface RegistroConsultaSuperadmin {
    id: string;
    valores: Record<string, string>;
}


@Component({
    selector: 'app-consultas-superadmin',
    standalone: true,
    imports: [DatePipe],
    templateUrl: './consultas-superadmin.html',
    styleUrl: './consultas-superadmin.scss'
})


export class ConsultasSuperadmin implements OnInit, OnDestroy {

    private readonly autenticacion = inject(Autenticacion);
    private readonly ruta = inject(ActivatedRoute);
    private readonly router = inject(Router);


    // Configuración de las pantallas disponibles
    readonly tablas = TABLAS_SUPERADMIN;

    readonly tabla =
        signal<TablaSuperadmin | null>(null);


    // Datos operativos autorizados de la tabla seleccionada
    readonly registros =
        signal<RegistroConsultaSuperadmin[]>([]);


    // Estado de las consultas
    readonly cargando = signal(false);
    readonly error = signal('');

    readonly ultimaActualizacion =
        signal<Date | null>(null);


    // Datos de la búsqueda y paginación
    readonly filtro = signal('');
    readonly filtroAplicado = signal('');

    readonly pagina = signal(1);
    readonly total = signal(0);
    readonly totalPaginas = signal(1);

    readonly tamanoPagina = 50;


    // Controlar los cambios de pantalla y las consultas pendientes
    private componenteDestruido = false;

    private suscripcionRuta: Subscription | null = null;

    private consultaActiva: AbortController | null = null;


    // Actualizar las consultas únicamente mientras la pestaña permanece visible
    private readonly intervaloActualizacionMs = 30_000;

    private readonly tiempoMaximoConsultaMs = 60_000;

    private temporizadorActualizacion:
        ReturnType<typeof setInterval> | null = null;


    // Mostrar las fechas en la zona horaria del navegador
    private readonly formatoFecha =
        new Intl.DateTimeFormat('es-ES', {

            day: '2-digit',
            month: '2-digit',
            year: 'numeric',

            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',

            hourCycle: 'h23'
        });


    // Actualizar los registros cuando el superadministrador vuelve a la pestaña
    private readonly alCambiarVisibilidad = (): void => {

        if (
            !this.componenteDestruido &&
            document.visibilityState === 'visible'
        ) {

            void this.cargarRegistros(
                this.pagina()
            );
        }
    };


    // -------------------------------------------------------------
    // 1. Inicializar la pantalla de consulta
    // -------------------------------------------------------------
    ngOnInit(): void {

        this.suscripcionRuta =
            this.ruta.paramMap.subscribe(parametros => {

                const identificadorTabla =
                    parametros.get('tabla');


                // Invalidar las consultas de la pantalla anterior
                this.consultaActiva?.abort();
                this.consultaActiva = null;

                this.cargando.set(false);

                this.error.set('');

                this.filtro.set('');
                this.filtroAplicado.set('');

                this.limpiarRegistros();


                // Autorizar únicamente las tablas definidas en la configuración
                const configuracion =
                    this.tablas.find(
                        tabla => tabla.id === identificadorTabla
                    ) ?? null;


                this.tabla.set(configuracion);


                if (!configuracion) {

                    this.error.set(
                        'La tabla solicitada no está disponible para consulta.'
                    );

                    return;
                }


                void this.cargarRegistros(1);
            });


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


    // -------------------------------------------------------------
    // 2. Seleccionar una tabla diferente
    // -------------------------------------------------------------
    seleccionarTabla(
        identificador: string
    ): void {

        if (
            this.componenteDestruido ||
            this.tabla()?.id === identificador ||
            !this.tablas.some(
                tabla => tabla.id === identificador
            )
        ) {

            return;
        }


        void this.router.navigate([
            '/superadmin/consultas',
            identificador
        ]);
    }


    // -------------------------------------------------------------
    // 3. Limpiar los registros de una consulta
    // -------------------------------------------------------------
    // No conservar los datos cuando cambia la tabla o se pierde la autorización
    private limpiarRegistros(): void {

        this.registros.set([]);

        this.pagina.set(1);
        this.total.set(0);
        this.totalPaginas.set(1);

        this.ultimaActualizacion.set(null);
    }

    // -------------------------------------------------------------
    // 4. Aplicar los filtros de búsqueda
    // -------------------------------------------------------------
    aplicarFiltro(): void {

        if (
            this.cargando() ||
            this.componenteDestruido ||
            !this.tabla()
        ) {

            return;
        }


        const texto =
            this.filtro().trim();


        if (texto.length > 254) {

            this.error.set(
                'El texto de búsqueda no puede superar los 254 caracteres.'
            );

            return;
        }


        this.filtroAplicado.set(texto);

        this.limpiarRegistros();


        void this.cargarRegistros(1);
    }

    quitarFiltro(): void {

        if (
            this.cargando() ||
            this.componenteDestruido
        ) {

            return;
        }


        this.filtro.set('');

        this.aplicarFiltro();
    }


    // -------------------------------------------------------------
    // 5. Obtener únicamente las propiedades autorizadas
    // -------------------------------------------------------------
    // Admitir propiedades individuales y propiedades del resumen operativo de envío.
    // No mostrar directamente objetos completos recibidos desde el backend.
    private obtenerValorAutorizado(
        registro: unknown,
        campo: string
    ): unknown {

        let valor = registro;

        for (const propiedad of campo.split('.')) {

            if (
                !valor ||
                typeof valor !== 'object' ||
                Array.isArray(valor) ||
                !Object.prototype.hasOwnProperty.call(
                    valor,
                    propiedad
                )
            ) {

                return null;
            }

            valor =
                (valor as Record<string, unknown>)[propiedad];
        }

        return valor;
    }


    // -------------------------------------------------------------
    // 6. Formatear los valores de las columnas
    // -------------------------------------------------------------
    // Diferenciar la ausencia de información de un valor negativo o igual a cero
    private formatearValor(
        valor: unknown,
        columna: ColumnaSuperadmin
    ): string {

        if (
            valor === null ||
            valor === undefined ||
            valor === ''
        ) {

            return '—';
        }

        switch (columna.tipo) {

            case 'fecha': {

                if (typeof valor !== 'string') {
                    return '—';
                }

                const fecha = new Date(valor);

                return Number.isFinite(fecha.getTime())

                    ? this.formatoFecha.format(fecha)

                    : '—';
            }

            case 'booleano':

                if (valor === true) {
                    return 'Sí';
                }

                if (valor === false) {
                    return 'No';
                }

                return '—';


            case 'numero':

                return (
                    typeof valor === 'number' &&
                    Number.isFinite(valor)
                )

                    ? String(valor)

                    : '—';


            case 'texto':

                return typeof valor === 'string'

                    ? valor

                    : '—';


            default:

                return '—';
        }
    }


    // -------------------------------------------------------------
    // 7. Preparar los registros que se mostrarán en pantalla
    // -------------------------------------------------------------
    // Conservar únicamente las columnas autorizadas en la configuración.
    // No trasladar el objeto completo devuelto por Nest al estado del componente.
    private prepararRegistros(
        registros: unknown[],
        tabla: TablaSuperadmin
    ): RegistroConsultaSuperadmin[] {

        const identificadores = new Set<string>();

        return registros.map(registro => {

            const id =
                this.obtenerValorAutorizado(
                    registro,
                    'id'
                );

            if (
                typeof id !== 'string' ||
                !id ||
                identificadores.has(id)
            ) {

                throw new Error(
                    'El servidor ha devuelto un registro no válido.'
                );
            }

            identificadores.add(id);

            const valores: Record<string, string> = {};

            for (const columna of tabla.columnas) {

                const valor =
                    this.obtenerValorAutorizado(
                        registro,
                        columna.campo
                    );

                valores[columna.campo] =
                    this.formatearValor(
                        valor,
                        columna
                    );
            }

            return {
                id,
                valores
            };
        });
    }


    // -------------------------------------------------------------
    // 8. Consultar los registros autorizados desde Nest
    // -------------------------------------------------------------
    async cargarRegistros(
        paginaSolicitada = 1
    ): Promise<void> {

        const tablaActual = this.tabla();

        if (
            this.componenteDestruido ||
            this.cargando() ||
            !tablaActual ||
            !Number.isSafeInteger(paginaSolicitada) ||
            paginaSolicitada < 1
        ) {

            return;
        }

        const controlador = new AbortController();

        this.consultaActiva = controlador;

        let paginaCorreccion: number | null = null;

        this.cargando.set(true);
        this.error.set('');


        // Impedir que una consulta bloqueada deshabilite permanentemente la pantalla
        const temporizadorConsulta = window.setTimeout(() => {

            controlador.abort();


            if (
                !this.componenteDestruido &&
                this.consultaActiva === controlador
            ) {

                this.consultaActiva = null;

                this.limpiarRegistros();

                this.error.set(
                    'La consulta ha superado el tiempo máximo de espera. Vuelve a actualizar.'
                );

                this.cargando.set(false);
            }

        }, this.tiempoMaximoConsultaMs);


        try {

            const token =
                await this.autenticacion.obtenerTokenAcceso();


            // Impedir que una consulta anterior continúe después de cambiar de tabla
            if (
                this.componenteDestruido ||
                this.consultaActiva !== controlador ||
                controlador.signal.aborted
            ) {

                return;
            }


            if (!token) {

                throw new Error(
                    'Tu sesión ha caducado. Vuelve a iniciar sesión.'
                );
            }


            const parametros = new URLSearchParams({

                pagina: String(paginaSolicitada)
            });


            if (this.filtroAplicado()) {

                parametros.set(
                    'buscar',
                    this.filtroAplicado()
                );
            }


            const ruta =
                `${configuracionBackend.url}/cuentas/superadmin/consultas/` +
                `${encodeURIComponent(tablaActual.id)}?${parametros.toString()}`;


            // Nest comprueba los permisos del usuario antes de consultar Postgre
            const respuesta = await fetch(

                ruta,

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
                        'No tienes autorización para consultar esta información.'
                    );
                }


                throw new Error(
                    'No se han podido consultar los registros de esta tabla.'
                );
            }


            const datos: RespuestaConsultaSuperadmin =
                await respuesta.json();


            // Descartar respuestas de pantallas anteriores
            if (
                this.componenteDestruido ||
                this.consultaActiva !== controlador ||
                this.tabla()?.id !== tablaActual.id
            ) {

                return;
            }


            // Comprobar la estructura de paginación devuelta por Nest
            if (
                !datos ||
                !Array.isArray(datos.registros) ||

                datos.registros.length >
                this.tamanoPagina ||

                !Number.isSafeInteger(datos.total) ||
                datos.total < 0 ||

                !Number.isSafeInteger(datos.pagina) ||
                datos.pagina !== paginaSolicitada ||

                !Number.isSafeInteger(datos.totalPaginas) ||
                datos.totalPaginas < 1 ||

                datos.tamanoPagina !== this.tamanoPagina
            ) {

                throw new Error(
                    'El servidor ha devuelto una respuesta no válida.'
                );
            }


            // Consultar la última página disponible si han desaparecido registros
            if (datos.pagina > datos.totalPaginas) {

                paginaCorreccion = datos.totalPaginas;

                this.limpiarRegistros();

                return;
            }


            const registrosAutorizados =
                this.prepararRegistros(
                    datos.registros,
                    tablaActual
                );


            // Actualizar la pantalla únicamente cuando la consulta es válida
            this.registros.set(registrosAutorizados);

            this.total.set(datos.total);
            this.pagina.set(datos.pagina);
            this.totalPaginas.set(datos.totalPaginas);

            this.ultimaActualizacion.set(new Date());


        } catch (error) {

            if (
                !this.componenteDestruido &&
                this.consultaActiva === controlador
            ) {

                // Retirar los datos cuando no se puede comprobar su disponibilidad
                this.limpiarRegistros();


                this.error.set(

                    error instanceof Error

                        ? error.message

                        : 'No se han podido consultar los registros.'
                );
            }


        } finally {

            window.clearTimeout(temporizadorConsulta);


            // No modificar los indicadores de una consulta posterior
            if (this.consultaActiva === controlador) {

                this.consultaActiva = null;

                this.cargando.set(false);


                if (
                    !this.componenteDestruido &&
                    paginaCorreccion !== null
                ) {

                    void this.cargarRegistros(
                        paginaCorreccion
                    );
                }
            }
        }
    }


    // -------------------------------------------------------------
    // 9. Limpiar los datos al cambiar de pantalla
    // -------------------------------------------------------------
    ngOnDestroy(): void {

        this.componenteDestruido = true;


        this.suscripcionRuta?.unsubscribe();

        this.suscripcionRuta = null;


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


        this.consultaActiva?.abort();

        this.consultaActiva = null;


        this.limpiarRegistros();

        this.tabla.set(null);
    }
}