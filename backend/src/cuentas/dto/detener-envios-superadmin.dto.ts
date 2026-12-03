import { Equals, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class DetenerEnviosSuperadminDto {

    @IsUUID()
    solicitudId!: string;

    @IsString()
    @MinLength(1)
    @MaxLength(1000)
    motivo!: string;

    @Equals(true)
    confirmaDetencion!: boolean;
}