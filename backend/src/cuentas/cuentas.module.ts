import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { PrismaModule } from '../prisma/prisma.module';
import { CuentasController } from './cuentas.controller';
import { CuentasService } from './cuentas.service';

import { BloqueosEdicionCuentasService } from './bloqueos-edicion-cuentas.service';
import { CorreoModule } from '../correo/correo.module';
import { AvisosActivacionDespedidaModule } from '../avisos-activacion-despedida/avisos-activacion-despedida.module';

@Module({
    imports: [
        SupabaseModule,
        PrismaModule,
        CorreoModule,
        AvisosActivacionDespedidaModule
    ],
    controllers: [CuentasController],
    providers: [
        CuentasService,
        BloqueosEdicionCuentasService
    ],
    exports: [CuentasService]
})

export class CuentasModule { }
