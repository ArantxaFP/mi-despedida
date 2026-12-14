import { Controller, Post, Body, HttpCode, HttpStatus, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ContactoGeneralService } from './contacto-general.service';
import { CrearContactoGeneralDto } from './dto/crear-contacto-general.dto';

@Controller('contacto')
export class ContactoGeneralController {

    constructor(
        private readonly contactoGeneralService: ContactoGeneralService
    ) { }

    // Recibir consultas públicas con validación de datos y protección frente a envíos automatizados
    @Post()
    @HttpCode(HttpStatus.OK)
    @UseGuards(ThrottlerGuard)
    @Throttle({
        default: {
            ttl: 600_000,
            limit: 3
        }
    })
    async enviarConsulta(
        @Body() datos: CrearContactoGeneralDto
    ): Promise<{ aceptada: true }> {

        return this.contactoGeneralService.enviarConsulta(datos);
    }
}