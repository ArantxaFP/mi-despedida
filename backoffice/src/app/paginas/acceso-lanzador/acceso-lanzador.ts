import { Component, inject, OnInit, signal, OnDestroy } from '@angular/core';
import { Location } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { configuracionBackend } from '../../configuracion/backend';
import { enlaces } from '../../configuracion/enlaces';
import { EspacioLanzador } from '../espacio-lanzador/espacio-lanzador';

// Estados de la pantalla pública de acceso como lanzador
type PantallaAcceso =
  | 'correo'
  | 'respuesta'
  | 'seleccion'
  | 'sesion';

// Administradores para los que el lanzador está autorizado
interface AdministradorAutorizado {
  asignacionId: string;
  administradorId: string;
  administradorNombre: string;
}

// Respuesta después de verificar el código de 8 dígitos
interface RespuestaVerificacion {
  tokenSeleccion: string;
  administradores: AdministradorAutorizado[];
}

// Respuesta al iniciar una sesión temporal de lanzador
interface RespuestaInicioSesion {
  tokenSesion: string;
  caducaEn: string;
  administradorId: string;
  administradorNombre: string;
}

// Datos de una sesión temporal
interface RespuestaSesion {
  administradorId: string;
  administradorNombre: string;
  caducaEn: string;
}

// Estados de activación que devuelve Nest al contacto lanzador
export type EstadoActivacionLanzador =
  | 'sin_activacion'
  | 'pendiente_validacion'
  | 'periodo_seguridad'
  | 'en_procesamiento'
  | 'con_incidencias';

// Información operativa autorizada de la activación en curso
export interface SolicitudActivacionLanzador {
  id: string;
  solicitadaEn: string;
  validadaEn: string | null;
  procesarDesde: string | null;
}

// Información de la última solicitud histórica
export interface UltimaSolicitudActivacionLanzador {
  id: string;
  estado: string;
  solicitadaEn: string;
  finalizadaEn: string | null;
}

// Información que puede revisar el segundo lanzador antes de confirmar la activación
export interface RevisionConfirmacionActivacion {
  solicitudId: string;
  mensajeGeneral: string;
  informacionCeremonia: string | null;
}

// Datos introducidos por el primer lanzador
// Se define que el mensaje general lo introduzca el primer lanzador y no se pueda modificar porque es la forma de hacer que ese mensaje esté validado por los dos lanzadores ejecutantes
export interface DatosSolicitudActivacion {
  mensajeGeneral: string;
  informacionCeremonia?: string;
  confirmaSolicitud: boolean;
  solicitudDetenidaId?: string;
}

// Resultado de una operación de solicitud o confirmación
interface ResultadoOperacionActivacion {
  solicitudId: string;
  estado: string;
  mensaje: string;
}

// Resultado de la renuncia voluntaria a una autorización como lanzador
interface ResultadoRenuncia {
  estado: 'renunciada';
  activacionCancelada: boolean;
  mensaje: string;
}

// Respuesta de Nest al consultar el estado de activación.
// No contiene destinatarios ni mensajes privados.
export interface RespuestaEstadoActivacion {
  administradorId: string;
  administradorNombre: string;
  activacionEnCurso: boolean;
  estado: EstadoActivacionLanzador;
  enviosDetenidos: boolean;
  solicitud: SolicitudActivacionLanzador | null;
  ultimaSolicitud: UltimaSolicitudActivacionLanzador | null;
  esSolicitante: boolean;
  numeroLanzadoresHabilitados: number;
  disponeLanzadoresNecesarios: boolean;
  revisionConfirmacion: RevisionConfirmacionActivacion | null;
  accionOrientativa: 'solicitar' | 'confirmar' | 'ninguna';
}

// Error de una petición http al backend
class ErrorPeticionLanzador extends Error {
  constructor(
    mensaje: string,
    readonly estadoHttp: number
  ) {
    super(mensaje);
  }
}

