import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export function obtenerUrlBackoffice(
    config: ConfigService,
    origen?: string
): string {

    const urlLocal = config.getOrThrow<string>(
        'BACKOFFICE_URL_LOCAL'
    ).replace(/\/+$/, '');

    const urlProduccion = config.getOrThrow<string>(
        'BACKOFFICE_URL_PRODUCCION'
    ).replace(/\/+$/, '');

    if (origen === urlLocal) {
        return urlLocal;
    }

    if (origen === urlProduccion) {
        return urlProduccion;
    }

    throw new BadRequestException(
        'El origen de la solicitud no está autorizado.'
    );
}


// Obtener la URL del backoffice para operaciones automáticas ejecutadas desde el backend sin petición del navegador.
// En Render se utiliza la URL de producción.
// En desarrollo local se utiliza la URL local.

export function obtenerUrlBackofficeAutomatica(
    config: ConfigService
): string {

    const variableConfiguracion =
        config.get<string>('RENDER') === 'true'
            ? 'BACKOFFICE_URL_PRODUCCION'
            : 'BACKOFFICE_URL_LOCAL';

    return config.getOrThrow<string>(
        variableConfiguracion
    ).replace(/\/+$/, '');

}
