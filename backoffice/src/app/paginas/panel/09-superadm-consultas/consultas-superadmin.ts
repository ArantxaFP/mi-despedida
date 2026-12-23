import { Component, inject, OnInit, OnDestroy, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { auditTime, combineLatest, type Subscription } from 'rxjs';
import { Autenticacion } from '../../../servicios/autenticacion';
import { configuracionBackend } from '../../../configuracion/backend';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { TABLAS_SUPERADMIN, type TablaSuperadmin, type ColumnaSuperadmin } from '../../../configuracion/tablas-superadmin';

// Estructura común de las respuestas paginadas de Nest
interface RespuestaConsultaSuperadmin {
    registros: unknown[];
    total: number;
    pagina: number;
    tamanoPagina: number;
    totalPaginas: number;
}


// Datos autorizados para gestionar un destinatario sin recuperar su mensaje personal
interface DestinatarioGestionSuperadmin {
    id: string;
    administradorId: string;
    nombre: string;
    correo: string;
    version: number;
    tieneMensaje: boolean;
    editable: boolean;
}


// Identificar la operación administrativa seleccionada
interface GestionDestinatarioSuperadmin {
    operacion: 'ver' | 'editar' | 'eliminar';
    destinatario: DestinatarioGestionSuperadmin;
    valores: Record<string, string>;
}


// Conservar exclusivamente los valores autorizados para su presentación
interface RegistroConsultaSuperadmin {
    id: string;
    valores: Record<string, string>;
    destinatario?: DestinatarioGestionSuperadmin;
}


@Component({
    selector: 'app-consultas-superadmin',
    standalone: true,
    imports: [DatePipe, ReactiveFormsModule],
    templateUrl: './consultas-superadmin.html',
    styleUrl: './consultas-superadmin.scss'
})


export class ConsultasSuperadmin implements OnInit, OnDestroy {

    private readonly autenticacion = inject(Autenticacion);
    private readonly ruta = inject(ActivatedRoute);
    private readonly router = inject(Router);
    private readonly fb = inject(FormBuilder);


    // Configuración de las pantallas disponibles
    readonly tablas = TABLAS_SUPERADMIN;

    readonly tabla =
        signal<TablaSuperadmin | null>(null);


    // Datos operativos autorizados de la tabla seleccionada
    readonly registros =
        signal<RegistroConsultaSuperadmin[]>([]);



    // Consultar la ficha completa de un registro sin permitir modificaciones
    readonly registroSeleccionado =
        signal<RegistroConsultaSuperadmin | null>(null);

    // Estado de las consultas
    readonly cargando = signal(false);
    readonly error = signal('');

    readonly ultimaActualizacion =
        signal<Date | null>(null);


    // Datos de la búsqueda y paginación
    readonly filtro = signal('');
    readonly filtroAplicado = signal('');

    readonly filtroLanzadorId = signal<string | null>(null);

    readonly pagina = signal(1);
    readonly total = signal(0);
    readonly totalPaginas = signal(1);

    readonly tamanoPagina = 50;

    // Gestionar exclusivamente destinatarios existentes
    readonly gestionDestinatario =
        signal<GestionDestinatarioSuperadmin | null>(null);

    readonly guardandoDestinatario = signal(false);

    readonly mensajeGestionDestinatario = signal('');

    readonly errorGestionDestinatario = signal('');

    private peticionGestionDestinatario: AbortController | null = null;


    // Formulario limitado al nombre y al correo electrónico
    readonly formularioDestinatario = this.fb.nonNullable.group({

        nombre: ['', [
            Validators.required,
            Validators.maxLength(100),
            Validators.pattern(/.*\S.*/)
        ]],

        correo: ['', [
            Validators.required,
            Validators.email,
            Validators.maxLength(254),
            Validators.pattern(/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/)
        ]],

        confirmaCambioCorreo: [false]
    });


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
            combineLatest([
                this.ruta.paramMap,
                this.ruta.queryParamMap
            ]).pipe(
                auditTime(0)
            ).subscribe(([parametros, consulta]) => {

                const identificadorTabla =
                    parametros.get('tabla');

                this.filtroLanzadorId.set(
                    identificadorTabla === 'asignaciones_lanzadores'
                        ? consulta.get('lanzador')
                        : null
                );

                this.limpiarGestionDestinatario();

                this.registroSeleccionado.set(null);

                this.mensajeGestionDestinatario.set('');

                this.errorGestionDestinatario.set('');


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

    // Consultar las asignaciones de un contacto lanzador concreto
    verAsignacionesLanzador(
        registro: RegistroConsultaSuperadmin
    ): void {

        if (
            this.componenteDestruido ||
            this.cargando() ||
            this.tabla()?.id !== 'lanzadores'
        ) {

            return;
        }

        void this.router.navigate(
            ['/superadmin/consultas', 'asignaciones_lanzadores'],
            {
                queryParams: {
                    lanzador: registro.id
                }
            }
        );
    }


    // Volver a consultar todas las asignaciones
    quitarFiltroLanzador(): void {

        if (this.cargando() || this.componenteDestruido) {

            return;
        }

        void this.router.navigate([
            '/superadmin/consultas',
            'asignaciones_lanzadores'
        ]);
    }

    // Mostrar solo las columnas importantes designadas para el listado principal
    columnasListado(
        tabla: TablaSuperadmin
    ): readonly ColumnaSuperadmin[] {

        const columnas = tabla.columnas.filter(
            columna =>
                !tabla.camposOcultosListado?.includes(
                    columna.campo
                )
        );

        // Mostrar una única fecha relevante según el estado del registro
        if ([
            'asignaciones_lanzadores',
            'invitaciones_lanzadores',
            'verificaciones_invitaciones_lanzadores'
        ].includes(tabla.id)) {

            return [
                ...columnas,
                {
                    campo: 'fecha_relevante',
                    titulo: 'Fecha relevante',
                    tipo: 'fecha'
                }
            ];
        }

        return columnas;
    }


    // Identificar las columnas que representan estados
    esColumnaEstado(
        columna: ColumnaSuperadmin
    ): boolean {

        return [
            'estado',
            'estado_envio',
            'estado_anterior',
            'estado_nuevo',
            'estado_final',
            'estadoCuenta',
            'estadoActivacion',
            'estado_previo_detenido'
        ].includes(columna.campo);
    }


    // Mostrar el nombre del estado con un formato más legible
    textoEstado(
        estado: string
    ): string {

        switch (estado) {

            case 'pendiente_verificacion':
                return 'Pendiente de verificación';

            case 'pendiente_validacion':
                return 'Pendiente de validación';

            case 'aceptado_brevo':
            case 'aceptado_por_brevo':
                return 'Aceptado por Brevo';

            case 'periodo_seguridad':
                return 'Periodo de seguridad';
        }

        const texto = estado.replace(/_/g, ' ');

        return texto.charAt(0).toUpperCase() + texto.slice(1);
    }


    // Aplicar una presentación visual diferente según el estado
    claseEstado(
        estado: string
    ): string {

        const clase = 'consultas-superadmin__estado';

        if ([
            'aceptada',
            'activa',
            'entregado',
            'entregada',
            'completada',
            'verificada',
            'utilizada'
        ].includes(estado)) {

            return `${clase} ${clase}--aceptada`;
        }

        if ([
            'pendiente',
            'pendiente_verificacion',
            'pendiente_validacion',
            'pendiente_confirmacion',
            'periodo_seguridad',
            'en_procesamiento',
            'en_proceso',
            'aceptado_brevo',
            'reintento_programado',
            'finalizada',
            'incierto',
            'preparado',
            'aceptado_por_brevo',
        ].includes(estado)) {

            return `${clase} ${clase}--pendiente`;
        }

        if ([
            'caducada',
            'rechazada',
            'revocada',
            'renunciada',
            'inhabilitada',
            'suspendida',
            'baja',
            'cancelada',
            'cancelado',
            'con_incidencias',
            'finalizada_con_incidencias',
            'fallido',
            'fallido_definitivo',
            'invalidada',
            'credencial_caducada',
        ].includes(estado)) {

            return `${clase} ${clase}--cerrada`;
        }

        return clase;
    }




    // Determinar la fecha relevante según el estado actual de la asignación
    fechaRelevanteAsignacion(
        registro: RegistroConsultaSuperadmin
    ): { etiqueta: string; fecha: string } {

        const valores = registro.valores;

        switch (valores['estado']) {

            case 'pendiente':
                return {
                    etiqueta: 'Caduca el',
                    fecha: valores['fecha_caducidad'] ?? '—'
                };

            case 'caducada':
                return {
                    etiqueta: 'Caducó el',
                    fecha: valores['fecha_caducidad'] ?? '—'
                };

            case 'aceptada':
                return {
                    etiqueta: 'Aceptada el',
                    fecha: valores['fecha_aceptacion'] ?? '—'
                };

            case 'rechazada':
                return {
                    etiqueta: 'Rechazada el',
                    fecha: valores['fecha_cambio_estado'] ?? '—'
                };

            case 'revocada':
                return {
                    etiqueta: 'Revocada el',
                    fecha: valores['fecha_revocacion'] &&
                        valores['fecha_revocacion'] !== '—'
                        ? valores['fecha_revocacion']
                        : valores['fecha_cambio_estado'] ?? '—'
                };

            case 'renunciada':
                return {
                    etiqueta: 'Renuncia registrada el',
                    fecha: valores['fecha_cambio_estado'] ?? '—'
                };

            case 'inhabilitada':
                return {
                    etiqueta: 'Inhabilitada el',
                    fecha: valores['fecha_cambio_estado'] ?? '—'
                };

            default:
                return {
                    etiqueta: 'Última modificación',
                    fecha: valores['updated_at'] ?? '—'
                };
        }
    }

    // Determinar la fecha relevante según la tabla consultada y el estado del registro
    fechaRelevanteRegistro(
        registro: RegistroConsultaSuperadmin
    ): { etiqueta: string; fecha: string } {

        if (this.tabla()?.id === 'asignaciones_lanzadores') {

            return this.fechaRelevanteAsignacion(registro);
        }

        const valores = registro.valores;

        switch (valores['estado']) {

            case 'pendiente':
                return {
                    etiqueta: 'Caduca el',
                    fecha: valores['fecha_caducidad'] ?? '—'
                };

            case 'caducada':
                return {
                    etiqueta: 'Caducó el',
                    fecha: valores['fecha_caducidad'] ?? '—'
                };

            case 'verificada':
                return {
                    etiqueta: 'Verificada el',
                    fecha: valores['fecha_verificacion'] ?? '—'
                };

            case 'utilizada':
                return {
                    etiqueta: 'Utilizada el',
                    fecha: valores['fecha_utilizacion'] ?? '—'
                };

            case 'invalidada':
                return {
                    etiqueta: 'Invalidada el',
                    fecha: valores['fecha_invalidacion'] ?? '—'
                };

            case 'credencial_caducada':
                return {
                    etiqueta: 'Credencial caducó el',
                    fecha: valores['fecha_caducidad_credencial'] ?? '—'
                };

            default:
                return {
                    etiqueta: 'Creada el',
                    fecha: valores['fecha_creacion'] ?? '—'
                };
        }
    }

    // Identificar las tablas que permiten consultar una ficha completa
    tieneFichaConsulta(
        tabla: string | undefined
    ): boolean {

        return [
            'asignaciones_lanzadores',
            'invitaciones_lanzadores',
            'verificaciones_invitaciones_lanzadores',
            'historial_asignaciones'
        ].includes(tabla ?? '');
    }

    // Abrir la ficha de consulta de un registro
    abrirFichaConsulta(
        registro: RegistroConsultaSuperadmin
    ): void {

        if (
            this.componenteDestruido ||
            !this.tieneFichaConsulta(this.tabla()?.id) ||
            this.cargando() ||
            this.registroSeleccionado() !== null
        ) {

            return;
        }

        this.registroSeleccionado.set({
            id: registro.id,
            valores: {
                ...registro.valores
            }
        });
    }


    // Volver al listado y recuperar los registros actualizados
    cerrarFichaConsulta(): void {

        this.registroSeleccionado.set(null);

        void this.cargarRegistros(
            this.pagina()
        );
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

            const resultado: RegistroConsultaSuperadmin = {
                id,
                valores
            };


            // Incorporar los datos de gestión únicamente para los contactos destinatarios
            if (tabla.id === 'contactos_destinatarios') {

                const datos =
                    registro as Record<string, unknown>;

                const administradorId = datos['administrador_id'];
                const nombre = datos['nombre'];
                const correo = datos['correo'];
                const version = datos['version'];
                const tieneMensaje = datos['tieneMensaje'];
                const estadoCuenta = datos['estadoCuenta'];
                const estadoActivacion = datos['estadoActivacion'];
                const solicitudId = datos['solicitudId'];

                if (
                    typeof administradorId !== 'string' ||
                    !administradorId ||
                    typeof nombre !== 'string' ||
                    typeof correo !== 'string' ||
                    typeof version !== 'number' ||
                    !Number.isSafeInteger(version) ||
                    version < 1 ||
                    version > 2147483647 ||
                    typeof tieneMensaje !== 'boolean' ||
                    typeof estadoCuenta !== 'string' ||
                    (
                        estadoActivacion !== null &&
                        typeof estadoActivacion !== 'string'
                    ) ||
                    (
                        solicitudId !== null &&
                        typeof solicitudId !== 'string'
                    )
                ) {

                    throw new Error(
                        'El servidor ha devuelto datos de gestión de destinatarios no válidos.'
                    );
                }

                resultado.destinatario = {
                    id,
                    administradorId,
                    nombre,
                    correo,
                    version,
                    tieneMensaje,

                    // No habilitar modificaciones sobre cuentas inactivas o con activaciones en curso
                    editable:
                        estadoCuenta === 'activa' &&
                        estadoActivacion === null &&
                        solicitudId === null
                };
            }

            return resultado;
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
            this.gestionDestinatario() !== null ||
            this.registroSeleccionado() !== null ||
            this.guardandoDestinatario() ||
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

            const lanzadorId = this.filtroLanzadorId();

            if (
                tablaActual.id === 'asignaciones_lanzadores' &&
                lanzadorId
            ) {

                parametros.set('lanzadorId', lanzadorId);
            }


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
    // Gestión de contactos destinatarios desde superadministración
    // -------------------------------------------------------------
    // Abrir la consulta individual o una operación de gestión conservando los datos consultados
    abrirGestionDestinatario(
        registro: RegistroConsultaSuperadmin,
        operacion: 'ver' | 'editar' | 'eliminar'
    ): void {

        const destinatario = registro.destinatario;

        if (
            this.componenteDestruido ||
            this.tabla()?.id !== 'contactos_destinatarios' ||
            this.cargando() ||
            this.guardandoDestinatario() ||
            this.gestionDestinatario() !== null ||
            !destinatario ||
            (
                operacion !== 'ver' &&
                !destinatario.editable
            )
        ) {

            return;
        }

        this.mensajeGestionDestinatario.set('');
        this.errorGestionDestinatario.set('');

        this.formularioDestinatario.reset({
            nombre: destinatario.nombre,
            correo: destinatario.correo,
            confirmaCambioCorreo: false
        });

        this.gestionDestinatario.set({
            operacion,
            destinatario: {
                ...destinatario
            },
            valores: {
                ...registro.valores
            }
        });
    }


    // Comprobar si el cambio de correo afectaría al destino de un mensaje personal existente
    requiereConfirmarCambioCorreo(): boolean {

        const gestion = this.gestionDestinatario();

        if (!gestion || !gestion.destinatario.tieneMensaje) {
            return false;
        }

        const correo =
            this.formularioDestinatario.controls.correo.value
                .trim()
                .toLowerCase();

        return correo !== gestion.destinatario.correo;
    }


    // Retirar los datos de gestión e invalidar las peticiones anteriores
    private limpiarGestionDestinatario(): void {

        this.peticionGestionDestinatario?.abort();

        this.peticionGestionDestinatario = null;

        this.guardandoDestinatario.set(false);

        this.gestionDestinatario.set(null);

        this.formularioDestinatario.reset();
    }


    // Volver al listado y recuperar la información actualizada
    private finalizarGestionDestinatario(): void {

        const paginaActual = this.pagina();

        this.limpiarGestionDestinatario();

        if (
            !this.componenteDestruido &&
            this.tabla()?.id === 'contactos_destinatarios'
        ) {

            this.limpiarRegistros();

            void this.cargarRegistros(paginaActual);
        }
    }


    // Cancelar una edición o eliminación que todavía no se ha enviado al servidor
    cancelarGestionDestinatario(): void {

        if (this.guardandoDestinatario()) {
            return;
        }

        this.errorGestionDestinatario.set('');

        this.finalizarGestionDestinatario();
    }


    // Guardar exclusivamente los datos identificativos autorizados
    async guardarDestinatario(): Promise<void> {

        const gestion = this.gestionDestinatario();

        if (
            gestion?.operacion !== 'editar' ||
            this.guardandoDestinatario()
        ) {
            return;
        }

        if (this.formularioDestinatario.invalid) {

            this.formularioDestinatario.markAllAsTouched();

            return;
        }

        const datos =
            this.formularioDestinatario.getRawValue();

        if (
            this.requiereConfirmarCambioCorreo() &&
            datos.confirmaCambioCorreo !== true
        ) {

            this.errorGestionDestinatario.set(
                'Debes confirmar expresamente el cambio de correo electrónico.'
            );

            return;
        }

        await this.ejecutarGestionDestinatario(
            'PATCH',
            {
                nombre: datos.nombre.trim(),
                correo: datos.correo.trim().toLowerCase(),
                confirmaCambioCorreo: datos.confirmaCambioCorreo
            }
        );
    }


    // Eliminar exclusivamente el destinatario seleccionado mediante confirmación expresa
    async eliminarDestinatario(): Promise<void> {

        if (
            this.gestionDestinatario()?.operacion !== 'eliminar' ||
            this.guardandoDestinatario()
        ) {

            return;
        }

        await this.ejecutarGestionDestinatario(
            'DELETE',
            {
                confirmaEliminacion: true
            }
        );
    }


    // Enviar la operación a Nest para comprobar nuevamente la autorización y la versión
    private async ejecutarGestionDestinatario(
        metodo: 'PATCH' | 'DELETE',
        datos: Record<string, string | boolean>
    ): Promise<void> {

        const gestion = this.gestionDestinatario();

        if (
            this.componenteDestruido ||
            this.tabla()?.id !== 'contactos_destinatarios' ||
            !gestion ||
            this.guardandoDestinatario()
        ) {

            return;
        }

        const destinatario = gestion.destinatario;

        const controlador = new AbortController();

        this.peticionGestionDestinatario = controlador;

        this.guardandoDestinatario.set(true);

        this.errorGestionDestinatario.set('');
        this.mensajeGestionDestinatario.set('');


        // Evitar que una petición bloqueada impida volver al listado
        const temporizador = window.setTimeout(() => {

            if (
                !this.componenteDestruido &&
                this.peticionGestionDestinatario === controlador
            ) {

                this.errorGestionDestinatario.set(
                    'No se ha podido confirmar el resultado de la operación. Revisa los datos actualizados antes de volver a intentarlo.'
                );

                this.finalizarGestionDestinatario();
            }

        }, this.tiempoMaximoConsultaMs);


        try {

            const token =
                await this.autenticacion.obtenerTokenAcceso();

            if (
                this.componenteDestruido ||
                this.peticionGestionDestinatario !== controlador ||
                controlador.signal.aborted
            ) {

                return;
            }

            if (!token) {

                throw new Error(
                    'Tu sesión ha caducado. Vuelve a iniciar sesión.'
                );
            }

            const url =
                `${configuracionBackend.url}/cuentas/superadmin/cuentas/` +
                `${encodeURIComponent(destinatario.administradorId)}/destinatarios/` +
                `${encodeURIComponent(destinatario.id)}`;

            const respuesta = await fetch(url, {

                method: metodo,

                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },

                body: JSON.stringify({
                    ...datos,
                    versionEsperada: destinatario.version
                }),

                cache: 'no-store',

                signal: controlador.signal
            });

            if (!respuesta.ok) {

                if (
                    respuesta.status === 401 ||
                    respuesta.status === 403
                ) {

                    throw new Error(
                        'No tienes autorización para realizar esta operación.'
                    );
                }

                // Recuperar los mensajes funcionales de validación y conflicto
                if (
                    respuesta.status === 400 ||
                    respuesta.status === 404 ||
                    respuesta.status === 409
                ) {

                    const detalle =
                        await respuesta.json().catch(() => null);

                    if (typeof detalle?.message === 'string') {

                        throw new Error(detalle.message);
                    }
                }

                throw new Error(
                    'No se ha podido completar la operación sobre el destinatario.'
                );
            }

            const resultado: {
                guardado?: boolean;
                eliminado?: boolean;
            } = await respuesta.json();

            if (
                this.componenteDestruido ||
                this.peticionGestionDestinatario !== controlador
            ) {

                return;
            }

            if (metodo === 'PATCH') {

                if (typeof resultado?.guardado !== 'boolean') {

                    throw new Error(
                        'No se ha podido confirmar el resultado de la edición.'
                    );
                }

                this.mensajeGestionDestinatario.set(
                    resultado.guardado
                        ? 'Los datos del destinatario se han actualizado correctamente.'
                        : 'No había cambios que guardar.'
                );

            } else {

                if (resultado?.eliminado !== true) {

                    throw new Error(
                        'No se ha podido confirmar la eliminación.'
                    );
                }

                this.mensajeGestionDestinatario.set(
                    'El destinatario se ha eliminado correctamente.'
                );
            }

            this.finalizarGestionDestinatario();

        } catch (error) {

            if (
                !this.componenteDestruido &&
                this.peticionGestionDestinatario === controlador
            ) {

                this.errorGestionDestinatario.set(

                    error instanceof Error

                        ? error.message

                        : 'No se ha podido completar la operación.'
                );

                // Retirar los formularios anteriores y recuperar la versión actual del destinatario
                this.finalizarGestionDestinatario();
            }

        } finally {

            window.clearTimeout(temporizador);
        }
    }


    // -------------------------------------------------------------
    // 9. Limpiar los datos al cambiar de pantalla
    // -------------------------------------------------------------
    ngOnDestroy(): void {

        this.componenteDestruido = true;

        this.limpiarGestionDestinatario();

        this.registroSeleccionado.set(null);

        this.mensajeGestionDestinatario.set('');

        this.errorGestionDestinatario.set('');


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