import { ConflictException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { bloquearFilasCuentas } from './bloqueo-cuentas';

// Coordinar las operaciones que afectan a una misma identidad de lanzador
export async function bloquearCorreoLanzador(
    tx: Prisma.TransactionClient,
    correo: string
) {

    const correoNormalizado = correo.trim().toLowerCase();

    await tx.$queryRaw`
        SELECT 1 AS bloqueado
        FROM pg_advisory_xact_lock(
            hashtextextended(
                ${'mi_despedida:lanzador:' + correoNormalizado}::text,
                0
            )
        )
    `;

    // Bloquear el registro existente del lanzador
    await tx.$queryRaw`
        SELECT id
        FROM public.lanzadores
        WHERE correo = ${correoNormalizado}
        FOR UPDATE
    `;

    return tx.lanzadores.findFirst({
        where: {
            correo: correoNormalizado
        }
    });
}


// Localizar una cuenta de administrador cuya identidad y correo estén verificados
async function obtenerIdentidadVerificada(
    tx: Prisma.TransactionClient,
    correo: string
): Promise<string | null> {

    const [usuario] = await tx.$queryRaw<Array<{
        id: string;
    }>>`
        SELECT cuenta.id
        FROM public.cuentas AS cuenta
        JOIN auth.users AS usuario
            ON usuario.id = cuenta.id
        WHERE cuenta.correo = ${correo}
            AND cuenta.rol = 'administrador'
            AND lower(btrim(usuario.email)) = ${correo}
            AND usuario.email_confirmed_at IS NOT NULL
    `;

    return usuario?.id ?? null;
}


// Vincular una identidad verificada sin sustituir vinculaciones existentes ni eliminar el historial
export async function prepararVinculacionLanzador(
    tx: Prisma.TransactionClient,
    correo: string,
    administradorId: string
) {

    const correoNormalizado = correo.trim().toLowerCase();

    let lanzador =
        await bloquearCorreoLanzador(
            tx,
            correoNormalizado
        );

    const usuarioId =
        await obtenerIdentidadVerificada(
            tx,
            correoNormalizado
        );

    // No sustituir automáticamente una identidad ya vinculada
    if (
        lanzador?.usuario_id &&
        lanzador.usuario_id !== usuarioId
    ) {
        throw new ConflictException(
            'No se ha podido comprobar la identidad vinculada al lanzador.'
        );
    }

    // Coordinar la vinculación con los cambios de estado de las cuentas
    await bloquearFilasCuentas(
        tx,
        administradorId,
        usuarioId
    );

    const usuarioComprobado =
        await obtenerIdentidadVerificada(
            tx,
            correoNormalizado
        );

    if (usuarioComprobado !== usuarioId) {
        throw new ConflictException(
            'La identidad del lanzador ha cambiado durante la operación.'
        );
    }

    if (usuarioId) {

        // Impedir que una identidad quede vinculada a dos registros de lanzadores
        const otroLanzador =
            await tx.lanzadores.findUnique({
                where: {
                    usuario_id: usuarioId
                },
                select: {
                    id: true
                }
            });

        if (
            otroLanzador &&
            otroLanzador.id !== lanzador?.id
        ) {
            throw new ConflictException(
                'La identidad ya está vinculada a otro registro de lanzador.'
            );
        }

        // Completar la vinculación conservando el identificador y las asignaciones existentes
        if (
            lanzador &&
            lanzador.usuario_id === null
        ) {
            lanzador = await tx.lanzadores.update({
                where: {
                    id: lanzador.id
                },
                data: {
                    usuario_id: usuarioId,
                    updated_at: new Date()
                }
            });
        }
    }

    return {
        lanzador,
        usuarioId
    };
}

// Comprobar qué lanzadores mantienen una identidad habilitada y un correo verificado
export async function obtenerIdentidadesLanzadoresHabilitadas(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
    lanzadoresIds: string[]
): Promise<Set<string>> {

    const ids = [...new Set(lanzadoresIds)];

    if (ids.length === 0) {
        return new Set<string>();
    }

    const registros = await db.$queryRaw<Array<{
        id: string;
    }>>`
        SELECT lanzador.id

        FROM public.lanzadores AS lanzador

        WHERE lanzador.id IN (
            ${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}
        )

        AND (
            lanzador.usuario_id IS NULL

            OR EXISTS (
                SELECT 1

                FROM public.cuentas AS cuenta

                JOIN auth.users AS usuario
                    ON usuario.id = cuenta.id

                WHERE cuenta.id = lanzador.usuario_id
                    AND cuenta.rol = 'administrador'
                    AND cuenta.estado = 'activa'
                    AND usuario.email_confirmed_at IS NOT NULL
                    AND lower(btrim(usuario.email)) = lanzador.correo
                    AND cuenta.correo = lanzador.correo
            )
        )
    `;

    return new Set(
        registros.map(registro => registro.id)
    );
}


