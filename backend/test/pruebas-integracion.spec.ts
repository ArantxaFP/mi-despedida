import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { parse } from 'dotenv';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { ConfigService } from '@nestjs/config';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { ContactosLanzadoresService } from '../src/contactos-lanzadores/contactos-lanzadores.service';
import { ComunicacionesDespedidaService } from '../src/comunicaciones-despedida/comunicaciones-despedida.service';
import { CuentasService } from '../src/cuentas/cuentas.service';
import type { CorreoService } from '../src/correo/correo.service';
import type { CuotasBrevoService } from '../src/correo/cuotas-brevo.service';
import type { NotificacionesAdministradorService } from '../src/correo/notificaciones-administrador.service';
import type { SupabaseService } from '../src/supabase/supabase.service';
import type { BloqueosEdicionCuentasService } from '../src/cuentas/bloqueos-edicion-cuentas.service';
import type { AvisosActivacionDespedidaService } from '../src/avisos-activacion-despedida/avisos-activacion-despedida.service';
import { PERIODO_SEGURIDAD_MS } from '../src/configuracion/tiempos-activacion';

// Ejecutar estas pruebas solo bajo petición expresa y exclusivamente contra el proyecto DEV
const proyectoDev = 'fugyplmdnbiposwpdpbo';
const habilitadas = process.env.MI_DESPEDIDA_TEST_INTEGRACION === '1';
const tiempoMaximo = 90000;

function configurar(valores: Record<string, string>): ConfigService {
    return {
        get: (clave: string) => valores[clave],
        getOrThrow: (clave: string) => {
            if (!valores[clave]) throw new Error(`Falta la configuración de prueba ${clave}`);
            return valores[clave];
        }
    } as unknown as ConfigService;
}

// No utilizar variables de conexión heredadas de la terminal ni aceptar otras bases de datos
function cargarConfiguracionDev() {
    const env = parse(readFileSync('.env'));
    if (!env.DATABASE_URL || !env.SUPABASE_SECRET_KEY || env.SUPABASE_URL !== `https://${proyectoDev}.supabase.co`) {
        throw new Error('Integración bloqueada: la configuración Auth no corresponde a Supabase DEV.');
    }
    const url = new URL(env.DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
        url.hostname !== 'aws-1-eu-west-2.pooler.supabase.com' ||
        decodeURIComponent(url.username) !== `postgres.${proyectoDev}` ||
        url.port !== '5432' || url.pathname !== '/postgres' || url.searchParams.get('sslmode') !== 'verify-full') {
        throw new Error('Integración bloqueada: DATABASE_URL no corresponde al pooler DEV con verificación SSL.');
    }

    for (const clave of ['AVISOS_ACTIVACION_AUTOMATICOS', 'COMUNICACIONES_DESPEDIDA_AUTOMATICAS', 'NOTIFICACIONES_ADMINISTRADOR_AUTOMATICAS', 'PURGA_DATOS_AUTOMATICA']) {

        if (env[clave] !== 'false') throw new Error(`Integración bloqueada: ${clave} debe ser false en .env.`);
    }
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('No se admite desactivar la validación TLS.');
    return env;
}

type DatosPrueba = {
    administradorId: string;
    lanzadores: string[];
    asignaciones: string[];
    tokens: string[];
    solicitudId?: string;
    comunicacionId?: string;
};

// Usar dos clientes Prisma independientes para comprobar la coordinación entre instancias
let prisma: PrismaService;
let prisma2: PrismaService;
let supabase: SupabaseClient;
let datos: DatosPrueba | undefined;
let lanzadores: ContactosLanzadoresService;
let cuentas: CuentasService;
let comunicaciones: ComunicacionesDespedidaService;
let comunicaciones2: ComunicacionesDespedidaService;
let correo: { enviarComunicacionDespedida: ReturnType<typeof vi.fn> };

