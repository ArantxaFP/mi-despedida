import { IsUUID, IsBoolean, Equals } from 'class-validator';

export class ConfirmarActivacionDto {

    // Identificar expresamente la solicitud que el segundo lanzador desea confirmar
    @IsUUID()
    solicitudId!: string;


    // Exigir una confirmación expresa antes de iniciar el periodo de seguridad
    @IsBoolean()
    @Equals(true)
    confirmaValidacion!: boolean;
}