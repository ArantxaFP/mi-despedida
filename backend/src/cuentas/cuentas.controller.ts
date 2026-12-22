import { Body, Controller, Headers, Patch, Post, Get, Param, ParseUUIDPipe, ValidationPipe, Query, DefaultValuePipe, ParseIntPipe, Delete } from '@nestjs/common';
import { CuentasService } from './cuentas.service';

import { RegistrarCuentaDto } from './dto/registrar-cuenta.dto';
import { EditarCuentaSuperadminDto } from './dto/editar-cuenta-superadmin.dto';
import { CredencialBloqueoDto } from './dto/credencial-bloqueo.dto';
import { ActualizarDatosPerfilBloqueoDto } from './dto/actualizar-datos-perfil-bloqueo.dto';
import { SuspenderCuentaDto } from './dto/suspender-cuenta.dto';
import { CrearSuperadministradorDto } from './dto/crear-superadministrador.dto';
import { ActivarSuperadministradorDto } from './dto/activar-superadministrador.dto';
import { CancelarActivacionDto } from './dto/cancelar-activacion.dto';
import { CancelarActivacionSuperadminDto } from './dto/cancelar-activacion-superadmin.dto';
import { DetenerEnviosSuperadminDto } from './dto/detener-envios-superadmin.dto';
import { RestablecerAccesoSuperadminDto } from './dto/restablecer-acceso-superadmin.dto';
import { EditarDestinatarioSuperadminDto } from './dto/editar-destinatario-superadmin.dto';
import { EliminarDestinatarioSuperadminDto } from './dto/eliminar-destinatario-superadmin.dto';

@Controller('cuentas')
export class CuentasController {

    constructor(
        private readonly cuentasService: CuentasService
    ) { }

    // Registro de nuevos administradores.
    // No exige sesión porque el usuario aún no tiene cuenta porque está en el proceso de creación.
    @Post('registro')
    async registrar(
        @Body() datos: RegistrarCuentaDto,
        @Headers('origin') origen?: string
    ) {
        return this.cuentasService.registrar(datos, origen);
    }

    // Sincronizar la cuenta después de verificar el correo.
    // También permite recuperar un registro incompleto cuando NestJS puede acreditar que estaba pendiente.
    @Post('sincronizar')
    async sincronizar(
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.sincronizar(autorizacion);
    }

    // Consultar el rol y el estado de la cuenta autenticada.
    // Se utilizará para dirigir al usuario a su panel correspondiente.
    @Get('mi-acceso')
    async obtenerMiAcceso(
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.obtenerMiAcceso(autorizacion);
    }


    // Listado exclusivo de usuarios superadministradores
    @Get('superadmin/superadministradores')
    async listarSuperadministradores(
        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.listarSuperadministradores(
            autorizacion
        );
    }



    // Resumen de la plataforma para el inicio dashboard de superadministración
    @Get('superadmin/resumen')
    async obtenerResumenSuperadministracion(
        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.obtenerResumenSuperadministracion(
            autorizacion
        );
    }

    // --------------------------------------------------
    // Endpoints privados de consulta de tablas
    // --------------------------------------------------

    // Consultar los registros de una tabla expresamente autorizada
    @Get('superadmin/consultas/:tabla')
    async consultarTablaSuperadministrador(
        @Headers('authorization') autorizacion: string | undefined,
        @Param('tabla') tabla: string,
        @Query('pagina', new DefaultValuePipe(1), ParseIntPipe) pagina: number,
        @Query('buscar') buscar?: string,
        @Query('lanzadorId') lanzadorId?: string
    ) {
        return this.cuentasService.consultarTablaSuperadministrador(
            autorizacion,
            tabla,
            pagina,
            buscar,
            lanzadorId
        );
    }

    // ----------------------------------------------------------------
    // Gestión de contactos destinatarios desde superadministración
    // ----------------------------------------------------------------

    // Modificar los datos identificativos de un destinatario de una cuenta activa
    @Patch('superadmin/cuentas/:id/destinatarios/:contactoId')
    async actualizarDestinatarioSuperadministrador(

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        administradorId: string,

        @Param('contactoId', new ParseUUIDPipe({ version: 'all' }))
        contactoId: string,

        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: EditarDestinatarioSuperadminDto

    ) {

        return this.cuentasService.actualizarDestinatarioSuperadministrador(
            autorizacion,
            administradorId,
            contactoId,
            datos
        );
    }


