import { Equals } from 'class-validator';

export class RenunciarAutorizacionDto {

    @Equals(true, {
        message: 'Debes confirmar expresamente la renuncia a la autorización.'
    })
    confirmaRenuncia!: boolean;

}