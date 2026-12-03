import { Equals, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class RestablecerAccesoSuperadminDto {

    @IsUUID()
    solicitudId!: string;

    @IsString()
    @MinLength(1)
    @MaxLength(1000)
    motivo!: string;

    @Equals(true)
    confirmaIdentidadTitular!: boolean;

    @Equals(true)
    confirmaRestablecimiento!: boolean;
}