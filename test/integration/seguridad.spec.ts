import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { partesEnZona, sumarDias } from "../../src/domain/tiempo";
import { tareasProgramadas } from "../../src/app";
import { CLAVE, crearCuenta, entrar, llamar, subirDocumento, type SesionPrueba } from "../soporte";

const ORIGEN = "https://licencias.test";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9]);
const hoy = () => partesEnZona(new Date(), "America/Santiago").fecha;

async function ingresar(email: string, contrasena: string, ip: string) {
  const respuesta = await exports.default.fetch(`${ORIGEN}/api/auth/login`, {
    method: "POST",
    headers: { origin: ORIGEN, "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ email, contrasena }),
  });
  const json = (await respuesta.json().catch(() => null)) as { codigo?: string } | null;
  return { status: respuesta.status, codigo: json?.codigo, headers: respuesta.headers };
}

async function pedir(ruta: string, sesion: SesionPrueba, cabeceras: Record<string, string> = {}) {
  const respuesta = await exports.default.fetch(`${ORIGEN}/api${ruta}`, { headers: { origin: ORIGEN, cookie: sesion.cookie, ...cabeceras } });
  await respuesta.arrayBuffer();
  return respuesta;
}

async function filasEscritas(): Promise<number> {
  const fila = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM intentos_login) + (SELECT COUNT(*) FROM auditoria) + (SELECT COUNT(*) FROM sesiones) AS n",
  ).first<{ n: number }>();
  return fila?.n ?? 0;
}

