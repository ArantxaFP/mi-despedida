import { Module } from '@nestjs/common';
import { ContactoGeneralController } from './contacto-general.controller';
import { ContactoGeneralService } from './contacto-general.service';
import { CorreoModule } from '../correo/correo.module';
import { TurnstileModule } from '../turnstile-recaptcha/turnstile.module';

@Module({

    // Servicios para validar y enviar las consultas del formulario de contacto
    imports: [
        CorreoModule,
        TurnstileModule
    ],

    controllers: [
        ContactoGeneralController
    ],

    providers: [
        ContactoGeneralService
    ]
})

export class ContactoGeneralModule { }