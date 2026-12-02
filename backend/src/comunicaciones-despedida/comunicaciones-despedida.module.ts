import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CorreoModule } from '../correo/correo.module';
import { ComunicacionesDespedidaService } from './comunicaciones-despedida.service';

@Module({

    imports: [
        PrismaModule,
        CorreoModule
    ],

    providers: [
        ComunicacionesDespedidaService
    ],

    exports: [
        ComunicacionesDespedidaService
    ]
})

export class ComunicacionesDespedidaModule { }