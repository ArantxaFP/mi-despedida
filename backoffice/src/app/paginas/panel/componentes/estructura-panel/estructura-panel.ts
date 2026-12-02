import { Component, inject, signal, OnInit, OnDestroy } from '@angular/core';
import { Router, RouterOutlet, RouterLink, NavigationEnd, ActivatedRoute } from '@angular/router';
import { filter, Subscription } from 'rxjs';
import { MenuLateral } from '../menu-lateral/menu-lateral';
import { MenuSuperadmin } from '../menu-superadmin/menu-superadmin';
import { enlaces } from '../../../../configuracion/enlaces';
import { Autenticacion } from '../../../../servicios/autenticacion';

@Component({
  selector: 'app-estructura-panel',
  imports: [RouterOutlet, RouterLink, MenuLateral, MenuSuperadmin],
  templateUrl: './estructura-panel.html',
  styleUrl: './estructura-panel.scss'
})

export class EstructuraPanel implements OnInit, OnDestroy {

  private router = inject(Router);

  private ruta = inject(ActivatedRoute);

  private readonly autenticacion = inject(Autenticacion);

  // Para usar el mismo panel para ambos roles.
  // El tipo de panel se define desde las rutas de Angular.
  readonly esSuperadmin =
    this.ruta.snapshot.data['tipoPanel'] === 'superadministrador';

  private suscripcionRutas?: Subscription;
  private intervaloEstado?: number;
  private comprobandoEstado = false;
  private destruido = false;

  private readonly alCambiarVisibilidad = (): void => {
    if (document.visibilityState === 'visible') {
      void this.comprobarEstadoCuenta();
    }
  };


  readonly urlWebComercial = enlaces.webComercial;

  menuAbierto = signal(false);

  ngOnInit(): void {
    // Mostrar el menú inicialmente en escritorio
    this.menuAbierto.set(
      window.matchMedia('(min-width: 64rem)').matches
    );

    // En móvil y tablet, cierra el menú al cambiar de página
    this.suscripcionRutas = this.router.events
      .pipe(filter(evento => evento instanceof NavigationEnd))
      .subscribe(() => {
        if (!window.matchMedia('(min-width: 64rem)').matches) {
          this.menuAbierto.set(false);
        }
      });


    // Comprobar periódicamente el estado y las restricciones de acceso de la cuenta.
    // Las consultas solo se realizan mientras el panel permanece visible para evitar peticiones innecesarias al backend.
    // Esta comprobación responde a necesidades de seguridad y no tiene como finalidad mantener Render activo.
    if (!this.esSuperadmin) {
      void this.comprobarEstadoCuenta();

      this.intervaloEstado = window.setInterval(() => {
        this.alCambiarVisibilidad();
      }, 30_000);

      document.addEventListener(
        'visibilitychange',
        this.alCambiarVisibilidad
      );
    }
  }

  private async comprobarEstadoCuenta(): Promise<void> {

    if (
      this.destruido ||
      this.comprobandoEstado
    ) {
      return;
    }

    this.comprobandoEstado = true;

    try {

      const acceso =
        await this.autenticacion.obtenerMiAcceso();

      if (this.destruido) {
        return;
      }


      // Si no se puede verificar el acceso, no mantener visible el espacio privado
      if (!acceso) {

        await this.router.navigate(
          ['/acceso'],
          {
            queryParams: {
              estadoCuenta: 'verificacion_no_disponible'
            },
            replaceUrl: true
          }
        );

        return;
      }


      // Impedir que una cuenta que ya no está activa conserve abierto el panel ordinario
      if (
        acceso.estado !== 'activa' ||
        acceso.rol !== 'administrador'
      ) {

        try {

          await this.autenticacion.cerrarSesion();

        } finally {

          if (!this.destruido) {

            await this.router.navigate(
              ['/acceso'],
              {
                queryParams: {
                  estadoCuenta: acceso.estado
                },
                replaceUrl: true
              }
            );
          }
        }

        return;
      }


      // Abandonar el panel ordinario cuando se detecta una activación en curso
      if (acceso.accesoRestringido === true) {

        await this.router.navigateByUrl(
          '/estado-despedida',
          {
            replaceUrl: true
          }
        );

        return;
      }


      // Rechazar respuestas que no permitan determinar las restricciones reales de la cuenta
      if (acceso.accesoRestringido !== false) {

        await this.router.navigate(
          ['/acceso'],
          {
            queryParams: {
              estadoCuenta: 'verificacion_no_disponible'
            },
            replaceUrl: true
          }
        );
      }

    } finally {

      this.comprobandoEstado = false;
    }
  }

  cambiarEstadoMenu(): void {
    this.menuAbierto.update(abierto => !abierto);
  }

  cerrarMenu(): void {
    this.menuAbierto.set(false);
  }

  ngOnDestroy(): void {
    this.destruido = true;
    this.suscripcionRutas?.unsubscribe();

    if (this.intervaloEstado !== undefined) {
      window.clearInterval(this.intervaloEstado);
    }

    document.removeEventListener(
      'visibilitychange',
      this.alCambiarVisibilidad
    );
  }
}