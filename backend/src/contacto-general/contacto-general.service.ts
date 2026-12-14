import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import { CorreoService } from '../correo/correo.service';
import { TurnstileService } from '../turnstile-recaptcha/turnstile.service';
import { CrearContactoGeneralDto, AsuntoContacto } from './dto/crear-contacto-general.dto';

@Injectable()
export class ContactoGeneralService {

    // Correspondencia entre los asuntos del formulario y los asuntos de los correos
    private readonly asuntos: Record<AsuntoContacto, string> = {
        informacion_general: 'Información general',
        soporte_lanzadores: 'Soporte para lanzadores',
        soporte_usuario: 'Soporte para usuario',
        urgente_frenar_envio: 'Solicitud urgente para frenar un envío'
    };

    constructor(
        private readonly config: ConfigService,
        private readonly correoService: CorreoService,
        private readonly turnstileService: TurnstileService
    ) { }

    // Validar y solicitar el envío de una consulta a superadministración
    async enviarConsulta(datos: CrearContactoGeneralDto): Promise<{ aceptada: true }> {

        const urgente = datos.asunto === 'urgente_frenar_envio';

        const correoGeneral = this.config.get<string>('CONTACTO_EMAIL_DESTINATARIO')?.trim();
        const correoUrgente = this.config.get<string>('CONTACTO_EMAIL_URGENTE')?.trim();

        const correoDestinatario = urgente
            ? correoUrgente || correoGeneral
            : correoGeneral;

        // Impedir el envío si el destinatario de superadministración no está configurado correctamente
        if (!correoDestinatario || !isEmail(correoDestinatario)) {
            throw new ServiceUnavailableException('El servicio de contacto no está disponible.');
        }

        // Validar el token de seguridad antes de realizar cualquier petición a Brevo
        await this.turnstileService.validar(
            datos.turnstileToken,
            'enviar_contacto'
        );

        // Solicitar el envío del correo utilizando exclusivamente el destinatario configurado en el backend
        await this.correoService.enviarFormularioContacto({
            nombre: datos.nombre.trim(),
            email: datos.email.trim(),
            telefono: datos.telefono?.trim() || '',
            asunto: this.asuntos[datos.asunto],
            mensaje: datos.mensaje.trim(),
            correoDestinatario,
            urgente
        });

        // Confirmar únicamente que Brevo ha aceptado la solicitud de envío
        return {
            aceptada: true
        };
    }
}