import { Injectable } from '@angular/core';

interface OpcionesTurnstile {
    sitekey: string;
    action: string;
    theme: 'light' | 'dark' | 'auto';
    size: 'normal' | 'compact' | 'flexible';
    language: string;
    retry: 'auto' | 'never';
    callback: (token: string) => void;
    'expired-callback': () => void;
    'error-callback': (codigo: string) => boolean;
    'timeout-callback': () => void;
}

export interface ApiTurnstile {
    render(contenedor: HTMLElement, opciones: OpcionesTurnstile): string;
    reset(widgetId: string): void;
    remove(widgetId: string): void;
}

type VentanaTurnstile = Window & {
    turnstile?: ApiTurnstile;
    miDespedidaTurnstileListo?: () => void;
};

@Injectable({
    providedIn: 'root'
})
export class TurnstileService {

    private carga?: Promise<ApiTurnstile>;

    // Carga única del script de Cloudflare Turnstile
    cargar(): Promise<ApiTurnstile> {
        const navegador = window as VentanaTurnstile;

        if (this.carga) return this.carga;

        this.carga = new Promise<ApiTurnstile>((resolve, reject) => {
            const script = document.createElement('script');

            const gestionarError = (mensaje: string) => {
                clearTimeout(temporizador);
                script.remove();
                delete navegador.miDespedidaTurnstileListo;
                reject(new Error(mensaje));
            };

            const temporizador = setTimeout(() => {
                gestionarError('Se ha superado el tiempo de espera de Turnstile.');
            }, 15000);

            // Esperar a que Cloudflare confirme que su API está disponible
            navegador.miDespedidaTurnstileListo = () => {
                if (!navegador.turnstile?.render) {
                    gestionarError('No se ha podido inicializar Turnstile.');
                    return;
                }

                clearTimeout(temporizador);
                delete navegador.miDespedidaTurnstileListo;
                resolve(navegador.turnstile);
            };

            script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=miDespedidaTurnstileListo';
            script.async = true;

            script.onerror = () => {
                gestionarError('No se ha podido cargar el script de Turnstile.');
            };

            document.head.appendChild(script);

        }).catch(error => {
            this.carga = undefined;
            throw error;
        });

        return this.carga;
    }
}