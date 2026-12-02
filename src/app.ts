import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  cantidadDocumentosRequeridos,
  documentosAPresentar,
  documentosRequeridos,
  esAgenda,
  esRol,
  NOMBRE_ROL,
  TIPOS_DOCUMENTO,
  type AgendaId,
  type EstadoCita,
  type Rol,
  type TipoDocumento,
  type TipoTramite,
} from "./domain/catalogo";
import { MENSAJE_EXAMEN } from "./domain/examen";
import { enmascararRut, formatearRut, normalizarRut } from "./domain/rut";
import { bloquesDeTipo } from "./servicios/reservas";
import { evaluarTipo } from "./domain/reglas";
import { agendasDeCitas, puedeBloquear, puedeConfirmarAsistencia, puedeCrearCita, puedeExportar, puedeFotografiar, puedeMarcarResultado, puedeVerAgenda, puedeVerCupos, puedeVerDashboard, puedeAtenderMeson } from "./domain/permisos";
import { bloquePosterior, fechaValida, partesEnZona, sumarDias } from "./domain/tiempo";
import { correoValido, limpiarLinea, limpiarParrafo } from "./domain/texto";
import { quitarExif } from "./domain/exif";
import { detectarImagen } from "./domain/imagen";
import { cabecerasDeSeguridad } from "./security/cabeceras";
import { contrasenaAceptable, hashContrasena, iteracionesDeEntorno, sha256Hex, tokenUrl, verificarContrasena } from "./security/claves";
import { ErrorApp, esObjeto } from "./http/error";
import { auditar } from "./servicios/auditoria";
import { armarCorreo, despachar, textoDocumentos } from "./servicios/correo";
import { cuposDesdeAhora, diasLaborables, feriadosDelMes, libresPorDia } from "./servicios/disponibilidad";
import { publicarCuposLote, regenerarCupos } from "./servicios/generar";
import { armarEstadisticas, filtroDe, listadoCitas, type Estadisticas, type FiltroEstadistica } from "./servicios/estadisticas";
import { cerrarJornadasAutomaticas, citasDelCierre, confirmarCierre, marcarInasistenciasVencidas, proponerTrasCierre } from "./servicios/jornada";
import { armarPanel } from "./servicios/panel";
import { agruparLecturas } from "./db-agrupada";
import { bytesDeBlob, comprobanteDisponible, estadoDocumentos, NOMBRE_DOCUMENTO } from "./servicios/documentos";
import { estadoExamenPractico, listarPendientesExamen } from "./servicios/examen";
import { buscarPersona, cambiarEstadoAtencion, cerrarMesonPendiente, crearServicio, editarServicio, esEstadoMeson, listarDia, listarServicios, numeroTexto, registrarAtencion, resumenMeson } from "./servicios/meson";
import { libroXlsx, reportePdf } from "./exportar/documentos";
import { comprobantePdf } from "./exportar/comprobante";
import { candado, guardiaIngreso, sala } from "./locks";
import { documentoCsv } from "./exportar/csv";
import { driveListo, leerDeDrive, subirADrive } from "./services/almacen";
type Variables = { usuario: Usuario; csrfHash: string };
interface Usuario {
  id: string;
  email: string;
  nombre: string;
  rol: Rol;
  activo: number;
  puede_ver_otra_agenda: number;
  puede_usar_sobrecupo: number;
  puede_capturar_fotos: number;
}

const SESION = "lic_sesion";
const CSRF = "lic_csrf";
export const DURACION_SESION_MS = 10 * 3_600_000;
const ZONA = "America/Santiago";
let hashCuentaInexistente: Promise<string> | null = null;

function hoyChile(ahora = new Date()): string {
  return partesEnZona(ahora, ZONA).fecha;
}
/** Las fechas anteriores a hoy (hora de Chile) quedan de solo lectura, salvo para administración. */
function exigirFechaAbierta(fecha: string, rol: string): void {
  if (fecha < hoyChile() && rol !== "ADMIN") throw new ErrorApp(409, "FECHA_CERRADA", "Esa fecha ya pasó. Solo se puede consultar.");
}
function despuesConFecha(fecha: string, despues: Record<string, unknown>): Record<string, unknown> {
  return fecha < hoyChile() ? { ...despues, fecha, fecha_pasada: true } : despues;
}
function jsonOpcional(valor: unknown): unknown {
  if (typeof valor !== "string" || !valor) return null;
  try { return JSON.parse(valor); } catch { return valor; }
}

function ipDe(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "local";
}
function origenValido(request: Request): boolean {
  const origen = request.headers.get("origin");
  if (!origen) return true;
  return origen === new URL(request.url).origin;
}
async function leerJson(request: Request): Promise<Record<string, unknown>> {
  const tipo = request.headers.get("content-type") ?? "";
  if (!tipo.toLowerCase().includes("application/json")) throw new ErrorApp(415, "TIPO_NO_SOPORTADO", "El cuerpo debe ser JSON.");
  let valor: unknown;
  try { valor = await request.json(); } catch { throw new ErrorApp(400, "JSON_INVALIDO", "No se pudo leer el JSON."); }
  if (!esObjeto(valor)) throw new ErrorApp(400, "JSON_INVALIDO", "El cuerpo debe ser un objeto JSON.");
  return valor;
}
function texto(valor: unknown, etiqueta: string, min: number, max: number): string {
  if (typeof valor !== "string") throw new ErrorApp(400, "DATO_INVALIDO", `${etiqueta} debe ser texto.`);
  const limpio = limpiarLinea(valor);
  if (limpio.length < min || limpio.length > max) throw new ErrorApp(400, "DATO_INVALIDO", `${etiqueta} no cumple el largo permitido.`);
  return limpio;
}
async function parametro(db: D1Database, clave: string, defecto = ""): Promise<string> {
  const fila = await db.prepare("SELECT valor FROM parametros WHERE clave = ?").bind(clave).first<{ valor: string }>();
  return fila?.valor ?? defecto;
}
async function tipoPorId(db: D1Database, id: string): Promise<TipoTramite | null> {
  return db.prepare("SELECT * FROM tipos_tramite WHERE id = ?").bind(id).first<TipoTramite>();
}