@Component({
  selector: 'app-acceso-lanzador',
  imports: [ReactiveFormsModule, RouterLink, EspacioLanzador],
  templateUrl: './acceso-lanzador.html',
  styleUrl: './acceso-lanzador.scss'
})
export class AccesoLanzador implements OnInit, OnDestroy {

  private readonly ruta = inject(ActivatedRoute);
  private readonly ubicacion = inject(Location);

  private readonly rutaApi =
    `${configuracionBackend.url}/contactos-lanzadores`;

  private readonly claveSesion =
    'mi-despedida:sesion-lanzador';

  readonly urlWebComercial = enlaces.webComercial;


  // Estado actual de la pantalla
  readonly pantalla = signal<PantallaAcceso>('correo');

  // Estado de las peticiones
  readonly cargando = signal(false);
  readonly errorAcceso = signal('');
  readonly mensajeAcceso = signal('');

  // Identificar si se está tramitando la renuncia a una autorización como lanzador
  readonly renunciando = signal(false);

  // Identificar si se está cerrando la sesión del lanzador
  readonly cerrandoSesion = signal(false);

  // Autorizaciones disponibles tras verificar el correo
  readonly administradores = signal<AdministradorAutorizado[]>([]);


  // Credenciales y sesión temporal
  readonly tokenSeleccion = signal<string | null>(null);
  readonly tokenSesion = signal<string | null>(null);
  readonly sesion = signal<RespuestaSesion | null>(null);


  // Información del estado de activación del administrador
  readonly estadoActivacion =
    signal<RespuestaEstadoActivacion | null>(null);

  readonly cargandoEstadoActivacion = signal(false);
  readonly errorEstadoActivacion = signal('');
  readonly ultimaActualizacionEstado = signal<Date | null>(null);

  // Estados de las operaciones de solicitud y confirmación de activaciones
  readonly procesandoActivacion = signal(false);
  readonly mensajeActivacion = signal('');
  readonly errorActivacion = signal('');

  // Actualización automática del estado de activación cada 30 segundos
  private readonly intervaloEstadoActivacionMs = 30_000;

  private temporizadorEstadoActivacion:
    ReturnType<typeof setInterval> | null = null;

  // Evitar aplicar respuestas de consultas anteriores después de cerrar una sesión o abandonar 
  private versionConsultaEstado = 0;

  // Impedir iniciar nuevas consultas cuando el componente ya se ha eliminado
  private componenteDestruido = false;

  // Actualizar el estado de activación cuando el lanzador vuelve a la pestaña
  private readonly alCambiarVisibilidad = (): void => {

    if (document.visibilityState === 'visible') {

      void this.consultarEstadoActivacion();
    }
  };

  formularioCorreo;
  formularioCodigo;

  constructor(private constructorFormulario: FormBuilder) {
    this.formularioCorreo = this.constructorFormulario.nonNullable.group({
      correo: [
        '',
        [
          Validators.required,
          Validators.email,
          Validators.pattern(/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/)
        ]
      ]
    });

    this.formularioCodigo = this.constructorFormulario.nonNullable.group({
      codigo: [
        '',
        [
          Validators.required,
          Validators.pattern(/^\d{8}$/)
        ]
      ]
    });
  }

  // Solicitar un acceso sin mostrar si existen autorizaciones por privacidad de datos
  async solicitarAcceso(): Promise<void> {

    if (this.cargando()) return;

    if (this.formularioCorreo.invalid) {
      this.formularioCorreo.markAllAsTouched();
      return;
    }

    this.cargando.set(true);
    this.errorAcceso.set('');
    this.mensajeAcceso.set('');

    try {
      const correo = this.formularioCorreo.controls.correo.value
        .trim()
        .toLowerCase();

      await this.peticion(
        'acceso/solicitar',
        'POST',
        { correo }
      );

      // La respuesta es idéntica para cualquier correo.
      // Mostrar directamente el formulario de verificación del código.
      this.formularioCodigo.reset();
      this.pantalla.set('respuesta');




    } catch (error) {
      this.mostrarError(error);

    } finally {
      this.cargando.set(false);
    }
  }