    // Eliminar un destinatario y su mensaje personal asociado
    @Delete('superadmin/cuentas/:id/destinatarios/:contactoId')
    async eliminarDestinatarioSuperadministrador(

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        administradorId: string,

        @Param('contactoId', new ParseUUIDPipe({ version: 'all' }))
        contactoId: string,

        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: EliminarDestinatarioSuperadminDto

    ) {

        return this.cuentasService.eliminarDestinatarioSuperadministrador(
            autorizacion,
            administradorId,
            contactoId,
            datos
        );
    }

    // --------------------------------------------------
    // Endpoints privados de gestión de avisos de seguridad
    // --------------------------------------------------

    // Consultar los avisos de seguridad registrados en la plataforma
    @Get('superadmin/avisos')
    async listarAvisosSuperadministrador(

        @Headers('authorization')
        autorizacion: string | undefined,

        @Query(
            'pagina',
            new DefaultValuePipe(1),
            ParseIntPipe
        )
        pagina: number,

        @Query('estado')
        estado?: string,

        @Query('administradorId')
        administradorId?: string

    ) {

        return this.cuentasService.listarAvisosSuperadministrador(
            autorizacion,
            pagina,
            estado,
            administradorId
        );
    }


    // Consultar el historial de intentos de un aviso de seguridad
    @Get('superadmin/avisos/:id/intentos')
    async listarIntentosAvisoSuperadministrador(

        @Headers('authorization')
        autorizacion: string | undefined,

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        avisoId: string,

        @Query(
            'pagina',
            new DefaultValuePipe(1),
            ParseIntPipe
        )
        pagina: number

    ) {

        return this.cuentasService.listarIntentosAvisoSuperadministrador(
            autorizacion,
            avisoId,
            pagina
        );
    }


    // Consultar los eventos de Brevo asociados a un intento de envío
    @Get('superadmin/intentos-avisos/:id/eventos')
    async listarEventosIntentoAvisoSuperadministrador(

        @Headers('authorization')
        autorizacion: string | undefined,

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        intentoId: string,

        @Query(
            'pagina',
            new DefaultValuePipe(1),
            ParseIntPipe
        )
        pagina: number

    ) {

        return this.cuentasService.listarEventosIntentoAvisoSuperadministrador(
            autorizacion,
            intentoId,
            pagina
        );
    }


    // Solicitar un reintento manual de envío de un aviso de seguridad
    @Post('superadmin/avisos/:id/reintentar')
    async solicitarReintentoManualAvisoSuperadministrador(

        @Headers('authorization')
        autorizacion: string | undefined,

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        avisoId: string

    ) {

        return this.cuentasService
            .solicitarReintentoManualAvisoSuperadministrador(
                autorizacion,
                avisoId
            );
    }


    // Consultar el histórico de superadministradores eliminados
    @Get('superadmin/superadministradores/historico')
    async listarHistoricoSuperadministradores(
        @Headers('authorization')
        autorizacion: string | undefined,

        @Query(
            'pagina',
            new DefaultValuePipe(1),
            ParseIntPipe
        )
        pagina: number
    ) {
        return this.cuentasService.listarHistoricoSuperadministradores(
            autorizacion,
            pagina
        );
    }


    // Reenviar invitación pendiente de superadministrador
    @Post('superadmin/superadministradores/:id/reenviar-invitacion')
    async reenviarInvitacionSuperadministrador(
        @Headers('authorization')
        autorizacion: string | undefined,

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string
    ) {
        return this.cuentasService.reenviarInvitacionSuperadministrador(
            autorizacion,
            cuentaId
        );
    }


    // Eliminar un superadministrador con protección propia y auditoría
    @Delete('superadmin/superadministradores/:id')
    async eliminarSuperadministrador(
        @Headers('authorization')
        autorizacion: string | undefined,

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string
    ) {
        return this.cuentasService.eliminarSuperadministrador(
            autorizacion,
            cuentaId
        );
    }


