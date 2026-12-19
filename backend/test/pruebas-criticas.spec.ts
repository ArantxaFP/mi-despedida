import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContactosLanzadoresService } from '../src/contactos-lanzadores/contactos-lanzadores.service';
import { ComunicacionesDespedidaService } from '../src/comunicaciones-despedida/comunicaciones-despedida.service';
import { CuentasService } from '../src/cuentas/cuentas.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { CorreoService } from '../src/correo/correo.service';
import type { CuotasBrevoService } from '../src/correo/cuotas-brevo.service';
import type { NotificacionesAdministradorService } from '../src/correo/notificaciones-administrador.service';
import type { SupabaseService } from '../src/supabase/supabase.service';
import type { BloqueosEdicionCuentasService } from '../src/cuentas/bloqueos-edicion-cuentas.service';
import type { AvisosActivacionDespedidaService } from '../src/avisos-activacion-despedida/avisos-activacion-despedida.service';

// Identificadores ficticios y configuración aislada de los servicios externos
const administradorId = '00000000-0000-4000-8000-000000000001';
const solicitudId = '00000000-0000-4000-8000-000000000002';
const lanzadorId = '00000000-0000-4000-8000-000000000003';
const asignacionId = '00000000-0000-4000-8000-000000000004';
const sesionId = '00000000-0000-4000-8000-000000000005';
const comunicacionId = '00000000-0000-4000-8000-000000000006';
const intentoId = '00000000-0000-4000-8000-000000000007';
const segundaAsignacionId = '00000000-0000-4000-8000-000000000008';
const token = 'a'.repeat(64);
const ahora = new Date('2026-12-04T12:00:00Z');
const cuenta = { id: administradorId, rol: 'administrador', estado: 'activa', version: 1, nombre: 'Demo', apellidos: null };
const config = {
    get: (clave: string) => ({ MODO_FUNCIONAMIENTO: 'MVP', COMUNICACIONES_DESPEDIDA_AUTOMATICAS: 'true' } as Record<string, string>)[clave]
} as unknown as ConfigService;
const modulos: TestingModule[] = [];

// Preparar módulos de prueba sin importar AppModule ni crear conexiones reales
async function prepararServicio<T>(clase: new (...args: never[]) => T, fabrica: () => T): Promise<T> {
    const modulo = await Test.createTestingModule({ providers: [{ provide: clase, useFactory: fabrica }] }).compile();
    modulos.push(modulo);
    return modulo.get(clase);
}

afterEach(async () => {
    for (const modulo of modulos.splice(0)) await modulo.close();
    vi.restoreAllMocks();
});

// Simular las transacciones ejecutando sus operaciones sobre datos en memoria
function prismaSimulado<T extends object>(tx: T): PrismaService {
    return { ...tx, $transaction: async (operacion: (transaccion: T) => unknown) => operacion(tx) } as unknown as PrismaService;
}

// Responder a las consultas de hora y bloqueo de cuentas sin conectarse a PostgreSQL
function consultaSimulada() {
    return vi.fn(async (sql: TemplateStringsArray) => {
        const consulta = sql.join(' ');
        if (consulta.includes('clock_timestamp()')) return [{ ahora }];
        if (consulta.includes('FROM public.cuentas')) return [cuenta];
        return [];
    });
}

function correoSimulado() {
    return { enviarComunicacionDespedida: vi.fn().mockResolvedValue('referencia-prueba') };
}

async function prepararComunicaciones(prisma: PrismaService, correo: ReturnType<typeof correoSimulado>) {
    const cuotas = { obtenerBloqueoActivo: vi.fn().mockResolvedValue(null) };
    return prepararServicio(ComunicacionesDespedidaService, () => new ComunicacionesDespedidaService(
        prisma, config, correo as unknown as CorreoService, cuotas as unknown as CuotasBrevoService
    ));
}

