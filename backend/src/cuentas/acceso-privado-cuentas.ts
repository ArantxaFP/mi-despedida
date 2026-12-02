import { ConflictException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';

// Estados de activación que impiden el acceso ordinario a los datos privados del titular
export const ESTADOS_ACTIVACION_EN_CURSO = [
    'pendiente_validacion',
    'periodo_seguridad',
    'en_procesamiento',
    'con_incidencias'
];

// Consultar si existe una activación de despedida en curso
export async function obtenerActivacionEnCurso(
    tx: Prisma.TransactionClient,
    administradorId: string
) {

    return tx.solicitudes_activacion.findFirst({
        where: {
            administrador_id: administradorId,
            estado: {
                in: ESTADOS_ACTIVACION_EN_CURSO
            }
        },

        select: {
            id: true,
            estado: true
        }
    });
}


// Impedir el acceso ordinario a la información privada mientras exista una activación en curso.
// Esta comprobación debe realizarse después de bloquear la fila de la cuenta dentro de la misma transacción.
export async function comprobarAccesoPrivadoPermitido(
    tx: Prisma.TransactionClient,
    administradorId: string
): Promise<void> {
    const activacion =
        await obtenerActivacionEnCurso(
            tx,
            administradorId
        );

    if (activacion) {

        throw new ConflictException({

            statusCode: 409,

            codigo: 'ACTIVACION_EN_CURSO',

            message:
                'El acceso a los datos privados de la cuenta está restringido mientras exista una activación de despedida en curso.'
        });
    }
}