    // Crear e invitar un superadministrador
    @Post('superadmin/superadministradores')
    async crearSuperadministrador(
        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CrearSuperadministradorDto
    ) {
        return this.cuentasService.crearSuperadministrador(
            autorizacion,
            datos
        );
    }

    // Activar una invitación después de verificar el correo.
    // La identidad del invitado se obtiene de su sesión Supabase.
    @Post('superadmin/activar-invitacion')
    async activarSuperadministrador(
        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: ActivarSuperadministradorDto
    ) {
        return this.cuentasService.activarSuperadministrador(
            autorizacion,
            datos
        );
    }

    // Listado de cuentas exclusivo del superadministrador
    @Get('superadmin/listado')
    async listarCuentasSuperadministrador(
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.listarCuentasSuperadministrador(
            autorizacion
        );
    }


    // Consultar la auditoría de una cuenta concreta
    @Get('superadmin/cuentas/:id/auditoria')
    async listarAuditoriaCuentaSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion: string | undefined,

        @Query(
            'pagina',
            new DefaultValuePipe(1),
            ParseIntPipe
        )
        pagina: number
    ) {
        return this.cuentasService.listarAuditoriaCuentaSuperadministrador(
            autorizacion,
            cuentaId,
            pagina
        );
    }

    // Solo permite consultar los cambios propuestos.
    // No guarda modificaciones en la base de datos.
    @Post('superadmin/cuentas/:id/previsualizar-edicion')
    async previsualizarEdicionSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: EditarCuentaSuperadminDto,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService
            .previsualizarEdicionCuentaSuperadministrador(
                autorizacion,
                cuentaId,
                datos
            );
    }


    @Post('superadmin/cuentas/:id/bloqueo')
    async adquirirBloqueoEdicionSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.adquirirBloqueoEdicionSuperadministrador(
            autorizacion,
            cuentaId
        );
    }

    @Post('superadmin/cuentas/:id/bloqueo/renovar')
    async renovarBloqueoEdicionSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,
        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CredencialBloqueoDto,
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.renovarBloqueoEdicionSuperadministrador(
            autorizacion,
            cuentaId,
            datos.token
        );
    }

    @Post('superadmin/cuentas/:id/bloqueo/liberar')
    async liberarBloqueoEdicionSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,
        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CredencialBloqueoDto,
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.liberarBloqueoEdicionSuperadministrador(
            autorizacion,
            cuentaId,
            datos.token
        );
    }

    @Patch('superadmin/cuentas/:id/datos-con-bloqueo')
    async actualizarDatosCuentaSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: ActualizarDatosPerfilBloqueoDto
    ) {
        return this.cuentasService.actualizarDatosCuentaSuperadministrador(
            autorizacion,
            cuentaId,
            datos
        );
    }


    // Suspender una cuenta
    @Patch('superadmin/cuentas/:id/suspender')
    async suspenderCuentaSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: SuspenderCuentaDto
    ) {
        return this.cuentasService.suspenderCuentaSuperadministrador(
            autorizacion,
            cuentaId,
            datos
        );
    }


    // Reactivar una cuenta suspendida desde el panel de superadministración
    @Patch('superadmin/cuentas/:id/reactivar')
    async reactivarCuentaSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.reactivarCuentaSuperadministrador(
            autorizacion,
            cuentaId
        );
    }

    // Dar de baja una cuenta de administrador desde superadministración
    @Patch('superadmin/cuentas/:id/baja')
    async darDeBajaCuentaSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.darDeBajaCuentaSuperadministrador(
            autorizacion,
            cuentaId
        );
    }

    // Recuperar una cuenta dada de baja desde superadministración
    @Patch('superadmin/cuentas/:id/recuperar')
    async recuperarCuentaSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.recuperarCuentaSuperadministrador(
            autorizacion,
            cuentaId
        );
    }


    // Solicitar un bloqueo prioritario para editar el perfil
    @Post('edicion/:id/bloqueo')
    async adquirirBloqueoEdicionPerfil(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.adquirirBloqueoEdicionPerfil(
            autorizacion,
            cuentaId
        );
    }


    // Renovar el bloqueo de edición del administrador titular
    @Post('edicion/:id/bloqueo/renovar')
    async renovarBloqueoEdicionPerfil(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CredencialBloqueoDto,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.renovarBloqueoEdicionPerfil(
            autorizacion,
            cuentaId,
            datos.token
        );
    }


    // Liberar el bloqueo cuando se cancela la edición
    @Post('edicion/:id/bloqueo/liberar')
    async liberarBloqueoEdicionPerfil(
        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CredencialBloqueoDto,

        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.liberarBloqueoEdicionPerfil(
            autorizacion,
            cuentaId,
            datos.token
        );
    }

    @Get('perfil')
    async obtenerDatosPerfil(
        @Headers('authorization') autorizacion?: string
    ) {
        return this.cuentasService.obtenerDatosPerfil(autorizacion);
    }

    // Consultar las autorizaciones del administrador como lanzador de otras cuentas
    @Get('perfil/autorizaciones')
    async obtenerMisAutorizaciones(
        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.obtenerMisAutorizaciones(
            autorizacion
        );
    }

    // Baja voluntaria solicitada desde Mi perfil.
    // El backend identifica al titular mediante su sesión, sin aceptar el identificador de otra cuenta desde el frontend.
    @Patch('perfil/baja')
    async darDeBajaMiCuenta(
        @Headers('authorization')
        autorizacion?: string
    ) {
        return this.cuentasService.darDeBajaMiCuenta(
            autorizacion
        );
    }


    // Actualizar nombre y apellidos del administrador
    @Patch('perfil/datos-con-bloqueo')
    async actualizarDatosPerfilBloqueo(
        @Headers('authorization') autorizacion: string | undefined,
        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: ActualizarDatosPerfilBloqueoDto
    ) {
        return this.cuentasService.actualizarDatosPerfilConBloqueo(
            autorizacion,
            datos
        );
    }

    // --------------------------------------------------
    // Gestión de la activación por el administrador titular
    // --------------------------------------------------
    // Consultar el estado de activación de la propia despedida
    @Get('perfil/activacion')
    async consultarEstadoMiActivacion(

        @Headers('authorization')
        autorizacion?: string

    ) {

        return this.cuentasService.consultarEstadoMiActivacion(
            autorizacion
        );
    }


    // Cancelar la activación de la propia despedida
    @Post('perfil/activacion/cancelar')
    async cancelarMiActivacion(

        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CancelarActivacionDto

    ) {

        return this.cuentasService.cancelarMiActivacion(
            autorizacion,
            datos
        );
    }

    // Cancelar expresamente una activación desde el panel de superadministración
    @Post('superadmin/cuentas/:id/activacion/cancelar')
    async cancelarActivacionSuperadministrador(

        @Param('id', new ParseUUIDPipe({ version: 'all' }))
        cuentaId: string,

        @Headers('authorization')
        autorizacion: string | undefined,

        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        }))
        datos: CancelarActivacionSuperadminDto

    ) {

        return this.cuentasService.cancelarActivacionSuperadministrador(
            autorizacion,
            cuentaId,
            datos
        );
    }

    // Detener los envíos de una despedida cuyo procesamiento ya ha comenzado
    @Post('superadmin/cuentas/:id/activacion/detener-envios')
    async detenerEnviosSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' })) cuentaId: string,
        @Headers('authorization') autorizacion: string | undefined,
        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        })) datos: DetenerEnviosSuperadminDto
    ) {
        return this.cuentasService.detenerEnviosSuperadministrador(
            autorizacion, cuentaId, datos
        );
    }


    // Restablecer el acceso del administrador tras resolver una activación errónea detenida
    @Post('superadmin/cuentas/:id/activacion/restablecer-acceso')
    async restablecerAccesoSuperadministrador(
        @Param('id', new ParseUUIDPipe({ version: 'all' })) cuentaId: string,
        @Headers('authorization') autorizacion: string | undefined,
        @Body(new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true
        })) datos: RestablecerAccesoSuperadminDto
    ) {
        return this.cuentasService.restablecerAccesoSuperadministrador(
            autorizacion, cuentaId, datos
        );
    }

}