// Limitar la limpieza a los identificadores creados por la prueba y conservar el resto del entorno DEV
async function limpiar(f: DatosPrueba) {
    await prisma.$transaction(async tx => {
        await tx.solicitudes_activacion.deleteMany({ where: { administrador_id: f.administradorId } });
        await tx.auditoria_operaciones_cuentas.deleteMany({ where: { cuenta_afectada_id: f.administradorId } });
        await tx.sesiones_lanzadores.deleteMany({ where: { asignacion_id: { in: f.asignaciones } } });
        await tx.historial_asignaciones.deleteMany({ where: { asignacion_id: { in: f.asignaciones } } });
        await tx.asignaciones_lanzadores.deleteMany({ where: { id: { in: f.asignaciones }, administrador_id: f.administradorId } });
        await tx.lanzadores.deleteMany({ where: { id: { in: f.lanzadores } } });
        await tx.cuentas.deleteMany({ where: { id: f.administradorId } });
    }, { timeout: 30000 });
    const { error } = await supabase.auth.admin.deleteUser(f.administradorId);
    if (error) throw new Error(`No se ha podido eliminar la identidad DEV de prueba ${f.administradorId}.`);
}

async function prepararDatos(): Promise<DatosPrueba> {
    const prefijo = `integracion-${randomUUID()}`;
    const email = `${prefijo}@example.com`;
    // Crear una identidad ficticia verificada mediante la API administrativa de DEV sin enviar correos
    const alta = await supabase.auth.admin.createUser({ email, password: `Aa1!${randomBytes(24).toString('hex')}`, email_confirm: true });
    if (alta.error || !alta.data.user) throw new Error('No se ha podido crear la identidad ficticia en Supabase DEV.');
    const f: DatosPrueba = { administradorId: alta.data.user.id, lanzadores: [], asignaciones: [], tokens: [] };
    datos = f;
    console.info(`Cuenta ficticia DEV de esta prueba: ${email}`);
    const ahora = new Date();
    await prisma.cuentas.create({ data: { id: f.administradorId, nombre: 'Integración', apellidos: 'PAC3', correo: email, rol: 'administrador', estado: 'activa' } });
    for (let i = 1; i <= 2; i++) {
        const l = await prisma.lanzadores.create({ data: { nombre: `Lanzador ${i}`, correo: `${prefijo}-l${i}@example.com` } });
        f.lanzadores.push(l.id);
        const a = await prisma.asignaciones_lanzadores.create({ data: { administrador_id: f.administradorId, lanzador_id: l.id, estado: 'aceptada', fecha_invitacion: ahora, fecha_caducidad: new Date(ahora.getTime() + 7 * 86400000), fecha_aceptacion: ahora } });
        f.asignaciones.push(a.id);
        const token = randomBytes(32).toString('hex');
        f.tokens.push(token);
        await prisma.sesiones_lanzadores.create({ data: { lanzador_id: l.id, asignacion_id: a.id, token_hash: createHash('sha256').update(token).digest('hex'), creado_en: ahora, caduca_en: new Date(ahora.getTime() + 600000) } });
    }
    await prisma.contactos_destinatarios.create({ data: { administrador_id: f.administradorId, nombre: 'Destinatario ficticio', correo: `${prefijo}-d@example.com` } });
    return f;
}

async function solicitar(f: DatosPrueba) {
    const resultado = await lanzadores.solicitarActivacionLanzador({ mensajeGeneral: 'Comunicación ficticia de integración', confirmaSolicitud: true }, f.tokens[0]);
    f.solicitudId = resultado.solicitudId;
    const lote = await prisma.comunicaciones_lote.findFirstOrThrow({ where: { solicitud_id: f.solicitudId } });
    f.comunicacionId = lote.id;
    expect(resultado.estado).toBe('pendiente_validacion');
    expect(lote.numero_intentos).toBe(0);
    expect(lote.proximo_intento_en).toBeNull();
    return resultado.solicitudId;
}

async function confirmar(f: DatosPrueba, solicitudId: string) {
    const resultado = await lanzadores.confirmarActivacionLanzador({ solicitudId, confirmaValidacion: true }, f.tokens[1]);
    expect(resultado.estado).toBe('periodo_seguridad');
    const solicitud = await prisma.solicitudes_activacion.findUniqueOrThrow({ where: { id: solicitudId } });
    expect(solicitud.asignacion_validador_id).toBe(f.asignaciones[1]);
    expect(solicitud.procesar_desde!.getTime() - solicitud.validada_en!.getTime()).toBe(86400000);
    return solicitud;
}

