import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CorreoService } from './correo.service';
import { CuotasBrevoService } from './cuotas-brevo.service';

@Module({

  // Permitir que el servicio de control de cuota pueda consultar y actualizar Postgre
  imports: [
    PrismaModule
  ],

  // Servicios relacionados con las comunicaciones y el control de consumo de Brevo
  providers: [
    CorreoService,
    CuotasBrevoService
  ],

  // Permitir utilizar estos servicios desde otros módulos del backend
  exports: [
    CorreoService,
    CuotasBrevoService
  ]
})

export class CorreoModule { }