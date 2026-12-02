import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { Autenticacion } from '../servicios/autenticacion';
import { configuracionBackend } from '../configuracion/backend';

export const autenticacionGuard: CanActivateFn = async (ruta) => {

    const autenticacion = inject(Autenticacion);
    const router = inject(Router);

    try {
        // Comprobar la identidad y verificación del correo.
        const { data, error } = await autenticacion.obtenerUsuario();

        if (
            error ||
            !data.user ||
            !data.user.email_confirmed_at
        ) {
            return router.createUrlTree(['/acceso']);
        }

        // Obtener el token de acceso del usuario autenticado.
        const token = await autenticacion.obtenerTokenAcceso();

        if (!token) {
            return router.createUrlTree(['/acceso']);
        }

        // Consultar el rol y estado actuales desde NestJS.
        // No modifica ningún registro.
        const consultarAcceso = async () => {
            const respuesta = await fetch(
                `${configuracionBackend.url}/cuentas/mi-acceso`,
                {
                    method: 'GET',
                    headers: {
                        Authorization: `Bearer ${token}`
                    },
                    cache: 'no-store'
                }
            );

            // Permitir recuperar registros pendientes de administradores cuando todavía no existe la cuenta
            if (respuesta.status === 403) {
                return null;
            }

            if (!respuesta.ok) {
                throw new Error('No se ha podido comprobar el acceso.');
            }

            const datos: {
                rol: string;
                estado: string;
                accesoRestringido: boolean;
                estadoActivacion: string | null;
                permiteCancelarActivacion: boolean;
            } = await respuesta.json();

            // No permitir el acceso si el backend no devuelve la información necesaria para determinar las restricciones
            if (
                typeof datos.rol !== 'string' ||
                typeof datos.estado !== 'string' ||
                typeof datos.accesoRestringido !== 'boolean'
            ) {

                throw new Error(
                    'El servidor no ha devuelto información de acceso válida.'
                );
            }

            return datos;
        };

        const acceso = await consultarAcceso();

        // Determinar si la ruta solicitada pertenece al espacio de acceso restringido
        const solicitaEspacioRestringido =
            ruta.data['soloAccesoRestringido'] === true;


        // Redirigir al administrador según las restricciones confirmadas por NestJS
        const resolverAccesoAdministrador = (
            accesoRestringido: boolean
        ) => {

            if (accesoRestringido) {

                return solicitaEspacioRestringido
                    ? true
                    : router.createUrlTree(['/estado-despedida']);
            }

            return solicitaEspacioRestringido
                ? router.createUrlTree(['/panel/dashboard'])
                : true;
        };


        // Los superadministradores no pueden acceder a las páginas del administrador.
        // Tampoco deben ejecutar la sincronización ordinaria para no machacar datos.
        if (acceso?.rol === 'superadministrador') {
            if (acceso.estado === 'activa') {
                return router.createUrlTree(['/superadmin']);
            }

            return router.createUrlTree(['/acceso']);
        }

        // Rechazar cualquier otro rol no permitido
        if (acceso && acceso.rol !== 'administrador') {
            return router.createUrlTree(['/acceso']);
        }

        // Administrador con cuenta activa.
        // El estado activo no implica acceso ordinario al panel.
        if (
            acceso?.rol === 'administrador' &&
            acceso.estado === 'activa'
        ) {
            return resolverAccesoAdministrador(
                acceso.accesoRestringido
            );
        }

        // No reactivar cuentas suspendidas, de baja o finalizadas
        if (
            acceso &&
            acceso.estado !== 'pendiente_verificacion'
        ) {
            return router.createUrlTree(['/acceso']);
        }

        // Mantener la sincronización del registro ordinario cuando la cuenta está pendiente o falta el registro
        const estadoCuenta =
            await autenticacion.sincronizarCuenta();

        if (estadoCuenta !== 'activa') {
            return router.createUrlTree(['/acceso']);
        }

        // Comprobar nuevamente que pertenece al rol administrador
        const accesoFinal = await consultarAcceso();

        if (
            accesoFinal?.rol === 'administrador' &&
            accesoFinal.estado === 'activa'
        ) {
            return resolverAccesoAdministrador(
                accesoFinal.accesoRestringido
            );
        }


    } catch {
        // Si falla la comprobación, no se permite el acceso
    }

    return router.createUrlTree(['/acceso']);
};