let correlativo = 0;
async function citaDirecta(input: { agenda?: string; tipo?: string; fecha: string; hora?: string; estado?: string; nombres?: string; apellidos?: string }): Promise<string> {
  correlativo += 1;
  const ciudadano = crypto.randomUUID();
  const cita = crypto.randomUUID();
  const ahora = new Date().toISOString();
  await env.DB.prepare("INSERT INTO ciudadanos (id, rut, nombres, apellidos, sin_correo, creado_at, actualizado_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
    .bind(ciudadano, `30${String(Date.now()).slice(-5)}${correlativo}`, input.nombres ?? "Nora", input.apellidos ?? "Prueba", ahora, ahora).run();
  await env.DB.prepare(
    `INSERT INTO citas (id, agenda_id, ciudadano_id, tipo_tramite_id, clases, fecha, hora, estado, es_sobrecupo, canal, declara_domicilio_recoleta, docs_requeridos, docs_cargados, creado_por, creado_at, asistencia_at)
     VALUES (?, ?, ?, ?, '["B"]', ?, ?, ?, 0, 'PRESENCIAL', 1, 1, 0, 'demo', ?, ?)`,
  ).bind(cita, input.agenda ?? "GENERAL", ciudadano, input.tipo ?? "CONTROL_RENOVACION", input.fecha, input.hora ?? "09:00", input.estado ?? "AGENDADA", ahora,
    input.estado === "ASISTIO" ? ahora : null).run();
  return cita;
}

async function documentoDirecto(citaId: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO documentos (id, cita_id, tipo, drive_file_id, drive_folder_id, ruta, mime, bytes, sha256, vigente, subido_por, subido_at, contenido, pagina)
     VALUES (?, ?, 'CARNET_FRENTE', ?, 'x', ?, 'image/jpeg', ?, 'x', 1, 'demo', ?, ?, 1)`,
  ).bind(id, citaId, id, `x/${id}.jpg`, JPEG.byteLength, new Date().toISOString(), JPEG).run();
  return id;
}

describe("sesión y contraseña", () => {
  it("la sesión dura 10 horas", async () => {
    const cuenta = await crearCuenta("OPERADOR_AGENDA");
    const respuesta = await ingresar(cuenta.email, CLAVE, "192.0.2.10");
    expect(respuesta.status).toBe(200);
    const cookies = respuesta.headers.getSetCookie();
    expect(cookies.find((linea) => linea.startsWith("lic_sesion="))).toContain("Max-Age=36000");
    const fila = await env.DB.prepare("SELECT expires_at FROM sesiones WHERE usuario_id = ?").bind(cuenta.id).first<{ expires_at: string }>();
    const diferencia = new Date(fila!.expires_at).getTime() - Date.now();
    expect(Math.abs(diferencia - 10 * 3_600_000)).toBeLessThan(60_000);
  });

  it("solo administración asigna claves y al hacerlo cierra las sesiones de esa cuenta", async () => {
    const admin = await entrar("ADMIN");
    for (const rol of ["OPERADOR_AGENDA", "INSTRUCTOR", "RECEPCION"] as const) {
      const sesion = await entrar(rol);
      const yo = (await llamar("/me", { sesion })).json as { usuario: { id: string } };
      const propia = await llamar(`/usuarios/${yo.usuario.id}`, { method: "PATCH", sesion, body: { contrasena: "Otra-Clave-2026x" } });
      expect(propia.status).toBe(403);
    }
    const operador = await entrar("OPERADOR_AGENDA");
    const id = ((await llamar("/me", { sesion: operador })).json as { usuario: { id: string } }).usuario.id;
    expect((await llamar("/me", { sesion: operador })).status).toBe(200);
    const cambio = await llamar(`/usuarios/${id}`, { method: "PATCH", sesion: admin, body: { contrasena: "Nueva-Clave-2026x" } });
    expect(cambio.status).toBe(200);
    expect((await llamar("/me", { sesion: operador })).status).toBe(401);
    expect((await llamar("/me", { sesion: admin })).status).toBe(200);
  });
});

describe("ingreso sin escrituras por intento", () => {
  it("los intentos fallidos no escriben filas en D1", async () => {
    const antes = await filasEscritas();
    for (let i = 0; i < 30; i += 1) {
      const respuesta = await ingresar(`nadie${i}@ejemplo.cl`, "Clave-Mala-2026", `198.51.100.${i + 1}`);
      expect(respuesta.status).toBe(401);
    }
    expect(await filasEscritas()).toBe(antes);
  });

  it("pide una espera corta tras un fallo", async () => {
    const cuenta = await crearCuenta("RECEPCION");
    expect((await ingresar(cuenta.email, "Clave-Mala-2026", "203.0.113.20")).status).toBe(401);
    const espera = await ingresar(cuenta.email, CLAVE, "203.0.113.20");
    expect(espera.status).toBe(429);
    expect(espera.codigo).toBe("ESPERA");
    expect(Number(espera.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("bloquea solo la combinación IP y cuenta al quinto fallo", async () => {
    const cuenta = await crearCuenta("RECEPCION");
    for (const pausa of [0, 1_100, 2_100, 4_100, 8_100]) {
      await new Promise((listo) => setTimeout(listo, pausa));
      expect((await ingresar(cuenta.email, "Clave-Mala-2026", "203.0.113.30")).status).toBe(401);
    }
    const mismo = await ingresar(cuenta.email, CLAVE, "203.0.113.30");
    expect(mismo.status).toBe(429);
    expect(mismo.codigo).toBe("BLOQUEADO");
    expect((await ingresar(cuenta.email, CLAVE, "198.51.100.200")).status).toBe(200);
  }, 40_000);
});

describe("documentos solo para ver y exportación solo de administración", () => {
  it("los demás roles ven la imagen en la ficha pero no la abren ni la descargan", async () => {
    const admin = await entrar("ADMIN");
    const otraFecha = sumarDias(hoy(), 7);
    const cita = await citaDirecta({ fecha: otraFecha });
    const doc = await documentoDirecto(cita);
    for (const rol of ["OPERADOR_AGENDA", "RECEPCION"] as const) {
      const sesion = await entrar(rol);
      const vista = await pedir(`/documentos/${doc}/contenido`, sesion, { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" });
      expect(vista.status).toBe(200);
      expect(vista.headers.get("content-disposition")).toBe("inline");
      expect(vista.headers.get("cache-control")).toContain("no-store");
      expect((await pedir(`/documentos/${doc}/contenido`, sesion, { "sec-fetch-dest": "document", "sec-fetch-site": "none" })).status).toBe(403);
      expect((await pedir(`/documentos/${doc}/contenido`, sesion)).status).toBe(403);
      expect((await pedir(`/documentos/${doc}/contenido?descargar=1`, sesion, { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" })).status).toBe(403);
    }
    const descarga = await pedir(`/documentos/${doc}/contenido?descargar=1`, admin);
    expect(descarga.status).toBe(200);
    expect(descarga.headers.get("content-disposition")).toMatch(/^attachment; filename="documento-/);
    expect(descarga.headers.get("cache-control")).toContain("no-store");
  });

  it("CSV, Excel y PDF de reportes quedan solo para administración", async () => {
    const admin = await entrar("ADMIN");
    const rutas = [
      "/export/citas.csv?desde=2000-01-01&hasta=2099-01-01",
      `/export/estadisticas.csv?desde=${hoy()}&hasta=${hoy()}`,
      `/export/estadisticas.xlsx?desde=${hoy()}&hasta=${hoy()}`,
      `/export/citas.xlsx?desde=${hoy()}&hasta=${hoy()}`,
      `/export/reporte-diario.pdf?fecha=${hoy()}`,
      "/export/meson.csv",
    ];
    for (const rol of ["OPERADOR_AGENDA", "INSTRUCTOR", "RECEPCION"] as const) {
      const sesion = await entrar(rol);
      for (const ruta of rutas) expect([ruta, (await llamar(ruta, { sesion })).status]).toEqual([ruta, 403]);
    }
    for (const ruta of rutas) expect([ruta, (await llamar(ruta, { sesion: admin })).status]).toEqual([ruta, 200]);
  });

  it("el canal en vivo no lleva identificadores de documentos ni contenido", async () => {
    const operador = await entrar("OPERADOR_AGENDA");
    const respuesta = await exports.default.fetch(`${ORIGEN}/api/vivo`, { headers: { origin: ORIGEN, cookie: operador.cookie, upgrade: "websocket" } });
    expect(respuesta.status).toBe(101);
    const socket = respuesta.webSocket!;
    const mensajes: string[] = [];
    socket.accept();
    socket.addEventListener("message", (evento) => { mensajes.push(String(evento.data)); });
    const cita = await citaDirecta({ fecha: hoy(), hora: "13:45" });
    expect((await subirDocumento(cita, "CARNET_FRENTE", operador)).status).toBe(201);
    for (let i = 0; i < 20 && mensajes.length === 0; i += 1) await new Promise((listo) => setTimeout(listo, 50));
    socket.close();
    expect(mensajes.length).toBeGreaterThan(0);
    for (const texto of mensajes) {
      const evento = JSON.parse(texto) as Record<string, unknown>;
      expect(Object.keys(evento).sort()).toEqual(expect.arrayContaining(["at", "tipo"]));
      expect(evento).not.toHaveProperty("documentoId");
      expect(texto.length).toBeLessThan(200);
    }
  });
});

describe("CSV solo con datos", () => {
  it("las exportaciones neutralizan fórmulas y respetan el separador", async () => {
    const admin = await entrar("ADMIN");
    const recepcion = await entrar("RECEPCION");
    await citaDirecta({ fecha: "2031-03-04", nombres: "=1+1", apellidos: "@SUMA;Soto" });
    const csv = await llamar("/export/citas.csv?desde=2031-03-04&hasta=2031-03-04", { sesion: admin });
    const texto = new TextDecoder().decode(csv.binario);
    const fila = texto.split("\r\n").find((linea) => linea.includes("SUMA"))!;
    expect(fila).toContain(`"'=1+1 @SUMA;Soto"`);
    expect(fila.split('";"').length).toBe(8);
    const servicios = (await llamar("/meson/servicios", { sesion: recepcion })).json as { servicios: { id: string }[] };
    const registro = await llamar("/meson", { method: "POST", sesion: recepcion, body: { rut: "11111111-1", nombre: "+HIPERVINCULO;x", servicioId: servicios.servicios[0].id } });
    expect(registro.status).toBe(201);
    const meson = new TextDecoder().decode((await llamar("/export/meson.csv", { sesion: admin })).binario);
    expect(meson).toContain(`"'+HIPERVINCULO;x"`);
    expect(meson).not.toMatch(/(^|;)[=+\-@]/m);
  });
});

async function ultimoEvento(entidadId: string, accion: string) {
  return env.DB.prepare(
    "SELECT usuario_id, accion, entidad, entidad_id, antes, despues, at FROM auditoria WHERE entidad_id = ? AND accion = ? ORDER BY at DESC LIMIT 1",
  ).bind(entidadId, accion).first<{ usuario_id: string; accion: string; entidad: string; entidad_id: string; antes: string | null; despues: string; at: string }>();
}

describe("fechas pasadas de solo lectura", () => {
  it("rechaza cambios en citas de días anteriores para todos los roles excepto administración", async () => {
    const ayer = sumarDias(hoy(), -1);
    const operador = await entrar("OPERADOR_AGENDA");
    const instructor = await entrar("INSTRUCTOR");
    const recepcion = await entrar("RECEPCION");
    const cerrada = (r: { status: number; json: unknown }) => [r.status, (r.json as { codigo?: string } | null)?.codigo];
    const cita = await citaDirecta({ fecha: ayer });
    expect(cerrada(await llamar(`/citas/${cita}/cancelar`, { method: "POST", sesion: operador, body: { motivo: "Prueba" } }))).toEqual([409, "FECHA_CERRADA"]);
    expect(cerrada(await llamar(`/citas/${cita}/anular`, { method: "POST", sesion: operador, body: { motivo: "Prueba" } }))).toEqual([409, "FECHA_CERRADA"]);
    expect(cerrada(await llamar(`/citas/${cita}/reagendar`, { method: "POST", sesion: operador, body: { fecha: sumarDias(hoy(), 3), hora: "10:00" } }))).toEqual([409, "FECHA_CERRADA"]);
    expect(cerrada(await llamar(`/citas/${cita}/asistencia`, { method: "POST", sesion: operador, body: { estado: "ASISTIO" } }))).toEqual([409, "FECHA_CERRADA"]);
    expect((await subirDocumento(cita, "CARNET_FRENTE", operador)).status).toBe(409);
    const llego = await citaDirecta({ fecha: ayer, estado: "ASISTIO" });
    expect(cerrada(await llamar(`/citas/${llego}/atencion`, { method: "POST", sesion: operador, body: {} }))).toEqual([409, "FECHA_CERRADA"]);
    expect(cerrada(await llamar(`/citas/${llego}/asistencia`, { method: "POST", sesion: operador, body: { estado: "AGENDADA" } }))).toEqual([409, "FECHA_CERRADA"]);
    const movidas = await llamar("/config/reubicar", { method: "POST", sesion: operador, body: { movimientos: [{ citaId: cita, fecha: sumarDias(hoy(), 3), hora: "10:00" }] } });
    expect((movidas.json as { reubicadas: number }).reubicadas).toBe(0);
    const bloque = await llamar("/config/reagendar-bloque", { method: "POST", sesion: operador, body: { movimientos: [{ citaId: cita, fecha: sumarDias(hoy(), 3), hora: "10:00" }] } });
    expect((bloque.json as { reagendadas: number }).reagendadas).toBe(0);
    expect(cerrada(await llamar(`/citas/${cita}/asistencia`, { method: "POST", sesion: recepcion, body: { estado: "NO_ASISTIO" } }))).toEqual([409, "FECHA_CERRADA"]);
    const examen = await citaDirecta({ fecha: ayer, agenda: "PRIMERA_VEZ", tipo: "EXAMEN_PRACTICO" });
    expect(cerrada(await llamar(`/citas/${examen}/resultado`, { method: "POST", sesion: instructor, body: { resultado: "APROBADO" } }))).toEqual([409, "FECHA_CERRADA"]);
    for (const [ruta, body] of [
      ["/config/bloquear-dia", { agendaId: "GENERAL", fecha: ayer, motivo: "Prueba" }],
      ["/bloques/bloquear", { agendaId: "GENERAL", fecha: ayer, hora: "09:00" }],
    ] as const) {
      expect([ruta, ...cerrada(await llamar(ruta, { method: "POST", sesion: operador, body }))]).toEqual([ruta, 409, "FECHA_CERRADA"]);
    }
    const atencion = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO atenciones_meson (id, fecha, numero, rut, nombre, servicio_id, estado, llegada_at, registrado_por) VALUES (?, ?, 1, '11111111-1', 'Ana Prueba', 'CONSULTA', 'EN_ESPERA', ?, 'demo')",
    ).bind(atencion, ayer, new Date().toISOString()).run();
    expect(cerrada(await llamar(`/meson/${atencion}/estado`, { method: "POST", sesion: recepcion, body: { estado: "ATENDIDO" } }))).toEqual([409, "FECHA_CERRADA"]);
  });

  it("permite a administración modificar una cita de fecha pasada y deja registro en la auditoría", async () => {
    const ayer = sumarDias(hoy(), -1);
    const admin = await entrar("ADMIN");
    const yo = ((await llamar("/me", { sesion: admin })).json as { usuario: { id: string } }).usuario.id;
    const cita = await citaDirecta({ fecha: ayer });
    const asistencia = await llamar(`/citas/${cita}/asistencia`, { method: "POST", sesion: admin, body: { estado: "ASISTIO" } });
    expect(asistencia.status).toBe(200);
    const eventoAsistencia = await ultimoEvento(cita, "asistencia");
    expect(eventoAsistencia?.usuario_id).toBe(yo);
    expect(eventoAsistencia?.at).toBeTruthy();
    expect(JSON.parse(eventoAsistencia!.antes ?? "{}")).toEqual({ estado: "AGENDADA" });
    expect(JSON.parse(eventoAsistencia!.despues)).toMatchObject({ estado: "ASISTIO", fecha: ayer, fecha_pasada: true });
    expect((await llamar(`/citas/${cita}/atencion`, { method: "POST", sesion: admin, body: {} })).status).toBe(200);
    expect(JSON.parse((await ultimoEvento(cita, "atencion"))!.despues)).toMatchObject({ fecha_pasada: true, fecha: ayer });
    expect((await subirDocumento(cita, "CARNET_FRENTE", admin)).status).toBe(201);
    const doc = await env.DB.prepare("SELECT id FROM documentos WHERE cita_id = ? AND vigente = 1").bind(cita).first<{ id: string }>();
    expect(JSON.parse((await ultimoEvento(doc!.id, "doc_subido"))!.despues)).toMatchObject({ fecha_pasada: true, fecha: ayer, citaId: cita, tipo: "CARNET_FRENTE" });
    const otra = await citaDirecta({ fecha: ayer, hora: "09:15" });
    expect((await llamar(`/citas/${otra}/cancelar`, { method: "POST", sesion: admin, body: { motivo: "Corrección de prueba" } })).status).toBe(200);
    expect(JSON.parse((await ultimoEvento(otra, "cancelada"))!.despues)).toMatchObject({ estado: "CANCELADA", fecha_pasada: true, fecha: ayer });
    const examen = await citaDirecta({ fecha: ayer, agenda: "PRIMERA_VEZ", tipo: "EXAMEN_PRACTICO", hora: "10:00" });
    expect((await llamar(`/citas/${examen}/resultado`, { method: "POST", sesion: admin, body: { resultado: "APROBADO" } })).status).toBe(200);
    expect(JSON.parse((await ultimoEvento(examen, "resultado"))!.despues)).toMatchObject({ resultado: "APROBADO", fecha_pasada: true, fecha: ayer });
    const atencion = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO atenciones_meson (id, fecha, numero, rut, nombre, servicio_id, estado, llegada_at, registrado_por) VALUES (?, ?, 2, '11111111-1', 'Ana Prueba', 'CONSULTA', 'EN_ESPERA', ?, 'demo')",
    ).bind(atencion, ayer, new Date().toISOString()).run();
    expect((await llamar(`/meson/${atencion}/estado`, { method: "POST", sesion: admin, body: { estado: "ATENDIDO" } })).status).toBe(200);
    expect(JSON.parse((await ultimoEvento(atencion, "estado_meson"))!.despues)).toMatchObject({ estado: "ATENDIDO", fecha_pasada: true, fecha: ayer });
    const listado = await llamar("/auditoria", { sesion: admin });
    expect(listado.status).toBe(200);
    const visto = ((listado.json as { eventos: { entidadId: string; despues: { fecha_pasada?: boolean } }[] }).eventos)
      .find((evento) => evento.entidadId === cita);
    expect(visto?.despues.fecha_pasada).toBe(true);
  });

  it("deja consultar otras fechas a recepción y mantiene el resultado del mismo día y el cierre automático", async () => {
    const ayer = sumarDias(hoy(), -1);
    const recepcion = await entrar("RECEPCION");
    const instructor = await entrar("INSTRUCTOR");
    const pasada = await citaDirecta({ fecha: ayer });
    const futura = await citaDirecta({ fecha: sumarDias(hoy(), 5) });
    expect((await llamar(`/citas/${pasada}`, { sesion: recepcion })).status).toBe(200);
    expect((await llamar(`/citas/${futura}`, { sesion: recepcion })).status).toBe(200);
    expect((await llamar(`/lista-dia?fecha=${ayer}`, { sesion: recepcion })).status).toBe(200);
    expect((await llamar(`/meson?fecha=${ayer}`, { sesion: recepcion })).status).toBe(200);
    const examenHoy = await citaDirecta({ fecha: hoy(), agenda: "PRIMERA_VEZ", tipo: "EXAMEN_PRACTICO" });
    const resultado = await llamar(`/citas/${examenHoy}/resultado`, { method: "POST", sesion: instructor, body: { resultado: "APROBADO" } });
    expect(resultado.status).toBe(200);
    const hoyAgendada = await citaDirecta({ fecha: hoy(), hora: "13:30" });
    expect((await llamar(`/citas/${hoyAgendada}/asistencia`, { method: "POST", sesion: recepcion, body: { estado: "ASISTIO" } })).status).toBe(200);
    await tareasProgramadas(env, new Date());
    const cerrada = await env.DB.prepare("SELECT estado FROM citas WHERE id = ?").bind(pasada).first<{ estado: string }>();
    expect(cerrada?.estado).toBe("NO_ASISTIO");
  });
});
