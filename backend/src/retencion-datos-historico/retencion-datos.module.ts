import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { RetencionDatosService } from './retencion-datos.service';
import { CorreoModule } from '../correo/correo.module';

@Module({

    imports: [
        ConfigModule,
        PrismaModule,
        CorreoModule
    ],

    providers: [
        RetencionDatosService
    ],

    exports: [
        RetencionDatosService
    ]
})
export class RetencionDatosModule { }

