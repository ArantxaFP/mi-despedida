import { Component, computed, inject, OnInit, signal, OnDestroy } from '@angular/core';
import { Autenticacion, type BloqueoEdicionCuenta } from '../../../servicios/autenticacion';
import { configuracionBackend } from '../../../configuracion/backend';
import { RouterLink } from '@angular/router';

type EstadoActivacionCuenta =
  | 'pendiente_validacion'
  | 'periodo_seguridad'
  | 'en_procesamiento'
  | 'con_incidencias';

interface CuentaSuperadmin {
  id: string;
  nombre: string | null;
  apellidos: string | null;
  correo: string | null;
  rol: string;
  estado: string;

  accesoRestringido: boolean;
  estadoActivacion: EstadoActivacionCuenta | null;
  solicitudId: string | null;
}

interface ResultadoCancelacionActivacion {
  solicitudId: string;
  estado: string;
  canceladaEn: string;
  mensaje: string;
}

interface BorradorCuenta {
  nombre: string;
  apellidos: string;
  // correo: string;
}

interface PrevisualizacionEdicion {
  cuentaId: string;

  camposModificados: {
    nombre: boolean;
    apellidos: boolean;
    /*correo: boolean;*/
  };

  /*requiereVerificacionCorreo: boolean;*/
  guardado: boolean;
}

@Component({
  selector: 'app-cuentas-superadmin',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './cuentas-superadmin.html',
  styleUrl: './cuentas-superadmin.scss'
})

export class CuentasSuperadmin implements OnInit, OnDestroy {

  private readonly autenticacion = inject(Autenticacion);

  readonly cuentas = signal<CuentaSuperadmin[]>([]);

  readonly cargando = signal(false);
  readonly mensajeError = signal('');

  readonly filtro = signal('');

  readonly cuentaEnEdicionId = signal<string | null>(null);

  readonly solicitandoBloqueo = signal(false);
  readonly guardandoEdicion = signal(false);
  readonly mensajeGuardado = signal('');

  readonly cuentaParaSuspenderId = signal<string | null>(null);
  readonly motivoSuspension = signal('');
  readonly suspendiendo = signal(false);
  readonly errorSuspension = signal('');
  readonly reactivandoCuentaId = signal<string | null>(null);

  readonly cuentaParaBajaId = signal<string | null>(null);
  readonly dandoDeBaja = signal(false);
  readonly errorBaja = signal('');

  // Datos necesarios para cancelar expresamente una solicitud de activación
  readonly cuentaParaCancelarActivacionId =
    signal<string | null>(null);

  readonly solicitudParaCancelarId =
    signal<string | null>(null);

  readonly motivoCancelacionActivacion = signal('');
  readonly confirmaCancelacionActivacion = signal(false);
  readonly cancelandoActivacion = signal(false);
  readonly errorCancelacionActivacion = signal('');

  // Error de consulta del listado independiente de los errores de las operaciones
  readonly errorListado = signal('');


  // Evitar que coincidan dos cambios de estado desde este panel
  readonly cambiandoEstadoCuenta = computed(() =>
    this.suspendiendo() ||
    this.reactivandoCuentaId() !== null ||
    this.dandoDeBaja() ||
    this.cancelandoActivacion()
  );

  private readonly usarBloqueoSuperadministrador = true;
  private bloqueoEdicion: BloqueoEdicionCuenta | null = null;
  private temporizadorRenovacion: number | undefined;
  private componenteDestruido = false;

  // Actualización periódica del estado de las cuentas mientras el panel permanece visible
  private readonly intervaloActualizacionCuentasMs = 30_000;

  private temporizadorActualizacionCuentas:
    ReturnType<typeof setInterval> | null = null;

  private readonly alCambiarVisibilidad = (): void => {

    if (document.visibilityState === 'visible') {

      void this.actualizarCuentas();
    }
  };

  readonly borradorCuenta = signal<BorradorCuenta | null>(null);

  readonly previsualizacion = signal<PrevisualizacionEdicion | null>(null);
  readonly previsualizando = signal(false);
  readonly errorPrevisualizacion = signal('');

  readonly hayCambios = computed(() => {
    const id = this.cuentaEnEdicionId();

    const borrador = this.borradorCuenta();
    const original = this.cuentas().find(cuenta => cuenta.id === id);

    if (!original || !borrador) {
      return false;
    }

    return (
      borrador.nombre.trim() !== original.nombre ||
      borrador.apellidos.trim() !== (original.apellidos ?? '')
      /* || borrador.correo.trim().toLowerCase() !== original.correo */
    );
  });

