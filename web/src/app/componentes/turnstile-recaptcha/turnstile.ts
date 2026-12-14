import { Component, ElementRef, ViewChild, afterNextRender, inject, input, output, signal, OnDestroy } from '@angular/core';
import { TurnstileService, ApiTurnstile } from './turnstile.service';
import { configuracionTurnstile } from '../../configuracion/turnstile';

@Component({
    selector: 'app-turnstile',
    imports: [],
    templateUrl: './turnstile.html',
    styleUrl: './turnstile.scss'
})
export class Turnstile implements OnDestroy {

    private readonly servicio = inject(TurnstileService);

    // Acción protegida y comunicación del token al componente padre
    readonly accion = input.required<string>();
    readonly tokenChange = output<string>();

    // Estados de la verificación de seguridad
    readonly error = signal(false);
    readonly cargando = signal(true);

    @ViewChild('contenedorTurnstile')
    private contenedor?: ElementRef<HTMLDivElement>;

    private api?: ApiTurnstile;
    private widgetId?: string;
    private destruido = false;
    private inicializando = false;

    constructor() {
        afterNextRender(() => {
            void this.inicializar();
        });
    }

    // Inicialización del widget de verificación
    private async inicializar(): Promise<void> {
        if (this.inicializando || this.destruido) return;

        this.inicializando = true;
        this.cargando.set(true);
        this.error.set(false);

        try {
            this.api = await this.servicio.cargar();

            if (this.destruido || !this.contenedor) return;

            this.widgetId = this.api.render(this.contenedor.nativeElement, {
                sitekey: configuracionTurnstile.siteKey,
                action: this.accion(),
                theme: 'light',
                language: 'es',
                retry: 'never',
                size: this.contenedor.nativeElement.clientWidth < 300 ? 'compact' : 'flexible',

                callback: token => {
                    if (this.destruido) return;

                    this.error.set(false);
                    this.tokenChange.emit(token);
                },

                'expired-callback': () => {
                    if (this.destruido) return;

                    this.reiniciar();
                },

                'error-callback': codigo => {
                    console.error('Cloudflare Turnstile - Código de error:', codigo);
                    this.notificarError();
                    return true;
                },

                'timeout-callback': () => {
                    this.notificarError();
                }
            });

        } catch (error) {
            console.error('Error al inicializar Cloudflare Turnstile:', error);
            this.notificarError();

        } finally {
            this.inicializando = false;

            if (!this.destruido) {
                this.cargando.set(false);
            }
        }
    }

    // Notificación de errores durante la verificación
    private notificarError(): void {
        if (this.destruido) return;

        this.tokenChange.emit('');
        this.error.set(true);
        this.cargando.set(false);
    }

    // Restablecimiento de la verificación para obtener un nuevo token
    reiniciar(): void {
        if (this.destruido) return;

        this.tokenChange.emit('');
        this.error.set(false);

        if (this.api && this.widgetId !== undefined) {
            try {
                this.api.reset(this.widgetId);
            } catch {
                this.notificarError();
            }
        } else {
            void this.inicializar();
        }
    }

    // Eliminación del widget al abandonar la página
    ngOnDestroy(): void {
        this.destruido = true;

        if (this.api && this.widgetId !== undefined) {
            this.api.remove(this.widgetId);
        }
    }
}