import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AvisosActivacionDespedidaModule } from '../avisos-activacion-despedida/avisos-activacion-despedida.module';
import { ComunicacionesDespedidaModule } from '../comunicaciones-despedida/comunicaciones-despedida.module';
import { TareasProgramadasController } from './tareas-programadas.controller';
import { RetencionDatosModule } from '../retencion-datos-historico/retencion-datos.module';
import { CorreoModule } from '../correo/correo.module';

@Module({

    imports: [
        ConfigModule,
        AvisosActivacionDespedidaModule,
        ComunicacionesDespedidaModule,
        RetencionDatosModule,
        CorreoModule
    ],

    controllers: [
        TareasProgramadasController
    ]
})
export class TareasProgramadasModule { }