describe('CU13 - Segunda validación de la activación', () => {
    it.each([
        ['misma asignación', asignacionId],
        ['otra asignación del mismo lanzador', segundaAsignacionId]
    ])('CP058 - Rechazar al solicitante (%s)', async (_descripcion, asignacionActual) => {
        const sesion = { id: sesionId, lanzador_id: lanzadorId, asignacion_id: asignacionActual, revocado_en: null, caduca_en: new Date(Date.now() + 600000) };
        const asignacion = { id: asignacionActual, administrador_id: administradorId, lanzador_id: lanzadorId };
        const solicitud = {
            id: solicitudId, estado: 'pendiente_validacion', asignacion_solicitante_id: asignacionId,
            asignacion_validador_id: null, solicitada_en: ahora, validada_en: null, procesar_desde: null, cancelada_en: null,
            asignacion_solicitante: { id: asignacionId, administrador_id: administradorId, lanzador_id: lanzadorId, estado: 'aceptada', lanzadores: { id: lanzadorId, usuario_id: null, correo: 'lanzador@example.invalid' } }
        };
        const tx = {
            $queryRaw: consultaSimulada(),
            $executeRaw: vi.fn(),
            sesiones_lanzadores: { findUnique: vi.fn().mockResolvedValue(sesion), findFirst: vi.fn().mockResolvedValue(sesion), update: vi.fn().mockResolvedValue(sesion) },
            lanzadores: { findUnique: vi.fn().mockResolvedValue({ id: lanzadorId, usuario_id: null, correo: 'lanzador@example.invalid' }) },
            asignaciones_lanzadores: { findUnique: vi.fn().mockResolvedValue(asignacion), findFirst: vi.fn().mockResolvedValue(asignacion) },
            solicitudes_activacion: { findFirst: vi.fn().mockResolvedValue(solicitud), updateMany: vi.fn() },
            avisos_activacion_administrador: { updateMany: vi.fn(), create: vi.fn() }
        };

        const notificaciones = {
            enviarNotificacionPendiente: vi.fn().mockResolvedValue(undefined)
        } as unknown as NotificacionesAdministradorService;

        const servicio = await prepararServicio(ContactosLanzadoresService, () => new ContactosLanzadoresService(
            prismaSimulado(tx),
            {} as CorreoService,
            config,
            notificaciones
        ));

        await expect(servicio.confirmarActivacionLanzador({ solicitudId, confirmaValidacion: true }, token)).rejects.toMatchObject({ status: 403, message: 'La solicitud debe ser confirmada por otro contacto lanzador.' });
        expect(tx.sesiones_lanzadores.update).toHaveBeenCalledOnce();
        expect(tx.solicitudes_activacion.updateMany).not.toHaveBeenCalled();
        expect(tx.avisos_activacion_administrador.create).not.toHaveBeenCalled();
        expect(solicitud).toMatchObject({ estado: 'pendiente_validacion', validada_en: null, procesar_desde: null });
    });
});

describe('CU14 - Cancelación de la activación', () => {
    it.each(['pendiente_validacion', 'periodo_seguridad'])('CP064 - Cancelar en %s e impedir la autorización del envío', async estado => {
        const solicitud = {
            id: solicitudId, estado, solicitada_en: ahora, cancelada_en: null as Date | null,
            procesamiento_iniciado_en: null, solicitud_previa_detenida_id: null, estado_previo_detenido: null,
            validada_en: estado === 'periodo_seguridad' ? new Date(ahora.getTime() - 86400000) : null,
            procesar_desde: estado === 'periodo_seguridad' ? ahora : null,
            finalizada_en: null, envios_detenidos_en: null, administrador_nombre_congelado: 'Demo', mensaje_general: 'Mensaje ficticio'
        };
        const tx = {
            $queryRaw: consultaSimulada(),
            cuentas: { findUnique: vi.fn().mockResolvedValue(cuenta) },
            solicitudes_activacion: {
                findFirst: vi.fn().mockResolvedValue(solicitud), updateMany: vi.fn(),
                update: vi.fn(async ({ data }: { data: Partial<typeof solicitud> }) => Object.assign(solicitud, data))
            },
            comunicaciones_lote: { updateMany: vi.fn().mockResolvedValue({ count: 1 }), findMany: vi.fn().mockResolvedValue([{ id: comunicacionId, solicitud_id: solicitudId, solicitudes_activacion: { administrador_id: administradorId } }]) },
            intentos_envio: { create: vi.fn() },
            avisos_activacion_administrador: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
            auditoria_operaciones_cuentas: { create: vi.fn().mockResolvedValue({}) }
        };
        const prisma = prismaSimulado(tx);
        const correo = correoSimulado();
        const supabase = { verificarUsuario: vi.fn().mockResolvedValue({ data: { user: { id: administradorId, email_confirmed_at: ahora.toISOString() } }, error: null }) };
        const cuentas = await prepararServicio(CuentasService, () => new CuentasService(
            prisma, supabase as unknown as SupabaseService, config, {} as BloqueosEdicionCuentasService,
            correo as unknown as CorreoService, {} as AvisosActivacionDespedidaService
        ));
        const comunicaciones = await prepararComunicaciones(prisma, correo);
        const resultado = await cuentas.cancelarMiActivacion('Bearer token-ficticio', { solicitudId, confirmaCancelacion: true });
        expect(resultado.estado).toBe('cancelada');
        expect(tx.solicitudes_activacion.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ estado: 'cancelada', cancelada_por_id: administradorId, cancelada_por_tipo: 'administrador', cancelada_en: ahora }) }));
        expect(tx.auditoria_operaciones_cuentas.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ accion: 'cancelar_activacion', actor_id: administradorId, fecha_evento: ahora }) }));
        expect(tx.comunicaciones_lote.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ proximo_intento_en: null }) }));
        expect(await comunicaciones['prepararLoteComunicaciones'](solicitudId, administradorId)).toBeNull();
        // Simular una comunicación seleccionada antes de la cancelación para comprobar la segunda validación del estado
        await comunicaciones['ejecutarComunicacionesPendientes']();
        expect(tx.solicitudes_activacion.updateMany).not.toHaveBeenCalled();
        expect(tx.intentos_envio.create).not.toHaveBeenCalled();
        expect(correo.enviarComunicacionDespedida).not.toHaveBeenCalled();
    });
});

