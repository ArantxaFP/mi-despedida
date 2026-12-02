import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { RetencionDatosService } from './retencion-datos.service';

@Module({

    imports: [
        ConfigModule,
        PrismaModule
    ],

    providers: [
        RetencionDatosService
    ],

    exports: [
        RetencionDatosService
    ]
})
export class RetencionDatosModule { }