  // Realizar peticiones al backend Nest
  private async peticion<T = unknown>(
    ruta: string,
    metodo: 'GET' | 'POST',
    cuerpo?: Record<string, unknown>,
    sesionToken?: string
  ): Promise<T> {

    const cabeceras: Record<string, string> = {
      Accept: 'application/json'
    };

    if (cuerpo !== undefined) {
      cabeceras['Content-Type'] = 'application/json';
    }

    if (sesionToken) {
      cabeceras['x-lanzador-session'] = sesionToken;
    }

    let respuesta: Response;

    try {
      respuesta = await fetch(`${this.rutaApi}/${ruta}`, {
        method: metodo,
        headers: cabeceras,
        body: cuerpo !== undefined
          ? JSON.stringify(cuerpo)
          : undefined,
        cache: 'no-store',
        referrerPolicy: 'no-referrer'
      });

    } catch {
      throw new Error('No se ha podido conectar con el servidor.');
    }

    if (!respuesta.ok) {

      if (respuesta.status === 429) {
        throw new Error(
          'Has excedido el límite de intentos. Vuelve a intentarlo más tarde.'
        );
      }

      if (respuesta.status === 409) {

        throw new ErrorPeticionLanzador(
          'El estado de la activación o las autorizaciones han cambiado. Consulta la información actualizada antes de continuar.',
          respuesta.status
        );
      }

      if (respuesta.status === 401 || respuesta.status === 403) {
        throw new ErrorPeticionLanzador(
          'El acceso no es válido, ha caducado o ya no estás autorizado.',
          respuesta.status
        );
      }

      throw new Error(
        'No se ha podido completar la operación. Inténtalo de nuevo.'
      );
    }

    return (await respuesta.json()) as T;
  }

  // Mostrar los errores del proceso de acceso
  private mostrarError(error: unknown): void {

    this.errorAcceso.set(
      error instanceof Error
        ? error.message
        : 'Ha habido un error. Inténtalo de nuevo.'
    );
  }


  // Verificar el correo mediante el código de ocho dígitos.
  // Se utiliza independientemente del número de autorizaciones vigentes.
  async verificarCodigo(): Promise<void> {

    if (this.cargando()) return;

    if (this.formularioCodigo.invalid) {
      this.formularioCodigo.markAllAsTouched();
      return;
    }

    this.cargando.set(true);
    this.errorAcceso.set('');

    try {
      const datos = await this.peticion<RespuestaVerificacion>(
        'acceso/verificar-codigo',
        'POST',
        {
          correo: this.formularioCorreo.controls.correo.value
            .trim()
            .toLowerCase(),
          codigo: this.formularioCodigo.controls.codigo.value.trim()
        }
      );

      if (
        !datos ||
        typeof datos.tokenSeleccion !== 'string' ||
        !/^[a-f0-9]{64}$/.test(datos.tokenSeleccion) ||
        !Array.isArray(datos.administradores) ||
        datos.administradores.length === 0
      ) {
        throw new Error(
          'El servidor no ha devuelto una selección válida.'
        );
      }


      this.tokenSeleccion.set(datos.tokenSeleccion);
      this.administradores.set(datos.administradores);

      this.formularioCodigo.reset();

      // Si solo existe un administrador autorizado, iniciar la sesión directamente sin mostrar la selección
      if (datos.administradores.length === 1) {

        await this.iniciarSesionAdministrador(
          datos.administradores[0]
        );

      } else {

        // Si hay varios administradores autorizados, el lanzador deberá seleccionar para cuál quiere actuar
        this.pantalla.set('seleccion');

      }







    } catch (error) {
      this.mostrarError(error);

    } finally {
      this.cargando.set(false);
    }
  }


