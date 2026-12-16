import { BadRequestException, ConflictException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException, NotFoundException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { bloquearCuentaActiva, bloquearCuentas } from '../cuentas/bloqueo-cuentas';
import { comprobarAccesoPrivadoPermitido } from '../cuentas/acceso-privado-cuentas';
import { prepararVinculacionLanzador, obtenerIdentidadesLanzadoresHabilitadas } from '../cuentas/vinculacion-lanzadores';

import { CorreoService } from '../correo/correo.service';
import { CrearInvitacionDto } from './dto/crear-invitacion.dto';
import { SolicitarActivacionDto } from './dto/solicitar-activacion.dto';
import type { Prisma } from '../generated/prisma/client';
import { obtenerUrlBackoffice } from '../configuracion/urls-backoffice';

import { ConfirmarActivacionDto } from './dto/confirmar-activacion.dto';
import { PERIODO_SEGURIDAD_MS } from '../configuracion/tiempos-activacion';

@Injectable()
export class ContactosLanzadoresService {

    private readonly logger = new Logger(
        ContactosLanzadoresService.name
    );

    constructor(
        private readonly prisma: PrismaService,
        private readonly correoService: CorreoService,
        private readonly config: ConfigService
    ) { }

    // --------------------------------------------------
    // 1. Consultar las asignaciones del administrador
    // --------------------------------------------------
    async obtenerLanzadores(administradorId: string) {

        await this.actualizarCaducidades(administradorId);

        try {

            return await this.prisma.$transaction(async tx => {

                await bloquearCuentaActiva(
                    tx,
                    administradorId
                );


                await comprobarAccesoPrivadoPermitido(
                    tx,
                    administradorId
                );


                const asignaciones =

                    await tx.asignaciones_lanzadores.findMany({

                        where: {
                            administrador_id: administradorId
                        },

                        select: {

                            id: true,

                            estado: true,

                            fecha_invitacion: true,

                            fecha_caducidad: true,

                            fecha_aceptacion: true,

                            lanzadores: {

                                select: {
                                    id: true,
                                    nombre: true,
                                    correo: true
                                }
                            }
                        },

                        orderBy: {
                            fecha_invitacion: 'desc'
                        }
                    });

                // Identificar las asignaciones realmente habilitadas
                const habilitadas =
                    await this.obtenerLanzadoresHabilitadosAdministrador(
                        administradorId,
                        tx
                    );

                const idsHabilitadas = new Set(
                    habilitadas.map(asignacion => asignacion.id)
                );

                return asignaciones.map(asignacion => ({
                    ...asignacion,
                    habilitada: idsHabilitadas.has(asignacion.id)
                }));

            }, {
                isolationLevel: 'ReadCommitted'
            });

        } catch (error) {

            if (
                error instanceof ConflictException ||
                error instanceof ForbiddenException
            ) {
                throw error;
            }

            this.logger.error(
                'Error al consultar los lanzadores.'
            );

            throw new InternalServerErrorException(
                'No se han podido consultar los lanzadores.'
            );
        }
    }


    // ----------------------------------------
    // 2. Prepara una invitación
    // El token original no se guarda en PostgreSQL
    // Se devolverá al servicio interno de correo conectado con Brevo
    // ----------------------------------------

    async prepararInvitacion(
        administradorId: string,
        correoAdministrador: string,
        datos: CrearInvitacionDto,
        permitirReenvio = false,
        asignacionReenvioId?: string
    ) {
        const nombre = datos.nombre.trim();
        const correo = datos.correo.trim().toLowerCase();
        const correoTitular = correoAdministrador.trim().toLowerCase();

        if (!nombre || nombre.length > 100) {
            throw new BadRequestException(
                'El nombre del lanzador no es válido.'
            );
        }

        if (correo === correoTitular) {
            throw new BadRequestException(
                'No puedes invitarte como lanzador de tu propia cuenta.'
            );
        }

        const ahora = new Date();

        const nuevaCaducidad = new Date(
            ahora.getTime() + 7 * 24 * 60 * 60 * 1000
        );

        const token = randomBytes(32).toString('hex');

        const tokenHash = createHash('sha256')
            .update(token)
            .digest('hex');

        try {
            const resultado = await this.prisma.$transaction(
                async (tx) => {

                    // 1. Localizar al lanzador y comprobar si dispone de una identidad verificada
                    const vinculacion =
                        await prepararVinculacionLanzador(
                            tx,
                            correo,
                            administradorId
                        );

                    let lanzador = vinculacion.lanzador;

                    // Coordinar el alta o reenvío con la baja de cualquiera de las dos cuentas
                    const { titularActiva, estadoLanzador } = await bloquearCuentas(
                        tx,
                        administradorId,
                        vinculacion.usuarioId
                    );

                    if (!titularActiva) {
                        throw new ForbiddenException(
                            'Tu cuenta no está habilitada para realizar esta operación.'
                        );
                    }

                    // Impedir nuevas invitaciones y reenvíos mientras exista una activación de despedida en curso
                    await comprobarAccesoPrivadoPermitido(
                        tx,
                        administradorId
                    );

                    if (
                        estadoLanzador === 'baja' ||
                        estadoLanzador === 'finalizada' ||
                        estadoLanzador === 'finalizada_con_incidencias'
                    ) {
                        throw new ConflictException(
                            'Esta persona no puede recibir una nueva invitación como lanzador.'
                        );
                    }

                    // Impedir que un reenvío genere una invitación para una identidad diferente
                    if (asignacionReenvioId !== undefined) {

                        if (!lanzador) {
                            throw new ConflictException(
                                'Los datos del lanzador han cambiado. Actualiza el listado.'
                            );
                        }

                        const asignacionReenvio =
                            await tx.asignaciones_lanzadores.findFirst({
                                where: {
                                    id: asignacionReenvioId,
                                    administrador_id: administradorId,
                                    lanzador_id: lanzador.id,
                                    estado: {
                                        in: ['pendiente', 'caducada']
                                    }
                                },
                                select: {
                                    id: true
                                }
                            });

                        if (!asignacionReenvio) {
                            throw new ConflictException(
                                'La invitación ha cambiado. Actualiza el listado.'
                            );
                        }
                    }

                    if (!lanzador) {
                        lanzador = await tx.lanzadores.create({
                            data: {
                                nombre,
                                correo,
                                usuario_id: vinculacion.usuarioId
                            }
                        });
                    }

                    // 2. Impedir que el titular sea su propio lanzador, incluso si ha cambiado de dirección de correo
                    if (lanzador.usuario_id === administradorId) {
                        throw new BadRequestException(
                            'No puedes actuar como lanzador de tu propia cuenta.'
                        );
                    }

                    // 3. Buscar asignaciones pendientes o aceptadas
                    const asignacionExistente =
                        await tx.asignaciones_lanzadores.findFirst({
                            where: {
                                administrador_id: administradorId,
                                lanzador_id: lanzador.id,
                                estado: {
                                    in: ['pendiente', 'aceptada']
                                }
                            },
                            orderBy: {
                                fecha_invitacion: 'desc'
                            }
                        });

                    // Impedir que el reenvío de una invitación antigua afecte a otra asignación vigente
                    if (
                        asignacionReenvioId !== undefined &&
                        asignacionExistente &&
                        asignacionExistente.id !== asignacionReenvioId
                    ) {
                        throw new ConflictException(
                            'Existe una asignación más reciente para este lanzador. Actualiza el listado.'
                        );
                    }

                    let asignacion = asignacionExistente;
                    let esReintento = false;

                    if (asignacion?.estado === 'aceptada') {
                        throw new ConflictException(
                            'Este lanzador ya tiene una autorización aceptada.'
                        );
                    }

                    if (asignacion?.estado === 'pendiente') {

                        // 4. Caducar una asignación que superó su plazo
                        if (asignacion.fecha_caducidad <= ahora) {

                            await tx.invitaciones_lanzadores.updateMany({
                                where: {
                                    asignacion_id: asignacion.id,
                                    fecha_utilizacion: null,
                                    fecha_invalidacion: null
                                },
                                data: {
                                    fecha_invalidacion: ahora
                                }
                            });

                            await tx.asignaciones_lanzadores.update({
                                where: { id: asignacion.id },
                                data: {
                                    estado: 'caducada',
                                    updated_at: ahora
                                }
                            });

                            await tx.historial_asignaciones.create({
                                data: {
                                    asignacion_id: asignacion.id,
                                    actor_usuario_id: null,
                                    evento: 'invitacion_caducada',
                                    estado_anterior: 'pendiente',
                                    estado_nuevo: 'caducada',
                                    descripcion:
                                        'La invitación ha superado su plazo de validez.'
                                }
                            });

                            asignacion = null;

                        } else {

                            // 5. Comprobar si ya existe un enlace activo
                            const tokenActivo =
                                await tx.invitaciones_lanzadores.findFirst({
                                    where: {
                                        asignacion_id: asignacion.id,
                                        fecha_utilizacion: null,
                                        fecha_invalidacion: null
                                    }
                                });


                            if (tokenActivo) {

                                if (!permitirReenvio) {
                                    throw new ConflictException(
                                        'Ya existe una invitación pendiente para este lanzador.'
                                    );
                                }

                                // El enlace anterior deja de funcionar.
                                // También se invalidan sus verificaciones temporales.
                                await tx.verificaciones_invitaciones_lanzadores.updateMany({
                                    where: {
                                        invitacion_id: tokenActivo.id,
                                        fecha_utilizacion: null,
                                        fecha_invalidacion: null
                                    },
                                    data: {
                                        fecha_invalidacion: ahora
                                    }
                                });

                                await tx.invitaciones_lanzadores.updateMany({
                                    where: {
                                        id: tokenActivo.id,
                                        fecha_utilizacion: null,
                                        fecha_invalidacion: null
                                    },
                                    data: {
                                        fecha_invalidacion: ahora
                                    }
                                });
                            }

                            // Si el enlace anterior fue invalidado tras un problema de envío, se reutiliza la asignación pendiente
                            esReintento = true;
                        }
                    }

                    // 6. Crear una asignación únicamente si hace falta
                    if (!asignacion) {
                        asignacion = await tx.asignaciones_lanzadores.create({
                            data: {
                                administrador_id: administradorId,
                                lanzador_id: lanzador.id,
                                estado: 'pendiente',
                                fecha_invitacion: ahora,
                                fecha_caducidad: nuevaCaducidad
                            }
                        });
                    }

                    // El reintento conserva la caducidad original
                    const fechaCaducidad = asignacion.fecha_caducidad;

                    // 7. Crear un nuevo enlace de un solo uso
                    const invitacion =
                        await tx.invitaciones_lanzadores.create({
                            data: {
                                asignacion_id: asignacion.id,
                                token_hash: tokenHash,
                                fecha_creacion: ahora,
                                fecha_caducidad: fechaCaducidad,
                                estado_envio: 'preparado'
                            }
                        });

                    // 8. Registrar la creación o el reintento
                    await tx.historial_asignaciones.create({
                        data: {
                            asignacion_id: asignacion.id,
                            actor_usuario_id: administradorId,
                            evento: esReintento
                                ? 'invitacion_reenviada'
                                : 'invitacion_creada',
                            estado_anterior: esReintento
                                ? 'pendiente'
                                : null,
                            estado_nuevo: 'pendiente',
                            descripcion: esReintento
                                ? 'Nuevo intento de envío de invitación.'
                                : 'Invitación preparada para su envío.'
                        }
                    });

                    return {
                        asignacionId: asignacion.id,
                        invitacionId: invitacion.id,
                        fechaCaducidad
                    };
                }
            );

            // No se almacena ni se envía al navegador el token original
            return {
                ...resultado,
                token,
                nombre,
                correo
            };

        } catch (error) {
            if (
                error instanceof BadRequestException ||
                error instanceof ConflictException ||
                error instanceof ForbiddenException
            ) {
                throw error;
            }

            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'P2002'
            ) {
                throw new ConflictException(
                    'Ya existe una asignación o un lanzador con estos datos.'
                );
            }

            this.logger.error(
                'Error al preparar una invitación',
                error instanceof Error ? error.stack : String(error)
            );

            throw new InternalServerErrorException(
                'No se ha podido preparar la invitación.'
            );
        }
    }

    // --------------------------------------------------
    // 3. Crear y enviar una invitación mediante Brevo
    // --------------------------------------------------

    async crearYEnviarInvitacion(
        administradorId: string,
        correoAdministrador: string,
        datos: CrearInvitacionDto,
        origen?: string,
        permitirReenvio = false,
        asignacionReenvioId?: string
    ) {
        // Impide crear invitaciones sin tener preparado el recorrido público de aceptación
        if (
            this.config.get<string>('HABILITAR_ENVIO_INVITACIONES')
            !== 'true'
        ) {
            throw new ServiceUnavailableException(
                'El envío de invitaciones todavía no está habilitado.'
            );
        }

        const frontendUrl = obtenerUrlBackoffice(
            this.config,
            origen
        );

        // Crea la asignación, el token y el historial
        const invitacion = await this.prepararInvitacion(
            administradorId,
            correoAdministrador,
            datos,
            permitirReenvio,
            asignacionReenvioId
        );

        // URL de la pantalla de invitaciones
        const enlace = new URL(
            '/invitacion-lanzador',
            frontendUrl
        );

        enlace.searchParams.set('token', invitacion.token);

        let messageId: string;

        try {
            // Solicita el envío a Brevo
            messageId =
                await this.correoService.enviarInvitacionLanzador(
                    invitacion.correo,
                    invitacion.nombre,
                    enlace.toString()
                );

        } catch (error) {

            // Si Brevo no confirma el envío, se invalida el token.
            // Pero se conserva el historial para auditoría.
            // No se puede asegurar si Brevo recibió la petición.
            // Se invalida el enlace, pero se diferencia el resultado del correo con una revocación.
            try {
                await this.prisma.invitaciones_lanzadores.update({
                    where: {
                        id: invitacion.invitacionId
                    },
                    data: {
                        estado_envio: 'incierto',
                        fecha_invalidacion: new Date()
                    }
                });

            } catch (actualizacionError) {
                this.logger.error(
                    'No se ha podido invalidar el token tras un error de Brevo.',
                    actualizacionError instanceof Error
                        ? actualizacionError.stack
                        : String(actualizacionError)
                );
            }

            this.logger.error(
                'Brevo no ha confirmado el envío de la invitación.',
                error instanceof Error ? error.message : String(error)
            );

            throw new ServiceUnavailableException(
                'No se ha podido confirmar el envío de la invitación.'
            );
        }

        // Brevo ha aceptado la solicitud.
        // Esto todavía no confirma la entrega al destinatario.
        try {
            await this.prisma.invitaciones_lanzadores.update({
                where: {
                    id: invitacion.invitacionId
                },
                data: {
                    estado_envio: 'aceptado_por_brevo'
                }
            });

        } catch (error) {
            this.logger.error(
                'Brevo ha aceptado el correo, pero no se ha podido actualizar su estado.',
                error instanceof Error ? error.stack : String(error)
            );

            throw new InternalServerErrorException(
                'El correo se ha solicitado, pero no se ha podido confirmar su registro.'
            );
        }

        return {
            asignacionId: invitacion.asignacionId,
            estado: 'pendiente',
            correoSolicitado: true,
            mensaje: 'Brevo ha aceptado la solicitud de envío.',
            messageId
        };
    }



    // --------------------------------------------------
    // 4. Retirar una invitación pendiente
    // --------------------------------------------------

    async retirarInvitacion(
        administradorId: string,
        asignacionId: string
    ) {
        return this.prisma.$transaction(async (tx) => {

            await bloquearCuentaActiva(tx, administradorId);

            // Impedir la retirada de invitaciones mientras exista una activación de despedida en curso
            await comprobarAccesoPrivadoPermitido(
                tx,
                administradorId
            );

            const ahora = new Date();

            // Modificar exclusivamente una asignación pendiente que pertenezca al administrador
            const resultado =
                await tx.asignaciones_lanzadores.updateMany({
                    where: {
                        id: asignacionId,
                        administrador_id: administradorId,
                        estado: 'pendiente'
                    },
                    data: {
                        estado: 'revocada',
                        fecha_revocacion: ahora,
                        updated_at: ahora
                    }
                });

            if (resultado.count !== 1) {
                throw new ConflictException(
                    'La invitación ya no está pendiente o no existe.'
                );
            }

            // Localizar las invitaciones de esta asignación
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

            // Invalidar los códigos y las credenciales temporales todavía disponibles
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

            // Invalidar los enlaces pendientes de uso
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

            // Conservar la trazabilidad de la retirada
            await tx.historial_asignaciones.create({
                data: {
                    asignacion_id: asignacionId,
                    actor_usuario_id: administradorId,
                    evento: 'invitacion_retirada',
                    estado_anterior: 'pendiente',
                    estado_nuevo: 'revocada',
                    descripcion:
                        'El administrador ha retirado la invitación.'
                }
            });

            return {
                estado: 'revocada',
                mensaje: 'La invitación se ha retirado correctamente.'
            };
        });
    }

    // --------------------------------------------------
    // 5. Revocar una autorización aceptada
    // --------------------------------------------------

    async revocarAutorizacion(
        administradorId: string,
        asignacionId: string
    ) {
        return this.prisma.$transaction(async (tx) => {

            await bloquearCuentaActiva(tx, administradorId);

            // Impedir la revocación de autorizaciones desde la cuenta del titular mientras exista una activación en curso
            await comprobarAccesoPrivadoPermitido(
                tx,
                administradorId
            );

            const ahora = new Date();

            // El administrador solo puede revocar autorizaciones aceptadas de su propia cuenta
            const resultado =
                await tx.asignaciones_lanzadores.updateMany({
                    where: {
                        id: asignacionId,
                        administrador_id: administradorId,
                        estado: 'aceptada'
                    },
                    data: {
                        estado: 'revocada',
                        fecha_revocacion: ahora,
                        updated_at: ahora
                    }
                });

            if (resultado.count !== 1) {
                throw new ConflictException(
                    'La autorización ya no está aceptada o no existe.'
                );
            }

            // Invalidar los enlaces de acceso pendientes de esta autorización.
            // Los enlaces de otras asignaciones del lanzador no se modifican.
            await tx.credenciales_acceso_lanzadores.updateMany({
                where: {
                    asignacion_id: asignacionId,
                    utilizado_en: null,
                    invalidado_en: null
                },
                data: {
                    invalidado_en: ahora
                }
            });

            // Revocar inmediatamente las sesiones de esta autorización.
            // No se revocan las sesiones pertenecientes a otras asignaciones.
            await tx.sesiones_lanzadores.updateMany({
                where: {
                    asignacion_id: asignacionId,
                    revocado_en: null
                },
                data: {
                    revocado_en: ahora
                }
            });

            // Registrar el cambio sin eliminar la asignación
            await tx.historial_asignaciones.create({
                data: {
                    asignacion_id: asignacionId,
                    actor_usuario_id: administradorId,
                    evento: 'autorizacion_revocada',
                    estado_anterior: 'aceptada',
                    estado_nuevo: 'revocada',
                    descripcion:
                        'El administrador ha revocado la autorización.'
                }
            });

            return {
                estado: 'revocada',
                activacionCancelada: false,
                mensaje: 'La autorización se ha revocado correctamente.'
            };

        });
    }

    // --------------------------------------------------
    // 6. Reenviar una invitación pendiente o caducada
    // --------------------------------------------------
    async reenviarInvitacion(
        administradorId: string,
        correoAdministrador: string,
        asignacionId: string,
        origen?: string
    ) {
        const asignacion =
            await this.prisma.$transaction(async tx => {

                await bloquearCuentaActiva(
                    tx,
                    administradorId
                );

                await comprobarAccesoPrivadoPermitido(
                    tx,
                    administradorId
                );

                return tx.asignaciones_lanzadores.findFirst({

                    where: {
                        id: asignacionId,
                        administrador_id: administradorId
                    },

                    select: {

                        estado: true,

                        fecha_caducidad: true,

                        lanzadores: {

                            select: {
                                nombre: true,
                                correo: true
                            }
                        }
                    }
                });

            }, {
                isolationLevel: 'ReadCommitted'
            });

        if (!asignacion) {
            throw new NotFoundException(
                'No se ha encontrado la asignación.'
            );
        }

        if (
            !['pendiente', 'caducada'].includes(asignacion.estado)
        ) {
            throw new ConflictException(
                'Esta asignación no permite reenviar invitaciones.'
            );
        }

        const permitirReenvio =
            asignacion.estado === 'pendiente' &&
            asignacion.fecha_caducidad > new Date();

        return this.crearYEnviarInvitacion(
            administradorId,
            correoAdministrador,
            {
                nombre: asignacion.lanzadores.nombre,
                correo: asignacion.lanzadores.correo
            },
            origen,
            permitirReenvio,
            asignacionId
        );
    }

    // --------------------------------------------------
    // 7. Actualizar invitaciones que han caducado
    // --------------------------------------------------

    private async actualizarCaducidades(
        administradorId: string
    ): Promise<void> {

        const ahora = new Date();

        const pendientesCaducadas =
            await this.prisma.asignaciones_lanzadores.findMany({
                where: {
                    administrador_id: administradorId,
                    estado: 'pendiente',
                    fecha_caducidad: {
                        lte: ahora
                    }
                },
                select: {
                    id: true
                }
            });

        for (const asignacion of pendientesCaducadas) {

            await this.prisma.$transaction(async (tx) => {

                await bloquearCuentaActiva(tx, administradorId);
                // Impedir modificaciones de las asignaciones desde el panel del titular mientras exista una activación en curso
                await comprobarAccesoPrivadoPermitido(
                    tx,
                    administradorId
                );

                // Actualización condicionada para evitar registrar dos veces la misma caducidad
                const resultado =
                    await tx.asignaciones_lanzadores.updateMany({
                        where: {
                            id: asignacion.id,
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

                if (resultado.count !== 1) {
                    return;
                }

                const invitaciones =
                    await tx.invitaciones_lanzadores.findMany({
                        where: {
                            asignacion_id: asignacion.id
                        },
                        select: {
                            id: true
                        }
                    });

                const ids = invitaciones.map(
                    invitacion => invitacion.id
                );

                if (ids.length > 0) {
                    await tx.verificaciones_invitaciones_lanzadores.updateMany({
                        where: {
                            invitacion_id: { in: ids },
                            fecha_utilizacion: null,
                            fecha_invalidacion: null
                        },
                        data: {
                            fecha_invalidacion: ahora
                        }
                    });
                }

                await tx.invitaciones_lanzadores.updateMany({
                    where: {
                        asignacion_id: asignacion.id,
                        fecha_utilizacion: null,
                        fecha_invalidacion: null
                    },
                    data: {
                        fecha_invalidacion: ahora
                    }
                });

                await tx.historial_asignaciones.create({
                    data: {
                        asignacion_id: asignacion.id,
                        actor_usuario_id: null,
                        evento: 'invitacion_caducada',
                        estado_anterior: 'pendiente',
                        estado_nuevo: 'caducada',
                        descripcion:
                            'La invitación ha superado los siete días de validez.'
                    }
                });
            });
        }
    }



    // --------------------------------------------------
    // 8. Acceso temporal de lanzadores, separado de invitaciones
    // --------------------------------------------------

    private readonly respuestaAccesoGenerica = {
        mensaje: 'Si el correo tiene autorizaciones vigentes, recibirás un código de verificación de 8 dígitos.'
    };


    private readonly duracionCodigoAccesoMs = 10 * 60 * 1000;
    private readonly duracionSeleccionMs = 10 * 60 * 1000;
    private readonly duracionSesionMs = 60 * 60 * 1000;

    // Estados que impiden crear otra solicitud de activación
    private readonly estadosActivacionEnCurso = [
        'pendiente_validacion',
        'periodo_seguridad',
        'en_procesamiento',
        'con_incidencias'
    ];


    private hashTokenAcceso(token: string): string {
        return createHash('sha256').update(token).digest('hex');
    }

    private hashCodigoAcceso(credencialId: string, codigo: string): string {
        const secreto = this.config.getOrThrow<string>('CODIGOS_VERIFICACION_SECRET');
        if (!/^[a-f0-9]{64}$/i.test(secreto)) {
            throw new InternalServerErrorException('Configuración de verificación incorrecta.');
        }
        return createHmac('sha256', Buffer.from(secreto, 'hex'))
            .update(`acceso-lanzador:${credencialId}:${codigo}`)
            .digest('hex');
    }

    private tokenValido(token: string | undefined): token is string {
        return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
    }

    // Se aplicará también a cada acción futura de solicitud y confirmación.
    // No comprobar fecha_caducidad de una asignación aceptada.
    // Esa fecha limita la invitación, no la autorización aceptada.
    private async obtenerAutorizacionesHabilitadas(lanzadorId: string) {
        const lanzador = await this.prisma.lanzadores.findUnique({
            where: { id: lanzadorId },
            select: { id: true, usuario_id: true }
        });
        if (!lanzador) return [];

        // Comprobar el estado de la cuenta vinculada y la vigencia de su correo verificado
        const identidadesHabilitadas =
            await obtenerIdentidadesLanzadoresHabilitadas(
                this.prisma,
                [lanzador.id]
            );

        if (!identidadesHabilitadas.has(lanzador.id)) {
            return [];
        }

        const asignaciones = await this.prisma.asignaciones_lanzadores.findMany({
            where: { lanzador_id: lanzadorId, estado: 'aceptada' },
            select: { id: true, administrador_id: true }
        });
        if (asignaciones.length === 0) return [];

        const titulares = await this.prisma.cuentas.findMany({
            where: {
                id: { in: asignaciones.map(a => a.administrador_id) },
                rol: 'administrador',
                estado: 'activa'
            },
            select: { id: true, nombre: true, apellidos: true }
        });
        const titularesPorId = new Map(titulares.map(c => [c.id, c]));

        return asignaciones.flatMap(asignacion => {
            if (lanzador.usuario_id === asignacion.administrador_id) return [];
            const titular = titularesPorId.get(asignacion.administrador_id);
            return titular ? [{
                asignacionId: asignacion.id,
                administradorId: titular.id,
                administradorNombre: `${titular.nombre} ${titular.apellidos ?? ''}`.trim()
            }] : [];
        });
    }

    // Comprobar que el correo del lanzador sigue vigente después de bloquear su registro
    private async comprobarCorreoLanzadorVigente(
        tx: Prisma.TransactionClient,
        lanzadorId: string,
        correo: string
    ): Promise<boolean> {

        const lanzador = await tx.lanzadores.findFirst({
            where: {
                id: lanzadorId,
                correo: correo.trim().toLowerCase()
            },
            select: {
                id: true
            }
        });

        if (!lanzador) {
            return false;
        }

        const identidadesHabilitadas =
            await obtenerIdentidadesLanzadoresHabilitadas(
                tx,
                [lanzador.id]
            );

        return identidadesHabilitadas.has(lanzador.id);
    }


    // Petición pública: nunca revelar si el correo está registrado por tema de privacidad de datos
    async solicitarAccesoComoLanzador(correo: string) {
        const correoNormalizado = correo.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(correoNormalizado)) {
            throw new BadRequestException('Introduce un correo electrónico válido.');
        }

        // Si hay identidades duplicadas con el mismo correo, no elegir una arbitrariamente
        const candidatos = await this.prisma.lanzadores.findMany({
            where: { correo: correoNormalizado },
            select: { id: true, correo: true, nombre: true },
            take: 2
        });
        if (candidatos.length !== 1) return this.respuestaAccesoGenerica;
        const lanzador = candidatos[0];

        const autorizaciones = await this.obtenerAutorizacionesHabilitadas(lanzador.id);
        if (autorizaciones.length === 0) return this.respuestaAccesoGenerica;

        const ahora = new Date();

        // Acceso mediante código de ocho dígitos, independientemente del número de administradores autorizados
        const codigo = randomInt(0, 100_000_000)
            .toString()
            .padStart(8, '0');

        const credencialId = randomUUID();
        const finalidad = 'verificacion_correo';

        // El código de acceso caduca a los diez minutos
        const caducaEn = new Date(
            ahora.getTime() + this.duracionCodigoAccesoMs
        );



        // Bloquear el registro del lanzador para serializar solicitudes concurrentes e impedir crear credenciales duplicadas
        const emitida = await this.prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM public.lanzadores WHERE id = ${lanzador.id}::uuid FOR UPDATE`;

            // Comprobar otra vez el correo antes de generar una credencial de acceso
            if (!await this.comprobarCorreoLanzadorVigente(
                tx,
                lanzador.id,
                correoNormalizado
            )) {
                return false;
            }

            // Contabilizar solo las credenciales que generan un envío de correo
            const ultimaSolicitud = await tx.credenciales_acceso_lanzadores.findFirst({
                where: {
                    lanzador_id: lanzador.id,
                    finalidad: {
                        in: ['verificacion_correo', 'acceso_titular']
                    }
                },
                orderBy: { creado_en: 'desc' },
                select: { creado_en: true }
            });

            // Limitar los envíos solicitados durante la última hora
            const solicitudesHora = await tx.credenciales_acceso_lanzadores.count({
                where: {
                    lanzador_id: lanzador.id,
                    finalidad: {
                        in: ['verificacion_correo', 'acceso_titular']
                    },
                    creado_en: {
                        gte: new Date(ahora.getTime() - 60 * 60 * 1000)
                    }
                }
            });


            // Contar los intentos fallidos acumulados entre los códigos emitidos durante la última hora, aunque ya estén invalidados
            const intentosUltimaHora =
                await tx.credenciales_acceso_lanzadores.aggregate({
                    where: {
                        lanzador_id: lanzador.id,
                        finalidad: 'verificacion_correo',
                        creado_en: {
                            gte: new Date(ahora.getTime() - 60 * 60 * 1000)
                        }
                    },
                    _sum: {
                        intentos_fallidos: true
                    }
                });

            if (
                solicitudesHora >= 3 ||
                (intentosUltimaHora._sum.intentos_fallidos ?? 0) >= 7 ||
                (
                    ultimaSolicitud &&
                    ultimaSolicitud.creado_en.getTime() >
                    ahora.getTime() - 60_000
                )
            ) {
                return false;
            }

            // Invalidar los códigos anteriores, las credenciales de selección pendientes y los antiguos enlaces de acceso del lanzador.
            // No se modifican las invitaciones iniciales ni las sesiones activas.
            await tx.credenciales_acceso_lanzadores.updateMany({
                where: {
                    lanzador_id: lanzador.id,
                    finalidad: {
                        in: [
                            'verificacion_correo',
                            'seleccion_titular',
                            'acceso_titular'
                        ]
                    },
                    utilizado_en: null,
                    invalidado_en: null
                },
                data: { invalidado_en: ahora }
            });


            // La asignación se determinará después de verificar el correo.
            await tx.credenciales_acceso_lanzadores.create({
                data: {
                    id: credencialId,
                    lanzador_id: lanzador.id,
                    asignacion_id: null,
                    finalidad,
                    codigo_hash: this.hashCodigoAcceso(credencialId, codigo),
                    token_hash: null,
                    creado_en: ahora,
                    caduca_en: caducaEn
                }
            });
            return true;
        });
        if (!emitida) return this.respuestaAccesoGenerica;


        try {
            // Enviar siempre un código de acceso mediante Brevo.
            // No se envían enlaces para acceder como lanzador.
            await this.correoService.enviarCodigoAccesoLanzador(
                lanzador.correo,
                lanzador.nombre,
                codigo
            );

        } catch (error) {

            // Brevo podría haber recibido la solicitud
            await this.prisma.credenciales_acceso_lanzadores.updateMany({
                where: { id: credencialId, utilizado_en: null, invalidado_en: null },
                data: { invalidado_en: new Date() }
            });
            this.logger.error('Error al enviar acceso de lanzador por Brevo',
                error instanceof Error ? error.message : String(error));
        }
        return this.respuestaAccesoGenerica;
    }


    // Código de ocho dígitos que comprueba la identidad del lanzador.
    // Se utiliza independientemente del número de administradores autorizados.
    // No crea todavía una sesión de actuación.
    async verificarCodigoAccesoComoLanzador(correo: string, codigo: string) {
        if (!/^\d{8}$/.test(codigo)) {
            throw new BadRequestException('El código debe contener ocho dígitos.');
        }
        const candidatos = await this.prisma.lanzadores.findMany({
            where: { correo: correo.trim().toLowerCase() },
            select: { id: true },
            take: 2
        });
        if (candidatos.length !== 1) {
            throw new UnauthorizedException('Código incorrecto o caducado.');
        }
        const lanzador = candidatos[0];
        const ahora = new Date();
        let tokenSeleccion: string | null = null;

        await this.prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM public.lanzadores WHERE id = ${lanzador.id}::uuid FOR UPDATE`;

            // Comprobar que el correo utilizado para verificar el código sigue vigente
            if (!await this.comprobarCorreoLanzadorVigente(
                tx,
                lanzador.id,
                correo
            )) {
                throw new UnauthorizedException(
                    'Código incorrecto o caducado.'
                );
            }

            // Bloquear la verificación si se han acumulado siete fallos entre los códigos emitidos durante la última hora
            const intentosUltimaHora =
                await tx.credenciales_acceso_lanzadores.aggregate({
                    where: {
                        lanzador_id: lanzador.id,
                        finalidad: 'verificacion_correo',
                        creado_en: {
                            gte: new Date(ahora.getTime() - 60 * 60 * 1000)
                        }
                    },
                    _sum: {
                        intentos_fallidos: true
                    }
                });

            if ((intentosUltimaHora._sum.intentos_fallidos ?? 0) >= 7) {
                throw new UnauthorizedException(
                    'Código incorrecto o caducado.'
                );
            }

            const credencial = await tx.credenciales_acceso_lanzadores.findFirst({
                where: {
                    lanzador_id: lanzador.id,
                    finalidad: 'verificacion_correo',
                    utilizado_en: null,
                    invalidado_en: null
                },
                orderBy: { creado_en: 'desc' }
            });
            if (
                !credencial || credencial.caduca_en <= ahora ||
                credencial.intentos_fallidos >= 7 || !credencial.codigo_hash
            ) throw new UnauthorizedException('Código incorrecto o caducado.');

            const esperado = Buffer.from(credencial.codigo_hash, 'hex');
            const recibido = Buffer.from(this.hashCodigoAcceso(credencial.id, codigo), 'hex');
            if (esperado.length !== recibido.length || !timingSafeEqual(esperado, recibido)) {
                const intentos = credencial.intentos_fallidos + 1;
                await tx.credenciales_acceso_lanzadores.update({
                    where: { id: credencial.id },
                    data: {
                        intentos_fallidos: intentos,
                        ...(intentos >= 7 ? { invalidado_en: ahora } : {})
                    }
                });

                return;
            }

            const resultado = await tx.credenciales_acceso_lanzadores.updateMany({
                where: { id: credencial.id, utilizado_en: null, invalidado_en: null },
                data: { utilizado_en: ahora, verificado_en: ahora }
            });
            if (resultado.count !== 1) return;

            await tx.credenciales_acceso_lanzadores.updateMany({
                where: {
                    lanzador_id: lanzador.id,
                    finalidad: 'seleccion_titular',
                    utilizado_en: null,
                    invalidado_en: null
                },
                data: { invalidado_en: ahora }
            });
            const nuevoToken = randomBytes(32).toString('hex');
            await tx.credenciales_acceso_lanzadores.create({
                data: {
                    lanzador_id: lanzador.id,
                    finalidad: 'seleccion_titular',
                    token_hash: this.hashTokenAcceso(nuevoToken),
                    creado_en: ahora,
                    caduca_en: new Date(ahora.getTime() + this.duracionSeleccionMs)
                }
            });
            tokenSeleccion = nuevoToken;
        });

        if (!tokenSeleccion) throw new UnauthorizedException('Código incorrecto o caducado.');
        const autorizaciones = await this.obtenerAutorizacionesHabilitadas(lanzador.id);
        if (autorizaciones.length === 0) {
            throw new ForbiddenException('No hay autorizaciones disponibles.');
        }
        return { tokenSeleccion, administradores: autorizaciones };
    }


    // Seleccionar el administrador con el que actuará el lanzador.
    // La selección será automática si solo tiene una autorización vigente.
    // Si tiene varias autorizaciones, deberá elegir un administrador.
    // No se envían enlaces adicionales por correo.
    // La selección crea una sesión, pero no inicia ni confirma activaciones.

    async seleccionarAdministradorAccesoLanzador(
        tokenSeleccion: string,
        asignacionId: string
    ) {

        if (!this.tokenValido(tokenSeleccion)) {
            throw new UnauthorizedException(
                'La verificación ha caducado o no es válida.'
            );
        }

        // Localizar la credencial temporal obtenida al verificar el código
        const credencial = await this.prisma.credenciales_acceso_lanzadores.findFirst({
            where: {
                token_hash: this.hashTokenAcceso(tokenSeleccion),
                finalidad: 'seleccion_titular',
                utilizado_en: null,
                invalidado_en: null,
                caduca_en: { gt: new Date() }
            }
        });

        if (!credencial) {
            throw new UnauthorizedException(
                'La verificación ha caducado o no es válida.'
            );
        }

        // Comprobar que el administrador seleccionado pertenece a las autorizaciones habilitadas del lanzador
        const habilitadas = await this.obtenerAutorizacionesHabilitadas(
            credencial.lanzador_id
        );

        const seleccionada = habilitadas.find(
            a => a.asignacionId === asignacionId
        );

        if (!seleccionada) {
            throw new ForbiddenException(
                'La autorización no está disponible.'
            );
        }

        // Generar el token original de la nueva sesión.
        // Postgre almacenará únicamente su hash.
        const tokenSesion = randomBytes(32).toString('hex');

        return this.prisma.$transaction(async tx => {

            // Bloquear el registro del lanzador para impedir la creación concurrente de varias sesiones
            await tx.$queryRaw`
            SELECT id
            FROM public.lanzadores
            WHERE id = ${credencial.lanzador_id}::uuid
            FOR UPDATE
        `;

            const lanzador = await tx.lanzadores.findUnique({
                where: {
                    id: credencial.lanzador_id
                },
                select: {
                    id: true,
                    usuario_id: true
                }
            });

            if (!lanzador) {
                throw new UnauthorizedException(
                    'El acceso ya no está disponible.'
                );
            }

            // Coordinar el inicio de sesión con los cambios de estado de la cuenta del titular y del lanzador
            const { titularActiva, estadoLanzador } = await bloquearCuentas(
                tx,
                seleccionada.administradorId,
                lanzador.usuario_id
            );

            // Volver a comprobar la identidad del lanzador dentro de la transacción
            const identidadesHabilitadas =
                await obtenerIdentidadesLanzadoresHabilitadas(
                    tx,
                    [lanzador.id]
                );

            if (
                !titularActiva ||
                !identidadesHabilitadas.has(lanzador.id) ||
                (
                    lanzador.usuario_id !== null &&
                    estadoLanzador !== 'activa'
                ) ||
                lanzador.usuario_id === seleccionada.administradorId
            ) {
                throw new ForbiddenException(
                    'La autorización ya no está habilitada.'
                );
            }

            // Una revocación concurrente debe tener preferencia
            await tx.$queryRaw`
            SELECT id
            FROM public.asignaciones_lanzadores
            WHERE id = ${asignacionId}::uuid
            FOR UPDATE
        `;

            // Volver a comprobar la asignación dentro de la transacción
            const asignacion = await tx.asignaciones_lanzadores.findFirst({
                where: {
                    id: asignacionId,
                    lanzador_id: lanzador.id,
                    administrador_id: seleccionada.administradorId,
                    estado: 'aceptada'
                },
                select: {
                    id: true
                }
            });

            if (!asignacion) {
                throw new ForbiddenException(
                    'La autorización ya no está habilitada.'
                );
            }

            // Comprobar el estado y el rol actual del administrador
            const administrador = await tx.cuentas.findFirst({
                where: {
                    id: seleccionada.administradorId,
                    rol: 'administrador',
                    estado: 'activa'
                },
                select: {
                    id: true,
                    nombre: true,
                    apellidos: true
                }
            });

            if (!administrador) {
                throw new ForbiddenException(
                    'La cuenta ya no está habilitada.'
                );
            }

            // Calcular las fechas después de obtener los bloqueos
            const ahora = new Date();

            const caducaEn = new Date(
                ahora.getTime() + this.duracionSesionMs
            );

            // Consumir la credencial temporal de selección.
            // Solo puede utilizarse una vez y antes de su caducidad.
            const consumo = await tx.credenciales_acceso_lanzadores.updateMany({
                where: {
                    id: credencial.id,
                    lanzador_id: lanzador.id,
                    finalidad: 'seleccion_titular',
                    utilizado_en: null,
                    invalidado_en: null,
                    caduca_en: { gt: ahora }
                },
                data: {
                    utilizado_en: ahora
                }
            });

            if (consumo.count !== 1) {
                throw new UnauthorizedException(
                    'La verificación ha caducado o ya se ha utilizado.'
                );
            }

            // Invalidar los antiguos enlaces de acceso pendientes.
            // No afecta a los enlaces de aceptación de invitaciones.
            await tx.credenciales_acceso_lanzadores.updateMany({
                where: {
                    lanzador_id: lanzador.id,
                    finalidad: 'acceso_titular',
                    utilizado_en: null,
                    invalidado_en: null
                },
                data: {
                    invalidado_en: ahora
                }
            });

            // Revocar las sesiones anteriores de este lanzador.
            // Solo puede mantener una sesión activa.
            await tx.sesiones_lanzadores.updateMany({
                where: {
                    lanzador_id: lanzador.id,
                    revocado_en: null
                },
                data: {
                    revocado_en: ahora
                }
            });

            // Crear la nueva sesión vinculada al administrador seleccionado
            await tx.sesiones_lanzadores.create({
                data: {
                    lanzador_id: lanzador.id,
                    asignacion_id: asignacion.id,
                    token_hash: this.hashTokenAcceso(tokenSesion),
                    creado_en: ahora,
                    caduca_en: caducaEn
                }
            });

            // Devolver únicamente la sesión y el administrador autorizado.
            // No se devuelven destinatarios ni mensajes privados por privacidad de datos.
            return {
                tokenSesion,
                caducaEn,
                administradorId: administrador.id,
                administradorNombre:
                    `${administrador.nombre} ${administrador.apellidos ?? ''}`.trim()
            };
        });
    }

    // OJO: antiguo acceso mediante enlace de un solo uso.
    // Se conserva temporalmente para rechazar enlaces de acceso anteriores por tema de seguridad.
    // El acceso del lanzador ahora se realiza mediante código de ocho dígitos.
    // No confundir con los enlaces de aceptación de invitaciones iniciales.
    // Quitarlo dentro de unos días que los enlaces ya no servirán

    async canjearEnlaceAccesoLanzador(_token: string) {

        throw new UnauthorizedException(
            'El acceso mediante enlace ya no está disponible. ' +
            'Solicita un código de verificación.'
        );
    }

    // Solo devuelve identidad y ámbito autorizados, pero ni contactos ni mensajes
    async obtenerSesionLanzador(tokenSesion?: string) {
        if (!this.tokenValido(tokenSesion)) throw new UnauthorizedException('Sesión de lanzador no válida.');
        const sesion = await this.prisma.sesiones_lanzadores.findUnique({
            where: { token_hash: this.hashTokenAcceso(tokenSesion) }
        });
        if (!sesion || sesion.revocado_en || sesion.caduca_en <= new Date()) {
            throw new UnauthorizedException('La sesión ha caducado o no está disponible.');
        }
        const habilitadas = await this.obtenerAutorizacionesHabilitadas(sesion.lanzador_id);
        const autorizacion = habilitadas.find(a => a.asignacionId === sesion.asignacion_id);
        if (!autorizacion) {
            await this.prisma.sesiones_lanzadores.updateMany({
                where: { id: sesion.id, revocado_en: null },
                data: { revocado_en: new Date() }
            });
            throw new UnauthorizedException('La autorización ya no está habilitada.');
        }
        const actualizacion = await this.prisma.sesiones_lanzadores.updateMany({
            where: { id: sesion.id, revocado_en: null, caduca_en: { gt: new Date() } },
            data: { ultimo_uso_en: new Date() }
        });
        if (actualizacion.count !== 1) throw new UnauthorizedException('Sesión no válida.');
        return {
            administradorId: autorizacion.administradorId,
            administradorNombre: autorizacion.administradorNombre,
            caducaEn: sesion.caduca_en
        };
    }

    // Renunciar voluntariamente a la autorización de la sesión actual
    async renunciarAutorizacionLanzador(
        confirmaRenuncia: boolean,
        tokenSesion?: string
    ) {

        // Exigir una sesión válida y una confirmación expresa
        if (!this.tokenValido(tokenSesion)) {
            throw new UnauthorizedException(
                'Sesión de lanzador no válida.'
            );
        }

        if (confirmaRenuncia !== true) {
            throw new BadRequestException(
                'Debes confirmar expresamente la renuncia a la autorización.'
            );
        }

        return this.prisma.$transaction(async tx => {

            // Comprobar la identidad, la asignación y la sesión utilizando los bloqueos existentes
            const contexto =
                await this.comprobarSesionParaActivacion(
                    tx,
                    tokenSesion
                );

            const ahora = new Date();

            // Identificar al actor cuando dispone de una identidad vinculada
            const lanzador = await tx.lanzadores.findUnique({
                where: {
                    id: contexto.lanzadorId
                },
                select: {
                    usuario_id: true
                }
            });

            if (!lanzador) {
                throw new UnauthorizedException(
                    'La identidad del lanzador no está disponible.'
                );
            }

            // Modificar exclusivamente la autorización correspondiente a la sesión
            const resultado =
                await tx.asignaciones_lanzadores.updateMany({
                    where: {
                        id: contexto.asignacionId,
                        administrador_id: contexto.administradorId,
                        lanzador_id: contexto.lanzadorId,
                        estado: 'aceptada'
                    },
                    data: {
                        estado: 'renunciada',
                        updated_at: ahora
                    }
                });

            if (resultado.count !== 1) {
                throw new ConflictException(
                    'La autorización ya no está disponible para renunciar.'
                );
            }

            // Invalidar las credenciales pendientes de esta asignación
            await tx.credenciales_acceso_lanzadores.updateMany({
                where: {
                    asignacion_id: contexto.asignacionId,
                    lanzador_id: contexto.lanzadorId,
                    utilizado_en: null,
                    invalidado_en: null
                },
                data: {
                    invalidado_en: ahora
                }
            });

            // Revocar las sesiones correspondientes a la autorización renunciada
            await tx.sesiones_lanzadores.updateMany({
                where: {
                    asignacion_id: contexto.asignacionId,
                    lanzador_id: contexto.lanzadorId,
                    revocado_en: null
                },
                data: {
                    revocado_en: ahora
                }
            });

            // Registrar la renuncia conservando el historial de intervenciones por si hay auditoría
            await tx.historial_asignaciones.create({
                data: {
                    asignacion_id: contexto.asignacionId,
                    actor_usuario_id: lanzador.usuario_id,
                    evento: 'autorizacion_renunciada',
                    estado_anterior: 'aceptada',
                    estado_nuevo: 'renunciada',
                    descripcion:
                        'El lanzador ha renunciado voluntariamente a la autorización.',
                    fecha_evento: ahora
                }
            });

            return {
                estado: 'renunciada',
                activacionCancelada: false,
                mensaje: 'Has renunciado correctamente a esta autorización.'
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    async cerrarSesionLanzador(tokenSesion?: string) {
        if (!this.tokenValido(tokenSesion)) throw new UnauthorizedException('Sesión de lanzador no válida.');
        await this.prisma.sesiones_lanzadores.updateMany({
            where: { token_hash: this.hashTokenAcceso(tokenSesion), revocado_en: null },
            data: { revocado_en: new Date() }
        });
        return { mensaje: 'Sesión cerrada.' };
    }

    // Consultar los contactos lanzadores habilitados de un administrador.
    // Solo se aceptan las asignaciones que ya estaban validadas.
    // Si el lanzador tiene una cuenta propia, esta debe estar activa.
    // El titular no puede actuar como lanzador de su propia cuenta.

    private async obtenerLanzadoresHabilitadosAdministrador(
        administradorId: string,
        db: Pick<
            Prisma.TransactionClient,
            'asignaciones_lanzadores' | '$queryRaw'
        > = this.prisma
    ) {

        const asignaciones =
            await db.asignaciones_lanzadores.findMany({
                where: {
                    administrador_id: administradorId,
                    estado: 'aceptada'
                },
                select: {
                    id: true,
                    lanzador_id: true,
                    lanzadores: {
                        select: {
                            usuario_id: true,
                            correo: true
                        }
                    }
                }
            });

        // Consultar las identidades habilitadas de todos los lanzadores aceptados
        const identidadesHabilitadas =
            await obtenerIdentidadesLanzadoresHabilitadas(
                db,
                asignaciones.map(asignacion => asignacion.lanzador_id)
            );

        // Excluir al titular y a los lanzadores cuya identidad no esté habilitada
        return asignaciones.filter(asignacion => {

            if (asignacion.lanzadores.usuario_id === administradorId) {
                return false;
            }

            return identidadesHabilitadas.has(
                asignacion.lanzador_id
            );
        });
    }

    // Comprobar qué lanzadores pueden confirmar una intervención anterior.
    // La autorización del solicitante no necesita continuar vigente.
    // Comparar las identidades actuales y los datos identificativos congelados para impedir una doble intervención de la misma identidad.
    private async obtenerAsignacionesQuePuedenConfirmar(

        solicitudId: string,

        administradorId: string,

        db: Pick<
            Prisma.TransactionClient,
            '$queryRaw'
        > = this.prisma

    ): Promise<Array<{
        id: string;
        lanzador_id: string;
    }>> {

        return db.$queryRaw<Array<{
            id: string;
            lanzador_id: string;
        }>>`

            SELECT

                segunda.id,

                segunda.lanzador_id

            FROM public.solicitudes_activacion AS solicitud

            JOIN public.cuentas AS titular
                ON titular.id = solicitud.administrador_id

            JOIN public.asignaciones_lanzadores AS primera
                ON primera.id = solicitud.asignacion_solicitante_id

            JOIN public.lanzadores AS solicitante
                ON solicitante.id = primera.lanzador_id

            JOIN public.asignaciones_lanzadores AS segunda
                ON segunda.administrador_id = solicitud.administrador_id

            JOIN public.lanzadores AS validador
                ON validador.id = segunda.lanzador_id

            WHERE solicitud.id = ${solicitudId}::uuid

                AND solicitud.administrador_id =
                    ${administradorId}::uuid

                AND solicitud.estado = 'pendiente_validacion'

                AND solicitud.asignacion_validador_id IS NULL

                AND solicitud.validada_en IS NULL

                AND solicitud.cancelada_en IS NULL

                AND titular.rol = 'administrador'

                AND titular.estado = 'activa'

                AND primera.administrador_id =
                    solicitud.administrador_id

                AND segunda.estado = 'aceptada'

                AND segunda.id <> primera.id

                AND segunda.lanzador_id <> primera.lanzador_id

                AND jsonb_typeof(
                    solicitud.datos_historico_cierre
                ) = 'object'

                AND jsonb_typeof(
                    solicitud.datos_historico_cierre
                    -> 'usuario_id_solicitante'
                ) IN ('string', 'null')

                AND jsonb_typeof(
                    solicitud.datos_historico_cierre
                    -> 'correo_lanzador_solicitante'
                ) = 'string'

                AND NULLIF(
                    btrim(
                        solicitud.datos_historico_cierre
                        ->> 'correo_lanzador_solicitante'
                    ),
                    ''
                ) IS NOT NULL

                AND lower(btrim(validador.correo)) <>
                    lower(btrim(solicitante.correo))

                AND lower(btrim(validador.correo)) <>

                    lower(
                        btrim(
                            solicitud.datos_historico_cierre
                            ->> 'correo_lanzador_solicitante'
                        )
                    )

                AND (

                    validador.usuario_id IS NULL

                    OR (

                        validador.usuario_id <>
                            solicitud.administrador_id

                        AND validador.usuario_id
                            IS DISTINCT FROM solicitante.usuario_id

                        AND validador.usuario_id::text
                            IS DISTINCT FROM (
                                solicitud.datos_historico_cierre
                                ->> 'usuario_id_solicitante'
                            )

                            AND EXISTS (

                                SELECT 1
    
                                FROM public.cuentas AS cuenta_propia
    
                                JOIN auth.users AS usuario
                                    ON usuario.id = cuenta_propia.id
    
                                WHERE cuenta_propia.id =
                                    validador.usuario_id
    
                                AND cuenta_propia.rol = 'administrador'
    
                                AND cuenta_propia.estado = 'activa'
    
                                AND usuario.email_confirmed_at IS NOT NULL
    
                                AND lower(btrim(usuario.email)) = validador.correo
    
                                AND cuenta_propia.correo = validador.correo
                            )
                    )
                )

        `;
    }

    // --------------------------------------------------
    // 9. Consultar el estado de activación del administrador desde una sesión temporal de lanzador.
    // Solo devuelve información operativa autorizada.
    // --------------------------------------------------
    async consultarEstadoActivacionLanzador(tokenSesion?: string) {

        // Comprobar el formato del token
        if (!this.tokenValido(tokenSesion)) {
            throw new UnauthorizedException(
                'Sesión de lanzador no válida.'
            );
        }

        // Reutilizar la comprobación de sesión y autorización existente
        const contexto = await this.obtenerSesionLanzador(tokenSesion);

        // Identificar al lanzador para distinguirlo del segundo lanzador que podría confirmar la solicitud
        const sesion = await this.prisma.sesiones_lanzadores.findUnique({
            where: {
                token_hash: this.hashTokenAcceso(tokenSesion)
            },
            select: {
                lanzador_id: true,
                asignacion_id: true,
                revocado_en: true,
                caduca_en: true
            }
        });

        if (
            !sesion ||
            sesion.revocado_en ||
            sesion.caduca_en <= new Date()
        ) {
            throw new UnauthorizedException(
                'La sesión ha caducado o no está disponible.'
            );
        }

        // Estados que representan una activación en curso.
        // Se corresponden con los estados contemplados por el índice de Postgre
        const estadosEnCurso = this.estadosActivacionEnCurso;

        // Consultar solo las solicitudes del administrador al que pertenece la sesión autorizada
        const solicitud = await this.prisma.solicitudes_activacion.findFirst({
            where: {
                administrador_id: contexto.administradorId,
                estado: {
                    in: estadosEnCurso
                }
            },
            select: {
                id: true,
                estado: true,
                solicitada_en: true,
                validada_en: true,
                procesar_desde: true,
                envios_detenidos_en: true,
                mensaje_general: true,
                informacion_ceremonia: true,
                asignacion_solicitante: {
                    select: {
                        lanzador_id: true
                    }
                }
            },
            orderBy: {
                solicitada_en: 'desc'
            }
        });

        // Si no hay activación en curso, consultar solo el estado de la última solicitud histórica
        const ultimaSolicitud = solicitud
            ? null
            : await this.prisma.solicitudes_activacion.findFirst({
                where: {
                    administrador_id: contexto.administradorId
                },
                select: {
                    id: true,
                    estado: true,
                    solicitada_en: true,
                    finalizada_en: true
                },
                orderBy: {
                    solicitada_en: 'desc'
                }
            });

        // Comprobar la identidad del solicitante, no solo el identificador de su asignación
        const esSolicitante = solicitud
            ? solicitud.asignacion_solicitante.lanzador_id === sesion.lanzador_id
            : false;

        // Comprobar los contactos lanzadores habilitados del administrador
        const lanzadoresHabilitados =
            await this.obtenerLanzadoresHabilitadosAdministrador(
                contexto.administradorId
            );

        // Contabilizar personas distintas, no solo asignaciones
        const lanzadoresDistintos = new Set(
            lanzadoresHabilitados.map(
                asignacion => asignacion.lanzadores.correo.trim().toLowerCase()
            )
        );

        const numeroLanzadoresHabilitados = lanzadoresDistintos.size;

        // Comprobar que la autorización concreta de la sesión sigue habilitada
        const lanzadorActualHabilitado =
            lanzadoresHabilitados.some(

                asignacion =>

                    asignacion.id === sesion.asignacion_id &&

                    asignacion.lanzador_id === sesion.lanzador_id
            );


        // Identificar los posibles validadores sin exigir que el solicitante siga autorizado
        const asignacionesQuePuedenConfirmar =

            solicitud?.estado === 'pendiente_validacion'

                ? await this.obtenerAsignacionesQuePuedenConfirmar(

                    solicitud.id,

                    contexto.administradorId
                )

                : [];

        // Permitir una nueva activación cuando la solicitud anterior tiene sus envíos detenidos
        const permiteNuevaSolicitud =
            solicitud === null ||
            (
                ['en_procesamiento', 'con_incidencias'].includes(solicitud.estado) &&
                solicitud.envios_detenidos_en !== null
            );


        // Exigir dos lanzadores habilitados para iniciar una solicitud y un segundo lanzador habilitado para confirmar una intervención anterior
        const disponeLanzadoresNecesarios =
            permiteNuevaSolicitud
                ? numeroLanzadoresHabilitados >= 2
                : solicitud?.estado === 'pendiente_validacion'
                    ? asignacionesQuePuedenConfirmar.length > 0
                    : true;


        const puedeConfirmar =
            asignacionesQuePuedenConfirmar.some(

                asignacion =>

                    asignacion.id === sesion.asignacion_id &&

                    asignacion.lanzador_id === sesion.lanzador_id
            );

        // Devolver una acción orientativa que deberá comprobarse nuevamente dentro de la transacción correspondiente
        const accionOrientativa =
            !lanzadorActualHabilitado
                ? 'ninguna'
                : permiteNuevaSolicitud
                    ? disponeLanzadoresNecesarios ? 'solicitar' : 'ninguna'
                    : solicitud?.estado === 'pendiente_validacion' && puedeConfirmar
                        ? 'confirmar'
                        : 'ninguna';


        return {
            administradorId: contexto.administradorId,
            administradorNombre: contexto.administradorNombre,

            activacionEnCurso: solicitud !== null,
            estado: solicitud?.estado ?? 'sin_activacion',

            enviosDetenidos: solicitud?.envios_detenidos_en != null,

            solicitud: solicitud
                ? {
                    id: solicitud.id,
                    solicitadaEn: solicitud.solicitada_en,
                    validadaEn: solicitud.validada_en,
                    procesarDesde: solicitud.procesar_desde
                }
                : null,

            ultimaSolicitud: ultimaSolicitud
                ? {
                    id: ultimaSolicitud.id,
                    estado: ultimaSolicitud.estado,
                    solicitadaEn: ultimaSolicitud.solicitada_en,
                    finalizadaEn: ultimaSolicitud.finalizada_en
                }
                : null,

            esSolicitante,

            // Información sobre los requisitos de activación
            numeroLanzadoresHabilitados,
            disponeLanzadoresNecesarios,

            // Facilitar la revisión de la comunicación general solo al lanzador habilitado para confirmar la solicitud
            revisionConfirmacion:
                accionOrientativa === 'confirmar' &&
                    solicitud !== null &&
                    solicitud.estado === 'pendiente_validacion' &&
                    typeof solicitud.mensaje_general === 'string' &&
                    solicitud.mensaje_general.trim().length > 0
                    ? {
                        solicitudId: solicitud.id,
                        mensajeGeneral: solicitud.mensaje_general,
                        informacionCeremonia: solicitud.informacion_ceremonia
                    }
                    : null,

            accionOrientativa
        };
    }



    // --------------------------------------------------
    // 10. Comprobar la sesión del lanzador dentro de una transacción.
    // Se utilizará en las operaciones que modifican una activación.
    // --------------------------------------------------

    private async comprobarSesionParaActivacion(
        tx: Prisma.TransactionClient,
        tokenSesion: string
    ) {

        const tokenHash = this.hashTokenAcceso(tokenSesion);

        // Localizar la sesión para identificar su ámbito autorizado
        const sesionInicial = await tx.sesiones_lanzadores.findUnique({
            where: {
                token_hash: tokenHash
            },
            select: {
                id: true,
                lanzador_id: true,
                asignacion_id: true,
                revocado_en: true,
                caduca_en: true
            }
        });

        if (
            !sesionInicial ||
            sesionInicial.revocado_en ||
            sesionInicial.caduca_en <= new Date()
        ) {
            throw new UnauthorizedException(
                'La sesión ha caducado o no está disponible.'
            );
        }

        // Bloquear la identidad del lanzador siguiendo el orden utilizado en la creación de sesiones
        await tx.$queryRaw`
        SELECT id
        FROM public.lanzadores
        WHERE id = ${sesionInicial.lanzador_id}::uuid
        FOR UPDATE
    `;

        const lanzador = await tx.lanzadores.findUnique({
            where: {
                id: sesionInicial.lanzador_id
            },
            select: {
                id: true,
                usuario_id: true,
                correo: true
            }
        });

        const asignacionInicial =
            await tx.asignaciones_lanzadores.findUnique({
                where: {
                    id: sesionInicial.asignacion_id
                },
                select: {
                    id: true,
                    administrador_id: true,
                    lanzador_id: true
                }
            });

        if (
            !lanzador ||
            !asignacionInicial ||
            asignacionInicial.lanzador_id !== lanzador.id
        ) {
            throw new UnauthorizedException(
                'La autorización no está disponible.'
            );
        }

        // Coordinar la operación con las suspensiones y bajas del administrador y de la cuenta propia del lanzador
        const { titularActiva, estadoLanzador } =
            await bloquearCuentas(
                tx,
                asignacionInicial.administrador_id,
                lanzador.usuario_id
            );

        // Comprobar que la identidad vinculada tiene un correo verificado y vigente
        const identidadesHabilitadas =
            await obtenerIdentidadesLanzadoresHabilitadas(
                tx,
                [lanzador.id]
            );

        if (
            !titularActiva ||
            !identidadesHabilitadas.has(lanzador.id) ||
            lanzador.usuario_id === asignacionInicial.administrador_id ||
            (
                lanzador.usuario_id !== null &&
                estadoLanzador !== 'activa'
            )
        ) {
            throw new ForbiddenException(
                'La autorización ya no está habilitada.'
            );
        }

        // Bloquear y comprobar otra vez la asignación
        await tx.$queryRaw`
        SELECT id
        FROM public.asignaciones_lanzadores
        WHERE id = ${asignacionInicial.id}::uuid
        FOR UPDATE
    `;

        const asignacion =
            await tx.asignaciones_lanzadores.findFirst({
                where: {
                    id: asignacionInicial.id,
                    lanzador_id: lanzador.id,
                    administrador_id: asignacionInicial.administrador_id,
                    estado: 'aceptada'
                },
                select: {
                    id: true,
                    administrador_id: true
                }
            });

        if (!asignacion) {
            throw new ForbiddenException(
                'La autorización ya no está habilitada.'
            );
        }

        // Bloquear la sesión para impedir utilizarla después de su revocación
        await tx.$queryRaw`
        SELECT id
        FROM public.sesiones_lanzadores
        WHERE id = ${sesionInicial.id}::uuid
        FOR UPDATE
    `;

        const ahora = new Date();

        const sesion = await tx.sesiones_lanzadores.findFirst({
            where: {
                id: sesionInicial.id,
                token_hash: tokenHash,
                lanzador_id: lanzador.id,
                asignacion_id: asignacion.id,
                revocado_en: null,
                caduca_en: {
                    gt: ahora
                }
            },
            select: {
                id: true
            }
        });

        if (!sesion) {
            throw new UnauthorizedException(
                'La sesión ha caducado o no está disponible.'
            );
        }

        // Registrar el uso de la sesión dentro de la misma transacción
        await tx.sesiones_lanzadores.update({
            where: {
                id: sesion.id
            },
            data: {
                ultimo_uso_en: ahora
            }
        });

        return {
            administradorId: asignacion.administrador_id,
            asignacionId: asignacion.id,
            lanzadorId: lanzador.id
        };
    }

    // --------------------------------------------------
    // 11. Solicitar una activación por parte del primer contacto lanzador.
    // La solicitud queda pendiente de validación por otro lanzador.
    // No inicia el periodo de seguridad ni el envío de comunicaciones.
    // La solicitud, el lote congelado y el aviso de seguridad se registran dentro de la misma transacción
    // --------------------------------------------------

    async solicitarActivacionLanzador(
        datos: SolicitarActivacionDto,
        tokenSesion?: string
    ) {

        // Comprobar el formato del token de sesión
        if (!this.tokenValido(tokenSesion)) {
            throw new UnauthorizedException(
                'Sesión de lanzador no válida.'
            );
        }

        // La comunicación general es obligatoria
        const mensajeGeneral = datos.mensajeGeneral.trim();

        if (!mensajeGeneral || mensajeGeneral.length > 5000) {
            throw new BadRequestException(
                'Debes introducir una comunicación para que todos los destinatarios de esta despedida reciban la información necesaria.'
            );
        }

        // La información de la ceremonia es opcional
        const informacionCeremonia =
            datos.informacionCeremonia?.trim() || null;

        if (
            informacionCeremonia &&
            informacionCeremonia.length > 5000
        ) {
            throw new BadRequestException(
                'La información de la ceremonia supera la longitud permitida.'
            );
        }

        // Exigir la confirmación expresa del primer lanzador
        if (datos.confirmaSolicitud !== true) {
            throw new BadRequestException(
                'Debes confirmar expresamente la solicitud de activación.'
            );
        }

        try {

            return await this.prisma.$transaction(async tx => {

                // Comprobar y bloquear la sesión y las cuentas implicadas
                const contexto =
                    await this.comprobarSesionParaActivacion(
                        tx,
                        tokenSesion
                    );


                // Comprobar si existe una activación en curso o una despedida detenida que pueda sustituirse
                const activacionExistente = await tx.solicitudes_activacion.findFirst({
                    where: {
                        administrador_id: contexto.administradorId,
                        estado: { in: this.estadosActivacionEnCurso }
                    },
                    select: {
                        id: true,
                        estado: true,
                        envios_detenidos_en: true,
                        procesamiento_iniciado_en: true,
                        cancelada_en: true,
                        finalizada_en: true
                    }
                });

                if (activacionExistente) {
                    if (
                        datos.solicitudDetenidaId !== activacionExistente.id ||
                        !['en_procesamiento', 'con_incidencias'].includes(activacionExistente.estado) ||
                        activacionExistente.envios_detenidos_en === null ||
                        activacionExistente.procesamiento_iniciado_en === null ||
                        activacionExistente.cancelada_en !== null ||
                        activacionExistente.finalizada_en !== null
                    ) {
                        throw new ConflictException(
                            'Ya existe una activación en curso o la solicitud detenida ha cambiado. Actualiza el estado antes de continuar.'
                        );
                    }
                } else if (datos.solicitudDetenidaId != null) {
                    throw new ConflictException(
                        'La solicitud detenida ya no está disponible. Actualiza el estado antes de continuar.'
                    );
                }


                // Consultar las autorizaciones dentro de la misma transacción
                const lanzadoresHabilitados =
                    await this.obtenerLanzadoresHabilitadosAdministrador(
                        contexto.administradorId,
                        tx
                    );

                // Comprobar que la asignación actual sigue habilitada
                const solicitante = lanzadoresHabilitados.find(
                    asignacion =>
                        asignacion.id === contexto.asignacionId &&
                        asignacion.lanzador_id === contexto.lanzadorId
                );

                if (!solicitante) {
                    throw new ForbiddenException(
                        'Tu autorización ya no está habilitada.'
                    );
                }

                // Comprobar que existe al menos otro lanzador distinto del solicitante y que está autorizado para el mismo administrador
                const segundoLanzadorDisponible =
                    lanzadoresHabilitados.find(asignacion =>

                        asignacion.lanzador_id !== contexto.lanzadorId &&

                        asignacion.lanzadores.correo.trim().toLowerCase() !==
                        solicitante.lanzadores.correo.trim().toLowerCase() &&

                        (
                            solicitante.lanzadores.usuario_id === null ||
                            asignacion.lanzadores.usuario_id !==
                            solicitante.lanzadores.usuario_id
                        )

                    );

                if (!segundoLanzadorDisponible) {
                    throw new ConflictException(
                        'El administrador no dispone de otro contacto lanzador habilitado, por lo que no será posible el envío de las comunicaciones de esta despedida.'
                    );
                }


                // Proteger la identidad del segundo lanzador frente a cambios concurrentes
                await tx.$queryRaw`
                    SELECT id
                    FROM public.lanzadores
                    WHERE id = ${segundoLanzadorDisponible.lanzador_id}::uuid
                    FOR UPDATE NOWAIT
                    `;

                // Si el segundo lanzador tiene una cuenta propia, impedir que cambie de estado durante el registro de la solicitud
                const usuarioSegundoLanzador =
                    segundoLanzadorDisponible.lanzadores.usuario_id;

                if (usuarioSegundoLanzador !== null) {

                    await tx.$queryRaw`
                        SELECT id
                        FROM public.cuentas
                        WHERE id = ${usuarioSegundoLanzador}::uuid
                        FOR UPDATE NOWAIT
                    `;
                }

                // Proteger la autorización del segundo lanzador frente a revocaciones
                await tx.$queryRaw`
                    SELECT id
                    FROM public.asignaciones_lanzadores
                    WHERE id = ${segundoLanzadorDisponible.id}::uuid
                    FOR UPDATE NOWAIT
                    `;

                // Comprobar otra vez que el segundo lanzador sigue estando habilitado
                const autorizacionesActualizadas =
                    await this.obtenerLanzadoresHabilitadosAdministrador(
                        contexto.administradorId,
                        tx
                    );

                const segundoLanzadorHabilitado =
                    autorizacionesActualizadas.some(
                        asignacion =>

                            asignacion.id ===
                            segundoLanzadorDisponible.id &&

                            asignacion.lanzador_id ===
                            segundoLanzadorDisponible.lanzador_id &&

                            asignacion.lanzadores.usuario_id ===
                            usuarioSegundoLanzador &&

                            asignacion.lanzadores.correo.trim().toLowerCase() !==
                            solicitante.lanzadores.correo.trim().toLowerCase() &&

                            (
                                solicitante.lanzadores.usuario_id === null ||
                                asignacion.lanzadores.usuario_id !==
                                solicitante.lanzadores.usuario_id
                            )
                    );

                if (!segundoLanzadorHabilitado) {
                    throw new ConflictException(
                        'La autorización del segundo contacto lanzador ha cambiado. ' +
                        'Actualiza el estado de activación e inténtalo de nuevo.'
                    );
                }


                // No es obligatorio que el administrador tenga destinatarios.
                // Tampoco es obligatorio que los destinatarios tengan mensajes privados preparados.
                // Por privacidad de datos, si un lanzador solicita el envío, se gestionará como si los hubiese
                const [reloj] = await tx.$queryRaw<Array<{ ahora: Date }>>`
                SELECT clock_timestamp() AS ahora
            `;

                if (!(reloj?.ahora instanceof Date) || !Number.isFinite(reloj.ahora.getTime())) {
                    throw new ServiceUnavailableException('No se ha podido determinar la fecha de activación.');
                }

                const ahora = reloj.ahora;

                // Obtener los datos definitivos del administrador mientras su cuenta permanece bloqueada
                const datosAdministrador =
                    await tx.cuentas.findUnique({

                        where: {
                            id: contexto.administradorId
                        },

                        select: {
                            nombre: true,
                            apellidos: true
                        }
                    });


                if (!datosAdministrador) {

                    throw new ConflictException(
                        'No se ha podido registrar la solicitud de activación.'
                    );
                }

                const nombreAdministradorCongelado = [

                    datosAdministrador.nombre.trim(),

                    datosAdministrador.apellidos?.trim() ?? ''

                ].filter(Boolean).join(' ');


                if (
                    nombreAdministradorCongelado.length === 0 ||
                    nombreAdministradorCongelado.length > 251
                ) {

                    throw new ConflictException(
                        'No se ha podido registrar la solicitud de activación.'
                    );
                }

                // Interrumpir definitivamente el lote anterior dentro de la misma transacción que registra la nueva solicitud
                if (activacionExistente) {
                    const resultado = await tx.solicitudes_activacion.updateMany({
                        where: {
                            id: activacionExistente.id,
                            administrador_id: contexto.administradorId,
                            estado: activacionExistente.estado,
                            envios_detenidos_en: { not: null },
                            procesamiento_iniciado_en: { not: null },
                            cancelada_en: null,
                            finalizada_en: null
                        },
                        data: {
                            estado: 'interrumpida',
                            interrumpida_en: ahora,
                            tipo_interrupcion: 'nueva_activacion',
                            interrumpida_por_id: null,
                            motivo_interrupcion: null
                        }
                    });

                    if (resultado.count !== 1) {
                        throw new ConflictException(
                            'No se ha podido sustituir la solicitud detenida.'
                        );
                    }
                }


                // Registrar la solicitud pendiente de segunda validación
                const solicitud = await tx.solicitudes_activacion.create({
                    data: {
                        administrador_id: contexto.administradorId,
                        asignacion_solicitante_id: contexto.asignacionId,
                        solicitud_previa_detenida_id: activacionExistente?.id ?? null,
                        estado_previo_detenido: activacionExistente?.estado ?? null,
                        administrador_nombre_congelado:
                            nombreAdministradorCongelado,
                        mensaje_general: mensajeGeneral,
                        informacion_ceremonia: informacionCeremonia,
                        estado: 'pendiente_validacion',
                        solicitada_en: ahora
                    },
                    select: {
                        id: true,
                        estado: true,
                        solicitada_en: true
                    }
                });

                // Congelar los datos identificativos del administrador y del lanzador que inicia el proceso al registrar la solicitud.
                // Estos datos no se modificarán durante la segunda validación, el procesamiento ni el cierre de la cuenta.
                // Esto queda ya fijado para el histórico del cierre de cuenta.
                const datosHistoricosGuardados =
                    await tx.$executeRaw`

                        UPDATE public.solicitudes_activacion AS solicitud

                        SET datos_historico_cierre =
                            jsonb_build_object(

                                'nombre_administrador',
                                administrador.nombre,

                                'correo_administrador',
                                administrador.correo,

                                'nombre_lanzador_solicitante',
                                lanzador.nombre,

                                'correo_lanzador_solicitante',
                                lanzador.correo,
                                
                                'usuario_id_solicitante',
                                lanzador.usuario_id
                            )

                        FROM public.cuentas AS administrador

                        JOIN public.asignaciones_lanzadores AS asignacion
                            ON asignacion.administrador_id =
                                administrador.id

                        JOIN public.lanzadores AS lanzador
                            ON lanzador.id =
                                asignacion.lanzador_id

                        WHERE solicitud.id =
                            ${solicitud.id}::uuid

                        AND solicitud.administrador_id =
                            administrador.id

                        AND administrador.id =
                            ${contexto.administradorId}::uuid

                        AND asignacion.id =
                            solicitud.asignacion_solicitante_id

                        AND asignacion.id =
                            ${contexto.asignacionId}::uuid

                        AND lanzador.id =
                            ${contexto.lanzadorId}::uuid

                        AND asignacion.estado = 'aceptada'

                        AND solicitud.estado =
                            'pendiente_validacion'

                        AND solicitud.datos_historico_cierre
                            IS NULL

                        AND NULLIF(
                            btrim(administrador.nombre),
                            ''
                        ) IS NOT NULL

                        AND NULLIF(
                            btrim(administrador.correo),
                            ''
                        ) IS NOT NULL

                        AND NULLIF(
                            btrim(lanzador.nombre),
                            ''
                        ) IS NOT NULL

                        AND NULLIF(
                            btrim(lanzador.correo),
                            ''
                        ) IS NOT NULL

                    `;


                if (datosHistoricosGuardados !== 1) {

                    throw new ConflictException(
                        'No se ha podido registrar la solicitud de activación.'
                    );
                }

                // Fijar los destinatarios y sus mensajes individuales al registrar la primera solicitud.
                // El lote no volverá a construirse al finalizar el periodo de seguridad.
                // La ausencia de destinatarios no impide registrar la activación.
                // Nunca devolver información sobre el lote a los lanzadores por privacidad de datos del administrador.
                const destinatarios =
                    await tx.contactos_destinatarios.findMany({

                        where: {
                            administrador_id: contexto.administradorId
                        },

                        orderBy: {
                            id: 'asc'
                        },

                        select: {

                            nombre: true,

                            correo: true,

                            mensajes_destinatarios: {

                                select: {
                                    contenido: true
                                }
                            }
                        }
                    });


                const correosIncluidos = new Set<string>();

                const comunicaciones =
                    destinatarios.map(destinatario => {

                        const nombre =
                            destinatario.nombre.trim();

                        const correo =
                            destinatario.correo.trim().toLowerCase();


                        if (

                            !nombre ||

                            nombre.length > 100 ||

                            correo.length > 254 ||

                            !/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(correo) ||

                            correosIncluidos.has(correo)

                        ) {

                            throw new ConflictException(
                                'No se ha podido registrar la solicitud de activación.'
                            );
                        }

                        correosIncluidos.add(correo);

                        return {

                            solicitud_id: solicitud.id,
                            destinatario_nombre: nombre,
                            destinatario_correo: correo,

                            mensaje_privado:
                                destinatario.mensajes_destinatarios
                                    ?.contenido ?? null,

                            estado_envio: 'pendiente',

                            numero_intentos: 0,

                            // Todavía no existe ninguna autorización para enviar las comunicaciones
                            proximo_intento_en: null,

                            creado_en: ahora,

                            actualizado_en: ahora
                        };
                    });

                if (comunicaciones.length > 0) {
                    const creacion =
                        await tx.comunicaciones_lote.createMany({

                            data: comunicaciones
                        });

                    if (creacion.count !== comunicaciones.length) {
                        throw new ConflictException(
                            'No se ha podido registrar la solicitud de activación.'
                        );
                    }
                }

                // Invalidar las autorizaciones de edición que estuvieran abiertas al registrar la solicitud
                await tx.bloqueos_edicion_cuentas.deleteMany({
                    where: {
                        cuenta_id: contexto.administradorId
                    }
                });

                // Registrar el aviso de solicitud de activación al administrador.
                // La solicitud y el aviso se crean dentro de la misma transacción.
                // Así se garantiza que no exista una solicitud sin su correspondiente aviso.
                // El primer intento de envío deberá realizarse lo antes posible.
                // El envío mediante Brevo se realizará fuera de la transacción.

                await tx.avisos_activacion_administrador.create({
                    data: {
                        solicitud_id: solicitud.id,
                        tipo_aviso: 'solicitud_activacion',
                        secuencia: 1,
                        estado_envio: 'pendiente',
                        numero_intentos_automaticos: 0,
                        numero_intentos_manuales: 0,
                        proximo_intento_en: ahora,
                        creado_en: ahora,
                        actualizado_en: ahora
                    }
                });

                return {
                    solicitudId: solicitud.id,
                    estado: solicitud.estado,
                    solicitadaEn: solicitud.solicitada_en,
                    mensaje:
                        'La solicitud de activación se ha registrado. ' +
                        'Está pendiente de confirmación por otro contacto lanzador.'
                };

            }, {
                isolationLevel: 'ReadCommitted'
            });

        } catch (error) {

            if (
                error instanceof BadRequestException ||
                error instanceof UnauthorizedException ||
                error instanceof ForbiddenException ||
                error instanceof ConflictException
            ) {
                throw error;
            }

            // Evitar solicitudes duplicadas
            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'P2002'
            ) {
                throw new ConflictException(
                    'Ya existe una activación en curso.'
                );
            }

            // Gestionar conflictos entre transacciones 
            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'P2034'
            ) {
                throw new ConflictException(
                    'Se ha producido un cambio simultáneo. ' +
                    'Actualiza el estado de activación e inténtalo de nuevo.'
                );
            }

            // Gestionar conflictos de bloqueo y concurrencia producidos por las consultas directas a Postgre
            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'P2010' &&
                'meta' in error &&
                typeof error.meta === 'object' &&
                error.meta !== null &&
                'code' in error.meta &&
                (
                    error.meta.code === '55P03' ||
                    error.meta.code === '40001' ||
                    error.meta.code === '40P01'
                )
            ) {
                throw new ConflictException(
                    'Se ha producido un cambio simultáneo en las autorizaciones. ' +
                    'Actualiza el estado de activación e inténtalo de nuevo.'
                );
            }

            // No registrar mensajes privados ni comunicaciones de despedida por privacidad de datos
            this.logger.error(
                'Error al registrar una solicitud de activación.'
            );

            throw new InternalServerErrorException(
                'No se ha podido registrar la solicitud de activación de esta despedida.'
            );
        }
    }

    // --------------------------------------------------
    // 12. Confirmar una activación por parte del segundo contacto lanzador
    // --------------------------------------------------
    // La confirmación requiere dos contactos lanzadores distintos autorizados en el momento de sus respectivas intervenciones.
    // La pérdida posterior de una autorización no invalida una intervención anterior.
    // El periodo de seguridad comienza en el momento de la segunda validación, independientemente de la entrega del aviso al administrador.
    // La segunda validación no inicia directamente el envío de las comunicaciones de despedida.
    async confirmarActivacionLanzador(
        datos: ConfirmarActivacionDto,
        tokenSesion?: string
    ) {

        // Comprobar el formato de la sesión
        if (!this.tokenValido(tokenSesion)) {
            throw new UnauthorizedException(
                'Sesión de lanzador no válida.'
            );
        }


        // Exigir una confirmación expresa de la solicitud seleccionada
        if (datos.confirmaValidacion !== true) {
            throw new BadRequestException(
                'Debes confirmar expresamente la activación de la despedida.'
            );
        }


        try {

            return await this.prisma.$transaction(async tx => {

                // Comprobar y bloquear la sesión y las cuentas implicadas
                const contexto =
                    await this.comprobarSesionParaActivacion(
                        tx,
                        tokenSesion
                    );


                // Bloquear exclusivamente la solicitud correspondiente al administrador autorizado
                await tx.$queryRaw`
                SELECT id
                FROM public.solicitudes_activacion
                WHERE id = ${datos.solicitudId}::uuid
                    AND administrador_id = ${contexto.administradorId}::uuid
                FOR UPDATE
            `;


                // Recuperar la solicitud y la identidad del lanzador que inició la activación
                const solicitud =
                    await tx.solicitudes_activacion.findFirst({

                        where: {
                            id: datos.solicitudId,
                            administrador_id: contexto.administradorId
                        },

                        select: {

                            id: true,

                            estado: true,

                            asignacion_solicitante_id: true,

                            asignacion_validador_id: true,

                            solicitada_en: true,

                            validada_en: true,

                            procesar_desde: true,

                            cancelada_en: true,

                            asignacion_solicitante: {
                                select: {
                                    id: true,
                                    administrador_id: true,
                                    lanzador_id: true,
                                    estado: true,

                                    lanzadores: {
                                        select: {
                                            id: true,
                                            usuario_id: true,
                                            correo: true
                                        }
                                    }
                                }
                            }
                        }
                    });


                if (!solicitud) {
                    throw new NotFoundException(
                        'No se ha encontrado la solicitud de activación.'
                    );
                }


                // Permitir recuperar el resultado de una confirmación que ya se había registrado correctamente
                if (
                    solicitud.estado === 'periodo_seguridad' &&
                    solicitud.asignacion_validador_id === contexto.asignacionId &&
                    solicitud.validada_en !== null &&
                    solicitud.procesar_desde !== null
                ) {

                    return {
                        solicitudId: solicitud.id,
                        estado: solicitud.estado,
                        validadaEn: solicitud.validada_en,
                        procesarDesde: solicitud.procesar_desde,
                        mensaje: 'La activación ya estaba confirmada.'
                    };
                }

                // Solo se pueden confirmar solicitudes pendientes de segunda validación
                if (
                    solicitud.estado !== 'pendiente_validacion' ||
                    solicitud.asignacion_validador_id !== null ||
                    solicitud.validada_en !== null ||
                    solicitud.cancelada_en !== null
                ) {
                    throw new ConflictException(
                        'La solicitud ya no está pendiente de confirmación.'
                    );
                }

                // Impedir que el primer contacto lanzador confirme su propia solicitud
                if (
                    solicitud.asignacion_solicitante_id === contexto.asignacionId ||
                    solicitud.asignacion_solicitante.lanzador_id === contexto.lanzadorId
                ) {
                    throw new ForbiddenException(
                        'La solicitud debe ser confirmada por otro contacto lanzador.'
                    );
                }

                // Proteger la identidad del primer lanzador frente a modificaciones simultáneas
                await tx.$queryRaw`
                SELECT id
                FROM public.lanzadores
                WHERE id = ${solicitud.asignacion_solicitante.lanzador_id}::uuid
                FOR UPDATE NOWAIT
            `;

                // Proteger la asignación histórica del solicitante frente a modificaciones concurrentes
                await tx.$queryRaw`

                    SELECT id

                    FROM public.asignaciones_lanzadores

                    WHERE id =
                        ${solicitud.asignacion_solicitante_id}::uuid

                    FOR UPDATE NOWAIT
                `;

                // Comprobar la autorización del segundo lanzador y su identidad sin invalidar la intervención anterior
                const asignacionesQuePuedenConfirmar =
                    await this.obtenerAsignacionesQuePuedenConfirmar(

                        solicitud.id,

                        contexto.administradorId,

                        tx
                    );

                const validadorHabilitado =
                    asignacionesQuePuedenConfirmar.some(

                        asignacion =>

                            asignacion.id === contexto.asignacionId &&

                            asignacion.lanzador_id === contexto.lanzadorId
                    );

                if (!validadorHabilitado) {

                    throw new ForbiddenException(
                        'No tienes autorización para confirmar esta solicitud de activación.'
                    );
                }


                // Obtener la fecha de validación utilizando el reloj de PostgreSQL después de realizar todas las comprobaciones
                const resultadoHora =
                    await tx.$queryRaw<Array<{ ahora: Date }>>`
                    SELECT clock_timestamp() AS ahora
                `;

                const ahora = resultadoHora[0]?.ahora;

                if (
                    !(ahora instanceof Date) ||
                    !Number.isFinite(ahora.getTime())
                ) {

                    throw new ServiceUnavailableException(
                        'No se ha podido determinar la fecha de validación.'
                    );
                }

                // Calcular el final del periodo de seguridad desde la segunda validación
                const procesarDesde = new Date(
                    ahora.getTime() + PERIODO_SEGURIDAD_MS
                );

                // Registrar la segunda validación y el inicio del periodo de seguridad
                const actualizacion =
                    await tx.solicitudes_activacion.updateMany({

                        where: {
                            id: solicitud.id,
                            administrador_id: contexto.administradorId,
                            estado: 'pendiente_validacion',
                            asignacion_validador_id: null,
                            validada_en: null,
                            cancelada_en: null
                        },

                        data: {
                            asignacion_validador_id: contexto.asignacionId,
                            estado: 'periodo_seguridad',
                            validada_en: ahora,
                            procesar_desde: procesarDesde
                        }
                    });


                if (actualizacion.count !== 1) {

                    throw new ConflictException(
                        'La solicitud ha cambiado durante su confirmación.'
                    );
                }

                // Completar los datos históricos con el nombre y correo del segundo lanzador en el momento de su intervención.
                // Mantener intactos los datos identificativos congelados durante la primera solicitud.
                // Con esto quedan congelados en el histórico todos los actores implicados en ese lote.
                const datosValidadorGuardados =
                    await tx.$executeRaw`

                        UPDATE public.solicitudes_activacion AS solicitud

                        SET datos_historico_cierre =

                            (
                                solicitud.datos_historico_cierre
                                - 'usuario_id_solicitante'
                            )

                            ||

                            jsonb_build_object(

                                'nombre_lanzador_validador',
                                lanzador.nombre,

                                'correo_lanzador_validador',
                                lanzador.correo
                            )

                        FROM public.asignaciones_lanzadores AS asignacion
                        
                        JOIN public.lanzadores AS lanzador
                            ON lanzador.id =
                                asignacion.lanzador_id

                        WHERE solicitud.id =
                            ${solicitud.id}::uuid

                        AND solicitud.administrador_id =
                            ${contexto.administradorId}::uuid

                        AND asignacion.administrador_id =
                            solicitud.administrador_id

                        AND asignacion.id =
                            solicitud.asignacion_validador_id

                        AND asignacion.id =
                            ${contexto.asignacionId}::uuid

                        AND lanzador.id =
                            ${contexto.lanzadorId}::uuid

                        AND asignacion.estado =
                            'aceptada'

                        AND solicitud.estado =
                            'periodo_seguridad'

                        AND jsonb_typeof(
                            solicitud.datos_historico_cierre
                        ) = 'object'

                        AND NOT (
                            solicitud.datos_historico_cierre
                            ? 'candidatos'
                        )

                        AND NOT (
                            solicitud.datos_historico_cierre
                            ? 'nombre_lanzador_validador'
                        )

                        AND NOT (
                            solicitud.datos_historico_cierre
                            ? 'correo_lanzador_validador'
                        )

                        AND NOT EXISTS (

                            SELECT 1

                            FROM unnest(ARRAY[

                                'nombre_administrador',

                                'correo_administrador',

                                'nombre_lanzador_solicitante',

                                'correo_lanzador_solicitante'

                            ]) AS campos(campo)

                            WHERE jsonb_typeof(

                                solicitud.datos_historico_cierre
                                -> campos.campo

                            ) IS DISTINCT FROM 'string'

                            OR NULLIF(

                                btrim(
                                    solicitud.datos_historico_cierre
                                    ->> campos.campo
                                ),

                                ''

                            ) IS NULL
                        )

                        AND NULLIF(
                            btrim(lanzador.nombre),
                            ''
                        ) IS NOT NULL

                        AND NULLIF(
                            btrim(lanzador.correo),
                            ''
                        ) IS NOT NULL

                    `;

                if (datosValidadorGuardados !== 1) {

                    throw new ConflictException(
                        'No se ha podido completar la confirmación de la solicitud.'
                    );
                }


                // Cancelar los avisos anteriores que indicaban que la solicitud todavía estaba pendiente de confirmación.
                // Conservar los avisos entregados y el historial de todos los intentos de envío.
                await tx.avisos_activacion_administrador.updateMany({

                    where: {
                        solicitud_id: solicitud.id,
                        tipo_aviso: 'solicitud_activacion',
                        entregado_en: null,
                        cancelado_en: null,

                        estado_envio: {
                            notIn: [
                                'entregado',
                                'cancelado'
                            ]
                        }
                    },

                    data: {
                        estado_envio: 'cancelado',
                        cancelado_en: ahora,
                        proximo_intento_en: null,
                        actualizado_en: ahora
                    }
                });


                // Registrar el nuevo aviso de confirmación al administrador en la misma transacción que inicia el periodo de seguridad
                await tx.avisos_activacion_administrador.create({

                    data: {
                        solicitud_id: solicitud.id,
                        tipo_aviso: 'confirmacion_activacion',
                        secuencia: 1,
                        estado_envio: 'pendiente',
                        numero_intentos_automaticos: 0,
                        numero_intentos_manuales: 0,
                        proximo_intento_en: ahora,
                        creado_en: ahora,
                        actualizado_en: ahora
                    }
                });


                // No devolver al lanzador información sobre destinatarios, mensajes privados ni resultados de los avisos enviados al administrador
                return {

                    solicitudId: solicitud.id,

                    estado: 'periodo_seguridad',

                    validadaEn: ahora,

                    procesarDesde,

                    mensaje:
                        'La activación se ha confirmado correctamente. Ha comenzado el periodo de seguridad de 24 horas.'
                };

            }, {
                isolationLevel: 'ReadCommitted'
            });

        } catch (error) {

            // Conservar los errores funcionales y de autorización
            if (
                error instanceof BadRequestException ||
                error instanceof UnauthorizedException ||
                error instanceof ForbiddenException ||
                error instanceof ConflictException ||
                error instanceof NotFoundException ||
                error instanceof ServiceUnavailableException
            ) {
                throw error;
            }


            // Gestionar conflictos de unicidad y concurrencia
            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                (
                    error.code === 'P2002' ||
                    error.code === 'P2034'
                )
            ) {

                throw new ConflictException(
                    'Se ha producido un cambio simultáneo. Actualiza el estado de activación e inténtalo de nuevo.'
                );
            }


            // Gestionar conflictos de bloqueo procedentes de consultas directas a PostgreSQL
            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'P2010' &&
                'meta' in error &&
                typeof error.meta === 'object' &&
                error.meta !== null &&
                'code' in error.meta &&
                (
                    error.meta.code === '55P03' ||
                    error.meta.code === '40001' ||
                    error.meta.code === '40P01'
                )
            ) {

                throw new ConflictException(
                    'Se ha producido un cambio simultáneo en las autorizaciones. Actualiza el estado de activación e inténtalo de nuevo.'
                );
            }


            // No registrar datos privados de los lanzadores, los administradores ni los destinatarios
            this.logger.error(
                'Error al confirmar una solicitud de activación.'
            );


            throw new InternalServerErrorException(
                'No se ha podido confirmar la activación de esta despedida.'
            );
        }
    }

}


