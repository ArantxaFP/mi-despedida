import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';

import { bloquearCuentaActiva } from '../cuentas/bloqueo-cuentas';

import { DatosDestinatarioDto } from './dto/datos-destinatario.dto';

@Injectable()
export class ContactosDestinatariosService {

    constructor(
        private readonly prisma: PrismaService
    ) { }

    // Comprobar que la cuenta está activa y que no existe ninguna activación de despedida en curso.
    // El bloqueo de la cuenta se mantiene hasta que finaliza la transacción.
    // Desde la primera solicitud de activación no se permite consultar ni modificar los destinatarios o sus mensajes.
    // El lote queda congelado al registrar la solicitud del primer lanzador.

    private async comprobarEdicionDestinatariosPermitida(
        tx: Prisma.TransactionClient,
        administradorId: string
    ): Promise<void> {

        await bloquearCuentaActiva(
            tx,
            administradorId
        );


        const activacionEnProcesamiento =
            await tx.solicitudes_activacion.findFirst({

                where: {
                    administrador_id: administradorId,

                    estado: {
                        in: [
                            'pendiente_validacion',
                            'periodo_seguridad',
                            'en_procesamiento',
                            'con_incidencias'
                        ]
                    }
                },

                select: {
                    id: true
                }
            });


        if (activacionEnProcesamiento) {

            throw new ConflictException(
                'No se permite acceder a los destinatarios ni a sus mensajes mientras exista una activación de despedida en curso.'
            );
        }
    }

    private normalizar(datos: DatosDestinatarioDto) {
        const nombre = datos.nombre.trim();
        const correo = datos.correo.trim().toLowerCase();

        if (!nombre || !/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(correo)) {
            throw new BadRequestException(
                'Introduce un nombre y una dirección de correo válidos.'
            );
        }

        return { nombre, correo };
    }

    private async comprobarPropiedad(
        administradorId: string,
        contactoId: string,
        cliente: Pick<PrismaService, 'contactos_destinatarios'>
    ) {
        const contacto =
            await cliente.contactos_destinatarios.findFirst({
                where: {
                    id: contactoId,
                    administrador_id: administradorId
                }
            });

        if (!contacto) {
            throw new NotFoundException(
                'No se ha encontrado el destinatario.'
            );
        }

        return contacto;
    }

    private gestionarError(error: unknown): never {
        if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 'P2002'
        ) {
            throw new ConflictException(
                'Ya existe un destinatario con ese correo en tu cuenta.'
            );
        }