  // Seleccionar el administrador para el que actuará el lanzador.
  // Se utiliza cuando existen varias autorizaciones vigentes.
  async seleccionarAdministrador(
    administrador: AdministradorAutorizado
  ): Promise<void> {

    if (this.cargando()) return;

    this.cargando.set(true);
    this.errorAcceso.set('');

    try {

      await this.iniciarSesionAdministrador(administrador);

    } catch (error) {

      this.mostrarError(error);

    } finally {

      this.cargando.set(false);

    }
  }


  // Iniciar una sesión temporal con el administrador autorizado.
  // Si solo existe una autorización, se ejecuta automáticamente.
  // Si hay varias, se ejecuta después de la selección del lanzador.
  // No se solicitan ni se envían enlaces adicionales por correo.
  private async iniciarSesionAdministrador(
    administrador: AdministradorAutorizado
  ): Promise<void> {

    const token = this.tokenSeleccion();

    if (!token) {
      throw new Error(
        'La verificación ya no está disponible. Solicita un nuevo código.'
      );
    }

    const datos = await this.peticion<RespuestaInicioSesion>(
      'acceso/seleccionar-administrador',
      'POST',
      {
        tokenSeleccion: token,
        asignacionId: administrador.asignacionId
      }
    );

    // Comprobar que el servidor ha devuelto una sesión válida y vinculada al administrador seleccionado
    if (
      !datos ||
      typeof datos.tokenSesion !== 'string' ||
      !/^[a-f0-9]{64}$/.test(datos.tokenSesion) ||
      datos.administradorId !== administrador.administradorId ||
      typeof datos.administradorNombre !== 'string' ||
      typeof datos.caducaEn !== 'string' ||
      !Number.isFinite(Date.parse(datos.caducaEn)) ||
      Date.parse(datos.caducaEn) <= Date.now()
    ) {
      throw new Error(
        'El servidor no ha devuelto una sesión válida.'
      );
    }

    // La credencial temporal de selección ya se ha utilizado
    this.tokenSeleccion.set(null);
    this.administradores.set([]);

    // Guardar el token de la nueva sesión
    this.tokenSesion.set(datos.tokenSesion);

    // Datos autorizados que se mostrarán en el espacio del lanzador
    this.sesion.set({
      administradorId: datos.administradorId,
      administradorNombre: datos.administradorNombre,
      caducaEn: datos.caducaEn
    });

    // Mantener la sesión en la pestaña actual
    this.guardarTokenSesion(datos.tokenSesion);

    // Acceder directamente al espacio del contacto lanzador
    this.pantalla.set('sesion');

    // Consultar el estado de activación y iniciar actualización automática
    this.iniciarActualizacionEstadoActivacion();
  }



  // Recuperar una sesión temporal al entrar en la pantalla.
  // OJO: los antiguos enlaces de acceso ya no están habilitados.
  ngOnInit(): void {

    const token = this.ruta.snapshot.queryParamMap.get('token');

    if (token !== null) {

      // Retirar el token antiguo de la barra de direcciones.
      this.ubicacion.replaceState('/acceso-lanzador');

      this.errorAcceso.set(
        'El acceso mediante enlace ya no está disponible. ' +
        'Solicita un código de verificación.'
      );

      return;
    }

    document.addEventListener(
      'visibilitychange',
      this.alCambiarVisibilidad
    );

    void this.recuperarSesion();
  }


  // Recuperar una sesión temporal al recargar la página
  private async recuperarSesion(): Promise<void> {

    const token = this.leerTokenSesion();

    if (!token) return;

    if (!/^[a-f0-9]{64}$/.test(token)) {
      this.eliminarTokenSesion();
      return;
    }

    this.cargando.set(true);

    try {
      const datos = await this.peticion<RespuestaSesion>(
        'acceso/sesion',
        'GET',
        undefined,
        token
      );

      this.tokenSesion.set(token);
      this.sesion.set(datos);
      this.pantalla.set('sesion');

      // Recuperar el estado de activación al recargar la página
      this.iniciarActualizacionEstadoActivacion();

    } catch {

      this.tokenSesion.set(null);
      this.sesion.set(null);
      this.eliminarTokenSesion();

      this.errorAcceso.set(
        'La sesión anterior no está disponible. Solicita un nuevo acceso.'
      );

    } finally {
      this.cargando.set(false);
    }
  }

