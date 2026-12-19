import type { Prisma } from '../generated/prisma/client';

// Caducar una asignación pendiente dentro de una transacción con la cuenta del administrador previamente bloqueada
// Registrar la caducidad y su notificación conjuntamente para evitar estados parciales y registros duplicados
export async function caducarAsignacionPendiente(
    tx: Prisma.TransactionClient,
    administradorId: string,
    asignacionId: string,
    ahora: Date
): Promise<boolean> {

    // Modificar únicamente las asignaciones pendientes cuyo plazo de validez ha finalizado
    const resultado =
        await tx.asignaciones_lanzadores.updateMany({
            where: {
                id: asignacionId,
                administrador_id: administradorId,
                estado: 'pendiente',
                fecha_caducidad: {
                    lte: ahora
                }
            },
            data: {
                estado: 'caducada',
                updated_at: ahora
            }
        });

    // No registrar otra caducidad si la asignación ya ha cambiado de estado
    if (resultado.count !== 1) {
        return false;
    }

    // Localizar los enlaces correspondientes a la asignación caducada
    const invitaciones =
        await tx.invitaciones_lanzadores.findMany({
            where: {
                asignacion_id: asignacionId
            },
            select: {
                id: true
            }
        });

    const ids = invitaciones.map(
        invitacion => invitacion.id
    );

    // Invalidar las verificaciones pendientes de los enlaces caducados
    if (ids.length > 0) {

        await tx.verificaciones_invitaciones_lanzadores.updateMany({
            where: {
                invitacion_id: {
                    in: ids
                },
                fecha_utilizacion: null,
                fecha_invalidacion: null
            },
            data: {
                fecha_invalidacion: ahora
            }
        });
    }

    // Invalidar los enlaces que todavía no se han utilizado
    await tx.invitaciones_lanzadores.updateMany({
        where: {
            asignacion_id: asignacionId,
            fecha_utilizacion: null,
            fecha_invalidacion: null
        },
        data: {
            fecha_invalidacion: ahora
        }
    });

    // Registrar la caducidad en el historial de la asignación
    const historial =
        await tx.historial_asignaciones.create({
            data: {
                asignacion_id: asignacionId,
                actor_usuario_id: null,
                evento: 'invitacion_caducada',
                estado_anterior: 'pendiente',
                estado_nuevo: 'caducada',
                descripcion:
                    'La invitación ha superado los siete días de validez.',
                fecha_evento: ahora
            },
            select: {
                id: true
            }
        });

    // Crear una única notificación ordinaria vinculada al acontecimiento de caducidad
    await tx.notificaciones_administrador.create({
        data: {
            administrador_id: administradorId,
            tipo_notificacion: 'invitacion_caducada',
            historial_asignacion_id: historial.id,
            estado_envio: 'pendiente',
            creado_en: ahora,
            actualizado_en: ahora
        }
    });

    return true;
}