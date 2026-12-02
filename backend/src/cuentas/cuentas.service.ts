import { BadRequestException, ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException, NotFoundException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import { obtenerUrlBackoffice } from '../configuracion/urls-backoffice';

import { EditarCuentaSuperadminDto } from './dto/editar-cuenta-superadmin.dto';
import { BloqueosEdicionCuentasService } from './bloqueos-edicion-cuentas.service';
import { bloquearFilasCuentas } from './bloqueo-cuentas';
import { obtenerActivacionEnCurso, comprobarAccesoPrivadoPermitido } from './acceso-privado-cuentas';

import { CorreoService } from '../correo/correo.service';
import { AvisosActivacionDespedidaService } from '../avisos-activacion-despedida/avisos-activacion-despedida.service';

import { CrearSuperadministradorDto } from './dto/crear-superadministrador.dto';
import { ActivarSuperadministradorDto } from './dto/activar-superadministrador.dto';

import { ActualizarDatosPerfilBloqueoDto } from './dto/actualizar-datos-perfil-bloqueo.dto';
import { SuspenderCuentaDto } from './dto/suspender-cuenta.dto';

import { CancelarActivacionDto } from './dto/cancelar-activacion.dto';
import { CancelarActivacionSuperadminDto } from './dto/cancelar-activacion-superadmin.dto';

import { PERIODO_SEGURIDAD_MS } from '../configuracion/tiempos-activacion';

export interface DatosRegistroCuenta {
    nombre: string;
    correo: string;
    contrasena: string;
}

@Injectable()
export class CuentasService {

    private readonly marcaRegistroPendiente =
        'mi_despedida_registro_pendiente';

    constructor(
        private readonly prisma: PrismaService,
        private readonly supabaseService: SupabaseService,
        private readonly configService: ConfigService,
        private readonly bloqueosEdicion: BloqueosEdicionCuentasService,
        private readonly correoService: CorreoService,
        private readonly avisosActivacionDespedidaService: AvisosActivacionDespedidaService
    ) { }

    // Consulta el rol y el estado de la cuenta autenticada.
    // Se utilizará para determinar a qué panel puede acceder el usuario.
    async obtenerMiAcceso(
        autorizacion?: string
    ) {

        if (
            !autorizacion ||
            !/^Bearer\s+\S+$/i.test(autorizacion)
        ) {
            throw new UnauthorizedException(
                'Debes iniciar sesión.'
            );
        }

        const token = autorizacion.split(/\s+/)[1];

        // Verificar el token directamente con Supabase Auth
        const { data, error } =
            await this.supabaseService.verificarUsuario(
                token
            );

        const usuario = data?.user;

        if (error || !usuario) {
            throw new UnauthorizedException(
                'La sesión no es válida o ha caducado.'
            );
        }

        if (!usuario.email_confirmed_at) {
            throw new UnauthorizedException(
                'Debes verificar tu correo electrónico.'
            );
        }


        // Consultar el estado de la cuenta y sus restricciones de acceso utilizando el mismo bloqueo que la activación
        return this.prisma.$transaction(async tx => {

            const [cuenta] =
                await bloquearFilasCuentas(
                    tx,
                    usuario.id
                );


            if (!cuenta) {

                throw new ForbiddenException(
                    'No existe una cuenta operativa válida.'
                );
            }


            const activacion =
                cuenta.rol === 'administrador'

                    ? await obtenerActivacionEnCurso(
                        tx,
                        usuario.id
                    )

                    : null;


            const accesoRestringido =
                activacion !== null;


            // No devolver datos personales del titular cuando su cuenta tiene una activación en curso o se encuentra finalizada
            const ocultarDatosPersonales =
                accesoRestringido ||
                [
                    'finalizada',
                    'finalizada_con_incidencias'
                ].includes(cuenta.estado);


            return {

                rol: cuenta.rol,

                estado: cuenta.estado,

                nombre:
                    ocultarDatosPersonales
                        ? null
                        : cuenta.nombre,

                apellidos:
                    ocultarDatosPersonales
                        ? null
                        : cuenta.apellidos,

                accesoRestringido,

                estadoActivacion:
                    activacion?.estado ?? null,

                permiteCancelarActivacion:

                    cuenta.estado === 'activa' &&

                    activacion !== null &&

                    [
                        'pendiente_validacion',
                        'periodo_seguridad'
                    ].includes(activacion.estado)
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });


    }

    // Comprobar que el usuario autenticado es un superadministrador en estado activo.
    // Esta autorización se reutilizará en todas las operaciones del panel de superadministración.
    async comprobarSuperadministradorActivo(
        autorizacion?: string
    ): Promise<string> {

        if (
            !autorizacion ||
            !/^Bearer\s+\S+$/i.test(autorizacion)
        ) {
            throw new UnauthorizedException(
                'Debes iniciar sesión.'
            );
        }

        const token = autorizacion.split(/\s+/)[1];

        // Verificar la identidad mediante Supabase Auth
        const { data, error } =
            await this.supabaseService.verificarUsuario(token);

        const usuario = data?.user;

        if (
            error ||
            !usuario ||
            !usuario.email_confirmed_at
        ) {
            throw new UnauthorizedException(
                'La sesión no es válida o el correo no está verificado.'
            );
        }

        // Comprobar el rol y estado reales en Postgre
        const cuenta = await this.prisma.cuentas.findUnique({
            where: {
                id: usuario.id
            },
            select: {
                rol: true,
                estado: true
            }
        });

        if (
            !cuenta ||
            cuenta.rol !== 'superadministrador' ||
            cuenta.estado !== 'activa'
        ) {
            throw new ForbiddenException(
                'No tienes permisos para realizar esta operación.'
            );
        }

        // Identificador verificado del superadministrador
        return usuario.id;
    }



    // --------------------------------------------------
    // Gestión de avisos de seguridad desde superadministración
    // --------------------------------------------------
    // Consultar los avisos de seguridad de los administradores
    async listarAvisosSuperadministrador(
        autorizacion: string | undefined,
        pagina = 1,
        estado?: string,
        administradorId?: string
    ) {

        const actorId =
            await this.comprobarSuperadministradorActivo(
                autorizacion
            );

        return this.avisosActivacionDespedidaService
            .listarAvisosSuperadministrador(
                actorId,
                pagina,
                estado,
                administradorId
            );
    }


    // Consultar los intentos de envío asociados a un aviso de seguridad
    async listarIntentosAvisoSuperadministrador(
        autorizacion: string | undefined,
        avisoId: string,
        pagina = 1
    ) {

        const actorId =
            await this.comprobarSuperadministradorActivo(
                autorizacion
            );

        return this.avisosActivacionDespedidaService
            .listarIntentosAvisoSuperadministrador(
                actorId,
                avisoId,
                pagina
            );
    }


    // Consultar los eventos de Brevo asociados a un intento de envío
    async listarEventosIntentoAvisoSuperadministrador(
        autorizacion: string | undefined,
        intentoId: string,
        pagina = 1
    ) {

        const actorId =
            await this.comprobarSuperadministradorActivo(
                autorizacion
            );

        return this.avisosActivacionDespedidaService
            .listarEventosIntentoAvisoSuperadministrador(
                actorId,
                intentoId,
                pagina
            );
    }


    // Pedir un reintento manual de envío de un aviso de seguridad
    async solicitarReintentoManualAvisoSuperadministrador(
        autorizacion: string | undefined,
        avisoId: string
    ) {

        const actorId =
            await this.comprobarSuperadministradorActivo(
                autorizacion
            );

        return this.avisosActivacionDespedidaService
            .solicitarReintentoManualSuperadministrador(
                actorId,
                avisoId
            );
    }

    // Consultar la auditoría individual de una cuenta desde el listado de cuentas del panel
    async listarAuditoriaCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string,
        pagina = 1
    ) {
        // Únicamente un superadministrador activo puede consultar estos registros
        await this.comprobarSuperadministradorActivo(autorizacion);

        const tamanoPagina = 50;
        const desplazamiento = (pagina - 1) * tamanoPagina;

        if (
            !Number.isSafeInteger(pagina) ||
            pagina < 1 ||
            !Number.isSafeInteger(desplazamiento)
        ) {
            throw new BadRequestException(
                'La página solicitada no es válida.'
            );
        }

        // Consultar la información operativa de la cuenta aplicando las restricciones de privacidad correspondientes
        const [cuenta] =
            await this.obtenerCuentasOperativasSuperadministrador(
                cuentaId
            );

        if (!cuenta) {
            throw new NotFoundException(
                'No se ha encontrado esta cuenta de administrador.'
            );
        }

        // El filtro se aplica en Postgre.
        // No se descargan registros pertenecientes a otras cuentas.
        const filtroAuditoria = {
            cuenta_afectada_id: cuentaId
        };

        const [total, registros] = await Promise.all([
            this.prisma.auditoria_operaciones_cuentas.count({
                where: filtroAuditoria
            }),

            this.prisma.auditoria_operaciones_cuentas.findMany({
                where: filtroAuditoria,
                skip: desplazamiento,
                take: tamanoPagina,

                // Orden estable para la paginación
                orderBy: [
                    { fecha_evento: 'desc' },
                    { id: 'desc' }
                ],

                // No devolver contraseñas, tokens ni valores de datos personales
                select: {
                    id: true,
                    actor_id: true,
                    rol_actor: true,
                    accion: true,
                    resultado: true,
                    campos_modificados: true,
                    motivo_codigo: true,
                    version_anterior: true,
                    version_nueva: true,
                    fecha_evento: true
                }
            })
        ]);

        return {
            cuenta,
            registros,
            total,
            pagina,
            tamanoPagina,
            totalPaginas: Math.max(
                1,
                Math.ceil(total / tamanoPagina)
            )
        };
    }


    // Reenviar la invitación de un superadministrador pendiente
    async reenviarInvitacionSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string
    ) {
        const actorId =
            await this.comprobarSuperadministradorActivo(autorizacion);

        const cuenta = await this.prisma.cuentas.findUnique({
            where: { id: cuentaId },
            select: {
                id: true,
                nombre: true,
                correo: true,
                rol: true,
                estado: true
            }
        });

        if (!cuenta || cuenta.rol !== 'superadministrador') {
            throw new NotFoundException(
                'No se ha encontrado el superadministrador.'
            );
        }

        if (cuenta.estado !== 'pendiente_verificacion') {
            throw new ConflictException(
                'Solo se pueden reenviar invitaciones de cuentas pendientes.'
            );
        }

        // Evitar reenvíos repetidos durante el mismo minuto
        const ultimoEnvio =
            await this.prisma.auditoria_operaciones_cuentas.findFirst({
                where: {
                    cuenta_afectada_id: cuentaId,
                    accion: 'reenviar_invitacion_superadmin',
                    resultado: 'realizada',
                    fecha_evento: {
                        gte: new Date(Date.now() - 60_000)
                    }
                },
                select: { id: true }
            });

        if (ultimoEnvio) {
            throw new ConflictException(
                'La invitación se ha reenviado recientemente. ' +
                'Espera un minuto antes de volver a solicitarla.'
            );
        }

        const cliente = this.supabaseService.obtenerCliente();

        // Comprobar que la identidad original sigue existiendo en Supabase
        const { data: consulta, error: errorConsulta } =
            await cliente.auth.admin.getUserById(cuenta.id);

        const identidad = consulta?.user;

        if (
            errorConsulta ||
            !identidad ||
            identidad.email?.toLowerCase() !== cuenta.correo.toLowerCase()
        ) {
            throw new ServiceUnavailableException(
                'No se ha podido verificar la identidad pendiente.'
            );
        }

        // Para una cuenta ya verificada que sigue pendiente hay que completar su activación, no crear una identidad nueva
        const urlBackoffice = this.configService
            .getOrThrow<string>('BACKOFFICE_URL_SUPERADMIN')
            .replace(/\/+$/, '');

        // magiclink genera un nuevo enlace para un usuario que ya existe
        const { data, error } =
            await cliente.auth.admin.generateLink({
                type: 'magiclink',
                email: cuenta.correo,
                options: {
                    redirectTo: `${urlBackoffice}/activar-superadmin`
                }
            });

        if (
            error ||
            !data?.user ||
            data.user.id !== cuenta.id ||
            !data.properties?.action_link
        ) {
            throw new ServiceUnavailableException(
                'No se ha podido generar una nueva invitación válida.'
            );
        }

        // Guardar la generación del enlace antes de solicitar el envío
        await this.prisma.auditoria_operaciones_cuentas.create({
            data: {
                cuenta_afectada_id: cuenta.id,
                actor_id: actorId,
                rol_actor: 'superadministrador',
                accion: 'generar_reenvio_superadmin',
                resultado: 'realizada',
                campos_modificados: []
            }
        });

        try {
            await this.correoService.enviarInvitacionSuperadministrador(
                cuenta.correo,
                cuenta.nombre,
                data.properties.action_link
            );

        } catch {
            // Registrar el fallo sin guardar el enlace ni el correo recibido
            await this.prisma.auditoria_operaciones_cuentas.create({
                data: {
                    cuenta_afectada_id: cuenta.id,
                    actor_id: actorId,
                    rol_actor: 'superadministrador',
                    accion: 'reenviar_invitacion_superadmin',
                    resultado: 'error',
                    campos_modificados: [],
                    motivo_codigo: 'error_envio_correo'
                }
            });

            throw new ServiceUnavailableException(
                'No se ha podido enviar la nueva invitación.'
            );
        }

        // El identificador del mensaje permanece en el servicio de correo.
        // No se devuelve al navegador el enlace de autenticación.
        await this.prisma.auditoria_operaciones_cuentas.create({
            data: {
                cuenta_afectada_id: cuenta.id,
                actor_id: actorId,
                rol_actor: 'superadministrador',
                accion: 'reenviar_invitacion_superadmin',
                resultado: 'realizada',
                campos_modificados: []
            }
        });

        return {
            mensaje: 'Se ha solicitado el reenvío de la invitación.',
            estado: cuenta.estado
        };
    }



    // Eliminar definitivamente un superadministrador
    async eliminarSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string
    ) {
        const actorId =
            await this.comprobarSuperadministradorActivo(autorizacion);

        // La propia cuenta se protege para evitar que un usuario elimine accidentalmente la sesión desde la que administra
        if (actorId === cuentaId) {
            throw new ForbiddenException(
                'No puedes eliminar tu propia cuenta de superadministrador.'
            );
        }

        // Conservar los datos mínimos para poder recuperar una cuenta deshabilitada si Supabase rechaza la eliminación de Auth
        const cuenta = await this.prisma.$transaction(async tx => {

            // Serializar las eliminaciones de superadministradores
            await tx.$queryRaw`
                SELECT pg_advisory_xact_lock(2026, 3101)::text AS bloqueo
            `;

            // Comprobar de nuevo el actor dentro de la transacción
            const actor = await tx.cuentas.findUnique({
                where: { id: actorId },
                select: {
                    rol: true,
                    estado: true,
                    correo: true
                }
            });

            if (
                !actor ||
                actor.rol !== 'superadministrador' ||
                actor.estado !== 'activa'
            ) {
                throw new ForbiddenException(
                    'Tu cuenta ya no está autorizada.'
                );
            }

            const objetivo = await tx.cuentas.findUnique({
                where: { id: cuentaId },
                select: {
                    id: true,
                    nombre: true,
                    apellidos: true,
                    correo: true,
                    rol: true,
                    estado: true,
                    version: true,
                    fecha_registro: true,
                    fecha_suspension: true,
                    motivo_suspension: true,
                    fecha_cierre: true
                }
            });

            if (
                !objetivo ||
                objetivo.rol !== 'superadministrador'
            ) {
                throw new NotFoundException(
                    'No se ha encontrado el superadministrador.'
                );
            }

            // Solo una cuenta activa reduce el número de superadministradores operativos al eliminarse
            if (objetivo.estado === 'activa') {

                const totalActivos = await tx.cuentas.count({
                    where: {
                        rol: 'superadministrador',
                        estado: 'activa'
                    }
                });

                if (totalActivos <= 1) {
                    throw new ConflictException(
                        'No se puede eliminar el último superadministrador activo.'
                    );
                }
            }

            // Registrar el inicio antes de eliminar la cuenta.
            // Esta auditoría no tiene clave foránea a cuentas y se conserva incluso después de eliminar al usuario.
            await tx.auditoria_operaciones_cuentas.create({
                data: {
                    cuenta_afectada_id: objetivo.id,
                    actor_id: actorId,
                    rol_actor: 'superadministrador',
                    accion: 'iniciar_eliminacion_superadmin',
                    correo_cuenta_eliminada: objetivo.correo,
                    correo_actor: actor.correo,
                    resultado: 'realizada',
                    campos_modificados: [
                        'cuenta',
                        'identidad_auth'
                    ],
                    version_anterior: objetivo.version
                }
            });

            // Eliminar primero la fila vinculada a auth.users
            await tx.cuentas.delete({
                where: { id: objetivo.id }
            });

            return {
                ...objetivo,
                correoActor: actor.correo
            };

        });

        const cliente = this.supabaseService.obtenerCliente();

        // Supabase puede devolver un error o lanzar una excepción.
        // En ambos casos se intentará recuperar una cuenta sin acceso.
        let errorAuth = false;

        try {
            const resultado =
                await cliente.auth.admin.deleteUser(cuenta.id);

            errorAuth = !!resultado.error;

        } catch {
            errorAuth = true;
        }

        if (errorAuth) {

            // Si Supabase sigue conservando la identidad, intentar restaurar una fila deshabilitada para permitir reintentar la eliminación desde el panel
            let identidadExistente = false;

            try {
                const { data: consulta, error: errorConsulta } =
                    await cliente.auth.admin.getUserById(cuenta.id);

                identidadExistente =
                    !errorConsulta && !!consulta?.user;

            } catch {
                identidadExistente = false;
            }

            if (identidadExistente) {
                try {
                    await this.prisma.cuentas.create({
                        data: {
                            id: cuenta.id,
                            nombre: cuenta.nombre,
                            apellidos: cuenta.apellidos,
                            correo: cuenta.correo,
                            rol: 'superadministrador',
                            estado: 'suspendida',
                            version: cuenta.version + 1,
                            fecha_registro: cuenta.fecha_registro,
                            fecha_suspension: new Date(),
                            motivo_suspension:
                                'error_eliminacion_superadministrador',
                            fecha_cierre: cuenta.fecha_cierre
                        }
                    });
                } catch {
                    // Mantener el error de eliminación y no conceder permisos mediante una recuperación insegura
                }
            }

            // Registrar el error sin guardar datos privados
            await this.prisma.auditoria_operaciones_cuentas.create({
                data: {
                    cuenta_afectada_id: cuenta.id,
                    actor_id: actorId,
                    rol_actor: 'superadministrador',
                    accion: 'eliminar_superadministrador',
                    resultado: 'error',
                    correo_cuenta_eliminada: cuenta.correo,
                    correo_actor: cuenta.correoActor,
                    campos_modificados: [],
                    motivo_codigo: 'error_eliminacion_auth'
                }
            });

            throw new ServiceUnavailableException(
                'No se ha podido completar la eliminación en Supabase Auth. ' +
                'Si la cuenta sigue apareciendo, podrás volver a intentarlo.'
            );
        }

        // Confirmar en la auditoría la eliminación completa
        await this.prisma.auditoria_operaciones_cuentas.create({
            data: {
                cuenta_afectada_id: cuenta.id,
                actor_id: actorId,
                rol_actor: 'superadministrador',
                accion: 'eliminar_superadministrador',
                resultado: 'realizada',
                correo_cuenta_eliminada: cuenta.correo,
                correo_actor: cuenta.correoActor,
                campos_modificados: [
                    'cuenta',
                    'identidad_auth'
                ],
                version_anterior: cuenta.version
            }
        });

        return {
            mensaje: 'El superadministrador se ha eliminado correctamente.'
        };
    }




    // Consultar los usuarios superadministradores
    async listarSuperadministradores(
        autorizacion?: string
    ) {
        // Solo un superadministrador activo puede consultar las identidades de otros superadministradores
        await this.comprobarSuperadministradorActivo(
            autorizacion
        );

        // No devolver contraseñas, tokens ni metadatos de autenticación.
        // No confundir con usuarios administradores que se consultan en otra sección.
        return this.prisma.cuentas.findMany({
            where: {
                rol: 'superadministrador'
            },
            select: {
                id: true,
                nombre: true,
                apellidos: true,
                correo: true,
                estado: true,
                fecha_registro: true
            },
            orderBy: [
                { nombre: 'asc' },
                { correo: 'asc' }
            ]
        });
    }


    // Resumen estadístico del panel de superadministración
    async obtenerResumenSuperadministracion(
        autorizacion?: string
    ) {
        await this.comprobarSuperadministradorActivo(autorizacion);

        const [
            cuentasActivas,
            superadministradoresActivos,
            superadministradoresEliminados
        ] = await Promise.all([

            // Cuentas de administradores titulares activas
            this.prisma.cuentas.count({
                where: {
                    rol: 'administrador',
                    estado: 'activa'
                }
            }),

            // Superadministradores con acceso habilitado
            this.prisma.cuentas.count({
                where: {
                    rol: 'superadministrador',
                    estado: 'activa'
                }
            }),

            // Eliminaciones definitivas completadas
            this.prisma.auditoria_operaciones_cuentas.count({
                where: {
                    accion: 'eliminar_superadministrador',
                    resultado: 'realizada'
                }
            })
        ]);

        return {
            cuentasActivas,
            superadministradoresActivos,
            superadministradoresEliminados
        };
    }

    // Histórico de eliminaciones de superadministradores
    async listarHistoricoSuperadministradores(
        autorizacion: string | undefined,
        pagina = 1
    ) {
        await this.comprobarSuperadministradorActivo(autorizacion);

        const tamanoPagina = 25;
        const desplazamiento = (pagina - 1) * tamanoPagina;

        if (
            !Number.isSafeInteger(pagina) ||
            pagina < 1 ||
            !Number.isSafeInteger(desplazamiento)
        ) {
            throw new BadRequestException(
                'La página solicitada no es válida.'
            );
        }

        // Consultar únicamente los resultados de las eliminaciones.
        const filtro = {
            accion: 'eliminar_superadministrador'
        };

        const [total, registros] = await Promise.all([
            this.prisma.auditoria_operaciones_cuentas.count({
                where: filtro
            }),

            this.prisma.auditoria_operaciones_cuentas.findMany({
                where: filtro,
                skip: desplazamiento,
                take: tamanoPagina,

                orderBy: [
                    { fecha_evento: 'desc' },
                    { id: 'desc' }
                ],

                // Devolver los datos necesarios para el histórico
                select: {
                    id: true,
                    cuenta_afectada_id: true,
                    actor_id: true,
                    correo_cuenta_eliminada: true,
                    correo_actor: true,
                    resultado: true,
                    fecha_evento: true
                }
            })
        ]);

        return {
            registros,
            total,
            pagina,
            tamanoPagina,
            totalPaginas: Math.max(
                1,
                Math.ceil(total / tamanoPagina)
            )
        };
    }


    // Crear un nuevo superadministrador desde el panel mediante invitación por mail
    async crearSuperadministrador(
        autorizacion: string | undefined,
        datos: CrearSuperadministradorDto
    ) {
        const actorId =
            await this.comprobarSuperadministradorActivo(autorizacion);

        const nombre = datos.nombre.trim();
        const apellidos = datos.apellidos?.trim() || null;
        const correo = datos.correo.trim().toLowerCase();

        if (!nombre || nombre.length > 100) {
            throw new BadRequestException(
                'El nombre no es válido.'
            );
        }

        if (apellidos && apellidos.length > 150) {
            throw new BadRequestException(
                'Los apellidos no son válidos.'
            );
        }

        // No convertir nunca una cuenta existente en superadministrador
        const existente = await this.prisma.cuentas.findUnique({
            where: { correo },
            select: { id: true }
        });

        if (existente) {
            throw new ConflictException(
                'Ya existe una cuenta registrada con ese correo.'
            );
        }

        // Las invitaciones de superadministradores siempre dirigen al backoffice publicado en Netlify, aunque se generen desde local.
        // La URL se obtiene de la configuración privada del backend.
        const urlBackoffice = this.configService
            .getOrThrow<string>('BACKOFFICE_URL_SUPERADMIN')
            .replace(/\/+$/, '');

        // Crear una invitación de Supabase sin utilizar su envío de correo.
        // Brevo será el único responsable de enviar el enlace.
        const { data, error } =
            await this.supabaseService.obtenerCliente()
                .auth.admin.generateLink({
                    type: 'invite',
                    email: correo,
                    options: {
                        data: {
                            nombre,
                            apellidos: apellidos ?? ''
                        },
                        redirectTo:
                            `${urlBackoffice}/activar-superadmin`
                    }
                });

        if (
            error ||
            !data?.user ||
            !data.properties?.action_link ||
            data.user.email?.toLowerCase() !== correo
        ) {
            throw new ConflictException(
                'No se ha podido preparar la invitación. ' +
                'Comprueba que el correo no pertenezca a una identidad existente.'
            );
        }

        const usuarioId = data.user.id;
        const enlace = data.properties.action_link;

        // La cuenta permanece sin acceso hasta que el invitado verifique el correo y establezca su contraseña
        try {
            await this.prisma.$transaction(async tx => {

                await tx.cuentas.create({
                    data: {
                        id: usuarioId,
                        nombre,
                        apellidos,
                        correo,
                        rol: 'superadministrador',
                        estado: 'pendiente_verificacion'
                    }
                });

                // Registrar que superadministrador ha autorizado la creación de la cuenta
                await tx.auditoria_operaciones_cuentas.create({
                    data: {
                        cuenta_afectada_id: usuarioId,
                        actor_id: actorId,
                        rol_actor: 'superadministrador',
                        accion: 'crear_superadministrador',
                        resultado: 'realizada',
                        campos_modificados: [
                            'nombre',
                            'apellidos',
                            'correo',
                            'rol',
                            'estado'
                        ],
                        version_anterior: null,
                        version_nueva: 1
                    }
                });
            });

        } catch {
            // Puede quedar una identidad pendiente en Supabase Auth.
            // Nunca se le conceden permisos sin su fila validada en cuentas.
            throw new ServiceUnavailableException(
                'No se ha podido completar el alta pendiente. ' +
                'La identidad puede requerir recuperación supervisada.'
            );
        }

        // Enviar el enlace únicamente después de registrar la cuenta.
        // No enviarlo ni devolverlo al frontend antes de este punto.
        try {
            await this.correoService.enviarInvitacionSuperadministrador(
                correo,
                nombre,
                enlace
            );

        } catch {
            // Conservar la cuenta pendiente para permitir gestionar el reenvío sin perder su identidad
            throw new ServiceUnavailableException(
                'La cuenta se ha creado pendiente de activación, ' +
                'pero no se ha podido enviar el correo.'
            );
        }

        return {
            id: usuarioId,
            estado: 'pendiente_verificacion',
            mensaje: 'La invitación se ha enviado correctamente.'
        };
    }



    // Activar la invitación y establecer la contraseña
    async activarSuperadministrador(
        autorizacion: string | undefined,
        datos: ActivarSuperadministradorDto
    ) {
        if (
            !autorizacion ||
            !/^Bearer\s+\S+$/i.test(autorizacion)
        ) {
            throw new UnauthorizedException(
                'Debes acceder desde una invitación válida.'
            );
        }

        const token = autorizacion.split(/\s+/)[1];

        // La identidad se obtiene del token verificado en Supabase
        const { data, error } =
            await this.supabaseService.verificarUsuario(token);

        const usuario = data?.user;

        if (
            error ||
            !usuario ||
            !usuario.email ||
            !usuario.email_confirmed_at
        ) {
            throw new UnauthorizedException(
                'La invitación no está verificada o la sesión ha caducado.'
            );
        }

        const cuenta = await this.prisma.cuentas.findUnique({
            where: { id: usuario.id },
            select: {
                rol: true,
                estado: true,
                correo: true
            }
        });

        if (
            !cuenta ||
            cuenta.rol !== 'superadministrador' ||
            cuenta.estado !== 'pendiente_verificacion' ||
            cuenta.correo.toLowerCase() !== usuario.email.toLowerCase()
        ) {
            throw new ForbiddenException(
                'No existe una invitación pendiente para esta identidad.'
            );
        }

        // Establecer la contraseña desde el backend con permisos de servicio
        const { error: errorContrasena } =
            await this.supabaseService.obtenerCliente()
                .auth.admin.updateUserById(
                    usuario.id,
                    { password: datos.contrasena }
                );

        if (errorContrasena) {
            throw new ServiceUnavailableException(
                'No se ha podido establecer la contraseña.'
            );
        }



        // Si la operación en Postgre falla, la cuenta continua pendiente y no recibe permisos de superadministración
        return this.prisma.$transaction(async tx => {

            const [actual] = await bloquearFilasCuentas(
                tx,
                usuario.id
            );

            if (
                !actual ||
                actual.rol !== 'superadministrador' ||
                actual.estado !== 'pendiente_verificacion'
            ) {
                throw new ConflictException(
                    'La invitación ya no está pendiente de activación.'
                );
            }

            const actualizada = await tx.cuentas.update({
                where: { id: usuario.id },
                data: {
                    estado: 'activa',
                    version: { increment: 1 }
                },
                select: { version: true }
            });

            // Registrar la activación por el propio invitado
            await tx.auditoria_operaciones_cuentas.create({
                data: {
                    cuenta_afectada_id: usuario.id,
                    actor_id: usuario.id,
                    rol_actor: 'superadministrador',
                    accion: 'activar_superadministrador',
                    resultado: 'realizada',
                    campos_modificados: ['estado'],
                    version_anterior: actual.version,
                    version_nueva: actualizada.version
                }
            });

            return {
                estado: 'activa',
                mensaje: 'Tu cuenta de superadministrador se ha activado.'
            };
        });
    }

    // Consultar las cuentas sin exponer los datos personales de aquellas que tienen una activación en curso o se encuentran finalizadas
    private async obtenerCuentasOperativasSuperadministrador(
        cuentaId?: string
    ) {

        return this.prisma.$queryRaw<Array<{

            id: string;

            nombre: string | null;

            apellidos: string | null;

            correo: string | null;

            rol: string;

            estado: string;

            accesoRestringido: boolean;

            estadoActivacion: string | null;

            solicitudId: string | null;

        }>>`

            WITH cuentas_operativas AS (

                SELECT

                    cuenta.id,

                    cuenta.nombre,

                    cuenta.apellidos,

                    cuenta.correo,

                    cuenta.rol,

                    cuenta.estado,

                    activacion.estado AS estado_activacion,

                    activacion.id AS solicitud_id,

                    (
                        activacion.id IS NOT NULL

                        OR cuenta.estado IN (
                            'finalizada',
                            'finalizada_con_incidencias'
                        )

                    ) AS acceso_restringido

                FROM public.cuentas AS cuenta

                LEFT JOIN LATERAL (

                    SELECT solicitud.id, solicitud.estado

                    FROM public.solicitudes_activacion AS solicitud

                    WHERE solicitud.administrador_id = cuenta.id

                        AND solicitud.estado IN (
                            'pendiente_validacion',
                            'periodo_seguridad',
                            'en_procesamiento',
                            'con_incidencias'
                        )

                    ORDER BY
                        solicitud.solicitada_en DESC,
                        solicitud.id DESC

                    LIMIT 1

                ) AS activacion ON TRUE

                WHERE cuenta.rol = 'administrador'

                    AND (
                        ${cuentaId ?? null}::uuid IS NULL
                        OR cuenta.id = ${cuentaId ?? null}::uuid
                    )
            )

            SELECT

                id,

                CASE
                    WHEN acceso_restringido THEN NULL
                    ELSE nombre
                END AS nombre,

                CASE
                    WHEN acceso_restringido THEN NULL
                    ELSE apellidos
                END AS apellidos,

                CASE
                    WHEN acceso_restringido THEN NULL
                    ELSE correo
                END AS correo,

                rol,

                estado,

                acceso_restringido AS "accesoRestringido",

                estado_activacion AS "estadoActivacion",

                solicitud_id AS "solicitudId"

            FROM cuentas_operativas

            ORDER BY nombre ASC NULLS LAST, id ASC
        `;
    }

    // Consultar las cuentas registradas en la plataforma.
    // Acceso exclusivo para superadministradores activos.
    // No devuelve contraseñas, tokens ni contenido privado.
    async listarCuentasSuperadministrador(
        autorizacion?: string
    ) {


        // Verificar que la operación la realiza un superadministrador con la cuenta activa
        await this.comprobarSuperadministradorActivo(
            autorizacion
        );

        // Devolver únicamente los datos operativos autorizados de las cuentas de administradores
        return this.obtenerCuentasOperativasSuperadministrador();
    }

    // Previsualiza los cambios solicitados por un superadministrador.
    // No realiza modificaciones en PostgreSQL ni Supabase Auth.
    async previsualizarEdicionCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string,
        datos: EditarCuentaSuperadminDto
    ) {

        // Solo un superadministrador activo puede realizar esta operación
        await this.comprobarSuperadministradorActivo(
            autorizacion
        );

        // Consultar los datos necesarios para la edición únicamente cuando la cuenta permite el acceso privado
        const cuenta =
            await this.prisma.$transaction(async tx => {

                const [cuentaBloqueada] =
                    await bloquearFilasCuentas(
                        tx,
                        cuentaId
                    );

                if (!cuentaBloqueada) {
                    return null;
                }

                if (
                    cuentaBloqueada.rol !== 'administrador' ||
                    ![
                        'activa',
                        'pendiente_verificacion'
                    ].includes(cuentaBloqueada.estado)
                ) {

                    throw new ForbiddenException(
                        'Esta cuenta no está habilitada para la edición de datos personales.'
                    );
                }

                await comprobarAccesoPrivadoPermitido(
                    tx,
                    cuentaId
                );

                return cuentaBloqueada;

            }, {
                isolationLevel: 'ReadCommitted'
            });

        if (!cuenta) {
            throw new NotFoundException(
                'No se ha encontrado la cuenta.'
            );
        }

        // Esta sección solo permite gestionar cuentas de administradores.
        // Las cuentas de superadminis van aparte.
        if (cuenta.rol !== 'administrador') {
            throw new ForbiddenException(
                'Esta sección no permite gestionar cuentas de superadministradores.'
            );
        }


        // Normalizar los datos introducidos
        const propuesta = {
            nombre: datos.nombre.trim(),
            apellidos: datos.apellidos?.trim() || null,
            /*correo: datos.correo.trim().toLowerCase()*/
        };

        // Identificar qué campos han cambiado
        const cambios = {
            nombre: propuesta.nombre !== cuenta.nombre,
            apellidos: propuesta.apellidos !== cuenta.apellidos,
            /*correo: propuesta.correo !== cuenta.correo*/
        };

        return {
            cuentaId: cuenta.id,
            rol: cuenta.rol,
            estado: cuenta.estado,
            datosPropuestos: propuesta,
            camposModificados: cambios,
            /* requiereVerificacionCorreo: cambios.correo,*/
            guardado: false
        };
    }



    // Identificar al administrador titular que solicita una operación sobre el bloqueo de su propia cuenta
    private async verificarTitularEdicionPerfil(
        autorizacion: string | undefined,
        cuentaId?: string
    ): Promise<string> {

        if (
            !autorizacion ||
            !/^Bearer\s+\S+$/i.test(autorizacion)
        ) {
            throw new UnauthorizedException(
                'Debes iniciar sesión.'
            );
        }

        const token = autorizacion.split(/\s+/)[1];

        const { data, error } =
            await this.supabaseService.verificarUsuario(token);

        const usuario = data?.user;

        if (
            error ||
            !usuario ||
            !usuario.email_confirmed_at

        ) {
            throw new UnauthorizedException(
                'La sesión no es válida o el correo no está verificado.'
            );
        }

        // Impedir que un administrador gestione el bloqueo de la cuenta de otra persona
        if (cuentaId !== undefined && usuario.id !== cuentaId) {
            throw new ForbiddenException(
                'No puedes gestionar la edición de otra cuenta.'
            );
        }

        // Comprobar el rol y estado actuales en Postgre
        await this.comprobarCuentaActiva(usuario.id);

        return usuario.id;
    }

    // Leer los datos personales del administrador autenticado cuando no existe una activación en curso
    async obtenerDatosPerfil(autorizacion?: string) {

        const titularId =
            await this.verificarTitularEdicionPerfil(
                autorizacion
            );


        return this.prisma.$transaction(async tx => {

            const [cuenta] =
                await bloquearFilasCuentas(
                    tx,
                    titularId
                );


            if (
                !cuenta ||
                cuenta.rol !== 'administrador' ||
                cuenta.estado !== 'activa'
            ) {

                throw new ForbiddenException(
                    'Tu cuenta no está habilitada para consultar el perfil.'
                );
            }


            // Impedir la consulta de los datos personales desde la primera solicitud de activación
            await comprobarAccesoPrivadoPermitido(
                tx,
                titularId
            );


            return {
                nombre: cuenta.nombre,
                apellidos: cuenta.apellidos
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }

    // Guardar los datos personales del titular con su bloqueo de edición
    async actualizarDatosPerfilConBloqueo(
        autorizacion: string | undefined,
        datos: ActualizarDatosPerfilBloqueoDto
    ) {
        const titularId = await this.verificarTitularEdicionPerfil(autorizacion);

        return this.bloqueosEdicion.guardarNombreYApellidosConBloqueo(
            titularId,
            titularId,
            datos.token,
            datos.versionEsperada,
            datos.nombre,
            datos.apellidos ?? null
        );
    }


    // Adquirir el bloqueo prioritario del administrador titular
    async adquirirBloqueoEdicionPerfil(
        autorizacion: string | undefined,
        cuentaId: string
    ) {

        const editorId = await this.verificarTitularEdicionPerfil(
            autorizacion,
            cuentaId
        );

        return this.bloqueosEdicion.adquirirBloqueo(
            cuentaId,
            editorId
        );
    }


    // Renovar el bloqueo prioritario del administrador titular
    async renovarBloqueoEdicionPerfil(
        autorizacion: string | undefined,
        cuentaId: string,
        token: string
    ) {

        const editorId = await this.verificarTitularEdicionPerfil(
            autorizacion,
            cuentaId
        );

        return this.bloqueosEdicion.renovarBloqueo(
            cuentaId,
            editorId,
            token
        );
    }


    // Liberar el bloqueo al cancelar o terminar la edición
    async liberarBloqueoEdicionPerfil(
        autorizacion: string | undefined,
        cuentaId: string,
        token: string
    ) {

        const editorId = await this.verificarTitularEdicionPerfil(
            autorizacion,
            cuentaId
        );

        return this.bloqueosEdicion.liberarBloqueo(
            cuentaId,
            editorId,
            token
        );
    }


    async adquirirBloqueoEdicionSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string
    ) {
        const editorId = await this.comprobarSuperadministradorActivo(autorizacion);

        return this.bloqueosEdicion.adquirirBloqueo(cuentaId, editorId);
    }

    async renovarBloqueoEdicionSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string,
        token: string
    ) {
        const editorId = await this.comprobarSuperadministradorActivo(autorizacion);

        return this.bloqueosEdicion.renovarBloqueo(cuentaId, editorId, token);
    }

    async liberarBloqueoEdicionSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string,
        token: string
    ) {
        const editorId = await this.comprobarSuperadministradorActivo(autorizacion);

        return this.bloqueosEdicion.liberarBloqueo(cuentaId, editorId, token);
    }

    // Guardar nombre y apellidos de la cuenta seleccionada por el superadministrador
    async actualizarDatosCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string,
        datos: ActualizarDatosPerfilBloqueoDto
    ) {
        const editorId = await this.comprobarSuperadministradorActivo(
            autorizacion
        );

        return this.bloqueosEdicion.guardarNombreYApellidosConBloqueo(
            cuentaId,
            editorId,
            datos.token,
            datos.versionEsperada,
            datos.nombre,
            datos.apellidos ?? null
        );
    }


    // Suspender una cuenta
    async suspenderCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string,
        datos: SuspenderCuentaDto
    ) {
        const editorId = await this.comprobarSuperadministradorActivo(
            autorizacion
        );
        const motivo = datos.motivo.trim();

        if (!motivo) {
            throw new BadRequestException('Indica el motivo de la suspensión.');
        }

        return this.prisma.$transaction(async tx => {
            const [cuenta] = await tx.$queryRaw<Array<{
                rol: string;
                estado: string;
                version: number;
            }>>`
                SELECT rol, estado, version
                FROM public.cuentas
                WHERE id = ${cuentaId}::uuid
                FOR UPDATE
            `;

            if (!cuenta || cuenta.rol !== 'administrador') {
                throw new NotFoundException(
                    'No se ha encontrado esta cuenta de administrador.'
                );
            }

            if (cuenta.estado === 'suspendida') {
                return { estado: 'suspendida', version: cuenta.version };
            }

            if (cuenta.estado !== 'activa') {
                throw new ConflictException(
                    'Solo se pueden suspender cuentas activas.'
                );
            }

            // Impedir la suspensión cuando ya ha comenzado el procesamiento de las comunicaciones de despedida
            const activacionEnProcesamiento =
                await tx.solicitudes_activacion.findFirst({

                    where: {
                        administrador_id: cuentaId,

                        estado: {
                            in: [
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
                    'La cuenta tiene comunicaciones de despedida en procesamiento y no puede suspenderse.'
                );
            }

            const [actualizada] = await tx.$queryRaw<Array<{ version: number }>>`
                UPDATE public.cuentas
                SET estado = 'suspendida',
                    fecha_suspension = clock_timestamp(),
                    motivo_suspension = ${motivo},
                    version = version + 1
                WHERE id = ${cuentaId}::uuid
                RETURNING version
            `;

            await tx.$executeRaw`
                DELETE FROM public.bloqueos_edicion_cuentas
                WHERE cuenta_id = ${cuentaId}::uuid
            `;

            await tx.$executeRaw`
                INSERT INTO public.auditoria_operaciones_cuentas (
                    cuenta_afectada_id,
                    actor_id,
                    rol_actor,
                    accion,
                    resultado,
                    campos_modificados,
                    version_anterior,
                    version_nueva
                )
                VALUES (
                    ${cuentaId}::uuid,
                    ${editorId}::uuid,
                    'superadministrador',
                    'suspender_cuenta',
                    'realizada',
                    ARRAY['estado', 'fecha_suspension', 'motivo_suspension']::text[],
                    ${cuenta.version},
                    ${actualizada.version}
                )
            `;

            return { estado: 'suspendida', version: actualizada.version };
        });
    }



    // Reactivar una cuenta de administrador suspendida
    async reactivarCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string
    ) {
        const editorId = await this.comprobarSuperadministradorActivo(
            autorizacion
        );

        return this.prisma.$transaction(async tx => {
            // Usar el mismo bloqueo de fila que la suspensión para ordenar los cambios de estado
            const [cuenta] = await tx.$queryRaw<Array<{
                rol: string;
                estado: string;
                version: number;
            }>>`
                SELECT rol, estado, version
                FROM public.cuentas
                WHERE id = ${cuentaId}::uuid
                FOR UPDATE
            `;

            if (!cuenta || cuenta.rol !== 'administrador') {
                throw new NotFoundException(
                    'No se ha encontrado esta cuenta de administrador.'
                );
            }

            // Si se repite una petición que ya se completó, devolver el estado actual
            if (cuenta.estado === 'activa') {
                return { estado: 'activa', version: cuenta.version };
            }

            if (cuenta.estado !== 'suspendida') {
                throw new ConflictException(
                    'Solo se pueden reactivar cuentas suspendidas.'
                );
            }

            // Conservar la fecha y el motivo de la última suspensión
            const [actualizada] = await tx.$queryRaw<Array<{ version: number }>>`
                UPDATE public.cuentas
                SET estado = 'activa',
                    version = version + 1
                WHERE id = ${cuentaId}::uuid
                RETURNING version
            `;

            // Comprobar si existe una activación pendiente de validación o en periodo de seguridad
            const solicitud =
                await tx.solicitudes_activacion.findFirst({

                    where: {

                        administrador_id: cuentaId,

                        estado: {
                            in: [
                                'pendiente_validacion',
                                'periodo_seguridad'
                            ]
                        }
                    },

                    select: {
                        id: true,
                        estado: true,
                        validada_en: true,
                        procesar_desde: true
                    }
                });


            // Si la cuenta estaba suspendida durante el periodo de seguridad, iniciar un nuevo periodo completo de protección
            if (
                solicitud &&
                solicitud.estado === 'periodo_seguridad'
            ) {

                // Bloquear la solicitud antes de modificar su calendario
                await tx.$queryRaw`
    SELECT id
    FROM public.solicitudes_activacion
    WHERE id = ${solicitud.id}::uuid
    FOR UPDATE
`;


                // Obtener la hora efectiva de reactivación de la cuenta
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
                        'No se ha podido determinar la fecha de reactivación.'
                    );
                }


                // Conservar la fecha original de segunda validación y recalcular exclusivamente la fecha mínima de procesamiento
                const procesarDesde = new Date(
                    ahora.getTime() + PERIODO_SEGURIDAD_MS
                );


                await tx.solicitudes_activacion.update({

                    where: {
                        id: solicitud.id
                    },

                    data: {
                        procesar_desde: procesarDesde
                    }
                });


                // Obtener la última secuencia utilizada para los avisos de reactivación del periodo de seguridad
                const ultimoAvisoReactivacion =
                    await tx.avisos_activacion_administrador.findFirst({

                        where: {
                            solicitud_id: solicitud.id,
                            tipo_aviso: 'reactivacion_periodo_seguridad'
                        },

                        orderBy: {
                            secuencia: 'desc'
                        },

                        select: {
                            secuencia: true
                        }
                    });


                // Cancelar los avisos de seguridad anteriores cuya información temporal ha dejado de ser vigente
                await tx.avisos_activacion_administrador.updateMany({

                    where: {
                        solicitud_id: solicitud.id,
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


                // Crear un nuevo aviso de seguridad informando de la reactivación del periodo de protección
                await tx.avisos_activacion_administrador.create({

                    data: {
                        solicitud_id: solicitud.id,
                        tipo_aviso: 'reactivacion_periodo_seguridad',

                        secuencia:
                            (ultimoAvisoReactivacion?.secuencia ?? 0) + 1,

                        estado_envio: 'pendiente',
                        numero_intentos_automaticos: 0,
                        numero_intentos_manuales: 0,
                        proximo_intento_en: ahora,
                        creado_en: ahora,
                        actualizado_en: ahora
                    }
                });
            }

            // Confirmar el cambio de estado y su auditoría en la misma transacción
            await tx.$executeRaw`
                INSERT INTO public.auditoria_operaciones_cuentas (
                    cuenta_afectada_id,
                    actor_id,
                    rol_actor,
                    accion,
                    resultado,
                    campos_modificados,
                    version_anterior,
                    version_nueva
                )
                VALUES (
                    ${cuentaId}::uuid,
                    ${editorId}::uuid,
                    'superadministrador',
                    'reactivar_cuenta',
                    'realizada',
                    ARRAY['estado']::text[],
                    ${cuenta.version},
                    ${actualizada.version}
                )
            `;

            return { estado: 'activa', version: actualizada.version };
        });
    }


    // Dar de baja una cuenta desde superadministración y conservar su identidad
    async darDeBajaCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string
    ) {
        const actorId = await this.comprobarSuperadministradorActivo(autorizacion);

        return this.ejecutarBajaCuenta(
            actorId,
            cuentaId,
            'superadministrador'
        );
    }

    // Permitir al administrador solicitar la baja exclusivamente de su propia cuenta
    async darDeBajaMiCuenta(autorizacion?: string) {
        const titularId = await this.verificarTitularEdicionPerfil(autorizacion);

        return this.ejecutarBajaCuenta(
            titularId,
            titularId,
            'administrador'
        );
    }

    // Procedimiento compartido para la baja voluntaria y la baja administrativa
    private async ejecutarBajaCuenta(
        actorId: string,
        cuentaId: string,
        rolActor: 'administrador' | 'superadministrador'
    ) {
        return this.prisma.$transaction(async tx => {

            // Usar el mismo bloqueo de fila que la edición y la suspensión de cuentas
            const [cuenta] = await tx.$queryRaw<Array<{
                rol: string;
                estado: string;
                version: number;
            }>>`
                SELECT rol, estado, version
                FROM public.cuentas
                WHERE id = ${cuentaId}::uuid
                FOR UPDATE
            `;

            // Comprobar que la cuenta existe y corresponde a un administrador
            if (!cuenta || cuenta.rol !== 'administrador') {

                throw new NotFoundException(
                    'No se ha encontrado esta cuenta de administrador.'
                );
            }

            // La baja voluntaria solo puede tramitarla el titular con su cuenta activa.
            // El superadministrador también puede dar de baja una cuenta suspendida.
            if (
                rolActor === 'administrador' &&
                cuenta.estado !== 'activa'
            ) {
                throw new ForbiddenException(
                    'Tu cuenta no está habilitada para solicitar la baja.'
                );
            }


            // Una petición repetida devuelve la baja ya registrada
            if (cuenta.estado === 'baja') {
                return { estado: 'baja', version: cuenta.version };
            }

            if (cuenta.estado !== 'activa' && cuenta.estado !== 'suspendida') {
                throw new ConflictException(
                    'Solo se pueden dar de baja cuentas activas o suspendidas.'
                );
            }

            // Los reintentos y los envíos pendientes de resolución cuentan como proceso en curso
            const [activacion] = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT id
                FROM public.solicitudes_activacion
                WHERE administrador_id = ${cuentaId}::uuid
                  AND estado IN (
                      'pendiente_validacion',
                      'periodo_seguridad',
                      'en_procesamiento',
                      'con_incidencias'
                  )
                LIMIT 1
            `;

            if (activacion) {
                throw new ConflictException(
                    'La cuenta tiene una activación en curso y todavía no puede darse de baja.'
                );
            }

            // El borrado de los contactos elimina en cascada sus mensajes individuales
            await tx.contactos_destinatarios.deleteMany({
                where: { administrador_id: cuentaId }
            });

            // Retirar las copias de destinatarios y mensajes de las solicitudes canceladas
            await tx.$executeRaw`
                DELETE FROM public.comunicaciones_lote AS lote
                USING public.solicitudes_activacion AS solicitud
                WHERE lote.solicitud_id = solicitud.id
                  AND solicitud.administrador_id = ${cuentaId}::uuid
                  AND solicitud.estado = 'cancelada'
            `;

            // Conservar la solicitud cancelada y su historial, retirando el contenido preparado y las copias de datos personales
            await tx.$executeRaw`
                UPDATE public.solicitudes_activacion
                SET mensaje_general = NULL,
                    informacion_ceremonia = NULL,
                    administrador_nombre_congelado = NULL,
                        datos_historico_cierre = NULL
                WHERE administrador_id = ${cuentaId}::uuid
                    AND estado = 'cancelada'
                `;

            // Revocar las asignaciones de esta cuenta e inhabilitar su actuación como lanzador en otras cuentas. 
            // Conservar el historial en ambos casos.
            const asignaciones = await tx.$queryRaw<Array<{ asignacion_id: string }>>`
                WITH anteriores AS (
                    SELECT
                        a.id,
                        a.estado,
                        CASE
                            WHEN a.administrador_id = ${cuentaId}::uuid THEN 'revocada'
                            ELSE 'inhabilitada'
                        END AS estado_nuevo
                    FROM public.asignaciones_lanzadores AS a
                    JOIN public.lanzadores AS l ON l.id = a.lanzador_id
                    WHERE a.estado IN ('pendiente', 'aceptada')
                      AND (
                          a.administrador_id = ${cuentaId}::uuid
                          OR l.usuario_id = ${cuentaId}::uuid
                      )
                    ORDER BY a.id
                    FOR UPDATE OF a
                ), cambios AS (
                    UPDATE public.asignaciones_lanzadores AS a
                    SET estado = anteriores.estado_nuevo,
                        fecha_revocacion = CASE
                            WHEN anteriores.estado_nuevo = 'revocada' THEN clock_timestamp()
                            ELSE a.fecha_revocacion
                        END,
                        updated_at = clock_timestamp()
                    FROM anteriores
                    WHERE a.id = anteriores.id
                    RETURNING a.id, anteriores.estado AS estado_anterior, a.estado AS estado_nuevo
                )
                INSERT INTO public.historial_asignaciones (
                    asignacion_id, actor_usuario_id, evento, estado_anterior, estado_nuevo
                )
                SELECT
                    id,
                    ${actorId}::uuid,
                    CASE
                        WHEN estado_nuevo = 'inhabilitada' THEN 'autorizacion_inhabilitada'
                        WHEN estado_anterior = 'pendiente' THEN 'invitacion_retirada'
                        ELSE 'autorizacion_revocada'
                    END,
                    estado_anterior,
                    estado_nuevo
                FROM cambios
                RETURNING asignacion_id
            `;

            if (asignaciones.length > 0) {
                const asignacionIds = asignaciones.map(fila => fila.asignacion_id);
                const fechaInvalidacion = new Date();

                // Invalidar los enlaces y verificaciones que siguen sin utilizarse
                await tx.invitaciones_lanzadores.updateMany({
                    where: {
                        asignacion_id: { in: asignacionIds },
                        fecha_utilizacion: null,
                        fecha_invalidacion: null
                    },
                    data: { fecha_invalidacion: fechaInvalidacion }
                });

                await tx.verificaciones_invitaciones_lanzadores.updateMany({
                    where: {
                        invitaciones_lanzadores: {
                            asignacion_id: { in: asignacionIds }
                        },
                        fecha_utilizacion: null,
                        fecha_invalidacion: null
                    },
                    data: { fecha_invalidacion: fechaInvalidacion }
                });
            }

            // Invalidar cualquier edición abierta de la cuenta
            await tx.bloqueos_edicion_cuentas.deleteMany({
                where: { cuenta_id: cuentaId }
            });

            // Obtener la fecha de la baja utilizando el reloj de PostgreSQL
            const [relojBaja] = await tx.$queryRaw<
                Array<{ ahora: Date }>
            >`
                        SELECT clock_timestamp() AS ahora
                    `;


            // Mantener el nombre y el correo para que la cuenta siga identificable
            const actualizada = await tx.cuentas.update({
                where: { id: cuentaId },
                data: {
                    estado: 'baja',
                    fecha_baja: relojBaja.ahora,
                    apellidos: null,
                    fecha_suspension: null,
                    motivo_suspension: null,
                    version: { increment: 1 }
                },
                select: { version: true }
            });

            // Registrar la actuación administrativa en la misma transacción que el borrado
            await tx.auditoria_operaciones_cuentas.create({
                data: {
                    cuenta_afectada_id: cuentaId,
                    actor_id: actorId,

                    // Registrar quién ha solicitado la baja
                    rol_actor: rolActor,

                    accion: 'dar_de_baja_cuenta',
                    resultado: 'realizada',
                    fecha_evento: relojBaja.ahora,

                    // Distinguir una baja voluntaria de una administrativa
                    motivo_codigo: rolActor === 'administrador'
                        ? 'baja_voluntaria'
                        : 'baja_administrativa',

                    campos_modificados: [
                        'estado',
                        'fecha_baja',
                        'apellidos',
                        'fecha_suspension',
                        'motivo_suspension'
                    ],

                    version_anterior: cuenta.version,
                    version_nueva: actualizada.version
                }
            });

            return { estado: 'baja', version: actualizada.version };
        });
    }


    // Recuperar el acceso de una cuenta de administrador dada de baja
    async recuperarCuentaSuperadministrador(
        autorizacion: string | undefined,
        cuentaId: string
    ) {
        const actorId = await this.comprobarSuperadministradorActivo(autorizacion);

        return this.prisma.$transaction(async tx => {
            // Coordinar la recuperación con cualquier otro cambio de estado
            const [cuenta] = await bloquearFilasCuentas(tx, cuentaId);

            if (!cuenta || cuenta.rol !== 'administrador') {
                throw new NotFoundException(
                    'No se ha encontrado esta cuenta de administrador.'
                );
            }

            if (cuenta.estado !== 'baja') {
                throw new ConflictException(
                    'Solo se pueden recuperar cuentas dadas de baja.'
                );
            }

            // Recuperar el acceso usando la identidad que se conservó al tramitar la baja
            const actualizada = await tx.cuentas.update({
                where: { id: cuentaId },
                data: {
                    estado: 'activa',
                    fecha_baja: null,
                    version: { increment: 1 }
                },
                select: { version: true }
            });

            // Registrar el cambio de estado y la auditoría en la misma transacción
            await tx.auditoria_operaciones_cuentas.create({
                data: {
                    cuenta_afectada_id: cuentaId,
                    actor_id: actorId,
                    rol_actor: 'superadministrador',
                    accion: 'recuperar_cuenta',
                    resultado: 'realizada',
                    campos_modificados: [
                        'estado',
                        'fecha_baja'
                    ],
                    version_anterior: cuenta.version,
                    version_nueva: actualizada.version
                }
            });

            return { estado: 'activa', version: actualizada.version };
        });
    }


    // Comprobar que el administrador tiene una cuenta activa.
    // Un token válido de Supabase Auth no es suficiente para autorizar operaciones privadas.
    async comprobarCuentaActiva(
        usuarioId: string
    ): Promise<void> {

        const cuenta = await this.prisma.cuentas.findUnique({
            where: {
                id: usuarioId
            },
            select: {
                estado: true,
                rol: true
            }
        });

        if (!cuenta) {
            throw new ForbiddenException(
                'No existe una cuenta operativa válida.'
            );
        }

        // Las operaciones de este método están reservadas a los administradores titulares.
        // Los superadministradores utilizan endpoints propios distintos por política de privacidad de datos.
        if (cuenta.rol !== 'administrador') {
            throw new ForbiddenException(
                'No tienes permisos para realizar esta operación.'
            );
        }


        if (cuenta.estado !== 'activa') {
            throw new ForbiddenException(
                'Tu cuenta no está habilitada para realizar esta operación.'
            );
        }
    }


    // Crear la identidad en Supabase Auth y la cuenta en Postgre
    async registrar(
        datos: DatosRegistroCuenta,
        origen?: string
    ) {

        if (
            !datos ||
            typeof datos.nombre !== 'string' ||
            typeof datos.correo !== 'string' ||
            typeof datos.contrasena !== 'string'
        ) {
            throw new BadRequestException(
                'Los datos del registro no son válidos.'
            );
        }

        const nombre = datos.nombre.trim();
        const correo = datos.correo.trim().toLowerCase();
        const contrasena = datos.contrasena;

        if (
            !nombre ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo) ||
            !contrasena
        ) {
            throw new BadRequestException(
                'Revisa los datos del formulario.'
            );
        }

        const urlBackoffice = obtenerUrlBackoffice(
            this.configService,
            origen
        );

        const { data, error } =
            await this.supabaseService
                .obtenerClienteRegistro()
                .auth.signUp({
                    email: correo,
                    password: contrasena,
                    options: {
                        data: {
                            nombre
                        },
                        emailRedirectTo:
                            `${urlBackoffice}/acceso`
                    }
                });

        if (error) {
            throw new BadRequestException(
                'No se ha podido iniciar el registro. ' +
                'Comprueba los datos introducidos.'
            );
        }

        const respuesta = {
            mensaje:
                'Si el registro se ha iniciado correctamente, ' +
                'revisa tu correo para verificar la cuenta.'
        };

        if (!data.user) {
            return respuesta;
        }

        const clientePrivado =
            this.supabaseService.obtenerCliente();

        // Comprobar que Supabase ha creado una identidad real.
        // signUp puede devolver una identidad ficticia cuando
        // alguien intenta registrarse con un correo existente.
        const { data: consulta, error: errorConsulta } =
            await clientePrivado.auth.admin.getUserById(
                data.user.id
            );

        const usuario = consulta?.user;

        if (
            errorConsulta ||
            !usuario ||
            usuario.email?.toLowerCase() !== correo
        ) {
            return respuesta;
        }

        // No reconstruir cuentas previamente existentes que ya tengan el correo confirmado
        if (usuario.email_confirmed_at) {
            return respuesta;
        }

        const cuentaExistente =
            await this.prisma.cuentas.findUnique({
                where: {
                    id: usuario.id
                }
            });

        if (cuentaExistente) {
            return respuesta;
        }

        // Marca modificable únicamente desde el servidor.
        // Permitirá reconocer un alta pendiente si falla Prisma.
        const { error: errorMarca } =
            await clientePrivado.auth.admin.updateUserById(
                usuario.id,
                {
                    app_metadata: {
                        ...usuario.app_metadata,
                        [this.marcaRegistroPendiente]: true
                    }
                }
            );


        // Aunque falle guardar la marca en Supabase Auth intentamos crear la cuenta en PostgreSQL.
        // Así evitamos dejar una identidad sin cuenta cuando la base de datos sí está disponible.
        const marcaPendienteGuardada = !errorMarca;

        try {
            await this.prisma.cuentas.create({
                data: {
                    id: usuario.id,
                    nombre,
                    correo,
                    rol: 'administrador',
                    estado: 'pendiente_verificacion'
                }
            });

        } catch {
            // Si tampoco se ha podido guardar la marca, no podemos acreditar automáticamente
            // que esta identidad corresponda a un alta pendiente.
            if (!marcaPendienteGuardada) {
                throw new ServiceUnavailableException(
                    'El registro no se ha podido completar. ' +
                    'La cuenta requiere una recuperación supervisada.'
                );
            }

            // Se conserva la identidad de Supabase Auth.
            // La marca permite recuperar el registro después de verificar el correo.
            throw new ServiceUnavailableException(
                'El registro está pendiente de completarse. ' +
                'No es necesario eliminar tu identidad.'
            );
        }


        return respuesta;
    }

    // Comprobar la identidad autenticada y el estado de la cuenta
    async sincronizar(autorizacion?: string) {

        if (
            !autorizacion ||
            !/^Bearer\s+\S+$/i.test(autorizacion)
        ) {
            throw new UnauthorizedException(
                'Debes iniciar sesión.'
            );
        }

        const token = autorizacion.split(/\s+/)[1];

        const { data, error } =
            await this.supabaseService.verificarUsuario(
                token
            );

        const usuario = data?.user;

        if (error || !usuario) {
            throw new UnauthorizedException(
                'La sesión no es válida o ha caducado.'
            );
        }

        if (!usuario.email || !usuario.email_confirmed_at) {
            throw new UnauthorizedException(
                'Debes verificar tu correo electrónico.'
            );
        }

        const cuenta =
            await this.prisma.cuentas.findUnique({
                where: {
                    id: usuario.id
                }
            });

        if (cuenta) {

            // Los superadministradores tienen un procedimiento de activación independiente mediante invitación.
            // Verificar el correo no activa automáticamente su cuenta.
            if (cuenta.rol === 'superadministrador') {
                return {
                    estado: cuenta.estado
                };
            }

            // Solo las cuentas pendientes pueden pasar automáticamente al estado activa
            if (cuenta.estado === 'pendiente_verificacion') {

                // Activar únicamente si la cuenta sigue pendiente.
                // Evita sobrescribir una suspensión o finalización realizada por otra petición simultánea.
                const resultado =
                    await this.prisma.cuentas.updateMany({
                        where: {
                            id: usuario.id,
                            estado: 'pendiente_verificacion'
                        },
                        data: {
                            estado: 'activa'
                        }
                    });


                if (resultado.count === 0) {
                    const cuentaActual =
                        await this.prisma.cuentas.findUnique({
                            where: {
                                id: usuario.id
                            },
                            select: {
                                estado: true
                            }
                        });

                    if (!cuentaActual) {
                        throw new ForbiddenException(
                            'No existe una cuenta operativa válida.'
                        );
                    }

                    // Otra operación ha cambiado el estado.
                    // Devuelve el estado real sin modificarlo.
                    return {
                        estado: cuentaActual.estado
                    };
                }

                // La actualización se ha realizado correctamente
                await this.retirarMarcaRegistro(usuario.id);

                return {
                    estado: 'activa'
                };

            }

            // No reactivar cuentas suspendidas o finalizadas
            return {
                estado: cuenta.estado
            };
        }

        // Si falta la cuenta, exigir una prueba creada por NestJS de que el alta está pendiente
        if (
            usuario.app_metadata?.[
            this.marcaRegistroPendiente
            ] !== true
        ) {
            throw new ForbiddenException(
                'No existe una cuenta operativa válida.'
            );
        }

        const nombre =
            typeof usuario.user_metadata?.nombre === 'string'
                ? usuario.user_metadata.nombre.trim()
                : '';

        if (!nombre) {
            throw new ServiceUnavailableException(
                'No se dispone de los datos necesarios ' +
                'para recuperar el registro.'
            );
        }

        // Recuperación de un registro pendiente acreditado
        try {
            await this.prisma.cuentas.create({
                data: {
                    id: usuario.id,
                    nombre,
                    correo: usuario.email.toLowerCase(),
                    rol: 'administrador',
                    estado: 'activa'
                }
            });
        } catch {
            // Si otra petición concurrente ya lo creó, no es necesario repetir la inserción
            const recuperada =
                await this.prisma.cuentas.findUnique({
                    where: {
                        id: usuario.id
                    }
                });

            if (!recuperada) {
                throw new ServiceUnavailableException(
                    'No se ha podido recuperar el registro.'
                );
            }

            await this.retirarMarcaRegistro(usuario.id);

            return {
                estado: recuperada.estado
            };
        }

        await this.retirarMarcaRegistro(usuario.id);

        return {
            estado: 'activa'
        };
    }

    // Limpiar la marca una vez completado el registro
    private async retirarMarcaRegistro(
        usuarioId: string
    ): Promise<void> {

        const clientePrivado =
            this.supabaseService.obtenerCliente();

        const { data, error } =
            await clientePrivado.auth.admin.getUserById(
                usuarioId
            );

        if (error || !data.user) {
            throw new ServiceUnavailableException(
                'No se ha podido finalizar la sincronización.'
            );
        }

        const { error: errorActualizacion } =
            await clientePrivado.auth.admin.updateUserById(
                usuarioId,
                {
                    app_metadata: {
                        ...data.user.app_metadata,
                        [this.marcaRegistroPendiente]: false
                    }
                }
            );

        if (errorActualizacion) {
            throw new ServiceUnavailableException(
                'No se ha podido finalizar la sincronización.'
            );
        }
    }

    // --------------------------------------------------
    // Gestión de la activación de una despedida por el administrador titular
    // --------------------------------------------------
    // Consultar el estado de activación de la cuenta autenticada.
    // No admitir identificadores de cuentas ajenas enviados desde el frontend.
    // El contenido de los mensajes privados no forma parte de esta consulta.
    async consultarEstadoMiActivacion(
        autorizacion?: string
    ) {

        const administradorId =
            await this.verificarTitularEdicionPerfil(
                autorizacion
            );


        const solicitud =
            await this.prisma.solicitudes_activacion.findFirst({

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

                    id: true,

                    estado: true,

                    solicitada_en: true,

                    validada_en: true,

                    procesar_desde: true,

                    procesamiento_iniciado_en: true

                },

                orderBy: {
                    solicitada_en: 'desc'
                }
            });


        const ultimaSolicitud = solicitud
            ? null
            : await this.prisma.solicitudes_activacion.findFirst({

                where: {
                    administrador_id: administradorId
                },

                select: {
                    id: true,
                    estado: true,
                    solicitada_en: true,
                    validada_en: true,
                    cancelada_en: true,
                    finalizada_en: true
                },

                orderBy: {
                    solicitada_en: 'desc'
                }
            });


        return {

            activacionEnCurso: solicitud !== null,

            estado: solicitud?.estado ?? 'sin_activacion',

            solicitud,

            ultimaSolicitud,

            // La autorización definitiva para cancelar se comprobará dentro de la transacción
            permiteCancelar:
                solicitud !== null &&
                [
                    'pendiente_validacion',
                    'periodo_seguridad'
                ].includes(solicitud.estado)
        };
    }


    // Cancelar una solicitud de activación mediante la sesión autenticada del administrador titular.
    // La cancelación solo se permite antes de que comience el procesamiento de las comunicaciones.
    // La solicitud y los avisos pendientes se cancelan dentro de la misma transacción.
    async cancelarMiActivacion(
        autorizacion: string | undefined,
        datos: CancelarActivacionDto
    ) {

        const administradorId =
            await this.verificarTitularEdicionPerfil(
                autorizacion
            );


        return this.cancelarActivacionInterna(

            administradorId,

            administradorId,

            'administrador',

            datos,

            'Cancelación expresa de la activación por el administrador titular.'
        );
    }


    // Cancelar una activación desde el panel de superadministración sin acceder a su contenido privado
    async cancelarActivacionSuperadministrador(
        autorizacion: string | undefined,
        administradorId: string,
        datos: CancelarActivacionSuperadminDto
    ) {

        const actorId =
            await this.comprobarSuperadministradorActivo(
                autorizacion
            );


        if (
            typeof datos.motivo !== 'string' ||
            !datos.motivo.trim() ||
            datos.motivo.trim().length > 1000
        ) {

            throw new BadRequestException(
                'Debes indicar un motivo válido para cancelar la activación.'
            );
        }


        return this.cancelarActivacionInterna(

            administradorId,

            actorId,

            'superadministrador',

            datos,

            datos.motivo.trim()
        );
    }


    // Aplicar el mismo procedimiento transaccional de cancelación para los dos roles autorizados
    private async cancelarActivacionInterna(

        administradorId: string,

        actorId: string,

        rolActor: 'administrador' | 'superadministrador',

        datos: CancelarActivacionDto,

        motivo: string

    ) {

        if (datos.confirmaCancelacion !== true) {

            throw new BadRequestException(
                'Debes confirmar expresamente la cancelación de la activación.'
            );
        }


        return this.prisma.$transaction(async tx => {

            // Bloquear las cuentas del titular y del actor siguiendo un orden estable
            await tx.$queryRaw`

                     SELECT id
     
                     FROM public.cuentas
     
                     WHERE id IN (
                         ${administradorId}::uuid,
                         ${actorId}::uuid
                     )
     
                     ORDER BY id
     
                     FOR UPDATE
                 `;

            const cuenta =
                await tx.cuentas.findUnique({

                    where: {
                        id: administradorId
                    },

                    select: {
                        rol: true,
                        estado: true
                    }
                });

            if (
                !cuenta ||
                cuenta.rol !== 'administrador'
            ) {

                throw new NotFoundException(
                    'No se ha encontrado la cuenta de administrador.'
                );
            }

            // Comprobar nuevamente el rol y estado del actor dentro de la transacción
            const actor =
                await tx.cuentas.findUnique({

                    where: {
                        id: actorId
                    },

                    select: {
                        rol: true,
                        estado: true
                    }
                });

            if (

                !actor ||

                actor.estado !== 'activa' ||

                actor.rol !== rolActor ||

                (
                    rolActor === 'administrador' &&
                    actorId !== administradorId
                )

            ) {

                throw new ForbiddenException(
                    'No dispones de autorización para cancelar esta activación.'
                );
            }

            // Permitir que el superadministrador cancele también una activación detenida por suspensión de la cuenta
            if (

                cuenta.estado !== 'activa' &&

                !(
                    rolActor === 'superadministrador' &&
                    cuenta.estado === 'suspendida'
                )

            ) {

                throw new ConflictException(
                    'El estado de la cuenta no permite cancelar la activación.'
                );
            }


            // Bloquear solo la solicitud perteneciente a la cuenta cuya activación se quiere cancelar
            await tx.$queryRaw`
            SELECT id
            FROM public.solicitudes_activacion
            WHERE id = ${datos.solicitudId}::uuid
                AND administrador_id = ${administradorId}::uuid
            FOR UPDATE
        `;


            const solicitud =
                await tx.solicitudes_activacion.findFirst({

                    where: {
                        id: datos.solicitudId,
                        administrador_id: administradorId
                    },

                    select: {
                        id: true,
                        estado: true,
                        cancelada_en: true,
                        procesamiento_iniciado_en: true
                    }
                });


            if (!solicitud) {

                throw new NotFoundException(
                    'No se ha encontrado la solicitud de activación.'
                );
            }


            // Devolver el resultado anterior si la cancelación ya se había registrado correctamente
            if (solicitud.estado === 'cancelada') {

                return {
                    solicitudId: solicitud.id,
                    estado: 'cancelada',
                    canceladaEn: solicitud.cancelada_en,
                    mensaje: 'La activación ya estaba cancelada.'
                };
            }


            // Impedir la cancelación una vez iniciado el procesamiento de las comunicaciones
            if (
                ![
                    'pendiente_validacion',
                    'periodo_seguridad'
                ].includes(solicitud.estado) ||
                solicitud.procesamiento_iniciado_en !== null
            ) {

                throw new ConflictException(
                    'La activación ya no puede cancelarse porque el procesamiento de las comunicaciones ha comenzado o ha finalizado.'
                );
            }


            // Obtener la fecha efectiva de cancelación utilizando la hora de PostgreSQL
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
                    'No se ha podido determinar la fecha de cancelación.'
                );
            }


            // Registrar la cancelación conservando las fechas y las identidades de los lanzadores que intervinieron
            await tx.solicitudes_activacion.update({

                where: {
                    id: solicitud.id
                },

                data: {
                    estado: 'cancelada',
                    cancelada_en: ahora,
                    cancelada_por_id: actorId,
                    cancelada_por_tipo: rolActor,
                    motivo_cancelacion: motivo
                }
            });

            // Retirar cualquier programación pendiente del lote cancelado sin alterar los datos congelados
            await tx.comunicaciones_lote.updateMany({

                where: {

                    solicitud_id: solicitud.id,

                    estado_envio: 'pendiente',

                    numero_intentos: 0,

                    proximo_intento_en: {
                        not: null
                    }
                },

                data: {

                    proximo_intento_en: null,

                    actualizado_en: ahora
                }
            });

            // Cancelar todos los avisos pendientes de la solicitud sin eliminar su historial ni alterar los avisos entregados
            await tx.avisos_activacion_administrador.updateMany({

                where: {
                    solicitud_id: solicitud.id,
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

            // Registrar la identidad y el rol del actor que ha cancelado la activación
            await tx.auditoria_operaciones_cuentas.create({

                data: {
                    cuenta_afectada_id: administradorId,
                    actor_id: actorId,
                    rol_actor: rolActor,
                    accion: 'cancelar_activacion',
                    resultado: 'realizada',
                    campos_modificados: [
                        'estado',
                        'cancelada_en'
                    ],
                    fecha_evento: ahora
                }
            });


            return {

                solicitudId: solicitud.id,

                estado: 'cancelada',

                canceladaEn: ahora,

                mensaje:

                    rolActor === 'administrador'

                        ? 'La activación de tu despedida se ha cancelado correctamente.'

                        : 'La activación de esta despedida se ha cancelado correctamente.'
            };

        }, {
            isolationLevel: 'ReadCommitted'
        });
    }


}