  // Iniciar la consulta del estado de activación.
  // La primera consulta se realiza inmediatamente.
  private iniciarActualizacionEstadoActivacion(): void {

    if (this.componenteDestruido) return;

    this.detenerActualizacionEstadoActivacion();

    void this.consultarEstadoActivacion();

    this.temporizadorEstadoActivacion = setInterval(
      this.alCambiarVisibilidad,
      this.intervaloEstadoActivacionMs
    );

  }


  // Consultar el estado real de activación del administrador.
  // Nest identifica al administrador mediante la sesión del lanzador.
  async consultarEstadoActivacion(): Promise<void> {

    const token = this.tokenSesion();
    const sesionActual = this.sesion();

    if (
      this.pantalla() !== 'sesion' ||
      !token ||
      !sesionActual ||
      this.cargandoEstadoActivacion() ||
      this.procesandoActivacion() ||
      this.renunciando() ||
      this.cerrandoSesion() ||
      this.componenteDestruido
    ) {
      return;
    }

    const version = this.versionConsultaEstado;

    this.cargandoEstadoActivacion.set(true);
    this.errorEstadoActivacion.set('');

    try {

      const datos = await this.peticion<RespuestaEstadoActivacion>(
        'acceso/estado-activacion',
        'GET',
        undefined,
        token
      );

      // Ignorar respuestas de una sesión anterior o cerrada
      if (
        version !== this.versionConsultaEstado ||
        this.tokenSesion() !== token ||
        this.pantalla() !== 'sesion'
      ) {
        return;
      }

      // Comprobar que la respuesta corresponde al administrador autorizado
      if (
        !datos ||
        datos.administradorId !== sesionActual.administradorId ||
        typeof datos.enviosDetenidos !== 'boolean' ||
        ![
          'sin_activacion',
          'pendiente_validacion',
          'periodo_seguridad',
          'en_procesamiento',
          'con_incidencias'
        ].includes(datos.estado)
      ) {
        throw new Error(
          'El servidor no ha devuelto un estado de activación válido.'
        );
      }

      this.estadoActivacion.set(datos);
      this.ultimaActualizacionEstado.set(new Date());

    } catch (error) {

      // No aplicar errores procedentes de una consulta anterior
      if (
        version !== this.versionConsultaEstado ||
        this.tokenSesion() !== token ||
        this.pantalla() !== 'sesion'
      ) {
        return;
      }

      // Si la sesión ya no está autorizada, eliminar el acceso local
      if (
        error instanceof ErrorPeticionLanzador &&
        (
          error.estadoHttp === 401 ||
          error.estadoHttp === 403
        )
      ) {

        this.detenerActualizacionEstadoActivacion();

        this.tokenSesion.set(null);
        this.sesion.set(null);
        this.eliminarTokenSesion();

        this.formularioCorreo.reset();
        this.formularioCodigo.reset();

        this.pantalla.set('correo');

        this.errorAcceso.set(
          'Tu sesión ha caducado o ya no está autorizada. ' +
          'Solicita un nuevo acceso.'
        );

        return;
      }

      // Si falla la conexión, no interpretar el error como ausencia de activación
      this.errorEstadoActivacion.set(
        error instanceof Error
          ? error.message
          : 'No se ha podido consultar el estado de activación.'
      );

    } finally {

      if (version === this.versionConsultaEstado) {
        this.cargandoEstadoActivacion.set(false);
      }

    }
  }


  // -------------------------------------------------------------
  // Solicitud y confirmación de la activación de una despedida
  // -------------------------------------------------------------

