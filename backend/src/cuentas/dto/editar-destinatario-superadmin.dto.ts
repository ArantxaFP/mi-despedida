import { IsBoolean, IsInt, Max, Min } from 'class-validator';
import { DatosDestinatarioDto } from '../../contactos-destinatarios/dto/datos-destinatario.dto';

export class EditarDestinatarioSuperadminDto extends DatosDestinatarioDto {

    // Versión del destinatario consultada antes de iniciar la edición
    @IsInt()
    @Min(1)
    @Max(2147483647)
    versionEsperada!: number;

    // Confirmación expresa del cambio de correo cuando existe un mensaje personal
    @IsBoolean()
    confirmaCambioCorreo!: boolean;
}