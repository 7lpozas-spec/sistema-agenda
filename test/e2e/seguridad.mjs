import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const base = process.env.BASE_URL ?? "http://127.0.0.1:43123";
const salida = process.env.ARTIFACTS_DIR ?? "test-results/seguridad";
mkdirSync(salida, { recursive: true });

function clave(nombre) {
  const valor = process.env[nombre];
  if (!valor) throw new Error(`Falta ${nombre} en el entorno. No está en el repositorio.`);
  return valor;
}
function fechaEn(dias) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + dias * 86_400_000));
}
function rutFicticio(baseNumero) {
  const cuerpo = String(baseNumero + (Date.now() % 1000000));
  let suma = 0;
  let factor = 2;
  for (const c of cuerpo.split("").reverse()) {
    suma += Number(c) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const resto = 11 - (suma % 11);
  return `${cuerpo}-${resto === 11 ? "0" : resto === 10 ? "K" : String(resto)}`;
}
const textoFecha = (iso) => iso.split("-").reverse().join("-");

async function entrar(page, correo, contrasena) {
  await page.goto(`${base}/login`);
  await page.getByLabel("Correo").fill(correo);
  await page.getByLabel("Contraseña").fill(contrasena);
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await page.getByRole("heading", { level: 1 }).first().waitFor();
}
async function salir(page) {
  await page.getByRole("button", { name: "Salir" }).click();
  await page.getByRole("heading", { name: "Ingreso" }).waitFor();
}
/** fetch dentro de la página, con la credencial CSRF de la sesión. */
async function api(page, ruta, opciones = {}) {
  return page.evaluate(async ({ ruta, opciones }) => {
    const csrf = decodeURIComponent((document.cookie.split("; ").find((item) => item.startsWith("lic_csrf=")) ?? "").slice(9));
    const headers = { "x-csrf-token": csrf };
    let body;
    if (opciones.jpeg) {
      const lienzo = document.createElement("canvas");
      lienzo.width = 428;
      lienzo.height = 270;
      const ctx = lienzo.getContext("2d");
      ctx.fillStyle = "#dfe8f5";
      ctx.fillRect(0, 0, 428, 270);
      ctx.fillStyle = "#1d3557";
      ctx.font = "28px sans-serif";
      ctx.fillText("DOCUMENTO FICTICIO", 60, 140);
      body = await new Promise((listo) => lienzo.toBlob(listo, "image/jpeg", 0.8));
      headers["content-type"] = "image/jpeg";
    } else if (opciones.body) {
      body = JSON.stringify(opciones.body);
      headers["content-type"] = "application/json";
    }
    const r = await fetch(ruta, { method: opciones.method ?? "GET", headers, body, credentials: "same-origin" });
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* binario */ }
    return { status: r.status, json, texto: json ? "" : texto.slice(0, 4000), disposicion: r.headers.get("content-disposition") };
  }, { ruta, opciones });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--no-sandbox"] });
const contexto = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
const page = await contexto.newPage();
page.setDefaultTimeout(30_000);
const errores = [];
page.on("pageerror", (e) => errores.push(e.message));
page.on("console", (m) => { if (m.type() === "error" && /Content Security Policy/i.test(m.text())) errores.push(m.text()); });

try {
  // 6. Cabeceras de seguridad en el HTML.
  for (const ruta of ["/", "/login", "/citas/abc"]) {
    const r = await fetch(`${base}${ruta}`, { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.match(r.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  }

  // 1. Ingreso: un fallo y luego espera corta.
  await page.goto(`${base}/login`);
  await page.getByLabel("Correo").fill("nadie.ficticio@ejemplo.cl");
  await page.getByLabel("Contraseña").fill("Clave-Incorrecta-2026");
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.getByRole("alert").filter({ hasText: "no coinciden" }).waitFor();
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.getByRole("alert").filter({ hasText: "Espere" }).waitFor();
  await page.screenshot({ path: `${salida}/01-ingreso-espera.png` });

  // 2. Operador: sin exportar, documentos solo a la vista.
  await entrar(page, "operador@ejemplo.cl", clave("LICENCIAS_CLAVE_OPERADOR"));
  await page.getByRole("heading", { name: "Dashboard" }).waitFor();
  for (const nombre of ["Descargar CSV", "Descargar Excel", "Descargar PDF"]) assert.equal(await page.getByRole("link", { name: nombre }).count(), 0);
  assert.equal((await api(page, "/api/export/citas.csv")).status, 403);
  assert.equal((await api(page, `/api/export/reporte-diario.pdf?fecha=${fechaEn(0)}`)).status, 403);
  let cita = null;
  const rut = rutFicticio(34000000);
  for (let dia = 2; dia < 40 && !cita; dia += 1) {
    for (const hora of ["09:15", "10:45", "12:15", "13:30"]) {
      const r = await api(page, "/api/citas", { method: "POST", body: { tipoTramiteId: "CONTROL_RENOVACION", fecha: fechaEn(dia), hora, ciudadano: { rut, nombres: "Vista", apellidos: "Ficticia", sinCorreo: true } } });
      if (r.status === 201) { cita = r.json.cita; break; }
    }
  }
  assert.ok(cita, "sin cupo para la prueba");
  const ficha = await api(page, `/api/citas/${cita.id}`);
  for (const tipo of ficha.json.faltantes) assert.equal((await api(page, `/api/citas/${cita.id}/foto?tipo=${tipo}`, { method: "POST", jpeg: true })).status, 201);
  const conDocs = await api(page, `/api/citas/${cita.id}`);
  const doc = conDocs.json.documentos.find((d) => d.vigente === 1);
  await page.goto(`${base}/citas/${cita.id}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page.waitForFunction(() => { const imgs = [...document.querySelectorAll("img[src*='/api/documentos/']")]; return imgs.length >= 4 && imgs.every((img) => img.complete && img.naturalWidth > 0); });
  assert.equal(await page.getByRole("link", { name: /^Descargar / }).count(), 0);
  assert.equal(await page.locator("img[src*='/api/documentos/']").first().getAttribute("draggable"), "false");
  await page.screenshot({ path: `${salida}/02-ficha-operador.png` });
  const directo = await page.goto(`${base}/api/documentos/${doc.id}/contenido`);
  assert.equal(directo.status(), 403);
  await page.goto(`${base}/`);
  assert.equal((await api(page, `/api/documentos/${doc.id}/contenido?descargar=1`)).status, 403);

  // 5. Fecha pasada: solo lectura.
  let pasada = null;
  for (let dia = -1; dia > -15 && !pasada; dia -= 1) {
    const lista = await api(page, `/api/lista-dia?fecha=${fechaEn(dia)}`);
    pasada = lista.json?.citas?.find((c) => c.estado === "AGENDADA" || c.estado === "NO_ASISTIO" || c.estado === "ASISTIO") ?? null;
  }
  assert.ok(pasada, "la semilla no tiene citas pasadas");
  await page.goto(`${base}/citas/${pasada.id}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  for (const nombre of ["Asistió", "No asistió", "Cancelar cita", "Deshacer", "Atendido"]) assert.equal(await page.getByRole("button", { name: nombre, exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /^(Fotografiar|Reemplazar) / }).count(), 0);
  const marca = await api(page, `/api/citas/${pasada.id}/asistencia`, { method: "POST", body: { estado: "ASISTIO" } });
  assert.equal(marca.status, 409);
  assert.equal(marca.json.codigo, "FECHA_CERRADA");
  await page.screenshot({ path: `${salida}/03-ficha-fecha-pasada.png` });
  await salir(page);

  // Recepción consulta otras fechas.
  await entrar(page, "recepcion@ejemplo.cl", clave("LICENCIAS_CLAVE_RECEPCION"));
  await page.goto(`${base}/atencion`);
  const campo = page.getByLabel("Fecha", { exact: true });
  await campo.waitFor();
  const ayer = fechaEn(-1);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes(`/api/lista-dia?fecha=${ayer}`) && r.status() === 200),
    (async () => { await campo.fill(textoFecha(ayer)); await campo.press("Enter"); })(),
  ]);
  assert.equal(await page.getByRole("button", { name: "Llegó", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: /^Fotografiar documentos/ }).count(), 0);
  await page.screenshot({ path: `${salida}/04-recepcion-otra-fecha.png` });
  const ajena = await api(page, `/api/citas/${cita.id}`);
  assert.equal(ajena.status, 200);
  const nombreFormula = `=HIPERVINCULO("x");${Date.now() % 1000}`;
  const servicios = await api(page, "/api/meson/servicios");
  assert.equal((await api(page, "/api/meson", { method: "POST", body: { rut: rutFicticio(36000000), nombre: nombreFormula, servicioId: servicios.json.servicios[0].id } })).status, 201);
  await salir(page);

  // Administración: descarga de documentos, exportación, CSV sin fórmulas y clave asignada.
  await entrar(page, "admin@ejemplo.cl", clave("LICENCIAS_CLAVE_ADMIN"));
  await page.getByRole("link", { name: "Descargar Excel" }).waitFor();
  await page.goto(`${base}/citas/${cita.id}`);
  const enlace = page.getByRole("link", { name: /^Descargar / }).first();
  await enlace.waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll("img[src*='/api/documentos/']")].every((img) => img.complete && img.naturalWidth > 0));
  await page.screenshot({ path: `${salida}/05-ficha-admin.png` });
  const descarga = page.waitForEvent("download");
  await enlace.click();
  const archivo = await descarga;
  assert.match(archivo.suggestedFilename(), /^documento-.+\.jpg$/);
  const meson = await api(page, `/api/export/meson.csv?desde=${fechaEn(0)}&hasta=${fechaEn(0)}`);
  assert.equal(meson.status, 200);
  assert.ok(meson.texto.includes(`"'=HIPERVINCULO(""x"");`), "la celda con fórmula no quedó neutralizada");
  assert.doesNotMatch(meson.texto, /(^|;)=/m);

  // Administración puede editar una cita de fecha pasada y queda registro en la auditoría.
  let pasadaAdmin = null;
  for (let dia = -1; dia > -20 && !pasadaAdmin; dia -= 1) {
    const lista = await api(page, `/api/lista-dia?fecha=${fechaEn(dia)}`);
    const filas = lista.json?.citas ?? [];
    pasadaAdmin = filas.find((c) => c.estado === "AGENDADA") ?? filas.find((c) => c.estado === "NO_ASISTIO") ?? filas.find((c) => c.estado === "ASISTIO") ?? null;
  }
  assert.ok(pasadaAdmin, "sin cita pasada para administración");
  const estadoInicial = pasadaAdmin.estado;
  await page.goto(`${base}/citas/${pasadaAdmin.id}`);
  await page.getByRole("heading", { level: 1 }).first().waitFor();
  if (estadoInicial === "AGENDADA") await page.getByRole("button", { name: "Asistió", exact: true }).waitFor();
  else await page.getByRole("button", { name: /^Deshacer/ }).waitFor();
  await page.screenshot({ path: `${salida}/07-ficha-admin-fecha-pasada.png` });
  const destino = estadoInicial === "AGENDADA" ? "ASISTIO" : "AGENDADA";
  const edicion = await api(page, `/api/citas/${pasadaAdmin.id}/asistencia`, { method: "POST", body: { estado: destino } });
  assert.equal(edicion.status, 200);
  const bitacora = await api(page, "/api/auditoria");
  const evento = (bitacora.json.eventos ?? []).find((e) => e.entidadId === pasadaAdmin.id && e.accion === "asistencia" && e.despues?.fecha_pasada);
  assert.ok(evento, "falta el registro de auditoría de la fecha pasada");
  assert.equal(evento.despues.estado, destino);
  assert.ok(evento.usuario);
  assert.ok(evento.at);
  await api(page, `/api/citas/${pasadaAdmin.id}/asistencia`, { method: "POST", body: { estado: estadoInicial } });

  const correo = `temporal.${Date.now()}@ejemplo.cl`;
  const inicial = `Tmp-${Math.random().toString(36).slice(2)}A9z`;
  const nueva = `Tmp-${Math.random().toString(36).slice(2)}B8y`;
  const creada = await api(page, "/api/usuarios", { method: "POST", body: { nombre: "Cuenta Temporal Ficticia", email: correo, rol: "RECEPCION", contrasena: inicial } });
  assert.equal(creada.status, 201);
  const otra = await (await browser.newContext()).newPage();
  await entrar(otra, correo, inicial);
  assert.equal((await api(otra, "/api/me")).status, 200);
  assert.equal(await otra.getByRole("link", { name: "Administración" }).count(), 0);
  const propia = await api(otra, `/api/usuarios/${creada.json.id}`, { method: "PATCH", body: { contrasena: nueva } });
  assert.equal(propia.status, 403);
  await page.goto(`${base}/admin`);
  await page.getByRole("tab", { name: "Cuentas" }).click();
  await page.getByLabel("Cuenta", { exact: true }).selectOption(creada.json.id);
  await page.getByLabel("Clave", { exact: true }).fill(nueva);
  const [cambio] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith(`/api/usuarios/${creada.json.id}`) && r.request().method() === "PATCH"),
    page.getByRole("button", { name: "Guardar clave" }).click(),
  ]);
  assert.equal(cambio.status(), 200);
  assert.equal((await api(otra, "/api/me")).status, 401);
  await page.screenshot({ path: `${salida}/06-admin-clave.png`, fullPage: true });
  await api(page, `/api/usuarios/${creada.json.id}`, { method: "PATCH", body: { activo: false } });

  assert.deepEqual(errores, []);
  console.log("seguridad e2e ok");
} finally {
  await browser.close();
}
