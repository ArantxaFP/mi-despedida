import { Body, Controller, Headers, HttpCode, Post, UnauthorizedException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AvisosActivacionDespedidaService } from './avisos-activacion-despedida.service';

@Controller('webhooks/brevo')
export class WebhooksBrevoController {

    constructor(
        private readonly config: ConfigService,
        private readonly avisosActivacionDespedidaService: AvisosActivacionDespedidaService
    ) { }


    // --------------------------------------------------
    // Autenticar las peticiones procedentes de Brevo
    // --------------------------------------------------
    // Utilizar una credencial específica para los webhooks, independiente de la clave de acceso a la API de Brevo.
    // Comparar las credenciales mediante una operación de tiempo constante.
    // Si no existe una configuración válida, impedir el procesamiento de eventos.
    private verificarAutenticacionWebhook(
        credencial?: string
    ): void {

        const secreto =
            this.config.get<string>('BREVO_WEBHOOK_SECRET');

        if (
            typeof secreto !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(secreto)
        ) {

            throw new ServiceUnavailableException(
                'El servicio de recepción de eventos no está configurado.'
            );
        }


        if (
            typeof credencial !== 'string' ||
            !/^[a-f0-9]{64}$/i.test(credencial)
        ) {

            throw new UnauthorizedException(
                'Credencial de webhook no válida.'
            );
        }


        const hashEsperado = createHash('sha256')
            .update(secreto)
            .digest();

        const hashRecibido = createHash('sha256')
            .update(credencial)
            .digest();


        if (!timingSafeEqual(hashEsperado, hashRecibido)) {

            throw new UnauthorizedException(
                'Credencial de webhook no válida.'
            );
        }
    }


    // --------------------------------------------------
    // Recibir eventos transaccionales de Brevo
    // --------------------------------------------------
    // No utiliza las sesiones de Supabase porque las peticiones proceden de un proveedor externo.
    // La autenticación se realiza mediante una credencial específica configurada en Brevo.
    // No devolver información sobre las cuentas, los destinatarios ni los intentos registrados.
    @Post('transaccional')
    @HttpCode(200)
    async recibirEventoTransaccional(
        @Headers('x-brevo-webhook-secret') credencial: string | undefined,
        @Body() contenido: unknown
    ) {

        this.verificarAutenticacionWebhook(credencial);

        await this.avisosActivacionDespedidaService
            .recibirEventosBrevo(contenido);

        return {
            recibido: true
        };
    }

}