        throw error;
    }


    async listar(administradorId: string) {

        return this.prisma.$transaction(async tx => {

            await this.comprobarEdicionDestinatariosPermitida(
                tx,
                administradorId
            );

            const contactos =
                await tx.contactos_destinatarios.findMany({
                    where: {
                        administrador_id: administradorId
                    },
                    select: {
                        id: true,
                        nombre: true,
                        correo: true,
                        mensajes_destinatarios: {
                            select: {
                                id: true
                            }
                        }
                    },
                    orderBy: {
                        nombre: 'asc'
                    }
                });

            // Nunca devolver el contenido de la carta en el listado
            return contactos.map(contacto => ({
                id: contacto.id,
                nombre: contacto.nombre,
                correo: contacto.correo,
                tieneMensaje: contacto.mensajes_destinatarios !== null
            }));

        });
    }


    // Consultar la ficha de un destinatario únicamente cuando está permitido acceder a los datos privados
    async obtenerFicha(
        administradorId: string,
        contactoId: string
    ) {

        return this.prisma.$transaction(async tx => {

            await this.comprobarEdicionDestinatariosPermitida(
                tx,
                administradorId
            );

            return this.obtenerFichaInterna(
                administradorId,
                contactoId,
                tx
            );
        });
    }


    private async obtenerFichaInterna(
        administradorId: string,
        contactoId: string,
        cliente: Pick<PrismaService, 'contactos_destinatarios'>
    ) {

        const contacto =
            await cliente.contactos_destinatarios.findFirst({
                where: {
                    id: contactoId,
                    administrador_id: administradorId
                },
                include: {
                    mensajes_destinatarios: true
                }
            });

        if (!contacto) {
            throw new NotFoundException(
                'No se ha encontrado el destinatario.'
            );
        }

        return {
            id: contacto.id,
            nombre: contacto.nombre,
            correo: contacto.correo,
            tieneMensaje: contacto.mensajes_destinatarios !== null,
            mensaje: contacto.mensajes_destinatarios?.contenido ?? null
        };
    }

    async crear(
        administradorId: string,
        datos: DatosDestinatarioDto
    ) {
        const valores = this.normalizar(datos);

        try {
            return await this.prisma.$transaction(async tx => {
                await this.comprobarEdicionDestinatariosPermitida(
                    tx,
                    administradorId
                );

                const contacto = await tx.contactos_destinatarios.create({
                    data: {
                        administrador_id: administradorId,
                        ...valores
                    }
                });

                return {
                    id: contacto.id,
                    nombre: contacto.nombre,
                    correo: contacto.correo,
                    tieneMensaje: false
                };
            });
        } catch (error) {
            this.gestionarError(error);
        }
    }

    async actualizar(
        administradorId: string,
        contactoId: string,
        datos: DatosDestinatarioDto
    ) {
        const valores = this.normalizar(datos);

        try {
            return await this.prisma.$transaction(async tx => {
                await this.comprobarEdicionDestinatariosPermitida(
                    tx,
                    administradorId
                );

                const resultado = await tx.contactos_destinatarios.updateMany({
                    where: {
                        id: contactoId,
                        administrador_id: administradorId
                    },
                    data: {
                        ...valores,
                        version: { increment: 1 },
                        fecha_actualizacion: new Date()
                    }
                });

                if (resultado.count !== 1) {
                    throw new NotFoundException(
                        'No se ha encontrado el destinatario.'
                    );
                }

                return this.obtenerFichaInterna(administradorId, contactoId, tx);
            });
        } catch (error) {
            this.gestionarError(error);
        }
    }

    async eliminar(
        administradorId: string,
        contactoId: string
    ): Promise<void> {
        await this.prisma.$transaction(async tx => {
            await this.comprobarEdicionDestinatariosPermitida(
                tx,
                administradorId
            );

            const resultado = await tx.contactos_destinatarios.deleteMany({
                where: {
                    id: contactoId,
                    administrador_id: administradorId
                }
            });

            if (resultado.count !== 1) {
                throw new NotFoundException(
                    'No se ha encontrado el destinatario.'
                );
            }

            // Postgre elimina también su mensaje personalizado
        });
    }

    // --------------------------------------------------
    // Guardar o actualizar el mensaje personal
    // --------------------------------------------------

    async guardarMensaje(
        administradorId: string,
        contactoId: string,
        contenidoOriginal: string
    ) {
        const contenido = contenidoOriginal.trim();

        return this.prisma.$transaction(async tx => {
            await this.comprobarEdicionDestinatariosPermitida(
                tx,
                administradorId
            );

            // Comprobar que el destinatario pertenece al administrador que ha iniciado sesión
            await this.comprobarPropiedad(administradorId, contactoId, tx);

            // El mensaje es opcional.
            // Si no hay contenido, no se crea ningún mensaje
            if (!contenido) {
                return {
                    mensaje: 'No se ha guardado ningún mensaje personal.'
                };
            }

            // Crear la carta o actualizarla si ya existe
            await tx.mensajes_destinatarios.upsert({
                where: { destinatario_id: contactoId },
                create: { destinatario_id: contactoId, contenido },
                update: { contenido, fecha_actualizacion: new Date() }
            });

            // Invalidar las ediciones anteriores del destinatario cuando se guarda su mensaje personal
            await tx.contactos_destinatarios.update({
                where: {
                    id: contactoId
                },
                data: {
                    version: { increment: 1 }
                }
            });

            return {
                mensaje: 'El mensaje personal se ha guardado correctamente.'
            };
        });
    }

    async eliminarMensaje(
        administradorId: string,
        contactoId: string
    ): Promise<void> {
        await this.prisma.$transaction(async tx => {
            await this.comprobarEdicionDestinatariosPermitida(
                tx,
                administradorId
            );
            await this.comprobarPropiedad(administradorId, contactoId, tx);

            const resultado =
                await tx.mensajes_destinatarios.deleteMany({
                    where: {
                        destinatario_id: contactoId
                    }
                });

            // Invalidar las ediciones anteriores del destinatario si se ha eliminado su mensaje
            if (resultado.count > 0) {

                await tx.contactos_destinatarios.update({
                    where: {
                        id: contactoId
                    },
                    data: {
                        version: { increment: 1 }
                    }
                });
            }
        });

    }


}