// Preparar una solicitud ficticia cuyo plazo de 24 horas ya ha transcurrido sin modificar el plazo del código funcional
async function simularSolicitudAntigua(solicitudId: string) {
    const [reloj] = await prisma.$queryRaw<Array<{ ahora: Date }>>`SELECT clock_timestamp() AS ahora`;
    const validada = new Date(reloj.ahora.getTime() - PERIODO_SEGURIDAD_MS - 60000);
    await prisma.solicitudes_activacion.update({ where: { id: solicitudId }, data: { solicitada_en: new Date(validada.getTime() - 60000), validada_en: validada, procesar_desde: new Date(validada.getTime() + PERIODO_SEGURIDAD_MS) } });
}

describe.skipIf(!habilitadas)('Integración PostgreSQL DEV - reglas críticas', () => {
    beforeAll(async () => {
        const env = cargarConfiguracionDev();
        const configuracion = configurar({ DATABASE_URL: env.DATABASE_URL });
        prisma = new PrismaService(configuracion);
        prisma2 = new PrismaService(configuracion);
        await Promise.all([prisma.$connect(), prisma2.$connect()]);
        supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    }, tiempoMaximo);

    beforeEach(async () => {
        datos = undefined;
        const f = await prepararDatos();
        // Habilitar el procesamiento solo en las instancias de prueba y sustituir completamente el proveedor de correo
        const config = configurar({
            MODO_FUNCIONAMIENTO: 'MVP',
            COMUNICACIONES_DESPEDIDA_AUTOMATICAS: 'true',
            AVISOS_ACTIVACION_AUTOMATICOS: 'false',
            NOTIFICACIONES_ADMINISTRADOR_AUTOMATICAS: 'false',
            PURGA_DATOS_AUTOMATICA: 'false'
        });
        correo = { enviarComunicacionDespedida: vi.fn().mockResolvedValue(`integracion-${randomUUID()}`) };
        const proveedor = correo as unknown as CorreoService;
        const cuotas = { obtenerBloqueoActivo: vi.fn().mockResolvedValue(null) } as unknown as CuotasBrevoService;
        const authSimulado = { verificarUsuario: vi.fn().mockResolvedValue({ data: { user: { id: f.administradorId, email_confirmed_at: new Date().toISOString() } }, error: null }) } as unknown as SupabaseService;
        const notificaciones = {
            enviarNotificacionPendiente: vi.fn().mockResolvedValue(undefined)
        } as unknown as NotificacionesAdministradorService;

        lanzadores = new ContactosLanzadoresService(
            prisma,
            proveedor,
            config,
            notificaciones
        );
        cuentas = new CuentasService(prisma, authSimulado, config, {} as BloqueosEdicionCuentasService, proveedor, {} as AvisosActivacionDespedidaService);
        comunicaciones = new ComunicacionesDespedidaService(prisma, config, proveedor, cuotas);
        comunicaciones2 = new ComunicacionesDespedidaService(prisma2, config, proveedor, cuotas);
    }, tiempoMaximo);

    afterEach(async () => {
        if (datos) await limpiar(datos);
        datos = undefined;
    }, tiempoMaximo);

    afterAll(async () => {
        await Promise.all([prisma?.$disconnect(), prisma2?.$disconnect()]);
    }, tiempoMaximo);

    it('CP058 - Rechazar al solicitante y conservar la solicitud pendiente en PostgreSQL', async () => {
        const f = datos!;
        const id = await solicitar(f);
        await expect(lanzadores.confirmarActivacionLanzador({ solicitudId: id, confirmaValidacion: true }, f.tokens[0])).rejects.toMatchObject({ status: 403, message: 'La solicitud debe ser confirmada por otro contacto lanzador.' });
        const solicitud = await prisma.solicitudes_activacion.findUniqueOrThrow({ where: { id } });
        expect(solicitud).toMatchObject({ estado: 'pendiente_validacion', asignacion_validador_id: null, validada_en: null, procesar_desde: null });
        expect(await prisma.avisos_activacion_administrador.count({ where: { solicitud_id: id, tipo_aviso: 'confirmacion_activacion' } })).toBe(0);
        expect(correo.enviarComunicacionDespedida).not.toHaveBeenCalled();
    }, tiempoMaximo);

    it('CP057 / CP069 - Confirmar con otro lanzador y respetar las 24 horas de seguridad', async () => {
        const f = datos!;
        const id = await solicitar(f);
        await confirmar(f, id);
        expect(await comunicaciones['prepararLoteComunicaciones'](id, f.administradorId)).toBeNull();
        const solicitud = await prisma.solicitudes_activacion.findUniqueOrThrow({ where: { id } });
        expect(solicitud.estado).toBe('periodo_seguridad');
        expect(solicitud.procesamiento_iniciado_en).toBeNull();
        expect(await prisma.avisos_activacion_administrador.count({ where: { solicitud_id: id, tipo_aviso: 'confirmacion_activacion' } })).toBe(1);
        expect(correo.enviarComunicacionDespedida).not.toHaveBeenCalled();
    }, tiempoMaximo);

    it.each(['pendiente_validacion', 'periodo_seguridad'])('CP064 - Cancelar en %s y bloquear el procesamiento real del lote', async estado => {
        const f = datos!;
        const id = await solicitar(f);
        if (estado === 'periodo_seguridad') {
            await confirmar(f, id);
            await simularSolicitudAntigua(id);
        }
        const resultado = await cuentas.cancelarMiActivacion('Bearer token-prueba-integracion', { solicitudId: id, confirmaCancelacion: true });
        expect(resultado.estado).toBe('cancelada');
        expect(await comunicaciones['prepararLoteComunicaciones'](id, f.administradorId)).toBeNull();
        expect(await comunicaciones['reservarIntentoComunicacion'](f.administradorId, id, f.comunicacionId!)).toBeNull();
        const solicitud = await prisma.solicitudes_activacion.findUniqueOrThrow({ where: { id } });
        expect(solicitud).toMatchObject({ estado: 'cancelada', cancelada_por_id: f.administradorId, cancelada_por_tipo: 'administrador', procesamiento_iniciado_en: null });
        expect(solicitud.cancelada_en).not.toBeNull();
        expect(await prisma.auditoria_operaciones_cuentas.count({ where: { cuenta_afectada_id: f.administradorId, actor_id: f.administradorId, accion: 'cancelar_activacion' } })).toBe(1);
        expect(await prisma.intentos_envio.count({ where: { comunicacion_id: f.comunicacionId! } })).toBe(0);
        expect(await prisma.comunicaciones_lote.findUniqueOrThrow({ where: { id: f.comunicacionId! } })).toMatchObject({ numero_intentos: 0, proximo_intento_en: null });
        expect(correo.enviarComunicacionDespedida).not.toHaveBeenCalled();
    }, tiempoMaximo);

    it('CP072 - Dos instancias concurrentes reservan una sola comunicación y realizan una sola petición al proveedor simulado', async () => {
        const f = datos!;
        const id = await solicitar(f);
        await confirmar(f, id);
        await simularSolicitudAntigua(id);
        expect(await comunicaciones['prepararLoteComunicaciones'](id, f.administradorId)).not.toBeNull();
        const resultados = await Promise.allSettled([
            comunicaciones['reservarIntentoComunicacion'](f.administradorId, id, f.comunicacionId!),
            comunicaciones2['reservarIntentoComunicacion'](f.administradorId, id, f.comunicacionId!)
        ]);
        expect(resultados.every(r => r.status === 'fulfilled')).toBe(true);
        const reservas = resultados.flatMap(r => r.status === 'fulfilled' && r.value !== null ? [r.value] : []);
        expect(reservas).toHaveLength(1);
        expect(await prisma.intentos_envio.count({ where: { comunicacion_id: f.comunicacionId! } })).toBe(1);
        expect(await comunicaciones['ejecutarIntentoComunicacionReservado'](reservas[0])).toBe(true);
        expect(await comunicaciones2['reservarIntentoComunicacion'](f.administradorId, id, f.comunicacionId!)).toBeNull();
        expect(correo.enviarComunicacionDespedida).toHaveBeenCalledOnce();
        const lote = await prisma.comunicaciones_lote.findUniqueOrThrow({ where: { id: f.comunicacionId! } });
        expect(lote.numero_intentos).toBe(1);
        expect(lote.aceptado_por_brevo_en).not.toBeNull();
        expect(await prisma.intentos_envio.count({ where: { comunicacion_id: f.comunicacionId! } })).toBe(1);
    }, tiempoMaximo);
});
