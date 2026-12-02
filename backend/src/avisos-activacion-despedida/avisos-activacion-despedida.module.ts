import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CorreoModule } from '../correo/correo.module';
import { AvisosActivacionDespedidaService } from './avisos-activacion-despedida.service';
import { WebhooksBrevoController } from './webhooks-brevo.controller';
import { ComunicacionesDespedidaModule } from '../comunicaciones-despedida/comunicaciones-despedida.module';

@Module({
    imports: [
        PrismaModule,
        CorreoModule,
        ComunicacionesDespedidaModule
    
    ],
    providers: [
        AvisosActivacionDespedidaService
    ],
    exports: [
        AvisosActivacionDespedidaService
    ],
    controllers: [
        WebhooksBrevoController
    ],
})
export class AvisosActivacionDespedidaModule {}