  readonly cuentasFiltradas = computed(() => {

    const texto = this.filtro().trim().toLowerCase();

    if (!texto) {
      return this.cuentas();
    }

    return this.cuentas().filter(cuenta =>

      cuenta.id === this.cuentaEnEdicionId() ||

      cuenta.id === this.cuentaParaSuspenderId() ||

      cuenta.id === this.cuentaParaBajaId() ||

      cuenta.id === this.cuentaParaCancelarActivacionId() ||

      [
        cuenta.id,
        cuenta.nombre ?? '',
        cuenta.apellidos ?? '',
        cuenta.correo ?? '',
        cuenta.rol,
        cuenta.estado,
        cuenta.estadoActivacion ?? '',
        cuenta.solicitudId ?? '',
        this.obtenerTituloEstadoActivacion(cuenta),
        cuenta.accesoRestringido ? 'acceso restringido' : ''

      ].some(valor => valor.toLowerCase().includes(texto))
    );
  });

  // Mostrar el estado de activación de forma comprensible
  obtenerTituloEstadoActivacion(
    cuenta: CuentaSuperadmin
  ): string {

    if (
      cuenta.estado === 'finalizada' ||
      cuenta.estado === 'finalizada_con_incidencias'
    ) {
      return 'Activación finalizada';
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


  // Comprobar si el estado de la cuenta permite editar sus datos personales
  puedeEditarCuenta(cuenta: CuentaSuperadmin): boolean {

    return (
      cuenta.rol === 'administrador' &&
      cuenta.accesoRestringido === false &&
      cuenta.estadoActivacion === null &&
      (
        cuenta.estado === 'activa' ||
        cuenta.estado === 'pendiente_verificacion'
      )
    );
  }


  // Permitir la suspensión antes del inicio del procesamiento de las comunicaciones
  puedeSuspenderCuenta(cuenta: CuentaSuperadmin): boolean {

    return (
      cuenta.rol === 'administrador' &&
      cuenta.estado === 'activa' &&
      (
        cuenta.estadoActivacion === null ||
        cuenta.estadoActivacion === 'pendiente_validacion' ||
        cuenta.estadoActivacion === 'periodo_seguridad'
      )
    );
  }


  // La autorización definitiva para cancelar se comprobará nuevamente en Nest
  puedeCancelarActivacion(cuenta: CuentaSuperadmin): boolean {

    return (
      cuenta.rol === 'administrador' &&
      cuenta.accesoRestringido === true &&
      !!cuenta.solicitudId &&
      (
        cuenta.estado === 'activa' ||
        cuenta.estado === 'suspendida'
      ) &&
      (
        cuenta.estadoActivacion === 'pendiente_validacion' ||
        cuenta.estadoActivacion === 'periodo_seguridad'
      )
    );
  }


  // Suspensión de cuenta
  prepararSuspension(cuenta: CuentaSuperadmin): void {

    if (
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      !this.puedeSuspenderCuenta(cuenta)
    ) {
      return;
    }

    this.cancelarBaja();
    this.cerrarFormularioCancelacionActivacion();
    this.motivoSuspension.set('');
    this.errorSuspension.set('');
    this.cuentaParaSuspenderId.set(cuenta.id);
  }

  cancelarSuspension(): void {
    if (!this.suspendiendo()) {
      this.cuentaParaSuspenderId.set(null);
    }
  }

  async confirmarSuspension(cuenta: CuentaSuperadmin): Promise<void> {
    if (
      this.cuentaParaSuspenderId() !== cuenta.id ||
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      !this.puedeSuspenderCuenta(cuenta)
    ) {
      return;
    }

    const motivo = this.motivoSuspension().trim();

    if (!motivo) {
      this.errorSuspension.set('Indica el motivo de la suspensión.');
      return;
    }

    this.suspendiendo.set(true);
    this.errorSuspension.set('');
    this.mensajeGuardado.set('');

    try {
      const token = await this.autenticacion.obtenerTokenAcceso();

      if (!token) {
        this.errorSuspension.set('Tu sesión ha caducado. Vuelve a iniciar sesión.');
        return;
      }

      const respuesta = await fetch(
        `${configuracionBackend.url}/cuentas/superadmin/cuentas/${encodeURIComponent(cuenta.id)}/suspender`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ motivo })
        }
      );

      if (!respuesta.ok) {
        this.errorSuspension.set(
          respuesta.status === 409
            ? 'La cuenta ya no está activa. Actualiza el listado.'
            : 'No se ha podido suspender esta cuenta.'
        );
        return;
      }

      const resultado: { estado: string } = await respuesta.json();

      if (resultado.estado !== 'suspendida') {
        this.errorSuspension.set('El servidor no ha confirmado la suspensión.');
        return;
      }

      this.cuentas.update(cuentas => cuentas.map(actual =>
        actual.id === cuenta.id
          ? { ...actual, estado: resultado.estado }
          : actual
      ));

      if (this.cuentaEnEdicionId() === cuenta.id) {
        // Nest ya ha eliminado el bloqueo al suspender la cuenta
        this.bloqueoEdicion = null;
        this.cancelarEdicion();
        this.mensajeError.set('');
      }

      this.cuentaParaSuspenderId.set(null);
      this.mensajeGuardado.set(`Se ha suspendido la cuenta ${cuenta.id}.`);
    } catch {
      this.errorSuspension.set(
        'No se ha podido confirmar la suspensión. Vuelve a intentarlo.'
      );
    } finally {

      this.suspendiendo.set(false);

      if (!this.componenteDestruido) {

        await this.actualizarCuentas();
      }
    }
  }


  // Reactivar desde el listado y actualizar la fila cuando Nest lo confirme.
  // Recuperar una cuenta de baja usa una ruta distinta y comparte la actualización del listado.
  async reactivarCuenta(
    cuenta: CuentaSuperadmin,
    accion: 'reactivar' | 'recuperar' = 'reactivar'
  ): Promise<void> {
    const esRecuperacion = accion === 'recuperar';
    const estadoEsperado = esRecuperacion ? 'baja' : 'suspendida';
    const operacion = esRecuperacion ? 'recuperación' : 'reactivación';

    if (
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      (esRecuperacion && this.guardandoEdicion()) ||
      cuenta.rol !== 'administrador' ||
      cuenta.estado !== estadoEsperado
    ) {
      return;
    }

    this.reactivandoCuentaId.set(cuenta.id);
    this.mensajeError.set('');
    this.mensajeGuardado.set('');

    try {
      const token = await this.autenticacion.obtenerTokenAcceso();

      if (!token) {
        this.mensajeError.set('Tu sesión ha caducado. Vuelve a iniciar sesión.');
        return;
      }

      const respuesta = await fetch(
        `${configuracionBackend.url}/cuentas/superadmin/cuentas/${encodeURIComponent(cuenta.id)}/${accion}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`
          }
        }
      );

      if (!respuesta.ok) {
        this.mensajeError.set(
          respuesta.status === 409
            ? 'El estado de la cuenta ha cambiado. Actualiza el listado.'
            : `No se ha podido ${accion} esta cuenta.`
        );
        return;
      }

      const resultado: { estado: string } = await respuesta.json();

      if (resultado.estado !== 'activa') {
        this.mensajeError.set(`El servidor no ha confirmado la ${operacion}.`);
        return;
      }

      // Actualizar el estado sin reemplazar los demás datos de la fila
      this.cuentas.update(cuentas => cuentas.map(actual =>
        actual.id === cuenta.id
          ? { ...actual, estado: resultado.estado }
          : actual
      ));

      const resultadoAccion = esRecuperacion ? 'recuperado' : 'reactivado';
      this.mensajeGuardado.set(`Se ha ${resultadoAccion} la cuenta ${cuenta.id}.`);
    } catch {
      this.mensajeError.set(
        `No se ha podido confirmar la ${operacion}. Vuelve a intentarlo.`
      );
    } finally {

      this.reactivandoCuentaId.set(null);

      if (!this.componenteDestruido) {

        await this.actualizarCuentas();
      }
    }
  }


  // El servidor vuelve a comprobar el rol y el estado antes de aplicar la baja
  puedeDarDeBaja(cuenta: CuentaSuperadmin): boolean {

    return (
      cuenta.rol === 'administrador' &&
      cuenta.accesoRestringido === false &&
      cuenta.estadoActivacion === null &&
      (
        cuenta.estado === 'activa' ||
        cuenta.estado === 'suspendida'
      )
    );
  }

  prepararBaja(cuenta: CuentaSuperadmin): void {
    if (
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      !this.puedeDarDeBaja(cuenta)
    ) {
      return;
    }

    // Dejar abierta una sola confirmación de cambio de estado
    this.cancelarSuspension();
    this.cerrarFormularioCancelacionActivacion();
    this.errorBaja.set('');
    this.cuentaParaBajaId.set(cuenta.id);
  }

  cancelarBaja(): void {
    if (!this.dandoDeBaja()) {
      this.cuentaParaBajaId.set(null);
    }
  }

  async confirmarBaja(cuenta: CuentaSuperadmin): Promise<void> {
    if (
      this.cuentaParaBajaId() !== cuenta.id ||
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      !this.puedeDarDeBaja(cuenta)
    ) {
      return;
    }

    this.dandoDeBaja.set(true);
    this.errorBaja.set('');
    this.mensajeGuardado.set('');

    try {
      const token = await this.autenticacion.obtenerTokenAcceso();

      if (!token) {
        this.errorBaja.set('Tu sesión ha caducado. Vuelve a iniciar sesión.');
        return;
      }

      const respuesta = await fetch(
        `${configuracionBackend.url}/cuentas/superadmin/cuentas/${encodeURIComponent(cuenta.id)}/baja`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`
          }
        }
      );

      if (!respuesta.ok) {
        // Mostrar el motivo del conflicto, incluída una activación en curso
        const error: { message?: unknown } | null =
          await respuesta.json().catch(() => null);

        this.errorBaja.set(
          respuesta.status === 409 && typeof error?.message === 'string'
            ? error.message
            : 'No se ha podido dar de baja esta cuenta.'
        );
        return;
      }

      const resultado: { estado: string } = await respuesta.json();

      if (resultado.estado !== 'baja') {
        this.errorBaja.set('El servidor no ha confirmado la baja.');
        return;
      }

      // Conservar el nombre y el correo en el listado y retirar los apellidos que eran opcionales
      this.cuentas.update(cuentas => cuentas.map(actual =>
        actual.id === cuenta.id
          ? { ...actual, estado: resultado.estado, apellidos: null }
          : actual
      ));

      if (this.cuentaEnEdicionId() === cuenta.id) {
        // Nest ya ha invalidado el bloqueo de la edición al confirmar la baja
        this.bloqueoEdicion = null;
        this.cancelarEdicion();
        this.mensajeError.set('');
      }

      this.cuentaParaBajaId.set(null);
      this.mensajeGuardado.set(`Se ha dado de baja la cuenta ${cuenta.id}.`);
    } catch {
      this.errorBaja.set(
        'No se ha podido confirmar la baja. Vuelve a intentarlo.'
      );
    } finally {

      this.dandoDeBaja.set(false);

      if (!this.componenteDestruido) {

        await this.actualizarCuentas();
      }
    }
  }


  // Preparar la cancelación de una solicitud concreta sin acceder a sus datos privados
  prepararCancelacionActivacion(
    cuenta: CuentaSuperadmin
  ): void {

    if (
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      this.solicitandoBloqueo() ||
      this.guardandoEdicion() ||
      this.cuentaEnEdicionId() !== null ||
      !this.puedeCancelarActivacion(cuenta) ||
      !cuenta.solicitudId
    ) {
      return;
    }

    this.cancelarSuspension();
    this.cancelarBaja();

    this.motivoCancelacionActivacion.set('');
    this.confirmaCancelacionActivacion.set(false);
    this.errorCancelacionActivacion.set('');

    this.cuentaParaCancelarActivacionId.set(cuenta.id);
    this.solicitudParaCancelarId.set(cuenta.solicitudId);
  }


  // Cerrar el formulario sin ejecutar ninguna operación
  cerrarFormularioCancelacionActivacion(): void {

    if (this.cancelandoActivacion()) {
      return;
    }

    this.cuentaParaCancelarActivacionId.set(null);
    this.solicitudParaCancelarId.set(null);
    this.motivoCancelacionActivacion.set('');
    this.confirmaCancelacionActivacion.set(false);
  }


  // Validar la cancelación antes de trasladarla a Nest
  cancelacionActivacionValida(
    cuenta: CuentaSuperadmin
  ): boolean {

    const motivo =
      this.motivoCancelacionActivacion().trim();

    return (
      !this.cargando() &&
      !this.cambiandoEstadoCuenta() &&
      !this.solicitandoBloqueo() &&
      !this.guardandoEdicion() &&
      this.cuentaEnEdicionId() === null &&
      this.cuentaParaCancelarActivacionId() === cuenta.id &&
      this.solicitudParaCancelarId() === cuenta.solicitudId &&
      this.puedeCancelarActivacion(cuenta) &&
      motivo.length > 0 &&
      motivo.length <= 1000 &&
      this.confirmaCancelacionActivacion()
    );
  }


  // Solicitar la cancelación expresa y justificada de una activación
  async confirmarCancelacionActivacion(
    cuenta: CuentaSuperadmin
  ): Promise<void> {

    const solicitudId = this.solicitudParaCancelarId();

    if (
      !solicitudId ||
      !this.cancelacionActivacionValida(cuenta)
    ) {
      return;
    }

    const motivo =
      this.motivoCancelacionActivacion().trim();

    this.cancelandoActivacion.set(true);
    this.errorCancelacionActivacion.set('');
    this.mensajeGuardado.set('');
    this.mensajeError.set('');

    // Exigir una nueva confirmación expresa si es necesario repetir la operación
    this.confirmaCancelacionActivacion.set(false);

    try {

      const token =
        await this.autenticacion.obtenerTokenAcceso();

      if (!token) {

        throw new Error(
          'Tu sesión ha caducado. Vuelve a iniciar sesión.'
        );
      }

      const respuesta = await fetch(

        `${configuracionBackend.url}/cuentas/superadmin/cuentas/${encodeURIComponent(cuenta.id)}/activacion/cancelar`,

        {
          method: 'POST',

          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },

          body: JSON.stringify({
            solicitudId,
            motivo,
            confirmaCancelacion: true
          }),

          cache: 'no-store'
        }
      );

      if (!respuesta.ok) {

        if (respuesta.status === 409) {

          throw new Error(
            'La activación ha cambiado de estado y puede que ya no permita la cancelación.'
          );
        }

        if (
          respuesta.status === 401 ||
          respuesta.status === 403
        ) {

          throw new Error(
            'Tu sesión ya no dispone de autorización para cancelar esta activación.'
          );
        }

        throw new Error(
          'No se ha podido confirmar la cancelación de la activación.'
        );
      }

      const resultado: ResultadoCancelacionActivacion =
        await respuesta.json();

      if (
        resultado.estado !== 'cancelada' ||
        resultado.solicitudId !== solicitudId
      ) {

        throw new Error(
          'El servidor no ha confirmado la cancelación de esta solicitud.'
        );
      }

      if (!this.componenteDestruido) {

        this.mensajeGuardado.set(
          `Se ha cancelado la activación de la cuenta ${cuenta.id}.`
        );
      }

    } catch (error) {

      if (!this.componenteDestruido) {

        this.errorCancelacionActivacion.set(
          error instanceof Error
            ? error.message
            : 'No se ha podido confirmar la cancelación.'
        );
      }

    } finally {

      this.cancelandoActivacion.set(false);

      if (!this.componenteDestruido) {

        this.cerrarFormularioCancelacionActivacion();

        // Consultar el estado real sin recuperar localmente los datos privados de la cuenta
        await this.actualizarCuentas();
      }
    }
  }

  // Iniciar la edición de una única fila
  async iniciarEdicion(cuenta: CuentaSuperadmin): Promise<void> {
    if (
      this.cargando() ||
      this.solicitandoBloqueo() ||
      this.guardandoEdicion() ||
      !this.puedeEditarCuenta(cuenta) ||
      this.cambiandoEstadoCuenta() ||
      this.cuentaParaCancelarActivacionId() !== null ||
      (this.suspendiendo() && this.cuentaParaSuspenderId() === cuenta.id) ||
      (this.dandoDeBaja() && this.cuentaParaBajaId() === cuenta.id) ||
      this.cuentaEnEdicionId() !== null
    ) {
      return;
    }

    if (!this.usarBloqueoSuperadministrador) {
      this.abrirEdicion(cuenta);
      return;
    }

    this.mensajeError.set('');
    this.solicitandoBloqueo.set(true);

    try {
      const { datos: bloqueo, error, conflicto } =
        await this.autenticacion.adquirirBloqueoSuperadministrador(cuenta.id);

      // La cuenta puede haber cambiado de estado mientras se solicitaba el bloqueo.
      if (
        this.componenteDestruido ||
        !this.cuentas().some(actual =>
          actual.id === cuenta.id &&
          this.puedeEditarCuenta(actual)
        )
      ) {
        if (bloqueo) {
          void this.autenticacion.liberarBloqueoSuperadministrador(
            cuenta.id,
            bloqueo.token
          );
        }
        return;
      }

      if (error || !bloqueo) {
        this.mensajeError.set(
          conflicto
            ? 'Esta cuenta ya está siendo editada. Inténtalo más tarde.'
            : error?.message ?? 'No se ha podido iniciar la edición.'
        );
        return;
      }

      const cuentaActualizada = {
        ...cuenta,
        ...bloqueo.datosActuales
      };

      this.bloqueoEdicion = bloqueo;
      this.cuentas.update(cuentas =>
        cuentas.map(actual =>
          actual.id === cuenta.id ? cuentaActualizada : actual
        )
      );
      this.abrirEdicion(cuentaActualizada);
      this.programarRenovacionBloqueo();
    } finally {
      this.solicitandoBloqueo.set(false);
    }
  }

  private abrirEdicion(cuenta: CuentaSuperadmin): void {
    this.cuentaEnEdicionId.set(cuenta.id);
    this.borradorCuenta.set({
      nombre: cuenta.nombre ?? '',
      apellidos: cuenta.apellidos ?? ''
      /* correo: cuenta.correo */
    });
    this.previsualizacion.set(null);
    this.errorPrevisualizacion.set('');
  }

  // Actualizar únicamente el borrador local
  actualizarCampo(
    campo: keyof BorradorCuenta,
    valor: string
  ): void {

    this.borradorCuenta.update(actual =>
      actual
        ? { ...actual, [campo]: valor }
        : null
    );

    this.previsualizacion.set(null);
    this.errorPrevisualizacion.set('');
  }

  /* Dejo comentado para que el superadmin no pueda cambiar los mails en el MVP 
  correoModificado(): boolean {
    const borrador = this.borradorCuenta();
    const cuenta = this.cuentas().find(
      actual => actual.id === this.cuentaEnEdicionId()
    );

    return !!borrador && !!cuenta &&
      borrador.correo.trim().toLowerCase() !== cuenta.correo;
  }
  */

  puedeGuardarEdicion(): boolean {
    const cuenta = this.cuentas().find(
      actual => actual.id === this.cuentaEnEdicionId()
    );
    return !!cuenta &&
      this.puedeEditarCuenta(cuenta) &&
      !this.cargando() &&
      !this.cambiandoEstadoCuenta() &&
      !!this.bloqueoEdicion &&
      !this.guardandoEdicion() &&
      !this.previsualizando() &&
      !!this.borradorCuenta()?.nombre.trim() &&
      !(this.suspendiendo() && this.cuentaParaSuspenderId() === this.cuentaEnEdicionId()) &&
      !(this.dandoDeBaja() && this.cuentaParaBajaId() === this.cuentaEnEdicionId()) &&
      this.hayCambios();
    /* && !this.correoModificado();*/
  }

  async guardarEdicion(): Promise<void> {
    // Conservar la cuenta, el bloqueo y el borrador de esta edición antes de enviar la petición
    const cuentaId = this.cuentaEnEdicionId();
    const bloqueo = this.bloqueoEdicion;
    const borrador = this.borradorCuenta();

    if (!cuentaId || !bloqueo || !borrador || !this.puedeGuardarEdicion()) {
      return;
    }

    const nombre = borrador.nombre.trim();
    const apellidos = borrador.apellidos.trim();

    this.guardandoEdicion.set(true);
    this.mensajeError.set('');
    this.mensajeGuardado.set('');

    try {
      const { resultado, error, conflicto } =
        await this.autenticacion.actualizarDatosCuentaSuperadministrador(
          cuentaId,
          nombre,
          apellidos,
          bloqueo
        );

      if (error || !resultado) {
        // Una suspensión puede haber cerrado esta edición mientras se guardaba
        if (this.cuentaEnEdicionId() !== cuentaId) {
          return;
        }

        if (conflicto) {
          this.liberarBloqueoEdicion();
        }

        this.mensajeError.set(
          conflicto
            ? 'Se ha perdido el bloqueo o la cuenta ha cambiado. ' +
            'Copia tus cambios antes de cancelar y volver a pulsar Editar.'
            : error?.message ?? 'No se han podido guardar los datos.'
        );
        return;
      }

      // Reflejar los datos guardados conservando el estado actual de la fila
      this.cuentas.update(cuentas => cuentas.map(cuenta =>
        cuenta.id === cuentaId
          ? {
            ...cuenta,
            nombre,
            apellidos: cuenta.estado === 'baja' ? null : apellidos || null
          }
          : cuenta
      ));

      // Cerrar la edición solo si sigue abierta para esta cuenta
      if (this.cuentaEnEdicionId() === cuentaId) {
        // El servidor ya ha liberado el bloqueo tras completar el guardado
        this.bloqueoEdicion = null;
        this.cancelarEdicion();
        this.mensajeGuardado.set(resultado.mensaje);
      }
    } finally {
      // Restablecer el indicador de guardado también si hubo un error
      this.guardandoEdicion.set(false);

      // Si se salió del panel durante la petición, liberar el bloqueo que quede pendiente
      if (this.componenteDestruido) {

        this.liberarBloqueoEdicion();

      } else {

        // Consultar el estado real de la cuenta después de intentar guardar los cambios
        await this.actualizarCuentas();
      }
    }
  }


  // Cancelar la edición sin modificar los datos originales
  cancelarEdicion(): void {
    this.liberarBloqueoEdicion();
    this.cuentaEnEdicionId.set(null);
    this.borradorCuenta.set(null);
    this.previsualizacion.set(null);
    this.errorPrevisualizacion.set('');
  }

  private programarRenovacionBloqueo(espera = 120_000): void {
    this.detenerRenovacionBloqueo();

    this.temporizadorRenovacion = window.setTimeout(() => {
      this.temporizadorRenovacion = undefined;
      void this.renovarBloqueoEdicion();
    }, espera);
  }

  private detenerRenovacionBloqueo(): void {
    if (this.temporizadorRenovacion !== undefined) {
      window.clearTimeout(this.temporizadorRenovacion);
      this.temporizadorRenovacion = undefined;
    }
  }

  private async renovarBloqueoEdicion(): Promise<void> {
    const cuentaId = this.cuentaEnEdicionId();
    const bloqueo = this.bloqueoEdicion;

    if (!cuentaId || !bloqueo || this.componenteDestruido) {
      return;
    }

    if (this.guardandoEdicion()) {
      this.programarRenovacionBloqueo(5_000);
      return;
    }

    const { datos, conflicto } =
      await this.autenticacion.renovarBloqueoSuperadministrador(
        cuentaId,
        bloqueo.token
      );

    // La respuesta puede llegar después de cerrar la edición
    if (
      this.componenteDestruido ||
      this.cuentaEnEdicionId() !== cuentaId ||
      this.bloqueoEdicion?.token !== bloqueo.token
    ) {
      return;
    }

    if (this.guardandoEdicion()) {
      this.programarRenovacionBloqueo(5_000);
      return;
    }

    if (conflicto) {
      this.bloqueoEdicion = null;
      this.mensajeError.set(
        'Se ha perdido el bloqueo de edición. ' +
        'Copia tus cambios antes de cancelar y volver a pulsar Editar.'
      );
      return;
    }

    if (!datos) {
      this.programarRenovacionBloqueo(15_000);
      return;
    }

    this.bloqueoEdicion = {
      ...bloqueo,
      fechaCaducidad: datos.fechaCaducidad
    };
    this.programarRenovacionBloqueo();
  }

  private liberarBloqueoEdicion(): void {
    this.detenerRenovacionBloqueo();

    const cuentaId = this.cuentaEnEdicionId();
    const bloqueo = this.bloqueoEdicion;
    this.bloqueoEdicion = null;

    if (cuentaId && bloqueo) {
      void this.autenticacion.liberarBloqueoSuperadministrador(
        cuentaId,
        bloqueo.token
      );
    }
  }

  ngOnDestroy(): void {

    this.componenteDestruido = true;

    document.removeEventListener(
      'visibilitychange',
      this.alCambiarVisibilidad
    );

    if (this.temporizadorActualizacionCuentas !== null) {

      clearInterval(this.temporizadorActualizacionCuentas);

      this.temporizadorActualizacionCuentas = null;
    }

    this.detenerRenovacionBloqueo();

    if (!this.guardandoEdicion()) {
      this.liberarBloqueoEdicion();
    }
  }

  // Consultar los cambios propuestos antes de guardar. No modifica.
  async previsualizarCambios(): Promise<void> {

    const cuentaId = this.cuentaEnEdicionId();
    const borrador = this.borradorCuenta();

    const cuenta = this.cuentas().find(
      actual => actual.id === cuentaId
    );

    if (
      !cuentaId ||
      !cuenta ||
      !borrador ||
      !this.bloqueoEdicion ||
      !this.puedeEditarCuenta(cuenta) ||
      !this.hayCambios() ||
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      this.guardandoEdicion() ||
      this.previsualizando()
    ) {
      return;
    }

    this.previsualizando.set(true);
    this.errorPrevisualizacion.set('');
    this.previsualizacion.set(null);

    // Conservar los valores exactos enviados para la previsualización
    const datosEnviados = { ...borrador };

    try {
      const token =
        await this.autenticacion.obtenerTokenAcceso();

      if (!token) {
        throw new Error('No existe una sesión válida.');
      }

      const respuesta = await fetch(
        `${configuracionBackend.url}/cuentas/superadmin/cuentas/${cuentaId}/previsualizar-edicion`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(datosEnviados),

          cache: 'no-store'
        }
      );

      if (!respuesta.ok) {
        throw new Error('No se han podido validar los cambios.');
      }

      const resultado: PrevisualizacionEdicion =
        await respuesta.json();

      // Evitar mostrar una respuesta de una edición ya cancelada
      // Mostrar el resultado solo si seguimos editando la misma cuenta y los campos no han cambiado.

      const borradorActual = this.borradorCuenta();

      if (
        this.cuentaEnEdicionId() === cuentaId &&
        borradorActual?.nombre === datosEnviados.nombre &&
        borradorActual?.apellidos === datosEnviados.apellidos
        /*  && borradorActual?.correo === datosEnviados.correo */
      ) {
        this.previsualizacion.set(resultado);
      }

    } catch {

      if (this.cuentaEnEdicionId() === cuentaId) {
        this.errorPrevisualizacion.set(
          'No se han podido previsualizar los cambios.'
        );
      }

    } finally {
      this.previsualizando.set(false);
    }
  }


  ngOnInit(): void {

    document.addEventListener(
      'visibilitychange',
      this.alCambiarVisibilidad
    );

    void this.actualizarCuentas();

    this.temporizadorActualizacionCuentas = setInterval(
      this.alCambiarVisibilidad,
      this.intervaloActualizacionCuentasMs
    );
  }

  // Consultar las cuentas a través de Nest.
  // Solo superadministradores activos tienen permisos.
  async actualizarCuentas(): Promise<void> {

    if (
      this.componenteDestruido ||
      this.cargando() ||
      this.cambiandoEstadoCuenta() ||
      this.solicitandoBloqueo() ||
      this.guardandoEdicion() ||
      this.previsualizando()
    ) {
      return;
    }

    this.cargando.set(true);
    this.errorListado.set('');

    try {

      const token =
        await this.autenticacion.obtenerTokenAcceso();

      if (!token) {

        throw new Error('No existe una sesión válida.');
      }

      const respuesta = await fetch(

        `${configuracionBackend.url}/cuentas/superadmin/listado`,

        {
          method: 'GET',

          headers: {
            Authorization: `Bearer ${token}`
          },

          cache: 'no-store'
        }
      );

      if (!respuesta.ok) {

        throw new Error(
          'No se ha podido consultar el listado.'
        );
      }

      const datos: CuentaSuperadmin[] =
        await respuesta.json();

      if (
        !Array.isArray(datos) ||
        !datos.every(cuenta =>
          cuenta !== null &&
          typeof cuenta.id === 'string' &&
          typeof cuenta.estado === 'string' &&
          typeof cuenta.rol === 'string' &&
          typeof cuenta.accesoRestringido === 'boolean' &&
          (
            cuenta.estadoActivacion === null ||
            [
              'pendiente_validacion',
              'periodo_seguridad',
              'en_procesamiento',
              'con_incidencias'
            ].includes(cuenta.estadoActivacion)
          ) &&
          (
            cuenta.solicitudId === null ||
            typeof cuenta.solicitudId === 'string'
          ) &&
          (
            cuenta.nombre === null ||
            typeof cuenta.nombre === 'string'
          ) &&
          (
            cuenta.apellidos === null ||
            typeof cuenta.apellidos === 'string'
          ) &&
          (
            cuenta.correo === null ||
            typeof cuenta.correo === 'string'
          )
        )
      ) {

        throw new Error(
          'La respuesta del servidor no es válida.'
        );
      }

      if (this.componenteDestruido) {
        return;
      }

      // Ocultar también en el frontend cualquier dato personal de una cuenta restringida
      const cuentasActualizadas = datos.map(cuenta => {

        const accesoRestringido =
          cuenta.accesoRestringido ||
          cuenta.estadoActivacion !== null ||
          cuenta.estado === 'finalizada' ||
          cuenta.estado === 'finalizada_con_incidencias';

        return accesoRestringido
          ? {
            ...cuenta,
            accesoRestringido: true,
            nombre: null,
            apellidos: null,
            correo: null
          }
          : cuenta;
      });

      this.cuentas.set(cuentasActualizadas);

      // Cerrar una edición si la cuenta ha dejado de permitir el acceso a sus datos privados
      const cuentaEditadaId = this.cuentaEnEdicionId();

      if (cuentaEditadaId) {

        const cuentaEditada = cuentasActualizadas.find(
          cuenta => cuenta.id === cuentaEditadaId
        );

        if (
          !cuentaEditada ||
          !this.puedeEditarCuenta(cuentaEditada)
        ) {

          this.cancelarEdicion();

          this.mensajeError.set(
            'La cuenta ha cambiado de estado y la edición ya no está disponible.'
          );
        }
      }

      // Cerrar una confirmación si la suspensión ya no está permitida
      const cuentaSuspensionId =
        this.cuentaParaSuspenderId();

      if (
        cuentaSuspensionId &&
        !cuentasActualizadas.some(cuenta =>
          cuenta.id === cuentaSuspensionId &&
          this.puedeSuspenderCuenta(cuenta)
        )
      ) {

        this.cancelarSuspension();
        this.motivoSuspension.set('');
        this.errorSuspension.set('');
      }

      // Cerrar una confirmación si la baja ya no está permitida
      const cuentaBajaId = this.cuentaParaBajaId();

      if (
        cuentaBajaId &&
        !cuentasActualizadas.some(cuenta =>
          cuenta.id === cuentaBajaId &&
          this.puedeDarDeBaja(cuenta)
        )
      ) {

        this.cancelarBaja();
        this.errorBaja.set('');
      }

      // No reutilizar el motivo o la confirmación de una solicitud que ha cambiado
      const cuentaCancelacionId =
        this.cuentaParaCancelarActivacionId();

      if (
        cuentaCancelacionId &&
        !cuentasActualizadas.some(cuenta =>
          cuenta.id === cuentaCancelacionId &&
          cuenta.solicitudId === this.solicitudParaCancelarId() &&
          this.puedeCancelarActivacion(cuenta)
        )
      ) {

        this.cerrarFormularioCancelacionActivacion();

        this.errorCancelacionActivacion.set(
          'La solicitud ha cambiado y ya no permite esta cancelación.'
        );
      }

    } catch {

      if (!this.componenteDestruido) {

        // No conservar datos personales cuando no se ha podido verificar nuevamente su disponibilidad
        this.cuentas.set([]);

        this.cancelarEdicion();
        this.cancelarSuspension();
        this.cancelarBaja();
        this.cerrarFormularioCancelacionActivacion();

        this.motivoSuspension.set('');

        this.errorListado.set(
          'No se han podido consultar las cuentas. Actualiza el listado para recuperar la información.'
        );
      }

    } finally {

      this.cargando.set(false);
    }
  }



}
