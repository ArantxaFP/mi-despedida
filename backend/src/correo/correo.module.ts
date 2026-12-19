import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CorreoService } from './correo.service';
import { CuotasBrevoService } from './cuotas-brevo.service';
import { NotificacionesAdministradorService } from './notificaciones-administrador.service';

@Module({

  // Permitir que el servicio de control de cuota pueda consultar y actualizar Postgre
  imports: [
    PrismaModule
  ],

  // Servicios relacionados con las comunicaciones y el control de consumo de Brevo
  providers: [
    CorreoService,
    CuotasBrevoService,
    NotificacionesAdministradorService
  ],

  // Permitir utilizar estos servicios desde otros módulos del backend
  exports: [
    CorreoService,
    CuotasBrevoService,
    NotificacionesAdministradorService
  ]
})

export class CorreoModule { }