  // Solicitar expresamente la activación como primer contacto lanzador
  async solicitarActivacion(datos: DatosSolicitudActivacion): Promise<void> {

    const estado = this.estadoActivacion();
    const mensajeGeneral = datos.mensajeGeneral.trim();
    const informacionCeremonia = datos.informacionCeremonia?.trim() || '';

    if (!estado || estado.accionOrientativa !== 'solicitar' || estado.disponeLanzadoresNecesarios !== true) {
      return;
    }

    // Diferenciar una activación ordinaria de una nueva activación tras una detención
    const activacionOrdinaria = estado.estado === 'sin_activacion' &&
      !estado.activacionEnCurso &&
      !estado.enviosDetenidos && estado.solicitud === null;

    const nuevaActivacionTrasDetencion = estado.activacionEnCurso &&
      estado.enviosDetenidos && ['en_procesamiento', 'con_incidencias'].includes(estado.estado) && !!estado.solicitud?.id;

    if ((!activacionOrdinaria && !nuevaActivacionTrasDetencion) ||
      datos.confirmaSolicitud !== true || !mensajeGeneral || mensajeGeneral.length > 5000 ||
      informacionCeremonia.length > 5000) {
      return;
    }

    // Impedir que una confirmación anterior se aplique a una solicitud detenida diferente
    if (
      (nuevaActivacionTrasDetencion && datos.solicitudDetenidaId !== estado.solicitud?.id) ||
      (activacionOrdinaria && datos.solicitudDetenidaId !== undefined)
    ) {
      this.errorActivacion.set('La situación de la activación ha cambiado. Actualiza el estado y vuelve a confirmar la solicitud.');
      return;
    }

    await this.ejecutarOperacionActivacion(
      'acceso/activacion/solicitar',
      {
        mensajeGeneral,
        ...(informacionCeremonia ? { informacionCeremonia } : {}),
        ...(nuevaActivacionTrasDetencion ? { solicitudDetenidaId: datos.solicitudDetenidaId } : {}),
        confirmaSolicitud: true
      },
      'pendiente_validacion'
    );
  }


  // Confirmar expresamente la solicitud registrada por otro contacto lanzador
  async confirmarActivacion(
    solicitudId: string
  ): Promise<void> {

    const estado = this.estadoActivacion();

    if (
      estado?.accionOrientativa !== 'confirmar' ||
      estado.estado !== 'pendiente_validacion' ||
      estado.activacionEnCurso !== true ||
      estado.esSolicitante ||
      estado.solicitud?.id !== solicitudId ||
      estado.revisionConfirmacion?.solicitudId !== solicitudId
    ) {

      return;
    }

    await this.ejecutarOperacionActivacion(
      'acceso/activacion/confirmar',
      {
        solicitudId,
        confirmaValidacion: true
      },
      'periodo_seguridad',
      solicitudId
    );
  }


