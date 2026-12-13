import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { enlaces } from '../../configuracion/enlaces';

@Component({
    selector: 'app-botones-accesos-dudas',
    imports: [RouterLink],
    templateUrl: './botones-accesos-dudas.html',
    styleUrl: './botones-accesos-dudas.scss'
})
export class BotonesAccesosDudas {

    // Enlaces de acceso a la aplicación y navegación por la web comercial
    readonly enlaces = enlaces;
}