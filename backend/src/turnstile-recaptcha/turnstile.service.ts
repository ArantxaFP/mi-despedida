import { Injectable, BadRequestException, ServiceUnavailableException } from '@nestjs/common';

interface RespuestaTurnstile {
    success: boolean;
    challenge_ts?: string;
    hostname?: string;
    action?: string;
    'error-codes'?: string[];
}

@Injectable()
export class TurnstileService {

    // Validación del token de seguridad mediante la API de Cloudflare
    async validar(token: unknown, accionEsperada: string): Promise<void> {

        if (typeof token !== 'string' || !token.trim() || token.length > 2048) {
            throw new BadRequestException('La verificación de seguridad no es válida.');
        }

        const claveSecreta = process.env.TURNSTILE_SECRET_KEY;
        const hostnameEsperado = process.env.TURNSTILE_HOSTNAME;

        // Comprobación de las variables de configuración
        if (!claveSecreta || !hostnameEsperado) {
            throw new ServiceUnavailableException('El servicio de verificación no está disponible.');
        }

        let resultado: RespuestaTurnstile;

        // Solicitud de validación del token a Cloudflare
        try {
            const respuesta = await fetch(
                'https://challenges.cloudflare.com/turnstile/v0/siteverify',
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        secret: claveSecreta,
                        response: token
                    }),
                    signal: AbortSignal.timeout(10000)
                }
            );

            if (!respuesta.ok) {
                throw new Error('Error de comunicación con Cloudflare.');
            }

            resultado = await respuesta.json() as RespuestaTurnstile;

        } catch {
            throw new ServiceUnavailableException('No se ha podido realizar la verificación de seguridad. Inténtalo de nuevo.');
        }

        // Comprobación de la validez del token, el dominio y la acción autorizada
        if (resultado?.success !== true ||
            resultado.hostname !== hostnameEsperado ||
            resultado.action !== accionEsperada) {

            throw new BadRequestException('La verificación de seguridad no es válida o ha caducado.');
        }
    }
}