export function createApp(): Hono<{ Bindings: Env; Variables: Variables }> {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.onError((error, c) => {
    if (error instanceof ErrorApp) return c.json({ codigo: error.codigo, mensaje: error.message }, error.status as 400, error.cabeceras);
    console.log(JSON.stringify({ nivel: "error", evento: "no_controlado", mensaje: error instanceof Error ? error.message : "error" }));
    return c.json({ codigo: "ERROR_INTERNO", mensaje: "No se pudo completar la operación." }, 500);
  });
  app.use("*", async (c, next) => {
    const https = new URL(c.req.url).protocol === "https:";
    for (const [k, v] of Object.entries(cabecerasDeSeguridad(https))) c.header(k, v);
    if (c.req.path.startsWith("/api")) c.header("Cache-Control", "no-store");
    await next();
  });

  const api = new Hono<{ Bindings: Env; Variables: Variables }>();
  api.use("*", async (c, next) => {
    if (!origenValido(c.req.raw)) throw new ErrorApp(403, "ORIGEN", "El origen de la solicitud no corresponde a esta oficina.");
    await next();
  });
  api.get("/salud", (c) => c.json({ ok: true, servicio: "licencias-recoleta", entorno: c.env.APP_ENV }));

  api.post("/auth/login", async (c) => {
    if ((c.env.AUTH_MODE ?? "local") === "access") {
      throw new ErrorApp(401, "ACCESS", "En este entorno el ingreso es por Cloudflare Access.");
    }
    const cuerpo = await leerJson(c.req.raw);
    const email = texto(cuerpo.email, "El correo", 3, 120).toLowerCase();
    const contrasena = typeof cuerpo.contrasena === "string" ? cuerpo.contrasena : "";
    const ip = ipDe(c.req.raw);
    const limite = c.req.header("cf-connecting-ip") ? await c.env.LIMITE_INGRESO?.limit({ key: ip }).catch(() => ({ success: true })) : null;
    if (limite && !limite.success) throw demasiados({ permitido: false, codigo: "ESPERA", esperaSeg: 60 });
    const guardia = guardiaIngreso(c.env);
    const revision = await guardia.revisar(ip, email);
    if (!revision.permitido) throw demasiados(revision);
    const usuario = await c.env.DB.prepare("SELECT * FROM usuarios WHERE email = ?").bind(email).first<Usuario & { password_hash: string }>();
    hashCuentaInexistente ??= hashContrasena("cuenta-inexistente", iteracionesDeEntorno(c.env.PBKDF2_ITERATIONS));
    const hash = usuario?.password_hash ?? (await hashCuentaInexistente);
    const coincide = await verificarContrasena(contrasena, hash);
    if (!usuario || !coincide) {
      await guardia.fallo(ip, email);
      throw new ErrorApp(401, "CREDENCIALES", "El correo o la contraseña no coinciden.");
    }
    await guardia.exito(ip, email);
    if (usuario.activo !== 1) throw new ErrorApp(403, "INACTIVO", "Esta cuenta está desactivada.");
    const token = tokenUrl();
    const csrf = tokenUrl();
    const expira = new Date(Date.now() + DURACION_SESION_MS).toISOString();
    await c.env.DB.prepare("INSERT INTO sesiones (id, usuario_id, token_hash, csrf_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), usuario.id, await sha256Hex(token), await sha256Hex(csrf), expira, new Date().toISOString()).run();
    const seguro = new URL(c.req.url).protocol === "https:";
    const base = { path: "/", sameSite: "Lax" as const, secure: seguro, maxAge: DURACION_SESION_MS / 1000 };
    setCookie(c, SESION, token, { ...base, httpOnly: true });
    setCookie(c, CSRF, csrf, { ...base, httpOnly: false });
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "login", entidad: "usuario", entidadId: usuario.id, ip: ipDe(c.req.raw) });
    return c.json({ usuario: publico(usuario) });
  });

  api.use("*", async (c, next) => {
    if (c.req.path === "/api/salud" || c.req.path === "/api/auth/login") {
      await next();
      return;
    }
    const token = getCookie(c, SESION);
    if (!token) throw new ErrorApp(401, "NO_AUTENTICADO", "Debe iniciar sesión.");
    const fila = await c.env.DB.prepare(
      `SELECT u.*, s.csrf_hash, s.expires_at FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id WHERE s.token_hash = ?`,
    ).bind(await sha256Hex(token)).first<Usuario & { csrf_hash: string; expires_at: string; password_hash: string }>();
    if (!fila || fila.expires_at < new Date().toISOString()) throw new ErrorApp(401, "SESION_EXPIRADA", "La sesión expiró. Vuelva a entrar.");
    if (fila.activo !== 1 || !esRol(fila.rol)) throw new ErrorApp(403, "INACTIVO", "Esta cuenta no puede operar.");
    const metodo = c.req.method.toUpperCase();
    if (metodo !== "GET" && metodo !== "HEAD") {
      const header = c.req.header("x-csrf-token") ?? "";
      const cookie = getCookie(c, CSRF) ?? "";
      if (!header || header !== cookie || (await sha256Hex(header)) !== fila.csrf_hash) {
        throw new ErrorApp(403, "CSRF", "La solicitud no trae una credencial de origen válida.");
      }
    }
    c.set("usuario", fila);
    await next();
  });

  api.post("/auth/logout", async (c) => {
    const token = getCookie(c, SESION);
    if (token) await c.env.DB.prepare("DELETE FROM sesiones WHERE token_hash = ?").bind(await sha256Hex(token)).run();
    deleteCookie(c, SESION, { path: "/" });
    deleteCookie(c, CSRF, { path: "/" });
    return c.json({ ok: true });
  });
  api.get("/me", (c) => c.json({ usuario: publico(c.get("usuario")), rolNombre: NOMBRE_ROL[c.get("usuario").rol] }));
  api.get("/auth/yo", async (c) => {
    const direccion = await parametro(c.env.DB, "direccion_atencion");
    return c.json({ usuario: publico(c.get("usuario")), oficina: { direccion, entorno: c.env.APP_ENV, nombre: "Agendamiento Licencias de Conducir" } });
  });

  api.get("/parametros", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración ve los parámetros.");
    const filas = await c.env.DB.prepare("SELECT clave, valor, descripcion FROM parametros ORDER BY clave").all();
    return c.json({ parametros: filas.results });
  });
  api.get("/tipos-tramite", async (c) => {
    const filas = await c.env.DB.prepare("SELECT * FROM tipos_tramite WHERE activo = 1 ORDER BY orden").all<TipoTramite>();
    return c.json({ tipos: filas.results });
  });
  api.patch("/parametros", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración cambia parámetros.");
    const cuerpo = await leerJson(c.req.raw);
    const lista = Array.isArray(cuerpo.cambios) ? cuerpo.cambios : [];
    const cambios = lista.filter(esObjeto).map((item) =>
      c.env.DB.prepare("UPDATE parametros SET valor = ? WHERE clave = ?").bind(String(item.valor ?? ""), String(item.clave ?? "")),
    );
    if (cambios.length > 0) await c.env.DB.batch(cambios);
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "parametros", entidad: "parametro", despues: { cambios: lista.length }, ip: ipDe(c.req.raw) });
    const filas = await c.env.DB.prepare("SELECT clave, valor, descripcion FROM parametros ORDER BY clave").all();
    return c.json({ parametros: filas.results });
  });
  api.patch("/config/tipos-tramite/:id", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración edita el catálogo.");
    const antes = await tipoPorId(c.env.DB, c.req.param("id"));
    if (!antes) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe ese tipo de trámite.");
    const cuerpo = await leerJson(c.req.raw);
    const nombre = cuerpo.nombre === undefined ? antes.nombre : texto(cuerpo.nombre, "El nombre", 3, 120);
    const activo = cuerpo.activo === undefined ? antes.activo : cuerpo.activo ? 1 : 0;
    const agenda = cuerpo.agendaId === undefined ? antes.agenda_id : cuerpo.agendaId === null || cuerpo.agendaId === "" ? null : texto(cuerpo.agendaId, "La agenda", 3, 20);
    const requiere = cuerpo.requiereAgenda === undefined ? antes.requiere_agenda : cuerpo.requiereAgenda ? 1 : 0;
    if (agenda !== null && !esAgenda(String(agenda))) throw new ErrorApp(400, "DATO_INVALIDO", "La agenda no existe.");
    if ((requiere === 1 && !agenda) || (requiere === 0 && agenda)) throw new ErrorApp(400, "DATO_INVALIDO", "Un tipo con hora necesita agenda, y uno sin hora no puede tenerla.");
    await c.env.DB.prepare("UPDATE tipos_tramite SET nombre = ?, activo = ?, agenda_id = ?, requiere_agenda = ? WHERE id = ?")
      .bind(nombre, activo, agenda, requiere, antes.id).run();
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "editar_tipo", entidad: "tipo_tramite", entidadId: antes.id, antes, despues: { nombre, activo }, ip: ipDe(c.req.raw) });
    return c.json({ ok: true });
  });

  api.get("/dashboard", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeVerDashboard(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no tiene dashboard.");
    const ahora = new Date();
    const hoy = partesEnZona(ahora, "America/Santiago").fecha;
    const db = agruparLecturas(c.env.DB);
    const visibles = agendasDeCitas(usuario.rol).filter((agenda) => puedeVerAgenda(usuario.rol, agenda));
    const [tarjetas, metricas, porTipo] = await Promise.all([
      Promise.all(visibles.map((agenda) => tarjetaAgenda(db, agenda, ahora))),
      metricasDia(db, hoy, agendasDeCitas(usuario.rol)),
      db.prepare(
      `SELECT t.nombre, t.id, COUNT(c.id) AS citas,
              SUM(CASE WHEN c.estado = 'ASISTIO' OR c.estado = 'ATRASADO' THEN 1 ELSE 0 END) AS asistieron,
              SUM(CASE WHEN c.estado = 'NO_ASISTIO' THEN 1 ELSE 0 END) AS inasistencias
       FROM tipos_tramite t LEFT JOIN citas c ON c.tipo_tramite_id = t.id AND c.fecha = ?
       GROUP BY t.id ORDER BY t.orden`,
      ).bind(hoy).all(),
    ]);
    return c.json({ fecha: hoy, agendas: tarjetas, hoy: metricas, porTipo: porTipo.results, visibles: agendasDeCitas(usuario.rol) });
  });

  api.get("/panel", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeVerDashboard(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no tiene dashboard.");
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const filtro = filtroVisible(usuario, { desde: c.req.query("desde"), hasta: c.req.query("hasta"), agenda: c.req.query("agenda") }, hoy);
    const mes = c.req.query("mes") && /^\d{4}-\d{2}$/.test(c.req.query("mes") ?? "") ? c.req.query("mes")! : hoy.slice(0, 7);
    const db = agruparLecturas(c.env.DB);
    const [panel, meson] = await Promise.all([
      armarPanel(db, usuario.rol, filtro.desde, filtro.hasta, mes, new Date(), hoy, c.req.query("detalle") === "1"),
      puedeAtenderMeson(usuario.rol)
        ? Promise.all([resumenMeson(db, hoy, hoy), resumenMeson(db, filtro.desde, filtro.hasta)]).then(([hoyMeson, periodo]) => ({ hoy: hoyMeson, periodo }))
        : Promise.resolve(null),
    ]);
    return c.json({ ...panel, meson });
  });

  api.get("/agendas/:id/proxima-fecha", async (c) => {
    const agenda = exigirAgendaVisible(c.get("usuario"), c.req.param("id"));
    const fila = (await cuposDesdeAhora(c.env.DB, agenda, new Date(), { limite: 1 }))[0] ?? null;
    return c.json({ proxima: fila });
  });

  api.get("/agendas/:id/disponibilidad", async (c) => {
    const agenda = exigirAgendaVisible(c.get("usuario"), c.req.param("id"));
    const mes = c.req.query("mes") ?? partesEnZona(new Date(), "America/Santiago").fecha.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(mes)) throw new ErrorApp(400, "DATO_INVALIDO", "El mes debe tener la forma aaaa-mm.");
    const db = agruparLecturas(c.env.DB);
    const [dias, laborables, feriados] = await Promise.all([
      libresPorDia(db, new Date(), mes),
      diasLaborables(db, agenda),
      feriadosDelMes(db, mes),
    ]);
    return c.json({ dias: dias.filter((fila) => fila.agenda === agenda), laborables, feriados });
  });

  api.get("/agendas/:id/dia/:fecha", async (c) => {
    const agenda = exigirAgendaVisible(c.get("usuario"), c.req.param("id"));
    const fecha = c.req.param("fecha");
    if (!fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha no es válida.");
    const ahora = new Date();
    const db = agruparLecturas(c.env.DB);
    const [bloques, citas, dia, feriado, bloqueo, laborables] = await Promise.all([
      db.prepare(
        "SELECT hora, capacidad, usados FROM cupos_bloque WHERE agenda_id = ? AND fecha = ? ORDER BY hora",
      ).bind(agenda, fecha).all<{ hora: string; capacidad: number; usados: number }>(),
      db.prepare(
        `SELECT c.id, c.hora, c.estado, c.es_sobrecupo, c.docs_cargados, c.tipo_tramite_id, t.requiere_carnet, t.requiere_licencia, t.nombre AS tramite,
                ci.rut, ci.nombres, ci.apellidos
         FROM citas c JOIN ciudadanos ci ON ci.id = c.ciudadano_id JOIN tipos_tramite t ON t.id = c.tipo_tramite_id
         WHERE c.agenda_id = ? AND c.fecha = ? AND c.estado NOT IN ('CANCELADA', 'ANULADA') ORDER BY c.hora`,
      ).bind(agenda, fecha).all<{ rut: string; nombres: string; apellidos: string; hora: string; estado: string; es_sobrecupo: number; docs_cargados: number; tipo_tramite_id: string; requiere_carnet: number; requiere_licencia: number; tramite: string; id: string }>(),
      db.prepare("SELECT capacidad, usados FROM cupos_dia WHERE agenda_id = ? AND fecha = ?").bind(agenda, fecha).first<{ capacidad: number; usados: number }>(),
      db.prepare("SELECT 1 AS n FROM feriados WHERE fecha = ?").bind(fecha).first(),
      db.prepare("SELECT 1 AS n FROM excepciones_dia WHERE agenda_id = ? AND fecha = ? AND tipo = 'BLOQUEO'").bind(agenda, fecha).first(),
      diasLaborables(db, agenda),
    ]);
    const diaAbierto = Boolean(dia) && dia!.usados < dia!.capacidad && !feriado && !bloqueo;
    const conMarca = bloques.results.map((bloque) => ({
      ...bloque,
      reservable: diaAbierto && bloque.usados < bloque.capacidad && bloquePosterior(fecha, bloque.hora, ahora),
    }));
    const libresBloque = conMarca.reduce((suma, bloque) => suma + (bloque.reservable ? Math.max(0, bloque.capacidad - bloque.usados) : 0), 0);
    const libresDia = dia ? Math.max(0, dia.capacidad - dia.usados) : 0;
    return c.json({
      bloques: conMarca,
      libres: diaAbierto ? Math.min(libresBloque, libresDia) : 0,
      laborables,
      citas: citas.results.map(({ tipo_tramite_id, requiere_carnet, requiere_licencia, ...cita }) => ({
        ...cita,
        docs_requeridos: cantidadDocumentosRequeridos({ agenda_id: agenda, tipo_tramite_id, requiere_carnet, requiere_licencia }),
        rut: enmascararRut(cita.rut),
        nombre: `${cita.apellidos}, ${cita.nombres}`,
      })),
    });
  });

  api.get("/ciudadanos", async (c) => {
    if (c.get("usuario").rol === "INSTRUCTOR" || c.get("usuario").rol === "RECEPCION") {
      throw new ErrorApp(403, "SIN_PERMISO", "Use la lista del día para buscar.");
    }
    const rut = normalizarRut(c.req.query("rut") ?? "");
    if (!rut) throw new ErrorApp(400, "RUT_INVALIDO", "El RUT no es válido. Revise el dígito verificador.");
    const ciudadano = await c.env.DB.prepare("SELECT * FROM ciudadanos WHERE rut = ?").bind(rut).first();
    const citas = ciudadano
      ? await c.env.DB.prepare("SELECT id, agenda_id, fecha, hora, estado, tipo_tramite_id FROM citas WHERE ciudadano_id = ? AND estado = 'AGENDADA'")
        .bind((ciudadano as { id: string }).id).all()
      : { results: [] };
    const inasistencias = ciudadano ? await contarInasistencias(c.env.DB, (ciudadano as { id: string }).id) : 0;
    const examen = ciudadano
      ? await estadoExamenPractico(c.env.DB, (ciudadano as { id: string }).id)
      : { habilitado: false, codigo: "NO_HABILITADO" as const, mensaje: MENSAJE_EXAMEN.NO_HABILITADO, intentos: [], clases: ["B"] as string[] };
    return c.json({ ciudadano, citasActivas: citas.results, alertaInasistencias: inasistencias >= 2, examen });
  });

  api.get("/examen/pendientes", async (c) => {
    if (!puedeVerAgenda(c.get("usuario").rol, "PRIMERA_VEZ")) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
    }
    const pendientes = await listarPendientesExamen(c.env.DB);
    return c.json({
      pendientes: pendientes.map((fila) => ({
        ...fila,
        rut: c.get("usuario").rol === "RECEPCION" ? enmascararRut(fila.rut) : fila.rut,
        rutVisible: enmascararRut(fila.rut),
      })),
    });
  });

  api.post("/citas", async (c) => {
    const usuario = c.get("usuario");
    const cuerpo = await leerJson(c.req.raw);
    const clave = c.req.header("idempotency-key");
    if (clave) {
      const previa = await c.env.DB.prepare("SELECT estado_http, cuerpo FROM idempotencia WHERE usuario_id = ? AND clave = ?")
        .bind(usuario.id, clave).first<{ estado_http: number; cuerpo: string }>();
      if (previa) return c.json(JSON.parse(previa.cuerpo), previa.estado_http as 200);
    }
    const tipo = await tipoPorId(c.env.DB, texto(cuerpo.tipoTramiteId, "El tipo de trámite", 3, 40));
    if (!tipo || tipo.activo !== 1) throw new ErrorApp(404, "NO_ENCONTRADO", "Ese tipo de trámite no está disponible.");
    const derivacion = evaluarTipo({
      tipo,
      licenciaObtenidaEl: typeof cuerpo.licenciaObtenidaEl === "string" ? cuerpo.licenciaObtenidaEl : null,
      nacionalidad: typeof cuerpo.nacionalidad === "string" ? cuerpo.nacionalidad : null,
    });
    if (derivacion) throw new ErrorApp(422, derivacion.codigo, derivacion.mensaje);
    if (!tipo.agenda_id || !puedeCrearCita(usuario.rol, tipo.agenda_id)) {
      const proximaAjena = tipo.agenda_id ? (await cuposDesdeAhora(c.env.DB, tipo.agenda_id, new Date(), { limite: 1 }))[0] ?? null : null;
      throw new ErrorApp(403, "SIN_PERMISO", `Este trámite se agenda en la ${tipo.agenda_id === "PRIMERA_VEZ" ? "Agenda Primera Vez" : "Agenda General"}. Derívelo al agendador correspondiente.${proximaAjena ? ` Próxima fecha: ${formatearFecha(proximaAjena.fecha)} ${proximaAjena.hora}.` : ""}`);
    }
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    const hora = texto(cuerpo.hora, "La hora", 5, 5);
    if (!fechaValida(fecha) || !/^\d{2}:\d{2}$/.test(hora)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha o la hora no es válida.");
    await validarVentana(c.env.DB, tipo.agenda_id, fecha, hora);
    if (tipo.agenda_id === "PRIMERA_VEZ") {
      const datos = esObjeto(cuerpo.ciudadano) ? cuerpo.ciudadano : cuerpo;
      const rutExamen = normalizarRut(typeof datos.rut === "string" ? datos.rut : "");
      const existente = rutExamen
        ? await c.env.DB.prepare("SELECT id FROM ciudadanos WHERE rut = ?").bind(rutExamen).first<{ id: string }>()
        : null;
      if (!existente) throw new ErrorApp(422, "NO_HABILITADO", MENSAJE_EXAMEN.NO_HABILITADO);
      const examen = await estadoExamenPractico(c.env.DB, existente.id);
      if (!examen.habilitado) {
        throw new ErrorApp(422, examen.codigo ?? "NO_HABILITADO", examen.mensaje ?? MENSAJE_EXAMEN.NO_HABILITADO);
      }
    }
    const ciudadano = await guardarCiudadano(c.env.DB, cuerpo);
    const forzar = usuario.rol === "ADMIN" && cuerpo.forzarDuplicado === true;
    const activa = await c.env.DB.prepare("SELECT id, fecha, hora FROM citas WHERE ciudadano_id = ? AND agenda_id = ? AND estado = 'AGENDADA'")
      .bind(ciudadano.id, tipo.agenda_id).first<{ id: string; fecha: string; hora: string }>();
    if (activa && !forzar) {
      throw new ErrorApp(409, "CITA_ACTIVA", `Ya tiene una cita activa el ${formatearFecha(activa.fecha)} a las ${activa.hora}. Puede reagendarla.`);
    }
    const sobrecupo = cuerpo.usarSobrecupo === true;
    if (sobrecupo && usuario.rol !== "ADMIN" && usuario.puede_usar_sobrecupo !== 1) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su cuenta no puede usar sobrecupo.");
    }
    const agenda = await c.env.DB.prepare("SELECT duracion_bloque_min FROM agendas WHERE id = ?").bind(tipo.agenda_id).first<{ duracion_bloque_min: number }>();
    const bloques = bloquesDeTipo(tipo.duracion_slot_min, agenda?.duracion_bloque_min ?? 15);
    const tomado = await candado(c.env, tipo.agenda_id).tomar({
      agendaId: tipo.agenda_id, fecha, hora, cantidad: tipo.cupos_que_consume, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo,
    });
    if (!tomado.ok) throw new ErrorApp(409, "SIN_CUPO", `No quedan cupos en el bloque ${hora} del ${formatearFecha(fecha)}.`);
    const id = crypto.randomUUID();
    const ahora = new Date().toISOString();
    const clases = Array.isArray(cuerpo.clases) ? cuerpo.clases.filter((item): item is string => typeof item === "string") : ["B"];
    const observaciones = typeof cuerpo.observaciones === "string" ? limpiarParrafo(cuerpo.observaciones).slice(0, 500) : "";
    try {
      await c.env.DB.prepare(
        `INSERT INTO citas (
          id, agenda_id, ciudadano_id, tipo_tramite_id, clases, fecha, hora, estado, es_sobrecupo, canal,
          declara_domicilio_recoleta, licencia_obtenida_el, nacionalidad, observaciones, docs_requeridos, docs_cargados,
          creado_por, creado_at, actualizado_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'AGENDADA', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      ).bind(
        id, tipo.agenda_id, ciudadano.id, tipo.id, JSON.stringify(clases), fecha, hora, sobrecupo ? 1 : 0,
        "PRESENCIAL",
        cuerpo.declaraDomicilioRecoleta === true ? 1 : 0,
        typeof cuerpo.licenciaObtenidaEl === "string" ? cuerpo.licenciaObtenidaEl : null,
        typeof cuerpo.nacionalidad === "string" ? cuerpo.nacionalidad : null,
        observaciones, documentosRequeridos({ agenda_id: tipo.agenda_id, tipo }).length, usuario.id, ahora, ahora,
      ).run();
    } catch (error) {
      await candado(c.env, tipo.agenda_id).liberar({ agendaId: tipo.agenda_id, fecha, hora, cantidad: tipo.cupos_que_consume, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo });
      const mensaje = error instanceof Error ? error.message : "";
      if (mensaje.includes("UNIQUE")) throw new ErrorApp(409, "CITA_ACTIVA", "Ya tiene una cita activa en esa agenda.");
      throw error;
    }
    await c.env.DB.prepare("INSERT INTO cita_historial (id, cita_id, evento, despues, usuario_id, at) VALUES (?, ?, 'CREADA', ?, ?, ?)")
      .bind(crypto.randomUUID(), id, JSON.stringify({ fecha, hora, tipo: tipo.id }), usuario.id, ahora).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "crear_cita", entidad: "cita", entidadId: id, despues: { fecha, hora, tipo: tipo.nombre }, ip: ipDe(c.req.raw) });
    if (ciudadano.email) {
      const mensaje = await armarCorreo(c.env.DB, "CONFIRMACION", await variablesCorreo(c.env, ciudadano, tipo, fecha, hora), id, ciudadano.email);
      if (mensaje) await despachar(c.env, mensaje);
    }
    const respuesta = { cita: { id, fecha, hora, agendaId: tipo.agenda_id, esSobrecupo: sobrecupo, codigo: id.slice(0, 8).toUpperCase() } };
    if (clave) await c.env.DB.prepare("INSERT INTO idempotencia (clave, usuario_id, estado_http, cuerpo, creado_at) VALUES (?, ?, 201, ?, ?)")
      .bind(clave, usuario.id, JSON.stringify(respuesta), ahora).run();
    const alerta = await contarInasistencias(c.env.DB, ciudadano.id);
    await avisarOficina(c.env, { tipo: "cita", citaId: id });
    return c.json({ ...respuesta, alertaInasistencias: alerta >= 2 }, 201);
  });

  api.get("/citas/:id", async (c) => {
    const cita = await citaCompleta(c.env.DB, c.req.param("id"));
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (!agendasDeCitas(c.get("usuario").rol).includes(cita.agenda_id as AgendaId)) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
    }
    const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
    const direccion = await parametro(c.env.DB, "direccion_atencion");
    const historial = await c.env.DB.prepare("SELECT evento, antes, despues, at FROM cita_historial WHERE cita_id = ? ORDER BY at").bind(cita.id).all();
    const otras = await c.env.DB.prepare(
      `SELECT c.id, c.fecha, c.hora, c.estado, t.nombre AS tramite
       FROM citas c JOIN tipos_tramite t ON t.id = c.tipo_tramite_id
       WHERE c.ciudadano_id = ? AND c.id != ?
       ORDER BY c.fecha DESC, c.hora DESC LIMIT 8`,
    ).bind(cita.ciudadano_id, cita.id).all();
    const documentos = await c.env.DB.prepare(
      `SELECT id, tipo, bytes, mime, subido_at, vigente, pagina, CASE WHEN drive_file_id <> id THEN 1 ELSE 0 END AS en_drive FROM documentos WHERE cita_id = ? AND tipo IN (${TIPOS_DOCUMENTO.map(() => "?").join(",")}) ORDER BY subido_at`,
    ).bind(cita.id, ...TIPOS_DOCUMENTO).all<{ tipo: string; vigente: number }>();
    const docs = await estadoDocumentos(c.env.DB, cita.id, { agenda_id: cita.agenda_id, tipo });
    const examen = await estadoExamenPractico(c.env.DB, cita.ciudadano_id);
    return c.json({
      cita: {
        ...cita,
        rutVisible: formatearRut(cita.rut),
        documentosTexto: tipo ? textoDocumentos({ agenda_id: cita.agenda_id, tipo }) : "",
        direccion,
      },
      examen,
      requeridos: docs.requeridos,
      faltantes: docs.faltantes,
      comprobante: comprobanteDisponible(cita.estado, docs.faltantes),
      historial: historial.results,
      otras: otras.results,
      documentos: documentos.results,
    });
  });

  api.post("/citas/:id/cancelar", async (c) => cambiarEstadoCita(c, "CANCELADA", true));
  api.post("/citas/:id/anular", async (c) => cambiarEstadoCita(c, "ANULADA", true));

  api.post("/citas/:id/reagendar", async (c) => {
    const usuario = c.get("usuario");
    const cita = await citaCompleta(c.env.DB, c.req.param("id"));
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (!puedeCrearCita(usuario.rol, cita.agenda_id as AgendaId)) throw new ErrorApp(403, "SIN_PERMISO", "No puede reagendar esa agenda.");
    exigirFechaAbierta(cita.fecha, usuario.rol);
    if (cita.estado !== "AGENDADA") throw new ErrorApp(409, "ESTADO_INVALIDO", "Solo se reagenda una cita agendada.");
    const cuerpo = await leerJson(c.req.raw);
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    const hora = texto(cuerpo.hora, "La hora", 5, 5);
    await validarVentana(c.env.DB, cita.agenda_id, fecha, hora);
    const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
    const agenda = await c.env.DB.prepare("SELECT duracion_bloque_min FROM agendas WHERE id = ?").bind(cita.agenda_id).first<{ duracion_bloque_min: number }>();
    const bloques = bloquesDeTipo(tipo?.duracion_slot_min ?? null, agenda?.duracion_bloque_min ?? 15);
    const cantidad = tipo?.cupos_que_consume ?? 1;
    const movido = await candado(c.env, cita.agenda_id).tomar({
      agendaId: cita.agenda_id, fecha, hora, cantidad, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: cita.es_sobrecupo === 1,
    });
    if (!movido.ok) throw new ErrorApp(409, "SIN_CUPO", "No hay cupo en el horario nuevo. La cita no cambió.");
    await candado(c.env, cita.agenda_id).liberar({
      agendaId: cita.agenda_id, fecha: cita.fecha, hora: cita.hora, cantidad, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: cita.es_sobrecupo === 1,
    });
    const ahora = new Date().toISOString();
    await c.env.DB.prepare("UPDATE citas SET fecha = ?, hora = ?, actualizado_por = ?, actualizado_at = ? WHERE id = ? AND estado = 'AGENDADA'")
      .bind(fecha, hora, usuario.id, ahora, cita.id).run();
    await c.env.DB.prepare("INSERT INTO cita_historial (id, cita_id, evento, antes, despues, usuario_id, at) VALUES (?, ?, 'REAGENDADA', ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), cita.id, JSON.stringify({ fecha: cita.fecha, hora: cita.hora }), JSON.stringify({ fecha, hora }), usuario.id, ahora).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "reagendar", entidad: "cita", entidadId: cita.id, antes: { fecha: cita.fecha, hora: cita.hora }, despues: despuesConFecha(cita.fecha, { fecha, hora }), ip: ipDe(c.req.raw) });
    if (cita.email) {
      const mensaje = await armarCorreo(c.env.DB, "REAGENDAMIENTO", { ...(await variablesCorreo(c.env, cita, tipo!, fecha, hora)), fecha_anterior: formatearFecha(cita.fecha) }, cita.id, cita.email);
      if (mensaje) await despachar(c.env, mensaje);
    }
    await avisarOficina(c.env, { tipo: "cita", citaId: cita.id });
    return c.json({ ok: true, fecha, hora });
  });

  api.post("/citas/:id/asistencia", async (c) => {
    const usuario = c.get("usuario");
    const cita = await citaCompleta(c.env.DB, c.req.param("id"));
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (!puedeConfirmarAsistencia(usuario.rol, cita.agenda_id as AgendaId)) throw new ErrorApp(403, "SIN_PERMISO", "No puede marcar la asistencia de esa agenda.");
    exigirFechaAbierta(cita.fecha, usuario.rol);
    if (usuario.rol === "RECEPCION" && cita.fecha !== partesEnZona(new Date(), "America/Santiago").fecha) {
      throw new ErrorApp(403, "SIN_PERMISO", "Recepción solo marca la asistencia de hoy.");
    }
    const cuerpo = await leerJson(c.req.raw);
    const estado = texto(cuerpo.estado, "El estado", 3, 20) as EstadoCita;
    const minutos = Number(await parametro(c.env.DB, "minutos_deshacer_asistencia", "15"));
    const ahora = new Date();
    if (estado === "AGENDADA") {
      const hoyDeshacer = partesEnZona(ahora, "America/Santiago").fecha;
      const cierreDelDia = cita.estado === "NO_ASISTIO" && cita.fecha === hoyDeshacer && (usuario.rol === "ADMIN" || usuario.rol === "RECEPCION");
      const correccionAdmin = usuario.rol === "ADMIN" && cita.fecha < hoyDeshacer && ["NO_ASISTIO", "ASISTIO", "ATRASADO"].includes(cita.estado);
      if (!cita.asistencia_at && !cierreDelDia && !correccionAdmin) throw new ErrorApp(409, "ESTADO_INVALIDO", "Esa cita no tiene una asistencia que deshacer.");
      const limite = cita.asistencia_at ? new Date(cita.asistencia_at).getTime() + minutos * 60_000 : 0;
      if (!cierreDelDia && ahora.getTime() > limite && usuario.rol !== "ADMIN") throw new ErrorApp(403, "FUERA_DE_PLAZO", "Pasaron los 15 minutos. Solo administración puede corregirla.");
    } else if (!["ASISTIO", "ATRASADO", "NO_ASISTIO"].includes(estado)) {
      throw new ErrorApp(400, "DATO_INVALIDO", "La asistencia debe ser asistió, atrasado o no asistió.");
    }
    await c.env.DB.prepare("UPDATE citas SET estado = ?, asistencia_marcada_por = ?, asistencia_at = ?, actualizado_at = ? WHERE id = ?")
      .bind(estado, usuario.id, estado === "AGENDADA" ? null : ahora.toISOString(), ahora.toISOString(), cita.id).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "asistencia", entidad: "cita", entidadId: cita.id, antes: { estado: cita.estado }, despues: despuesConFecha(cita.fecha, { estado }), ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "cita", citaId: cita.id });
    return c.json({ ok: true });
  });

  api.get("/lista-dia", async (c) => {
    const usuario = c.get("usuario");
    if (usuario.rol !== "ADMIN" && usuario.rol !== "OPERADOR_AGENDA" && usuario.rol !== "INSTRUCTOR" && usuario.rol !== "RECEPCION") {
      throw new ErrorApp(403, "SIN_PERMISO", "No puede ver la lista del día.");
    }
    const hoyLista = partesEnZona(new Date(), "America/Santiago").fecha;
    const fecha = c.req.query("fecha") ?? hoyLista;
    if (!fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha no es válida.");
    const agendaFiltro = usuario.rol === "INSTRUCTOR" ? "PRIMERA_VEZ" : c.req.query("agenda") && esAgenda(c.req.query("agenda") ?? "") ? c.req.query("agenda")! : "";
    if (agendaFiltro && !agendasDeCitas(usuario.rol).includes(agendaFiltro as AgendaId)) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
    }
    const q = limpiarLinea(c.req.query("q") ?? "");
    const rut = normalizarRut(q);
    const filas = await c.env.DB.prepare(
      `SELECT c.id, c.hora, c.agenda_id, c.estado, c.es_sobrecupo, c.docs_cargados, c.tipo_tramite_id, t.requiere_carnet, t.requiere_licencia, c.atencion_at, c.asistencia_at,
              t.nombre AS tramite, ci.rut, ci.nombres, ci.apellidos
       FROM citas c JOIN ciudadanos ci ON ci.id = c.ciudadano_id JOIN tipos_tramite t ON t.id = c.tipo_tramite_id
       WHERE c.fecha = ? AND c.estado NOT IN ('CANCELADA', 'ANULADA')
         AND (? = '' OR c.agenda_id = ?)
         AND (? = '' OR ci.rut = ? OR ci.apellidos LIKE ? OR ci.nombres LIKE ? OR upper(substr(c.id, 1, 8)) = upper(?))
       ORDER BY c.hora, c.agenda_id`,
    ).bind(fecha, agendaFiltro, agendaFiltro, q, rut ?? "", `%${q.replace(/[\\%_]/g, (s) => `\\${s}`)}%`, `%${q.replace(/[\\%_]/g, (s) => `\\${s}`)}%`, q).all<{
      id: string; hora: string; agenda_id: string; estado: string; es_sobrecupo: number; docs_cargados: number; tipo_tramite_id: string; requiere_carnet: number; requiere_licencia: number; tramite: string; rut: string; nombres: string; apellidos: string;
    }>();
    return c.json({
      fecha,
      citas: filas.results.map(({ tipo_tramite_id, requiere_carnet, requiere_licencia, ...cita }) => ({
        ...cita,
        docs_requeridos: cantidadDocumentosRequeridos({ agenda_id: cita.agenda_id, tipo_tramite_id, requiere_carnet, requiere_licencia }),
        rut: enmascararRut(cita.rut),
        nombre: `${cita.apellidos}, ${cita.nombres}`,
      })),
      contadores: {
        total: filas.results.length,
        confirmadas: filas.results.filter((cita) => cita.estado === "ASISTIO" || cita.estado === "ATRASADO").length,
        pendientes: filas.results.filter((cita) => cita.estado === "AGENDADA").length,
        noAsistieron: filas.results.filter((cita) => cita.estado === "NO_ASISTIO").length,
      },
    });
  });

  api.get("/vivo", async (c) => {
    if (c.req.header("upgrade") !== "websocket") throw new ErrorApp(426, "WEBSOCKET", "La conexión en vivo requiere WebSocket.");
    return sala(c.env).fetch(c.req.raw);
  });

  api.post("/citas/:id/foto", async (c) => subirFoto(c));

  api.get("/documentos/:id/contenido", async (c) => {
    const doc = await c.env.DB.prepare(
      `SELECT d.*, c.fecha, c.agenda_id FROM documentos d JOIN citas c ON c.id = d.cita_id WHERE d.id = ?`,
    ).bind(c.req.param("id")).first<{ id: string; ruta: string; mime: string; fecha: string; agenda_id: string; drive_file_id: string; contenido: ArrayBuffer | null }>();
    if (!doc) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe ese documento.");
    const usuario = c.get("usuario");
    if (!puedeFotografiar(usuario.rol, doc.agenda_id as AgendaId) && !puedeVerAgenda(usuario.rol, doc.agenda_id as AgendaId)) {
      throw new ErrorApp(403, "SIN_PERMISO", "No puede ver ese documento.");
    }
    const descargar = c.req.query("descargar") === "1";
    if (descargar && usuario.rol !== "ADMIN") throw new ErrorApp(403, "SOLO_ADMIN", "Solo administración descarga documentos.");
    if (!descargar && usuario.rol !== "ADMIN" && !esVistaIncrustada(c.req.raw)) {
      throw new ErrorApp(403, "SOLO_VISTA", "El documento solo se ve en la ficha.");
    }
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: descargar ? "descargar_documento" : "leer_documento", entidad: "documento", entidadId: doc.id, ip: ipDe(c.req.raw), userAgent: c.req.header("user-agent") ?? "" });
    const guardado = await leerFotoGuardada(c.env, doc);
    if (!guardado) throw new ErrorApp(404, "PENDIENTE_DRIVE", "El documento está pendiente de sincronizar.");
    const extension = doc.mime === "image/png" ? "png" : doc.mime === "image/webp" ? "webp" : "jpg";
    return c.body(guardado, 200, {
      "content-type": doc.mime,
      "content-disposition": descargar ? `attachment; filename="documento-${doc.id.slice(0, 8)}.${extension}"` : "inline",
      "cache-control": "private, no-store, max-age=0",
      "cross-origin-resource-policy": "same-origin",
    });
  });

  api.get("/export/citas.csv", async (c) => {
    if (!puedeExportar(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no exporta.");
    const usuario = c.get("usuario");
    const pedida = c.req.query("agenda");
    if (pedida && (!esAgenda(pedida) || !agendasDeCitas(usuario.rol).includes(pedida))) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
    }
    const agenda = usuario.rol === "INSTRUCTOR" ? "PRIMERA_VEZ" : pedida && esAgenda(pedida) ? pedida : null;
    const desde = c.req.query("desde") ?? "0000-01-01";
    const hasta = c.req.query("hasta") ?? "9999-12-31";
    const filas = await c.env.DB.prepare(
      `SELECT c.fecha, c.hora, c.agenda_id, c.estado, c.es_sobrecupo, t.nombre AS tramite, ci.rut, ci.nombres, ci.apellidos
       FROM citas c JOIN ciudadanos ci ON ci.id = c.ciudadano_id JOIN tipos_tramite t ON t.id = c.tipo_tramite_id
       WHERE c.fecha >= ? AND c.fecha <= ? AND (? IS NULL OR c.agenda_id = ?)
       ORDER BY c.fecha, c.hora`,
    ).bind(desde, hasta, agenda && esAgenda(agenda) ? agenda : null, agenda ?? null).all<{
      fecha: string; hora: string; agenda_id: string; estado: string; es_sobrecupo: number; tramite: string; rut: string; nombres: string; apellidos: string;
    }>();
    const lineas: unknown[][] = [["fecha", "hora", "agenda", "estado", "sobrecupo", "tramite", "rut", "nombre"]];
    for (const fila of filas.results) {
      lineas.push([formatearFecha(fila.fecha), fila.hora, fila.agenda_id, fila.estado, fila.es_sobrecupo, fila.tramite, formatearRut(fila.rut), `${fila.nombres} ${fila.apellidos}`]);
    }
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "exportar_citas", entidad: "cita", despues: { desde, hasta, filas: filas.results.length }, ip: ipDe(c.req.raw) });
    return c.body(documentoCsv(lineas), 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=citas.csv" });
  });

  api.post("/config/sobrecupos", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración activa sobrecupo.");
    const cuerpo = await leerJson(c.req.raw);
    const agenda = texto(cuerpo.agendaId, "La agenda", 3, 20);
    if (!esAgenda(agenda)) throw new ErrorApp(400, "DATO_INVALIDO", "La agenda no existe.");
    const desde = texto(cuerpo.fechaDesde, "La fecha inicial", 10, 10);
    const hasta = texto(cuerpo.fechaHasta, "La fecha final", 10, 10);
    const tope = Number(cuerpo.topePorDia);
    const motivo = texto(cuerpo.motivo, "El motivo", 3, 200);
    if (!Number.isInteger(tope) || tope < 1) throw new ErrorApp(400, "DATO_INVALIDO", "El tope diario debe ser un entero mayor que cero.");
    if (!fechaValida(desde) || !fechaValida(hasta) || hasta < desde) throw new ErrorApp(400, "DATO_INVALIDO", "Revise el rango de fechas.");
    exigirFechaAbierta(desde, c.get("usuario").rol);
    let advertencia: string | null = null;
    if (agenda === "PRIMERA_VEZ") {
      const dia = await c.env.DB.prepare("SELECT capacidad FROM cupos_dia WHERE agenda_id = 'PRIMERA_VEZ' AND fecha = ?").bind(desde).first<{ capacidad: number }>();
      if (dia && tope + dia.capacidad > dia.capacidad) advertencia = "El sobrecupo supera la capacidad derivada del examinador. Confirme que el equipo puede atenderlo.";
    }
    if (advertencia && cuerpo.confirmar !== true) return c.json({ codigo: "CONFIRMAR", mensaje: advertencia, requiereConfirmacion: true }, 409);
    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      `INSERT INTO sobrecupos (id, agenda_id, fecha_desde, fecha_hasta, tope_por_dia, usable_por_agendador, motivo, activo, creado_por, creado_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, 1, ?, ?)`,
    ).bind(id, agenda, desde, hasta, tope, motivo, c.get("usuario").id, new Date().toISOString()).run();
    await c.env.DB.prepare(
      `UPDATE cupos_dia SET sobrecupo_tope = ? WHERE agenda_id = ? AND fecha >= ? AND fecha <= ?`,
    ).bind(tope, agenda, desde, hasta).run();
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "sobrecupo", entidad: "sobrecupo", entidadId: id, despues: { agenda, desde, hasta, tope, motivo }, ip: ipDe(c.req.raw) });
    return c.json({ ok: true, advertencia }, 201);
  });

  api.post("/config/examinadores/ausencia", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración marca la ausencia.");
    const cuerpo = await leerJson(c.req.raw);
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    const motivo = texto(cuerpo.motivo, "El motivo", 3, 200);
    if (!fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha no es válida.");
    exigirFechaAbierta(fecha, c.get("usuario").rol);
    const examinador = await c.env.DB.prepare("SELECT id FROM examinadores WHERE activo = 1 LIMIT 1").first<{ id: string }>();
    if (!examinador) throw new ErrorApp(409, "SIN_EXAMINADOR", "No hay un examinador activo.");
    await c.env.DB.prepare(
      `INSERT INTO disponibilidad_examinador (id, examinador_id, fecha, estado, motivo) VALUES (?, ?, ?, 'AUSENTE', ?)
       ON CONFLICT(examinador_id, fecha) DO UPDATE SET estado = 'AUSENTE', motivo = excluded.motivo`,
    ).bind(crypto.randomUUID(), examinador.id, fecha, motivo).run();
    await c.env.DB.prepare(
      `UPDATE cupos_dia SET capacidad = usados WHERE agenda_id = 'PRIMERA_VEZ' AND fecha = ?`,
    ).bind(fecha).run();
    await c.env.DB.prepare(
      `UPDATE cupos_bloque SET capacidad = usados WHERE agenda_id = 'PRIMERA_VEZ' AND fecha = ? AND usados < capacidad`,
    ).bind(fecha).run();
    const afectadas = await c.env.DB.prepare(
      `SELECT c.id, c.hora, ci.nombres, ci.apellidos, ci.rut FROM citas c JOIN ciudadanos ci ON ci.id = c.ciudadano_id
       WHERE c.agenda_id = 'PRIMERA_VEZ' AND c.fecha = ? AND c.estado = 'AGENDADA' ORDER BY c.hora`,
    ).bind(fecha).all();
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "ausencia_examinador", entidad: "examinador", entidadId: fecha, despues: { motivo, citas: afectadas.results.length }, ip: ipDe(c.req.raw) });
    return c.json({ citas: afectadas.results });
  });

  api.post("/config/reagendar-bloque", async (c) => {
    if (!puedeCrearCita(c.get("usuario").rol, "PRIMERA_VEZ")) {
      throw new ErrorApp(403, "SIN_PERMISO", "Solo el operador de agenda o administración reagendan en bloque.");
    }
    const cuerpo = await leerJson(c.req.raw);
    const movimientos = Array.isArray(cuerpo.movimientos) ? cuerpo.movimientos : [];
    if (movimientos.length > 2) throw new ErrorApp(400, "DATO_INVALIDO", "Envíe como máximo 2 movimientos por vez.");
    const hechos: string[] = [];
    for (const item of movimientos) {
      if (!esObjeto(item)) continue;
      const cita = await citaCompleta(c.env.DB, String(item.citaId ?? ""));
      if (!cita || cita.estado !== "AGENDADA" || (cita.fecha < hoyChile() && c.get("usuario").rol !== "ADMIN")) continue;
      const fecha = String(item.fecha ?? "");
      const hora = String(item.hora ?? "");
      if (!fechaValida(fecha) || !/^\d{2}:\d{2}$/.test(hora)) continue;
      try {
        await validarVentana(c.env.DB, cita.agenda_id, fecha, hora);
      } catch {
        continue;
      }
      const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
      const agenda = await c.env.DB.prepare("SELECT duracion_bloque_min FROM agendas WHERE id = ?").bind(cita.agenda_id).first<{ duracion_bloque_min: number }>();
      const bloques = bloquesDeTipo(tipo?.duracion_slot_min ?? null, agenda?.duracion_bloque_min ?? 30);
      const tomado = await candado(c.env, cita.agenda_id).tomar({
        agendaId: cita.agenda_id, fecha, hora, cantidad: 1, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 30, sobrecupo: false,
      });
      if (!tomado.ok) continue;
      await candado(c.env, cita.agenda_id).liberar({
        agendaId: cita.agenda_id, fecha: cita.fecha, hora: cita.hora, cantidad: 1, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 30, sobrecupo: false,
      });
      const marca = new Date().toISOString();
      await c.env.DB.prepare("UPDATE citas SET fecha = ?, hora = ?, actualizado_por = ?, actualizado_at = ? WHERE id = ? AND estado = 'AGENDADA'").bind(fecha, hora, c.get("usuario").id, marca, cita.id).run();
      await c.env.DB.prepare("INSERT INTO cita_historial (id, cita_id, evento, antes, despues, usuario_id, at) VALUES (?, ?, 'REAGENDADA', ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), cita.id, JSON.stringify({ fecha: cita.fecha, hora: cita.hora }), JSON.stringify({ fecha, hora, origen: "bloque" }), c.get("usuario").id, marca).run();
      if (cita.email && tipo) {
        const mensaje = await armarCorreo(c.env.DB, "REAGENDAMIENTO", { ...(await variablesCorreo(c.env, cita, tipo, fecha, hora)), fecha_anterior: formatearFecha(cita.fecha) }, cita.id, cita.email);
        if (mensaje) await despachar(c.env, mensaje);
      }
      hechos.push(cita.id);
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "reagendar_bloque", entidad: "cita", despues: { citas: hechos.length }, ip: ipDe(c.req.raw) });
    return c.json({ reagendadas: hechos.length });
  });

  api.get("/usuarios", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración ve las cuentas.");
    const filas = await c.env.DB.prepare("SELECT id, email, nombre, rol, activo FROM usuarios ORDER BY nombre").all();
    return c.json({ usuarios: (filas.results as { activo: number }[]).map((fila) => ({ ...fila, activo: fila.activo === 1 })) });
  });
  api.post("/usuarios", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración crea cuentas.");
    const cuerpo = await leerJson(c.req.raw);
    const nombre = texto(cuerpo.nombre, "El nombre", 2, 80);
    const email = texto(cuerpo.email, "El correo", 5, 120).toLowerCase();
    const rol = texto(cuerpo.rol, "El rol", 3, 20);
    const contrasena = typeof cuerpo.contrasena === "string" ? cuerpo.contrasena : "";
    if (!esRol(rol)) throw new ErrorApp(400, "DATO_INVALIDO", "El rol no existe.");
    if (!contrasenaAceptable(contrasena)) throw new ErrorApp(400, "DATO_INVALIDO", "La clave necesita 12 caracteres, con mayúscula, minúscula y número.");
    const hash = await hashContrasena(contrasena, iteracionesDeEntorno(c.env.PBKDF2_ITERATIONS));
    const id = crypto.randomUUID();
    try {
      await c.env.DB.prepare(
        `INSERT INTO usuarios (id, email, nombre, rol, password_hash, puede_ver_otra_agenda, puede_usar_sobrecupo, puede_capturar_fotos, activo, creado_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, 0, 1, ?)`,
      ).bind(id, email, nombre, rol, hash, new Date().toISOString()).run();
    } catch (error) {
      const mensaje = error instanceof Error ? error.message : "";
      if (mensaje.includes("UNIQUE")) throw new ErrorApp(409, "DATO_INVALIDO", "Ese correo ya tiene cuenta.");
      throw error;
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "crear_usuario", entidad: "usuario", entidadId: id, despues: { email, rol }, ip: ipDe(c.req.raw) });
    return c.json({ id, email, rol }, 201);
  });
  api.patch("/usuarios/:id", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración edita cuentas.");
    const id = c.req.param("id");
    const existe = await c.env.DB.prepare("SELECT id FROM usuarios WHERE id = ?").bind(id).first();
    if (!existe) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cuenta.");
    const cuerpo = await leerJson(c.req.raw);
    if (typeof cuerpo.activo === "boolean") {
      await c.env.DB.prepare("UPDATE usuarios SET activo = ? WHERE id = ?").bind(cuerpo.activo ? 1 : 0, id).run();
      if (!cuerpo.activo) await c.env.DB.prepare("DELETE FROM sesiones WHERE usuario_id = ?").bind(id).run();
    }
    if (typeof cuerpo.contrasena === "string" && cuerpo.contrasena) {
      if (!contrasenaAceptable(cuerpo.contrasena)) throw new ErrorApp(400, "DATO_INVALIDO", "La clave necesita 12 caracteres, con mayúscula, minúscula y número.");
      const hash = await hashContrasena(cuerpo.contrasena, iteracionesDeEntorno(c.env.PBKDF2_ITERATIONS));
      const propia = await sha256Hex(getCookie(c, SESION) ?? "");
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE usuarios SET password_hash = ? WHERE id = ?").bind(hash, id),
        c.env.DB.prepare("DELETE FROM sesiones WHERE usuario_id = ? AND token_hash <> ?").bind(id, propia),
      ]);
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "editar_usuario", entidad: "usuario", entidadId: id, despues: { activo: cuerpo.activo ?? null, clave: typeof cuerpo.contrasena === "string" }, ip: ipDe(c.req.raw) });
    return c.json({ ok: true });
  });
  api.get("/auditoria", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración ve la auditoría.");
    const filas = await c.env.DB.prepare(
      `SELECT a.id, a.accion, a.entidad, a.entidad_id, a.antes, a.despues, a.at, u.nombre AS usuario FROM auditoria a
       LEFT JOIN usuarios u ON u.id = a.usuario_id ORDER BY a.at DESC LIMIT 200`,
    ).all<{ id: string; accion: string; entidad: string; entidad_id: string | null; antes: string | null; despues: string | null; at: string; usuario: string | null }>();
    return c.json({
      eventos: filas.results.map((fila) => ({
        id: fila.id,
        accion: fila.accion,
        entidad: fila.entidad,
        entidadId: fila.entidad_id,
        antes: jsonOpcional(fila.antes),
        despues: jsonOpcional(fila.despues),
        at: fila.at,
        usuario: fila.usuario,
      })),
    });
  });

  api.get("/estadisticas", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeVerDashboard(usuario.rol) || usuario.rol === "RECEPCION") throw new ErrorApp(403, "SIN_PERMISO", "Su rol no tiene esas estadísticas.");
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const filtro = filtroVisible(usuario, { desde: c.req.query("desde"), hasta: c.req.query("hasta"), agenda: c.req.query("agenda"), tipo: c.req.query("tipo") }, hoy);
    return c.json(await armarEstadisticas(agruparLecturas(c.env.DB), filtro));
  });

  api.get("/export/estadisticas.csv", async (c) => {
    if (!puedeExportar(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no exporta.");
    const filtro = filtroVisible(c.get("usuario"), consulta(c), partesEnZona(new Date(), "America/Santiago").fecha);
    const datos = await armarEstadisticas(c.env.DB, filtro);
    const listado = await listadoCitas(c.env.DB, filtro);
    const lineas: unknown[][] = [
      ["seccion", "clave", "valor"],
      ["kpi", "citas_hoy", datos.kpis.hoy],
      ["kpi", "citas_semana", datos.kpis.semana],
      ["kpi", "citas_mes", datos.kpis.mes],
      ["kpi", "citas_periodo", datos.kpis.periodo],
      ["kpi", "asistieron", datos.kpis.asistieron],
      ["kpi", "no_asistieron", datos.kpis.noAsistieron],
      ["kpi", "atrasados", datos.kpis.atrasados],
      ["kpi", "canceladas", datos.kpis.canceladas],
      ...datos.porTipo.map((fila) => ["tipo", fila.nombre, fila.citas]),
      ...datos.porOperador.map((fila) => ["operador", fila.nombre, fila.citas]),
      ...datos.ocupacion.map((fila) => ["ocupacion", fila.agenda, fila.porcentaje]),
      [],
      ["fecha", "hora", "agenda", "estado", "tramite", "rut", "nombre", "operador"],
      ...listado.results.map((fila) => [formatearFecha(fila.fecha), fila.hora, fila.agenda_id, fila.estado, fila.tramite, formatearRut(fila.rut), `${fila.nombres} ${fila.apellidos}`, fila.operador]),
    ];
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "exportar_estadisticas", entidad: "cita", despues: { desde: filtro.desde, hasta: filtro.hasta }, ip: ipDe(c.req.raw) });
    return c.body(documentoCsv(lineas), 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename=estadisticas-${filtro.desde}-${filtro.hasta}.csv`,
    });
  });

  api.get("/export/estadisticas.xlsx", async (c) => {
    if (!puedeExportar(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no exporta.");
    const filtro = filtroVisible(c.get("usuario"), consulta(c), partesEnZona(new Date(), "America/Santiago").fecha);
    const datos = await armarEstadisticas(c.env.DB, filtro);
    const listado = await listadoCitas(c.env.DB, filtro);
    const archivo = libroXlsx([
      { nombre: "Indicadores", filas: hojaIndicadores(datos) },
      { nombre: "Por tipo", filas: [["Tipo", "Citas"], ...datos.porTipo.map((fila) => [fila.nombre, String(fila.citas)])] },
      { nombre: "Por operador", filas: [["Operador", "Citas"], ...datos.porOperador.map((fila) => [fila.nombre, String(fila.citas)])] },
      { nombre: "Ocupacion", filas: [["Agenda", "Capacidad", "Usados", "Porcentaje"], ...datos.ocupacion.map((fila) => [fila.agenda, String(fila.capacidad), String(fila.usados), String(fila.porcentaje)])] },
      {
        nombre: "Listado",
        filas: [
          ["Fecha", "Hora", "Agenda", "Estado", "Tramite", "RUT", "Nombre", "Operador"],
          ...listado.results.map((fila) => [formatearFecha(fila.fecha), fila.hora, fila.agenda_id, fila.estado, fila.tramite, formatearRut(fila.rut), `${fila.nombres} ${fila.apellidos}`, fila.operador]),
        ],
      },
    ]);
    return binario(c, archivo, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", `estadisticas-${filtro.desde}-${filtro.hasta}.xlsx`);
  });

  api.get("/export/citas.xlsx", async (c) => {
    if (!puedeExportar(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no exporta.");
    const filtro = filtroVisible(c.get("usuario"), consulta(c), partesEnZona(new Date(), "America/Santiago").fecha);
    const listado = await listadoCitas(c.env.DB, filtro);
    const archivo = libroXlsx([{
      nombre: "Citas",
      filas: [
        ["Fecha", "Hora", "Agenda", "Estado", "Tramite", "RUT", "Nombre", "Operador"],
        ...listado.results.map((fila) => [formatearFecha(fila.fecha), fila.hora, fila.agenda_id, fila.estado, fila.tramite, formatearRut(fila.rut), `${fila.nombres} ${fila.apellidos}`, fila.operador]),
      ],
    }]);
    return binario(c, archivo, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", `citas-${filtro.desde}-${filtro.hasta}.xlsx`);
  });

  api.get("/export/reporte-diario.pdf", async (c) => {
    if (!puedeExportar(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no exporta.");
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const fecha = c.req.query("fecha") && fechaValida(c.req.query("fecha") ?? "") ? c.req.query("fecha")! : hoy;
    const filtro = filtroVisible(c.get("usuario"), { desde: fecha, hasta: fecha, agenda: c.req.query("agenda"), tipo: c.req.query("tipo") }, hoy);
    const datos = await armarEstadisticas(c.env.DB, filtro);
    const listado = await listadoCitas(c.env.DB, filtro);
    const lineas = [
      `Municipalidad de Recoleta · Licencias de conducir`,
      `Reporte del ${formatearFecha(fecha)}`,
      `Citas del día: ${datos.kpis.periodo} · Asistieron: ${datos.kpis.asistieron} · Atrasos: ${datos.kpis.atrasados}`,
      `Inasistencias: ${datos.kpis.noAsistieron} · Canceladas: ${datos.kpis.canceladas}`,
      "",
      "Hora  Agenda  Estado  Trámite  Persona",
      ...listado.results.map((fila) => `${fila.hora}  ${fila.agenda_id}  ${fila.estado}  ${fila.tramite}  ${fila.nombres} ${fila.apellidos}`),
      "",
      "Datos ficticios de demostración. No imprima información real de personas en este entorno de prueba.",
    ];
    const pdf = reportePdf(`Reporte diario ${formatearFecha(fecha)}`, lineas);
    return binario(c, pdf, "application/pdf", `reporte-${fecha}.pdf`, "inline");
  });

  api.get("/config/horarios", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración ve el horario.");
    const filas = await c.env.DB.prepare(
      "SELECT id, agenda_id, dia_semana, hora_inicio, hora_fin, cupos_por_bloque, cupo_diario FROM horarios_semanales ORDER BY agenda_id, dia_semana",
    ).all();
    return c.json({ horarios: filas.results });
  });

  api.patch("/config/horarios", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración cambia el horario.");
    const cuerpo = await leerJson(c.req.raw);
    const inicio = texto(typeof cuerpo.horaInicio === "string" ? cuerpo.horaInicio.slice(0, 5) : "", "La hora de inicio", 5, 5);
    const fin = texto(typeof cuerpo.horaFin === "string" ? cuerpo.horaFin.slice(0, 5) : "", "La hora de término", 5, 5);
    if (!/^\d{2}:\d{2}$/.test(inicio) || !/^\d{2}:\d{2}$/.test(fin) || inicio >= fin) {
      throw new ErrorApp(400, "DATO_INVALIDO", "El horario debe ir de una hora inicial a una final posterior, con forma HH:MM.");
    }
    const agenda = typeof cuerpo.agendaId === "string" && esAgenda(cuerpo.agendaId) ? cuerpo.agendaId : null;
    const dias = Array.isArray(cuerpo.dias)
      ? [...new Set(cuerpo.dias.filter((dia: unknown): dia is number => Number.isInteger(dia) && (dia as number) >= 1 && (dia as number) <= 7))]
      : [];
    const filtroDia = dias.length > 0 ? ` AND dia_semana IN (${dias.map(() => "?").join(",")})` : "";
    await c.env.DB.prepare(
      `UPDATE horarios_semanales SET hora_inicio = ?, hora_fin = ? WHERE (? IS NULL OR agenda_id = ?)${filtroDia}`,
    ).bind(inicio, fin, agenda, agenda, ...dias).run();
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "horario", entidad: "horario", despues: { inicio, fin, agenda }, ip: ipDe(c.req.raw) });
    return c.json({ ok: true, horaInicio: inicio, horaFin: fin, cupos: 0 });
  });

  api.post("/import/citas", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración importa.");
    const csv = (await c.req.text()).replace(/^\uFEFF/, "");
    const lineas = csv.split(/\r?\n/).map((linea) => linea.trim()).filter(Boolean);
    if (lineas.length === 0) throw new ErrorApp(400, "DATO_INVALIDO", "El archivo está vacío.");
    const encabezado = lineas[0].toLowerCase();
    const primera = encabezado.includes("rut") ? 1 : 0;
    const pedido = Number(c.req.query("desde"));
    const cursor = Number.isInteger(pedido) && pedido >= primera ? pedido : primera;
    const fin = Math.min(lineas.length, cursor + 2);
    const errores: { linea: number; mensaje: string }[] = [];
    let insertadas = 0;
    for (let i = cursor; i < fin; i += 1) {
      try {
        await insertarFilaImportada(c, c.get("usuario"), partirCsv(lineas[i]));
        insertadas += 1;
      } catch (error) {
        const mensaje = error instanceof ErrorApp ? error.message : "No se pudo insertar la fila.";
        errores.push({ linea: i + 1, mensaje });
      }
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "importar_citas", entidad: "cita", despues: { insertadas, errores: errores.length }, ip: ipDe(c.req.raw) });
    return c.json({ validas: insertadas, insertadas, errores, pendiente: fin < lineas.length, siguiente: fin });
  });

  api.get("/huecos", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeVerCupos(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "No puede consultar la disponibilidad.");
    const ahora = new Date();
    const desde = c.req.query("desde") && fechaValida(c.req.query("desde") ?? "") ? c.req.query("desde")! : "";
    const dia = c.req.query("dia") && fechaValida(c.req.query("dia") ?? "") ? c.req.query("dia")! : "";
    const manana = c.req.query("manana") === "1";
    const pedida = c.req.query("agenda");
    if (pedida && (!esAgenda(pedida) || !puedeVerAgenda(usuario.rol, pedida))) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
    }
    const agendas = pedida && esAgenda(pedida) ? [pedida] : (["GENERAL", "PRIMERA_VEZ"] as const);
    const pedido = Number(c.req.query("limite") ?? 8);
    const limite = Number.isFinite(pedido) ? Math.min(24, Math.max(1, Math.trunc(pedido))) : 8;
    const db = agruparLecturas(c.env.DB);
    const visibles = agendas.filter((agenda) => puedeVerAgenda(c.get("usuario").rol, agenda));
    const listas = await Promise.all(visibles.map((agenda) => cuposDesdeAhora(db, agenda, ahora, { desde, dia, soloManana: manana, limite })));
    const salida = visibles.map((agenda, n) => ({ agenda, proxima: listas[n][0] ?? null, siguientes: listas[n] }));
    return c.json({ agendas: salida });
  });

  api.get("/disponibilidad/mes", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeVerCupos(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no tiene ese calendario.");
    const pedida = c.req.query("agenda");
    if (pedida && (!esAgenda(pedida) || !puedeVerAgenda(usuario.rol, pedida))) {
      throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
    }
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const mes = c.req.query("mes") && /^\d{4}-\d{2}$/.test(c.req.query("mes") ?? "") ? c.req.query("mes")! : hoy.slice(0, 7);
    const db = agruparLecturas(c.env.DB);
    const [dias, laborables, feriados] = await Promise.all([
      libresPorDia(db, new Date(), mes),
      diasLaborables(db),
      feriadosDelMes(db, mes),
    ]);
    const permitidas = usuario.rol === "INSTRUCTOR" ? ["PRIMERA_VEZ"] : pedida ? [pedida] : ["GENERAL", "PRIMERA_VEZ"];
    return c.json({ mes, dias: dias.filter((fila) => permitidas.includes(fila.agenda)), laborables, feriados });
  });

  api.post("/citas/:id/atencion", async (c) => {
    const usuario = c.get("usuario");
    const cita = await citaCompleta(c.env.DB, c.req.param("id"));
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (!puedeConfirmarAsistencia(usuario.rol, cita.agenda_id as AgendaId)) throw new ErrorApp(403, "SIN_PERMISO", "No puede marcar la atención.");
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    exigirFechaAbierta(cita.fecha, usuario.rol);
    if (usuario.rol === "RECEPCION" && cita.fecha !== hoy) throw new ErrorApp(403, "SIN_PERMISO", "Recepción solo atiende las citas de hoy.");
    if (cita.estado !== "ASISTIO" && cita.estado !== "ATRASADO") throw new ErrorApp(409, "ESTADO_INVALIDO", "Primero marque la llegada.");
    const marca = new Date().toISOString();
    await c.env.DB.prepare("UPDATE citas SET atencion_at = ?, actualizado_por = ?, actualizado_at = ? WHERE id = ?").bind(marca, usuario.id, marca, cita.id).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "atencion", entidad: "cita", entidadId: cita.id, despues: despuesConFecha(cita.fecha, { atencion_at: marca }), ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "cita", citaId: cita.id });
    return c.json({ ok: true, atencionAt: marca });
  });

  api.get("/feriados", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración ve los feriados.");
    const filas = await c.env.DB.prepare("SELECT fecha, nombre FROM feriados ORDER BY fecha").all<{ fecha: string; nombre: string }>();
    return c.json({ feriados: filas.results.map((fila) => ({ ...fila, activo: 1 })) });
  });

  api.post("/feriados", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración carga feriados.");
    const cuerpo = await leerJson(c.req.raw);
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    const nombre = texto(cuerpo.nombre, "El nombre", 3, 80);
    if (!fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha no es válida.");
    await c.env.DB.prepare("INSERT INTO feriados (fecha, nombre) VALUES (?, ?) ON CONFLICT(fecha) DO UPDATE SET nombre = excluded.nombre").bind(fecha, nombre).run();
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "feriado", entidad: "feriado", entidadId: fecha, despues: { nombre }, ip: ipDe(c.req.raw) });
    return c.json({ ok: true });
  });

  api.post("/config/bloquear-dia", async (c) => {
    if (!puedeBloquear(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "No puede bloquear un día.");
    const cuerpo = await leerJson(c.req.raw);
    const agenda = texto(cuerpo.agendaId, "La agenda", 3, 20);
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    if (!esAgenda(agenda) || !fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La agenda o la fecha no es válida.");
    exigirFechaAbierta(fecha, c.get("usuario").rol);
    const citas = await citasDelCierre(c.env.DB, agenda, fecha, null);
    const propuestas = await proponerTrasCierre(c.env.DB, agenda, new Date(), citas, { fecha });
    return c.json({ citas, propuestas });
  });

  api.post("/config/cierre/confirmar", async (c) => {
    if (!puedeBloquear(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "No puede cerrar la agenda.");
    const cuerpo = await leerJson(c.req.raw);
    const agenda = texto(cuerpo.agendaId, "La agenda", 3, 20);
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    const hora = typeof cuerpo.hora === "string" && cuerpo.hora ? texto(cuerpo.hora, "La hora", 5, 5) : null;
    const motivo = typeof cuerpo.motivo === "string" ? cuerpo.motivo.trim() : "";
    if (!esAgenda(agenda) || !fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La agenda o la fecha no es válida.");
    if (hora && !/^\d{2}:\d{2}$/.test(hora)) throw new ErrorApp(400, "DATO_INVALIDO", "La hora no es válida.");
    exigirFechaAbierta(fecha, c.get("usuario").rol);
    if (!hora && motivo.length < 3) throw new ErrorApp(400, "DATO_INVALIDO", "El motivo del día es obligatorio.");
    const movimientos = Array.isArray(cuerpo.movimientos) ? cuerpo.movimientos.filter(esObjeto).slice(0, 80).map((item) => ({
      citaId: String(item.citaId ?? ""),
      fecha: typeof item.fecha === "string" ? item.fecha : "",
      hora: typeof item.hora === "string" ? item.hora : "",
    })) : [];
    const resultado = await confirmarCierre(c.env.DB, { agenda, fecha, hora, motivo, movimientos, usuarioId: c.get("usuario").id });
    for (const mov of movimientos) {
      const cita = await citaCompleta(c.env.DB, mov.citaId);
      const tipo = cita ? await tipoPorId(c.env.DB, cita.tipo_tramite_id) : null;
      if (cita?.email && tipo && cita.fecha === mov.fecha && cita.hora === mov.hora) {
        const mensaje = await armarCorreo(c.env.DB, "REAGENDAMIENTO", { ...(await variablesCorreo(c.env, cita, tipo, mov.fecha, mov.hora)), fecha_anterior: formatearFecha(fecha) }, cita.id, cita.email);
        if (mensaje) await despachar(c.env, mensaje);
      }
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: hora ? "bloquear_bloque" : "bloquear_dia", entidad: "cupo", despues: { agenda, fecha, hora, motivo, reubicadas: resultado.reubicadas }, ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "agenda", agendaId: agenda, fecha });
    return c.json(resultado);
  });

  api.post("/config/reubicar", async (c) => {
    if (!puedeCrearCita(c.get("usuario").rol, "GENERAL")) throw new ErrorApp(403, "SIN_PERMISO", "No puede reubicar citas.");
    const cuerpo = await leerJson(c.req.raw);
    const movimientos = Array.isArray(cuerpo.movimientos) ? cuerpo.movimientos.filter(esObjeto).slice(0, 80) : [];
    const hechos: { id: string; fecha: string; hora: string }[] = [];
    for (const item of movimientos) {
      const cita = await citaCompleta(c.env.DB, String(item.citaId ?? ""));
      if (!cita || cita.estado !== "AGENDADA" || (cita.fecha < hoyChile() && c.get("usuario").rol !== "ADMIN")) continue;
      const fecha = typeof item.fecha === "string" ? item.fecha : "";
      const hora = typeof item.hora === "string" ? item.hora : "";
      if (!fechaValida(fecha) || !/^\d{2}:\d{2}$/.test(hora)) continue;
      try {
        await validarVentana(c.env.DB, cita.agenda_id, fecha, hora);
      } catch {
        continue;
      }
      const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
      const agenda = await c.env.DB.prepare("SELECT duracion_bloque_min FROM agendas WHERE id = ?").bind(cita.agenda_id).first<{ duracion_bloque_min: number }>();
      const bloques = bloquesDeTipo(tipo?.duracion_slot_min ?? null, agenda?.duracion_bloque_min ?? 15);
      const cantidad = tipo?.cupos_que_consume ?? 1;
      const movido = await candado(c.env, cita.agenda_id).tomar({
        agendaId: cita.agenda_id, fecha, hora, cantidad, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: false,
      });
      if (!movido.ok) continue;
      await candado(c.env, cita.agenda_id).liberar({
        agendaId: cita.agenda_id, fecha: cita.fecha, hora: cita.hora, cantidad, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: cita.es_sobrecupo === 1,
      });
      const ahora = new Date().toISOString();
      await c.env.DB.prepare("UPDATE citas SET fecha = ?, hora = ?, actualizado_por = ?, actualizado_at = ? WHERE id = ? AND estado = 'AGENDADA'")
        .bind(fecha, hora, c.get("usuario").id, ahora, cita.id).run();
      await c.env.DB.prepare("INSERT INTO cita_historial (id, cita_id, evento, antes, despues, usuario_id, at) VALUES (?, ?, 'REAGENDADA', ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), cita.id, JSON.stringify({ fecha: cita.fecha, hora: cita.hora }), JSON.stringify({ fecha, hora, origen: "reubicacion" }), c.get("usuario").id, ahora).run();
      if (cita.email && tipo) {
        const mensaje = await armarCorreo(c.env.DB, "REAGENDAMIENTO", { ...(await variablesCorreo(c.env, cita, tipo, fecha, hora)), fecha_anterior: formatearFecha(cita.fecha) }, cita.id, cita.email);
        if (mensaje) await despachar(c.env, mensaje);
      }
      hechos.push({ id: cita.id, fecha, hora });
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "reubicar", entidad: "cita", despues: { citas: hechos.length }, ip: ipDe(c.req.raw) });
    return c.json({ reubicadas: hechos.length, citas: hechos });
  });

  api.get("/meson/servicios", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeAtenderMeson(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no atiende en el mesón.");
    return c.json({ servicios: await listarServicios(c.env.DB, usuario.rol === "ADMIN" && c.req.query("todos") === "1") });
  });
  api.post("/config/servicios-meson", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración edita los servicios.");
    const cuerpo = await leerJson(c.req.raw);
    const servicio = await crearServicio(c.env.DB, texto(cuerpo.nombre, "El nombre", 3, 80));
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "crear_servicio_meson", entidad: "servicio_meson", entidadId: servicio.id, despues: servicio, ip: ipDe(c.req.raw) });
    return c.json({ servicio }, 201);
  });
  api.patch("/config/servicios-meson/:id", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración edita los servicios.");
    const cuerpo = await leerJson(c.req.raw);
    const servicio = await editarServicio(c.env.DB, c.req.param("id"), {
      nombre: cuerpo.nombre === undefined ? undefined : texto(cuerpo.nombre, "El nombre", 3, 80),
      activo: cuerpo.activo === undefined ? undefined : cuerpo.activo === true,
      orden: typeof cuerpo.orden === "number" ? cuerpo.orden : undefined,
    });
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "editar_servicio_meson", entidad: "servicio_meson", entidadId: servicio.id, despues: servicio, ip: ipDe(c.req.raw) });
    return c.json({ servicio });
  });
  api.get("/meson/persona", async (c) => {
    if (!puedeAtenderMeson(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no atiende en el mesón.");
    const rut = normalizarRut(c.req.query("rut") ?? "");
    if (!rut) throw new ErrorApp(400, "RUT_INVALIDO", "El RUT no es válido. Revise el dígito verificador.");
    return c.json(await buscarPersona(c.env.DB, rut, partesEnZona(new Date(), "America/Santiago").fecha));
  });
  api.get("/meson", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeAtenderMeson(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no atiende en el mesón.");
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const fecha = c.req.query("fecha") ?? hoy;
    if (!fechaValida(fecha)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha no es válida.");
    const q = limpiarLinea(c.req.query("q") ?? "").slice(0, 60);
    const db = agruparLecturas(c.env.DB);
    const [atenciones, resumen] = await Promise.all([listarDia(db, fecha, q, normalizarRut(q)), resumenMeson(db, fecha, fecha)]);
    return c.json({ fecha, atenciones, resumen });
  });
  api.post("/meson", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeAtenderMeson(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no registra atenciones de mesón.");
    const clave = c.req.header("idempotency-key");
    if (clave) {
      const previa = await c.env.DB.prepare("SELECT estado_http, cuerpo FROM idempotencia WHERE usuario_id = ? AND clave = ?")
        .bind(usuario.id, clave).first<{ estado_http: number; cuerpo: string }>();
      if (previa) return c.json(JSON.parse(previa.cuerpo), previa.estado_http as 201);
    }
    const cuerpo = await leerJson(c.req.raw);
    const rut = normalizarRut(typeof cuerpo.rut === "string" ? cuerpo.rut : "");
    if (!rut) throw new ErrorApp(400, "RUT_INVALIDO", "El RUT no es válido. Revise el dígito verificador.");
    const nombre = texto(cuerpo.nombre, "El nombre", 3, 120);
    const servicioId = texto(cuerpo.servicioId, "El servicio", 2, 60);
    const observacion = typeof cuerpo.observacion === "string" && cuerpo.observacion.trim() ? limpiarParrafo(cuerpo.observacion).slice(0, 300) : null;
    const ahora = new Date();
    const fecha = partesEnZona(ahora, "America/Santiago").fecha;
    const atencion = await registrarAtencion(c.env.DB, { rut, nombre, servicioId, observacion, usuarioId: usuario.id, fecha, ahora });
    const respuesta = { atencion: { ...atencion, rut: formatearRut(rut), numeroTexto: numeroTexto(atencion.numero) } };
    if (clave) await c.env.DB.prepare("INSERT INTO idempotencia (clave, usuario_id, estado_http, cuerpo, creado_at) VALUES (?, ?, 201, ?, ?)")
      .bind(clave, usuario.id, JSON.stringify(respuesta), ahora.toISOString()).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "registrar_meson", entidad: "atencion_meson", entidadId: atencion.id, despues: { numero: atencion.numero, servicio: atencion.servicio }, ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "meson", fecha });
    return c.json(respuesta, 201);
  });
  api.post("/meson/:id/estado", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeAtenderMeson(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no atiende en el mesón.");
    const cuerpo = await leerJson(c.req.raw);
    const estado = typeof cuerpo.estado === "string" ? cuerpo.estado : "";
    if (!esEstadoMeson(estado)) throw new ErrorApp(400, "DATO_INVALIDO", "El estado no es válido.");
    const ahora = new Date();
    const resultado = await cambiarEstadoAtencion(c.env.DB, {
      id: c.req.param("id"), estado, usuarioId: usuario.id, esAdmin: usuario.rol === "ADMIN",
      hoy: partesEnZona(ahora, "America/Santiago").fecha, ahora,
      minutosDeshacer: Number(await parametro(c.env.DB, "minutos_deshacer_asistencia", "15")),
    });
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "estado_meson", entidad: "atencion_meson", entidadId: c.req.param("id"), antes: { estado: resultado.antes }, despues: resultado.fila ? despuesConFecha(resultado.fila.fecha, { estado: resultado.despues }) : { estado: resultado.despues }, ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "meson" });
    return c.json({ ok: true, atencion: resultado.fila });
  });
  api.get("/export/meson.csv", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración exporta el mesón.");
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const desde = fechaValida(c.req.query("desde") ?? "") ? c.req.query("desde")! : hoy;
    const hasta = fechaValida(c.req.query("hasta") ?? "") ? c.req.query("hasta")! : hoy;
    const filas = await c.env.DB.prepare(
      `SELECT a.fecha, a.numero, a.rut, a.nombre, COALESCE(s.nombre, a.servicio_id) AS servicio, a.estado, a.llegada_at, a.atencion_at, a.termino_at,
              COALESCE(r.nombre, '') AS registro, COALESCE(t.nombre, '') AS atendio, COALESCE(a.observacion, '') AS observacion
       FROM atenciones_meson a LEFT JOIN servicios_meson s ON s.id = a.servicio_id
       LEFT JOIN usuarios r ON r.id = a.registrado_por LEFT JOIN usuarios t ON t.id = a.atendido_por
       WHERE a.fecha >= ? AND a.fecha <= ? ORDER BY a.fecha, a.numero LIMIT 20000`,
    ).bind(desde, hasta).all<Record<string, string | number | null>>();
    const lineas: unknown[][] = [["Fecha", "Número", "RUT", "Nombre", "Servicio", "Estado", "Llegada", "Atención", "Término", "Registró", "Atendió", "Observación"]];
    for (const f of filas.results) {
      lineas.push([f.fecha, numeroTexto(Number(f.numero)), formatearRut(String(f.rut)), f.nombre, f.servicio, f.estado, f.llegada_at, f.atencion_at, f.termino_at, f.registro, f.atendio, f.observacion]);
    }
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "exportar_meson", entidad: "atencion_meson", despues: { desde, hasta, filas: filas.results.length }, ip: ipDe(c.req.raw) });
    return binario(c, new TextEncoder().encode(documentoCsv(lineas)), "text/csv; charset=utf-8", `meson-${desde}-${hasta}.csv`, "attachment");
  });

  api.post("/jornada/cerrar", async (c) => {
    const usuario = c.get("usuario");
    if (usuario.rol !== "ADMIN" && usuario.rol !== "RECEPCION") throw new ErrorApp(403, "SIN_PERMISO", "No puede cerrar la jornada.");
    const ahora = new Date();
    const hoy = partesEnZona(ahora, "America/Santiago").fecha;
    const marcadas = await marcarInasistenciasVencidas(c.env.DB, hoy, ahora, usuario.id);
    const sinHora = await cerrarMesonPendiente(c.env.DB, hoy, true, ahora, usuario.id);
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "cerrar_jornada", entidad: "cita", despues: { fecha: hoy, marcadas, sinHora }, ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "agenda", fecha: hoy });
    return c.json({ marcadas, sinHora });
  });

  api.get("/citas/:id/comprobante.pdf", async (c) => {
    const cita = await citaCompleta(c.env.DB, c.req.param("id"));
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    const usuario = c.get("usuario");
    if (!agendasDeCitas(usuario.rol).includes(cita.agenda_id as AgendaId)) throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa cita.");
    const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
    const docs = await estadoDocumentos(c.env.DB, cita.id, { agenda_id: cita.agenda_id, tipo });
    if (!comprobanteDisponible(cita.estado, docs.faltantes)) {
      throw new ErrorApp(409, "DOCUMENTOS_PENDIENTES", `Faltan documentos: ${docs.faltantes.map((doc) => NOMBRE_DOCUMENTO[doc] ?? doc).join(", ")}.`);
    }
    const direccion = await parametro(c.env.DB, "direccion_atencion");
    const extra = await c.env.DB.prepare(
      `SELECT c.creado_at, COALESCE(u.nombre, 'Sin registro') AS registrado_por, a.duracion_bloque_min
       FROM citas c LEFT JOIN usuarios u ON u.id = c.creado_por LEFT JOIN agendas a ON a.id = c.agenda_id WHERE c.id = ?`,
    ).bind(cita.id).first<{ creado_at: string; registrado_por: string; duracion_bloque_min: number | null }>();
    let clases: string[] = [];
    try {
      const valor = JSON.parse(cita.clases) as unknown;
      if (Array.isArray(valor)) clases = valor.filter((item): item is string => typeof item === "string");
    } catch {
      clases = [];
    }
    const documentos = documentosAPresentar({ agenda_id: cita.agenda_id, tipo });
    const pdf = comprobantePdf({
      folio: cita.id.slice(0, 8).toUpperCase(),
      estado: cita.estado,
      esSobrecupo: cita.es_sobrecupo === 1,
      nombre: `${cita.nombres} ${cita.apellidos}`,
      rut: formatearRut(cita.rut),
      tramite: cita.tramite,
      agenda: cita.agenda_id,
      clases,
      examenTeorico: tipo?.examen_teorico === 1,
      examenPractico: tipo?.examen_practico === 1,
      fecha: cita.fecha,
      hora: cita.hora,
      duracionMin: tipo?.duracion_slot_min ?? extra?.duracion_bloque_min ?? 15,
      direccion,
      documentos,
      registradoPor: extra?.registrado_por ?? "Sin registro",
      registradoAt: extra?.creado_at ?? "",
      emitidoAt: new Date(),
    });
    return binario(c, pdf, "application/pdf", `cita-${cita.id.slice(0, 8)}.pdf`, "inline");
  });

  api.post("/bloques/bloquear", async (c) => {
    if (!puedeBloquear(c.get("usuario").rol)) throw new ErrorApp(403, "SIN_PERMISO", "No puede bloquear horarios.");
    const cuerpo = await leerJson(c.req.raw);
    const agenda = texto(cuerpo.agendaId, "La agenda", 3, 20);
    const fecha = texto(cuerpo.fecha, "La fecha", 10, 10);
    const hora = texto(cuerpo.hora, "La hora", 5, 5);
    if (!esAgenda(agenda)) throw new ErrorApp(400, "DATO_INVALIDO", "La agenda no existe.");
    if (!fechaValida(fecha) || !/^\d{2}:\d{2}$/.test(hora)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha o la hora no es válida.");
    exigirFechaAbierta(fecha, c.get("usuario").rol);
    const citas = await citasDelCierre(c.env.DB, agenda, fecha, hora);
    const propuestas = await proponerTrasCierre(c.env.DB, agenda, new Date(), citas, { fecha, hora });
    return c.json({ citas, propuestas });
  });

  api.post("/citas/:id/resultado", async (c) => {
    const usuario = c.get("usuario");
    if (!puedeMarcarResultado(usuario.rol)) throw new ErrorApp(403, "SIN_PERMISO", "No puede registrar el resultado.");
    const cita = await citaCompleta(c.env.DB, c.req.param("id"));
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (cita.agenda_id !== "PRIMERA_VEZ") throw new ErrorApp(409, "ESTADO_INVALIDO", "El resultado corresponde al examen de primera vez.");
    exigirFechaAbierta(cita.fecha, usuario.rol);
    const cuerpo = await leerJson(c.req.raw);
    const resultado = texto(cuerpo.resultado, "El resultado", 8, 10);
    if (resultado !== "APROBADO" && resultado !== "REPROBADO" && resultado !== "NO_ASISTIO") {
      throw new ErrorApp(400, "DATO_INVALIDO", "El resultado debe ser aprobado, reprobado o no asistió.");
    }
    const ahora = new Date().toISOString();
    const estado = resultado === "NO_ASISTIO" ? "NO_ASISTIO" : cita.estado === "AGENDADA" ? "ASISTIO" : cita.estado;
    await c.env.DB.prepare("UPDATE citas SET resultado = ?, estado = ?, actualizado_at = ?, actualizado_por = ? WHERE id = ?")
      .bind(resultado, estado, ahora, usuario.id, cita.id).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "resultado", entidad: "cita", entidadId: cita.id, despues: despuesConFecha(cita.fecha, { resultado }), ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "cita", citaId: cita.id });
    return c.json({ ok: true, resultado });
  });

  api.post("/config/cupos/generar", async (c) => {
    if (c.get("usuario").rol !== "ADMIN") throw new ErrorApp(403, "SIN_PERMISO", "Solo administración genera cupos.");
    const { escritos: lote, pendiente } = await publicarCuposLote(c.env.DB);
    await auditar(c.env.DB, { usuarioId: c.get("usuario").id, accion: "generar_cupos", entidad: "cupo", despues: { creados: lote, pendiente }, ip: ipDe(c.req.raw) });
    return c.json({ creados: lote, pendiente });
  });

  app.route("/api", api);
  app.notFound(async (c) => {
    if (c.req.path.startsWith("/api")) return c.json({ codigo: "NO_ENCONTRADO", mensaje: "No existe ese recurso." }, 404);
    return c.env.ASSETS.fetch(c.req.raw);
  });
  return app;

  async function cambiarEstadoCita(c: Context<{ Bindings: Env; Variables: Variables }>, estado: "CANCELADA" | "ANULADA", libera: boolean) {
    const usuario = c.get("usuario") as Usuario;
    const cita = await citaCompleta(c.env.DB, c.req.param("id") ?? "");
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (!puedeCrearCita(usuario.rol, cita.agenda_id as AgendaId)) throw new ErrorApp(403, "SIN_PERMISO", "No puede modificar esa agenda.");
    exigirFechaAbierta(cita.fecha, usuario.rol);
    const cuerpo = await leerJson(c.req.raw);
    const motivo = texto(cuerpo.motivo, "El motivo", 3, 200);
    if (cita.estado !== "AGENDADA" && cita.estado !== "ATRASADO") throw new ErrorApp(409, "ESTADO_INVALIDO", "Esa cita ya no se puede cambiar.");
    if (libera) {
      const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
      const agenda = await c.env.DB.prepare("SELECT duracion_bloque_min FROM agendas WHERE id = ?").bind(cita.agenda_id).first<{ duracion_bloque_min: number }>();
      await candado(c.env, cita.agenda_id).liberar({
        agendaId: cita.agenda_id, fecha: cita.fecha, hora: cita.hora, cantidad: tipo?.cupos_que_consume ?? 1,
        bloques: bloquesDeTipo(tipo?.duracion_slot_min ?? null, agenda?.duracion_bloque_min ?? 15),
        duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: cita.es_sobrecupo === 1,
      });
    }
    await c.env.DB.prepare("UPDATE citas SET estado = ?, motivo_cancelacion = ?, actualizado_at = ?, actualizado_por = ? WHERE id = ?")
      .bind(estado, motivo, new Date().toISOString(), usuario.id, cita.id).run();
    await c.env.DB.prepare("INSERT INTO cita_historial (id, cita_id, evento, antes, despues, usuario_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), cita.id, estado, JSON.stringify({ estado: cita.estado }), JSON.stringify({ estado, motivo }), usuario.id, new Date().toISOString()).run();
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: estado.toLowerCase(), entidad: "cita", entidadId: cita.id, antes: { estado: cita.estado }, despues: despuesConFecha(cita.fecha, { estado, motivo }), ip: ipDe(c.req.raw) });
    if (cita.email) {
      const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
      const mensaje = await armarCorreo(c.env.DB, "CANCELACION", await variablesCorreo(c.env, cita, tipo!, cita.fecha, cita.hora), cita.id, cita.email);
      if (mensaje) await despachar(c.env, mensaje);
    }
    await avisarOficina(c.env, { tipo: "cita", citaId: cita.id });
    return c.json({ ok: true });
  }

  async function insertarFilaImportada(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    usuario: Usuario,
    columnas: string[],
  ) {
    const [rutRaw, nombres, apellidos, email, tipoId, fecha, hora] = columnas;
    const tipo = await tipoPorId(c.env.DB, (tipoId ?? "").trim());
    if (!tipo || tipo.activo !== 1) throw new ErrorApp(400, "DATO_INVALIDO", "El tipo de trámite no existe.");
    if (!tipo.requiere_agenda || !tipo.agenda_id) {
      throw new ErrorApp(422, "TRAMITE_SIN_AGENDA", "Ese trámite no se agenda.");
    }
    const ciudadano = await guardarCiudadano(c.env.DB, {
      ciudadano: {
        rut: rutRaw ?? "",
        nombres: nombres ?? "",
        apellidos: apellidos ?? "",
        email: email?.trim() ? email.trim() : undefined,
        sinCorreo: !email?.trim(),
      },
    });
    const ahora = new Date().toISOString();
    if (!fecha || !fechaValida(fecha) || !hora || !/^\d{2}:\d{2}$/.test(hora)) {
      throw new ErrorApp(400, "DATO_INVALIDO", "La fecha o la hora no es válida.");
    }
    await validarVentana(c.env.DB, tipo.agenda_id, fecha, hora);
    const agenda = await c.env.DB.prepare("SELECT duracion_bloque_min FROM agendas WHERE id = ?").bind(tipo.agenda_id).first<{ duracion_bloque_min: number }>();
    const bloques = bloquesDeTipo(tipo.duracion_slot_min, agenda?.duracion_bloque_min ?? 15);
    const tomado = await candado(c.env, tipo.agenda_id).tomar({
      agendaId: tipo.agenda_id, fecha, hora, cantidad: tipo.cupos_que_consume, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: false,
    });
    if (!tomado.ok) throw new ErrorApp(409, "SIN_CUPO", `No quedan cupos en el bloque ${hora}.`);
    const id = crypto.randomUUID();
    try {
      await c.env.DB.prepare(
        `INSERT INTO citas (
          id, agenda_id, ciudadano_id, tipo_tramite_id, clases, fecha, hora, estado, es_sobrecupo, canal,
          declara_domicilio_recoleta, licencia_obtenida_el, nacionalidad, observaciones, docs_requeridos, docs_cargados,
          creado_por, creado_at, actualizado_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'AGENDADA', 0, ?, 0, NULL, NULL, 'Importación', ?, 0, ?, ?, ?)`,
      ).bind(
        id, tipo.agenda_id, ciudadano.id, tipo.id, JSON.stringify(["B"]), fecha, hora,
        "PRESENCIAL",
        documentosRequeridos({ agenda_id: tipo.agenda_id, tipo }).length, usuario.id, ahora, ahora,
      ).run();
    } catch (error) {
      await candado(c.env, tipo.agenda_id).liberar({
        agendaId: tipo.agenda_id, fecha, hora, cantidad: tipo.cupos_que_consume, bloques, duracionBloque: agenda?.duracion_bloque_min ?? 15, sobrecupo: false,
      });
      const mensaje = error instanceof Error ? error.message : "";
      if (mensaje.includes("UNIQUE")) throw new ErrorApp(409, "CITA_ACTIVA", "Ya tiene una cita activa en esa agenda.");
      throw error;
    }
    await c.env.DB.prepare("INSERT INTO cita_historial (id, cita_id, evento, despues, usuario_id, at) VALUES (?, ?, 'CREADA', ?, ?, ?)")
      .bind(crypto.randomUUID(), id, JSON.stringify({ fecha, hora, origen: "importacion" }), usuario.id, ahora).run();
  }

  async function subirFoto(c: Context<{ Bindings: Env; Variables: Variables }>) {
    const usuario = c.get("usuario");
    const cita = await citaCompleta(c.env.DB, c.req.param("id") ?? "");
    if (!cita) throw new ErrorApp(404, "NO_ENCONTRADO", "No existe esa cita.");
    if (!puedeFotografiar(usuario.rol, cita.agenda_id as AgendaId)) {
      throw new ErrorApp(403, "SIN_PERMISO", "No puede cargar documentos de esa cita.");
    }
    exigirFechaAbierta(cita.fecha, usuario.rol);
    if (usuario.rol === "RECEPCION" && cita.fecha !== partesEnZona(new Date(), "America/Santiago").fecha) {
      throw new ErrorApp(403, "SIN_PERMISO", "Recepción solo carga documentos de las citas de hoy.");
    }
    const tipoDoc = c.req.query("tipo") ?? "";
    if (!(TIPOS_DOCUMENTO as readonly string[]).includes(tipoDoc)) {
      throw new ErrorApp(400, "DATO_INVALIDO", "El tipo de documento no es válido.");
    }
    const pagina = 1;
    const bytes = quitarExif(new Uint8Array(await c.req.arrayBuffer()));
    if (bytes.byteLength > 500 * 1024) throw new ErrorApp(413, "FOTO_GRANDE", "La foto debe pesar 500 KB o menos.");
    const mime = detectarImagen(bytes) ?? (bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : null);
    if (!mime) throw new ErrorApp(400, "FOTO_INVALIDA", "La fotografía debe ser JPEG, PNG o WebP.");
    const tipo = await tipoPorId(c.env.DB, cita.tipo_tramite_id);
    const requeridos = documentosRequeridos({ agenda_id: cita.agenda_id, tipo });
    if (!requeridos.includes(tipoDoc as TipoDocumento)) {
      throw new ErrorApp(422, "DOCUMENTO_NO_APLICA", "Ese documento no corresponde a este trámite.");
    }
    const ahora = new Date();
    const local = partesEnZona(ahora, "America/Santiago");
    const carpetas = [cita.fecha, `${formatearRut(cita.rut)} ${cita.apellidos} ${cita.nombres}`.trim()];
    const nombreArchivo = `${tipoDoc.toLowerCase()}-${local.hora.replace(":", "")}${String(ahora.getSeconds()).padStart(2, "0")}.jpg`;
    const ruta = `${carpetas.join("/")}/${nombreArchivo}`;
    const id = crypto.randomUUID();
    const hash = await sha256Hex(btoa(String.fromCharCode(...bytes.slice(0, 64))));
    let driveId: string | null = null;
    const conDrive = driveListo(c.env);
    if (conDrive) {
      try {
        driveId = await subirADrive(c.env, { bytes, mime, nombre: nombreArchivo, ruta: carpetas });
      } catch (error) {
        console.log(JSON.stringify({ nivel: "aviso", evento: "drive_pendiente", documento: id, mensaje: error instanceof Error ? error.message : "drive" }));
      }
    }
    const enR2 = driveId ? false : await guardarEnR2(c.env, ruta, bytes, mime);
    const contenido = driveId || enR2 ? null : bytes;
    const sentencias = [
      c.env.DB.prepare(
        `INSERT INTO documentos (id, cita_id, tipo, drive_file_id, drive_folder_id, ruta, mime, bytes, sha256, vigente, subido_por, dispositivo, subido_at, contenido, pagina)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      ).bind(id, cita.id, tipoDoc, driveId ?? id, carpetas.join("/"), ruta, mime, bytes.byteLength, hash, usuario.id, c.req.header("user-agent")?.slice(0, 120) ?? null, ahora.toISOString(), contenido, pagina),
    ];
    sentencias.push(c.env.DB.prepare(
      "UPDATE documentos SET vigente = 0, contenido = NULL WHERE cita_id = ? AND tipo = ? AND vigente = 1 AND id <> ?",
    ).bind(cita.id, tipoDoc, id));
    sentencias.push(c.env.DB.prepare(
      `UPDATE citas SET docs_cargados = (SELECT COUNT(DISTINCT tipo) FROM documentos WHERE cita_id = ? AND vigente = 1 AND tipo IN (${requeridos.map(() => "?").join(",")})) WHERE id = ?`,
    ).bind(cita.id, ...requeridos, cita.id));
    if (conDrive && !driveId) {
      sentencias.push(c.env.DB.prepare("INSERT INTO cola_drive (id, documento_id, intentos, ultimo_error, creado_at) VALUES (?, ?, 0, NULL, ?)").bind(crypto.randomUUID(), id, ahora.toISOString()));
    }
    await c.env.DB.batch(sentencias);
    const docs = await estadoDocumentos(c.env.DB, cita.id, { agenda_id: cita.agenda_id, tipo });
    await auditar(c.env.DB, { usuarioId: usuario.id, accion: "doc_subido", entidad: "documento", entidadId: id, despues: despuesConFecha(cita.fecha, { tipo: tipoDoc, ruta, drive: Boolean(driveId), citaId: cita.id }), ip: ipDe(c.req.raw) });
    await avisarOficina(c.env, { tipo: "foto", citaId: cita.id, agendaId: cita.agenda_id });
    return c.json({
      documento: { id, tipo: tipoDoc, bytes: bytes.byteLength, ruta, pagina, almacen: driveId ? "drive" : "local" },
      faltantes: docs.faltantes,
      comprobante: comprobanteDisponible(cita.estado, docs.faltantes),
    }, 201);
  }
}


async function avisarOficina(env: Env, evento: Record<string, unknown>): Promise<void> {
  try {
    await sala(env).emitir({ ...evento, at: new Date().toISOString() });
  } catch {
    /* la sala puede no tener pantallas abiertas */
  }
}

function bucketFotos(env: Env): R2Bucket | null {
  try {
    return env.FOTOS ?? null;
  } catch {
    return null;
  }
}

async function guardarEnR2(env: Env, ruta: string, bytes: Uint8Array, mime: string): Promise<boolean> {
  const bucket = bucketFotos(env);
  if (!bucket) return false;
  await bucket.put(ruta, bytes, { httpMetadata: { contentType: mime } });
  return true;
}

async function leerFotoGuardada(env: Env, doc: { id: string; ruta: string; drive_file_id: string; contenido: unknown }): Promise<ArrayBuffer | null> {
  const local = bytesDeBlob(doc.contenido);
  if (local) return local;
  const bucket = bucketFotos(env);
  if (bucket) {
    const objeto = await bucket.get(doc.ruta);
    if (objeto) return objeto.arrayBuffer();
  }
  if (doc.drive_file_id && doc.drive_file_id !== doc.id) return leerDeDrive(env, doc.drive_file_id);
  return null;
}

/** Reintenta subir a Drive las fotos que quedaron guardadas localmente. Sin pendientes no escribe nada. */
export async function sincronizarDrive(env: Env, limite = 6): Promise<number> {
  if (!driveListo(env)) return 0;
  const pendientes = await env.DB.prepare(
    `SELECT q.id AS cola, q.intentos, d.id, d.ruta, d.mime, d.drive_folder_id, d.drive_file_id, d.contenido
     FROM cola_drive q JOIN documentos d ON d.id = q.documento_id
     WHERE q.intentos < 20 ORDER BY q.creado_at LIMIT ?`,
  ).bind(limite).all<{ cola: string; intentos: number; id: string; ruta: string; mime: string; drive_folder_id: string; drive_file_id: string; contenido: ArrayBuffer | null }>();
  let subidos = 0;
  for (const fila of pendientes.results) {
    try {
      const bytes = await leerFotoGuardada(env, { ...fila, drive_file_id: fila.id });
      if (!bytes) {
        await env.DB.prepare("DELETE FROM cola_drive WHERE id = ?").bind(fila.cola).run();
        continue;
      }
      const driveId = await subirADrive(env, { bytes: new Uint8Array(bytes), mime: fila.mime, nombre: fila.ruta.split("/").pop() ?? `${fila.id}.jpg`, ruta: fila.drive_folder_id.split("/") });
      await env.DB.batch([
        env.DB.prepare("UPDATE documentos SET drive_file_id = ?, contenido = NULL WHERE id = ?").bind(driveId, fila.id),
        env.DB.prepare("DELETE FROM cola_drive WHERE id = ?").bind(fila.cola),
      ]);
      subidos += 1;
    } catch (error) {
      await env.DB.prepare("UPDATE cola_drive SET intentos = intentos + 1, ultimo_error = ? WHERE id = ?")
        .bind(error instanceof Error ? error.message.slice(0, 200) : "drive", fila.cola).run();
      break;
    }
  }
  return subidos;
}

function demasiados(revision: { permitido: false; codigo: "BLOQUEADO" | "ESPERA"; esperaSeg: number }): ErrorApp {
  const mensaje = revision.codigo === "BLOQUEADO"
    ? `Demasiados intentos. Espere ${Math.ceil(revision.esperaSeg / 60)} min.`
    : `Espere ${revision.esperaSeg} s antes de reintentar.`;
  return new ErrorApp(429, revision.codigo, mensaje, { "retry-after": String(revision.esperaSeg) });
}
/** Ver es pedir la imagen desde la ficha (etiqueta img). Abrirla o guardarla directo no se permite fuera de administración. */
function esVistaIncrustada(request: Request): boolean {
  const destino = request.headers.get("sec-fetch-dest");
  const sitio = request.headers.get("sec-fetch-site");
  return destino === "image" && (sitio === "same-origin" || sitio === null);
}
function binario(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  datos: Uint8Array,
  tipo: string,
  nombre: string,
  disposicion: "attachment" | "inline" = "attachment",
) {
  const copia = datos.buffer.slice(datos.byteOffset, datos.byteOffset + datos.byteLength) as ArrayBuffer;
  return c.body(copia, 200, {
    "content-type": tipo,
    "content-disposition": `${disposicion}; filename=${nombre}`,
  });
}
function consulta(c: Context<{ Bindings: Env; Variables: Variables }>) {
  return { desde: c.req.query("desde"), hasta: c.req.query("hasta"), agenda: c.req.query("agenda"), tipo: c.req.query("tipo") };
}
function hojaIndicadores(datos: Estadisticas): string[][] {
  return [
    ["Indicador", "Valor"],
    ["Desde", datos.desde],
    ["Hasta", datos.hasta],
    ["Citas de hoy", String(datos.kpis.hoy)],
    ["Citas de la semana", String(datos.kpis.semana)],
    ["Citas del mes", String(datos.kpis.mes)],
    ["Citas del período", String(datos.kpis.periodo)],
    ["Asistieron", String(datos.kpis.asistieron)],
    ["Inasistencias", String(datos.kpis.noAsistieron)],
    ["Atrasos", String(datos.kpis.atrasados)],
    ["Canceladas", String(datos.kpis.canceladas)],
    ["Anuladas", String(datos.kpis.anuladas)],
    ["Aún agendadas", String(datos.kpis.agendadas)],
  ];
}
function partirCsv(linea: string): string[] {
  const columnas: string[] = [];
  let actual = "";
  let comillas = false;
  for (let i = 0; i < linea.length; i += 1) {
    const caracter = linea[i];
    if (caracter === '"') {
      if (comillas && linea[i + 1] === '"') { actual += '"'; i += 1; }
      else comillas = !comillas;
    } else if (caracter === ";" && !comillas) {
      columnas.push(actual.trim());
      actual = "";
    } else actual += caracter;
  }
  columnas.push(actual.trim());
  return columnas;
}
function publico(usuario: Usuario) {
  return {
    id: usuario.id, email: usuario.email, nombre: usuario.nombre, rol: usuario.rol, activo: usuario.activo === 1,
    puedeVerOtraAgenda: usuario.puede_ver_otra_agenda === 1, puedeUsarSobrecupo: usuario.puede_usar_sobrecupo === 1,
  };
}
function filtroVisible(usuario: Usuario, query: { desde?: string; hasta?: string; agenda?: string; tipo?: string }, hoy: string): FiltroEstadistica {
  const filtro = filtroDe(query, hoy);
  if (filtro.agenda && !agendasDeCitas(usuario.rol).includes(filtro.agenda as AgendaId)) {
    throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
  }
  if (usuario.rol === "INSTRUCTOR") filtro.agenda = "PRIMERA_VEZ";
  return filtro;
}

function exigirAgendaVisible(usuario: Usuario, agenda: string): AgendaId {
  if (!esAgenda(agenda) || !puedeVerAgenda(usuario.rol, agenda)) {
    throw new ErrorApp(403, "SIN_PERMISO", "Su rol no puede ver esa agenda.");
  }
  return agenda;
}
function formatearFecha(iso: string): string {
  const [anio, mes, dia] = iso.split("-");
  return `${dia}-${mes}-${anio}`;
}
function mesSiguiente(mes: string): string {
  const [anio, numero] = mes.split("-").map(Number);
  const fecha = new Date(Date.UTC(anio, numero, 1));
  return fecha.toISOString().slice(0, 10);
}
async function tarjetaAgenda(db: D1Database, agenda: AgendaId, ahora: Date) {
  const hoy = partesEnZona(ahora, "America/Santiago").fecha;
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  const finMes = mesSiguiente(hoy.slice(0, 7));
  const [libres, proximos, sobrecupo] = await Promise.all([
    db.prepare(
      "SELECT COALESCE(SUM(capacidad - usados), 0) AS n FROM cupos_dia WHERE agenda_id = ? AND fecha >= ? AND fecha < ?",
    ).bind(agenda, inicioMes, finMes).first<{ n: number }>(),
    cuposDesdeAhora(db, agenda, ahora, { limite: 1 }),
    db.prepare(
      "SELECT sobrecupo_tope AS tope, sobrecupo_usados AS usados FROM cupos_dia WHERE agenda_id = ? AND fecha = ? AND sobrecupo_tope > 0",
    ).bind(agenda, hoy).first<{ tope: number; usados: number }>(),
  ]);
  const prox = proximos[0] ?? null;
  return {
    agenda,
    proximaFecha: prox ? { fecha: formatearFecha(prox.fecha), hora: prox.hora } : null,
    cuposLibresMes: libres?.n ?? 0,
    sobrecupo: sobrecupo ? { activo: true, usados: sobrecupo.usados, tope: sobrecupo.tope } : { activo: false },
  };
}
async function metricasDia(db: D1Database, hoy: string, agendas: AgendaId[] = ["GENERAL", "PRIMERA_VEZ"]) {
  const filas = await db.prepare(
    `SELECT estado, COUNT(*) AS n FROM citas WHERE fecha = ? AND agenda_id IN (${agendas.map(() => "?").join(",")}) GROUP BY estado`,
  ).bind(hoy, ...agendas).all<{ estado: string; n: number }>();
  const mapa = Object.fromEntries(filas.results.map((fila) => [fila.estado, fila.n]));
  const total = filas.results.reduce((suma, fila) => suma + fila.n, 0);
  return {
    citas: total,
    confirmadas: (mapa.ASISTIO ?? 0) + (mapa.ATRASADO ?? 0),
    pendientes: mapa.AGENDADA ?? 0,
    noAsistieron: mapa.NO_ASISTIO ?? 0,
  };
}
async function contarInasistencias(db: D1Database, ciudadanoId: string): Promise<number> {
  const desde = new Date(Date.now() - 183 * 86_400_000).toISOString().slice(0, 10);
  const fila = await db.prepare("SELECT COUNT(*) AS n FROM citas WHERE ciudadano_id = ? AND estado = 'NO_ASISTIO' AND fecha >= ?")
    .bind(ciudadanoId, desde).first<{ n: number }>();
  return fila?.n ?? 0;
}
async function citaCompleta(db: D1Database, id: string) {
  return db.prepare(
    `SELECT c.*, ci.rut, ci.nombres, ci.apellidos, ci.email, ci.telefono, t.nombre AS tramite
     FROM citas c
     JOIN ciudadanos ci ON ci.id = c.ciudadano_id
     JOIN tipos_tramite t ON t.id = c.tipo_tramite_id
     WHERE c.id = ?`,
  ).bind(id).first<{
    id: string; agenda_id: string; ciudadano_id: string; tipo_tramite_id: string; clases: string; fecha: string; hora: string; estado: string;
    es_sobrecupo: number; email: string | null; telefono: string | null; tramite: string; rut: string; nombres: string; apellidos: string; docs_requeridos: number; asistencia_at: string | null;
  }>();
}
async function guardarCiudadano(db: D1Database, cuerpo: Record<string, unknown>) {
  const datos = esObjeto(cuerpo.ciudadano) ? cuerpo.ciudadano : cuerpo;
  const rut = normalizarRut(typeof datos.rut === "string" ? datos.rut : "");
  if (!rut) throw new ErrorApp(400, "RUT_INVALIDO", "El RUT no es válido. Revise el dígito verificador.");
  const sinCorreo = datos.sinCorreo === true;
  const email = sinCorreo ? null : texto(datos.email, "El correo", 5, 120).toLowerCase();
  if (email && !correoValido(email)) throw new ErrorApp(400, "DATO_INVALIDO", "El correo no tiene un formato válido.");
  const telefono = typeof datos.telefono === "string" && datos.telefono.trim() ? datos.telefono.trim() : null;
  if (telefono && !/^\+56\s?9\s?\d{4}\s?\d{4}$/.test(telefono)) throw new ErrorApp(400, "DATO_INVALIDO", "El teléfono debe tener el formato +56 9 XXXX XXXX.");
  const nombres = texto(datos.nombres, "Los nombres", 2, 80);
  const apellidosBrutos = typeof datos.apellidos === "string"
    ? datos.apellidos
    : `${typeof datos.apellidoPaterno === "string" ? datos.apellidoPaterno : ""} ${typeof datos.apellidoMaterno === "string" ? datos.apellidoMaterno : ""}`;
  const apellidos = texto(apellidosBrutos, "Los apellidos", 2, 80);
  const nacimiento = typeof datos.fechaNacimiento === "string" && datos.fechaNacimiento ? datos.fechaNacimiento : null;
  if (nacimiento && !fechaValida(nacimiento)) throw new ErrorApp(400, "DATO_INVALIDO", "La fecha de nacimiento no es válida.");
  const ahora = new Date().toISOString();
  const previo = await db.prepare("SELECT id FROM ciudadanos WHERE rut = ?").bind(rut).first<{ id: string }>();
  if (previo) {
    await db.prepare("UPDATE ciudadanos SET nombres = ?, apellidos = ?, email = ?, sin_correo = ?, telefono = ?, fecha_nacimiento = ?, actualizado_at = ? WHERE id = ?")
      .bind(nombres, apellidos, email, sinCorreo ? 1 : 0, telefono, nacimiento, ahora, previo.id).run();
    return { id: previo.id, email, nombres, apellidos, rut };
  }
  const id = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO ciudadanos (id, rut, nombres, apellidos, email, sin_correo, telefono, fecha_nacimiento, creado_at, actualizado_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, rut, nombres, apellidos, email, sinCorreo ? 1 : 0, telefono, nacimiento, ahora, ahora).run();
  return { id, email, nombres, apellidos, rut };
}
async function variablesCorreo(env: Env, persona: { nombres: string; apellidos: string }, tipo: TipoTramite, fecha: string, hora: string) {
  const direccion = (await env.DB.prepare("SELECT valor FROM parametros WHERE clave = 'direccion_atencion'").first<{ valor: string }>())?.valor ?? "";
  const telefono = (await env.DB.prepare("SELECT valor FROM parametros WHERE clave = 'telefono_consultas'").first<{ valor: string }>())?.valor ?? "";
  return {
    nombre: `${persona.nombres} ${persona.apellidos}`,
    fecha: formatearFecha(fecha),
    hora,
    tramite: tipo.nombre,
    agenda: tipo.agenda_id === "PRIMERA_VEZ" ? "Agenda Primera Vez" : "Agenda General",
    documentos: textoDocumentos({ agenda_id: tipo.agenda_id, tipo }),
    direccion,
    telefono,
    logo_url: "/logo-recoleta.jpg",
  };
}
async function validarVentana(db: D1Database, agendaId: string, fecha: string, hora?: string) {
  const agenda = await db.prepare("SELECT ventana_dias, permite_mismo_dia FROM agendas WHERE id = ?").bind(agendaId).first<{ ventana_dias: number; permite_mismo_dia: number }>();
  const local = partesEnZona(new Date(), "America/Santiago");
  const hoy = local.fecha;
  if (fecha < hoy) throw new ErrorApp(409, "FECHA_PASADA", "No se puede agendar en el pasado.");
  if (hora && fecha === hoy && !bloquePosterior(fecha, hora, new Date())) {
    throw new ErrorApp(409, "HORA_PASADA", "Ese horario de hoy ya pasó.");
  }
  if (fecha === hoy && !agenda?.permite_mismo_dia) throw new ErrorApp(409, "MISMO_DIA", "Con la configuración actual la cita es desde el día siguiente.");
  if (fecha > sumarDias(hoy, agenda?.ventana_dias ?? 60)) throw new ErrorApp(409, "FUERA_DE_VENTANA", "Esa fecha está fuera de la ventana de agendamiento.");
  const feriado = await db.prepare("SELECT 1 AS n FROM feriados WHERE fecha = ?").bind(fecha).first();
  if (feriado) throw new ErrorApp(409, "FERIADO", "Ese día es feriado y no hay atención.");
}

export async function tareasProgramadas(env: Env, ahora = new Date()): Promise<void> {
  await regenerarCupos(env.DB, ahora);
  const zona = "America/Santiago";
  const partes = partesEnZona(ahora, zona);
  const parametros = await env.DB.prepare(
    "SELECT clave, valor FROM parametros WHERE clave IN ('gracia_cierre_minutos', 'hora_recordatorio', 'direccion_atencion')",
  ).all<{ clave: string; valor: string }>();
  const mapa = Object.fromEntries(parametros.results.map((fila) => [fila.clave, fila.valor]));
  const gracia = Number(mapa.gracia_cierre_minutos ?? "30");
  const horaRecordatorio = mapa.hora_recordatorio ?? "10:00";
  await cerrarJornadasAutomaticas(env.DB, ahora, Number.isFinite(gracia) ? gracia : 30);
  await cerrarMesonPendiente(env.DB, partesEnZona(ahora, "America/Santiago").fecha, false, ahora, null);
  await purgarVencidos(env.DB, ahora);
  await sincronizarDrive(env);
  if (partes.hora !== horaRecordatorio) return;
  const citas = await env.DB.prepare(
    `SELECT c.id, c.fecha, c.hora, c.agenda_id, c.tipo_tramite_id, t.nombre AS tramite, t.requiere_carnet, t.requiere_licencia,
            ci.nombres, ci.apellidos, ci.email
     FROM citas c
     JOIN ciudadanos ci ON ci.id = c.ciudadano_id
     JOIN agendas a ON a.id = c.agenda_id
     JOIN tipos_tramite t ON t.id = c.tipo_tramite_id
     WHERE c.estado = 'AGENDADA' AND c.recordatorio_enviado_at IS NULL AND ci.email IS NOT NULL
       AND c.fecha = date(?, '+' || a.recordatorio_dias_antes || ' day')
     LIMIT 8`,
  ).bind(partes.fecha).all<{
    id: string; fecha: string; hora: string; agenda_id: string; tipo_tramite_id: string; tramite: string;
    requiere_carnet: number; requiere_licencia: number; nombres: string; apellidos: string; email: string;
  }>();
  const enviados: string[] = [];
  for (const cita of citas.results) {
    const mensaje = await armarCorreo(env.DB, "RECORDATORIO", {
      nombre: `${cita.nombres} ${cita.apellidos}`, fecha: formatearFecha(cita.fecha), hora: cita.hora, tramite: cita.tramite,
      agenda: cita.agenda_id === "PRIMERA_VEZ" ? "Agenda Primera Vez" : "Agenda General",
      documentos: textoDocumentos(cita), direccion: mapa.direccion_atencion ?? "", telefono: "", logo_url: "/logo-recoleta.jpg",
    }, cita.id, cita.email);
    if (mensaje && await despachar(env, mensaje)) enviados.push(cita.id);
  }
  if (enviados.length > 0) {
    await env.DB.batch(enviados.map((id) =>
      env.DB.prepare("UPDATE citas SET recordatorio_enviado_at = ? WHERE id = ? AND recordatorio_enviado_at IS NULL").bind(ahora.toISOString(), id),
    ));
  }
}

/** Limpia sesiones vencidas, la tabla antigua de intentos y claves de reintento viejas. Sin filas que borrar no escribe nada. */
export async function purgarVencidos(db: D1Database, ahora = new Date()): Promise<void> {
  const dosDias = new Date(ahora.getTime() - 2 * 86_400_000).toISOString();
  await db.batch([
    db.prepare("DELETE FROM sesiones WHERE expires_at < ?").bind(ahora.toISOString()),
    db.prepare("DELETE FROM intentos_login WHERE created_at < ?").bind(dosDias),
    db.prepare("DELETE FROM idempotencia WHERE creado_at < ?").bind(dosDias),
  ]);
}