// Construir un escenario de envío con persistencia simulada del estado de una comunicación
async function prepararReserva() {
    const solicitud = { id: solicitudId, administrador_id: administradorId, estado: 'en_procesamiento', procesamiento_iniciado_en: ahora, cancelada_en: null, finalizada_en: null, envios_detenidos_en: null, administrador_nombre_congelado: 'Demo', mensaje_general: 'Mensaje ficticio', informacion_ceremonia: null };
    const comunicacion = { id: comunicacionId, solicitud_id: solicitudId, estado_envio: 'pendiente', entregado_en: null as Date | null, numero_intentos: 0, proximo_intento_en: ahora as Date | null, destinatario_nombre: 'Destinatario ficticio', destinatario_correo: 'destinatario@example.invalid', mensaje_privado: null, solicitudes_activacion: solicitud };
    const intento = { id: intentoId, comunicacion_id: comunicacionId, estado: 'en_proceso', referencia_proveedor: null, aceptado_por_brevo_en: null, entregado_en: null, finalizado_en: null, iniciado_en: ahora, comunicaciones_lote: comunicacion };
    const tx = {
        $queryRaw: consultaSimulada(),
        solicitudes_activacion: { findFirst: vi.fn().mockResolvedValue(solicitud) },
        comunicaciones_lote: {
            findFirst: vi.fn().mockResolvedValue(comunicacion),
            findMany: vi.fn().mockResolvedValue([{ id: comunicacionId, solicitud_id: solicitudId, solicitudes_activacion: { administrador_id: administradorId } }]),
            update: vi.fn(async ({ data }: { data: { estado_envio: string; numero_intentos: { increment: number }; proximo_intento_en: null } }) => {
                comunicacion.estado_envio = data.estado_envio;
                comunicacion.numero_intentos += data.numero_intentos.increment;
                comunicacion.proximo_intento_en = data.proximo_intento_en;
                return comunicacion;
            })
        },
        intentos_envio: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue(intento), findUnique: vi.fn().mockResolvedValue(intento) }
    };
    const correo = correoSimulado();
    const servicio = await prepararComunicaciones(prismaSimulado(tx), correo);
    return { servicio, tx, comunicacion, correo };
}