  // Ejecutar una operación de activación utilizando la sesión temporal del lanzador.
  // No se envían identificadores de administradores ni de lanzadores para determinar la autorización.
  // Nest identifica al lanzador y al administrador mediante el token de sesión.
  private async ejecutarOperacionActivacion(

    ruta: string,

    cuerpo: Record<string, unknown>,

    estadoEsperado:
      'pendiente_validacion' |
      'periodo_seguridad',

    solicitudEsperada?: string

  ): Promise<void> {

    const token = this.tokenSesion();

    if (
      !token ||
      !this.sesion() ||
      this.pantalla() !== 'sesion' ||
      this.componenteDestruido ||
      this.procesandoActivacion() ||
      this.renunciando() ||
      this.cargandoEstadoActivacion() ||
      this.cerrandoSesion() ||
      this.cargando() ||
      this.errorEstadoActivacion()
    ) {

      return;
    }

    this.procesandoActivacion.set(true);
    this.mensajeActivacion.set('');
    this.errorActivacion.set('');

    try {

      const resultado =
        await this.peticion<ResultadoOperacionActivacion>(
          ruta,
          'POST',
          cuerpo,
          token
        );

      // No aplicar respuestas de sesiones anteriores
      if (
        this.componenteDestruido ||
        this.tokenSesion() !== token ||
        this.pantalla() !== 'sesion'
      ) {

        return;
      }

      if (
        !resultado ||
        typeof resultado.solicitudId !== 'string' ||
        resultado.estado !== estadoEsperado ||
        (
          solicitudEsperada !== undefined &&
          resultado.solicitudId !== solicitudEsperada
        )
      ) {

        throw new Error(
          'No se ha podido confirmar el resultado de la operación.'
        );
      }

      this.mensajeActivacion.set(

        estadoEsperado === 'pendiente_validacion'

          ? 'La solicitud se ha registrado correctamente y está pendiente de una segunda validación.'

          : 'La activación se ha confirmado correctamente y ha comenzado el periodo de seguridad.'
      );

    } catch (error) {

      if (
        this.componenteDestruido ||
        this.tokenSesion() !== token
      ) {

        return;
      }

      this.errorActivacion.set(
        error instanceof Error
          ? error.message
          : 'No se ha podido confirmar el resultado de la operación.'
      );

    } finally {

      this.procesandoActivacion.set(false);
    }

    // Consultar siempre el estado real después de la operación.
    // Una petición puede haberse completado aunque el navegador no haya recibido su respuesta.
    if (
      !this.componenteDestruido &&
      this.tokenSesion() === token &&
      this.pantalla() === 'sesion'
    ) {

      await this.consultarEstadoActivacion();
    }
  }

  // Detener las consultas automáticas y limpiar el estado local
  private detenerActualizacionEstadoActivacion(): void {

    // Invalidar las respuestas que todavía estén pendientes
    this.versionConsultaEstado++;

    if (this.temporizadorEstadoActivacion !== null) {

      clearInterval(this.temporizadorEstadoActivacion);

      this.temporizadorEstadoActivacion = null;
    }

    this.estadoActivacion.set(null);
    this.cargandoEstadoActivacion.set(false);
    this.errorEstadoActivacion.set('');
    this.ultimaActualizacionEstado.set(null);

    this.mensajeActivacion.set('');
    this.errorActivacion.set('');

  }



