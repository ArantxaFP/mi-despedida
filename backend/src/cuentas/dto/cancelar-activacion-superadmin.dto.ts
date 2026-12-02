import { IsString, MinLength, MaxLength } from 'class-validator';
import { CancelarActivacionDto } from './cancelar-activacion.dto';

// Exigir un motivo cuando la cancelación la realiza un superadministrador para garantizar que queda constancia y justificación
export class CancelarActivacionSuperadminDto
    extends CancelarActivacionDto {

    @IsString()
    @MinLength(1)
    @MaxLength(1000)
    motivo!: string;
}