describe('CU15 - Prevención de envíos duplicados', () => {
    it('CP072 - Reservar una comunicación una sola vez y rechazar la siguiente reserva', async () => {
        const { servicio, tx, comunicacion } = await prepararReserva();
        const reserva = await servicio['reservarIntentoComunicacion'](administradorId, solicitudId, comunicacionId);
        expect(reserva).toEqual({ administradorId, solicitudId, comunicacionId, intentoId });
        expect(comunicacion.estado_envio).toBe('en_proceso');
        expect(await servicio['reservarIntentoComunicacion'](administradorId, solicitudId, comunicacionId)).toBeNull();
        expect(tx.intentos_envio.create).toHaveBeenCalledOnce();
        expect(tx.comunicaciones_lote.update).toHaveBeenCalledOnce();
    });

    it('CP072 - Repetir el envío pendiente sin duplicar la petición al proveedor simulado', async () => {
        const { servicio, tx, correo, comunicacion } = await prepararReserva();
        // Simular únicamente el registro posterior de la aceptación del proveedor
        const persistencia = servicio as unknown as { registrarResultadoIntentoComunicacion: (...args: unknown[]) => Promise<void> };
        const registrar = vi.spyOn(persistencia, 'registrarResultadoIntentoComunicacion').mockImplementation(async () => {
            comunicacion.estado_envio = 'aceptado_brevo';
        });
        await servicio['ejecutarComunicacionesPendientes']();
        await servicio['ejecutarComunicacionesPendientes']();
        expect(correo.enviarComunicacionDespedida).toHaveBeenCalledOnce();
        expect(correo.enviarComunicacionDespedida).toHaveBeenCalledWith(expect.objectContaining({ intentoId, correoDestinatario: 'destinatario@example.invalid' }));
        expect(registrar).toHaveBeenCalledWith(expect.objectContaining({ intentoId }), { estado: 'aceptado', referenciaProveedor: 'referencia-prueba' });
        expect(tx.intentos_envio.create).toHaveBeenCalledOnce();
    });

    it('CP072 - Impedir otro intento si existe uno sin resolver', async () => {
        const { servicio, tx } = await prepararReserva();
        tx.intentos_envio.findFirst.mockResolvedValueOnce({ id: intentoId });
        expect(await servicio['reservarIntentoComunicacion'](administradorId, solicitudId, comunicacionId)).toBeNull();
        expect(tx.intentos_envio.create).not.toHaveBeenCalled();
        expect(tx.comunicaciones_lote.update).not.toHaveBeenCalled();
    });

    it('CP072 - Impedir otro intento para una comunicación entregada', async () => {
        const { servicio, tx, comunicacion, correo } = await prepararReserva();
        comunicacion.estado_envio = 'entregado';
        comunicacion.entregado_en = ahora;
        expect(await servicio['reservarIntentoComunicacion'](administradorId, solicitudId, comunicacionId)).toBeNull();
        expect(tx.intentos_envio.create).not.toHaveBeenCalled();
        expect(correo.enviarComunicacionDespedida).not.toHaveBeenCalled();
    });

    it('CP072 - Impedir una reserva cuando el historial ya acredita una entrega', async () => {
        const { servicio, tx } = await prepararReserva();
        tx.intentos_envio.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: intentoId });
        expect(await servicio['reservarIntentoComunicacion'](administradorId, solicitudId, comunicacionId)).toBeNull();
        expect(tx.intentos_envio.create).not.toHaveBeenCalled();
    });

    it('CP072 - Evitar ciclos simultáneos en la misma instancia del backend', async () => {
        const { servicio } = await prepararReserva();
        // Aislar el ciclo de procesamiento y mantenerlo ocupado hasta que se compruebe la segunda invocación
        const etapas = servicio as unknown as Record<string, () => Promise<void>>;
        let liberar!: () => void;
        const espera = new Promise<void>(resolve => { liberar = resolve; });
        const recuperar = vi.spyOn(etapas, 'recuperarEventosComunicacionesBrevoPendientes').mockImplementationOnce(() => espera).mockResolvedValue(undefined);
        vi.spyOn(etapas, 'recuperarIntentosComunicacionesInterrumpidos').mockResolvedValue(undefined);
        vi.spyOn(etapas, 'resolverComunicacionesPendientesConfirmacion').mockResolvedValue(undefined);
        vi.spyOn(etapas, 'prepararLotesPendientes').mockResolvedValue(undefined);
        vi.spyOn(etapas, 'revisarCierresPendientes').mockResolvedValue(undefined);
        const ejecutar = vi.spyOn(etapas, 'ejecutarComunicacionesPendientes').mockResolvedValue(undefined);
        const primero = servicio.procesarComunicacionesDespedida();
        try {
            await servicio.procesarComunicacionesDespedida();
            expect(recuperar).toHaveBeenCalledOnce();
            expect(ejecutar).not.toHaveBeenCalled();
        } finally {
            liberar();
            await primero;
        }
        expect(ejecutar).toHaveBeenCalledOnce();
    });
});