  // Renunciar voluntariamente a la autorización correspondiente a la sesión actual
  async renunciarAutorizacion(
    confirmaRenuncia: boolean
  ): Promise<void> {

    const token = this.tokenSesion();

    if (
      confirmaRenuncia !== true ||
      !token ||
      !this.sesion() ||
      this.pantalla() !== 'sesion' ||
      this.componenteDestruido ||
      this.cargando() ||
      this.cargandoEstadoActivacion() ||
      this.procesandoActivacion() ||
      this.cerrandoSesion() ||
      this.renunciando()
    ) {
      return;
    }

    this.renunciando.set(true);
    this.errorAcceso.set('');
    this.mensajeAcceso.set('');

    try {

      const resultado =
        await this.peticion<ResultadoRenuncia>(
          'acceso/renunciar',
          'POST',
          {
            confirmaRenuncia: true
          },
          token
        );

      // Ignorar respuestas de sesiones anteriores
      if (
        this.componenteDestruido ||
        this.tokenSesion() !== token ||
        this.pantalla() !== 'sesion'
      ) {
        return;
      }

      // Comprobar que Nest ha confirmado expresamente la renuncia
      if (
        !resultado ||
        resultado.estado !== 'renunciada' ||
        resultado.activacionCancelada !== false
      ) {
        throw new Error(
          'El servidor no ha confirmado el resultado de la renuncia.'
        );
      }

      // Nest ya ha revocado la sesión al registrar la renuncia
      this.detenerActualizacionEstadoActivacion();

      this.tokenSesion.set(null);
      this.sesion.set(null);
      this.eliminarTokenSesion();

      this.tokenSeleccion.set(null);
      this.administradores.set([]);

      this.formularioCorreo.reset();
      this.formularioCodigo.reset();

      this.pantalla.set('correo');

      this.mensajeAcceso.set(
        'Has renunciado correctamente a esta autorización. ' +
        'Si tienes otras autorizaciones como contacto lanzador, ' +
        'podrás seguir accediendo a ellas.'
      );

      return;

    } catch (error) {

      if (
        this.componenteDestruido ||
        this.tokenSesion() !== token
      ) {
        return;
      }

      this.errorAcceso.set(
        'No se ha podido confirmar el resultado de la renuncia. ' +
        (error instanceof Error ? error.message : '')
      );

    } finally {

      this.renunciando.set(false);
    }

    // Comprobar la sesión si no se ha podido confirmar el resultado de la operación
    if (
      !this.componenteDestruido &&
      this.tokenSesion() === token &&
      this.pantalla() === 'sesion'
    ) {

      await this.consultarEstadoActivacion();

      if (
        !this.componenteDestruido &&
        this.tokenSesion() === null
      ) {
        this.errorAcceso.set(
          'No se ha podido confirmar el resultado de la renuncia. ' +
          'Tu sesión ya no está disponible. Solicita un nuevo acceso ' +
          'para consultar las autorizaciones que sigan vigentes.'
        );
      }
    }
  }
  // Cerrar la sesión de lanzador
  async cerrarSesion(): Promise<void> {

      if (
        this.cargando() ||
        this.procesandoActivacion() ||
        this.renunciando()
      ) return;

    const token = this.tokenSesion();
    if (!token) return;

    this.cargando.set(true);
    this.cerrandoSesion.set(true);
    this.errorAcceso.set('');
    // Detener las consultas mientras se cierra la sesión
    this.detenerActualizacionEstadoActivacion();

    try {
      await this.peticion(
        'acceso/cerrar-sesion',
        'POST',
        undefined,
        token
      );

      this.tokenSesion.set(null);
      this.sesion.set(null);
      this.eliminarTokenSesion();

      this.formularioCorreo.reset();
      this.pantalla.set('correo');

    } catch (error) {
      this.mostrarError(error);

      this.cerrandoSesion.set(false);

      // Si no se ha podido cerrar la sesión, recuperar la consulta del estado
      if (this.tokenSesion() && this.pantalla() === 'sesion') {
        this.iniciarActualizacionEstadoActivacion();
      }

    } finally {
      this.cerrandoSesion.set(false);
      this.cargando.set(false);
    }
  }

  // Volver al formulario inicial
  volverAlCorreo(): void {

    if (
      this.cargando() ||
      this.procesandoActivacion() ||
      this.renunciando()
    ) return;

    this.errorAcceso.set('');
    this.administradores.set([]);
    this.tokenSeleccion.set(null);

    this.formularioCorreo.reset();
    this.formularioCodigo.reset();

    this.pantalla.set('correo');
  }




  // Mantener la sesión en la pestaña actual.
  // Es provisional hasta completar la gestión de sesiones del frontend.
  private guardarTokenSesion(token: string): void {

    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(this.claveSesion, token);
      }
    } catch {
      // Si el navegador lo bloquea, la sesión sigue en memoria
    }
  }

  private leerTokenSesion(): string | null {

    try {
      return typeof sessionStorage === 'undefined'
        ? null
        : sessionStorage.getItem(this.claveSesion);
    } catch {
      return null;
    }
  }

  private eliminarTokenSesion(): void {

    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(this.claveSesion);
      }
    } catch {
      // El cierre se ha solicitado al backend
    }
  }

  // Detener las consultas automáticas al abandonar la pantalla de acceso
  ngOnDestroy(): void {

    this.componenteDestruido = true;

    document.removeEventListener(
      'visibilitychange',
      this.alCambiarVisibilidad
    );

    this.detenerActualizacionEstadoActivacion();

  }

}
