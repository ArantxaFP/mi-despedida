import { IsUUID, IsBoolean, Equals } from 'class-validator';

export class CancelarActivacionDto {

    // Identificar la solicitud concreta que se desea cancelar
    @IsUUID()
    solicitudId!: string;


    // Exigir una confirmación expresa de la cancelación
    @IsBoolean()
    @Equals(true)
    confirmaCancelacion!: boolean;
}