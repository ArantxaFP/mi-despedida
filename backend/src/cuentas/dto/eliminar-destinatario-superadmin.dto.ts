import { Equals, IsInt, Max, Min } from 'class-validator';

export class EliminarDestinatarioSuperadminDto {

    // Versión del destinatario consultada antes de solicitar su eliminación
    @IsInt()
    @Min(1)
    @Max(2147483647)
    versionEsperada!: number;

    // Confirmación expresa de la eliminación del destinatario y su mensaje asociado
    @Equals(true)
    confirmaEliminacion!: boolean;
}