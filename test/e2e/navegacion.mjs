import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.BASE_URL ?? "http://127.0.0.1:43123";
function clave(nombre) {
  const valor = process.env[nombre];
  if (!valor) throw new Error(`Falta ${nombre} en el entorno. No está en el repositorio.`);
  return valor;
}
function fechaEn(dias) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + dias * 86_400_000));
}
async function entrar(page, correo, contrasena) {
  await page.goto(`${base}/login`);
  await page.getByLabel("Correo").fill(correo);
  await page.getByLabel("Contraseña").fill(contrasena);
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await page.locator("header nav").waitFor();
}
const nav = (page, nombre) => page.locator("header nav").getByRole("link", { name: nombre, exact: true });

const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
  const page = await ctx.newPage();
  const peticiones = [];
  page.on("request", (r) => peticiones.push({ tipo: r.resourceType(), ruta: new URL(r.url()).pathname, t: Date.now() }));

  await entrar(page, "admin@ejemplo.cl", clave("LICENCIAS_CLAVE_ADMIN"));
  await page.waitForTimeout(800);

  // 1. Cambiar de pestaña no recarga la página: solo se piden datos.
  const documentos = () => peticiones.filter((p) => p.tipo === "document").length;
  const antes = documentos();
  await page.evaluate(() => {
    window.__esqueleto = false;
    new MutationObserver(() => {
      if (document.querySelector("main .animate-pulse")) window.__esqueleto = true;
    }).observe(document.body, { subtree: true, childList: true });
  });

  // 2. Al pasar sobre la pestaña se piden sus datos antes del clic.
  const marca = peticiones.length;
  await nav(page, "Agenda general").hover();
  await page.waitForTimeout(700);
  const alPasar = peticiones.slice(marca).filter((p) => p.ruta.startsWith("/api/agendas/GENERAL/"));
  assert.ok(alPasar.length >= 1, "pasar el cursor por la pestaña debe precargar sus datos");
  await nav(page, "Agenda general").click();
  await page.locator("main h1").first().waitFor();
  await page.waitForTimeout(500);

  // 3. Volver a una vista ya vista se pinta al instante, sin esqueleto, y se actualiza al fondo.
  await nav(page, "Dashboard").click();
  await page.locator("main h1", { hasText: "Dashboard" }).waitFor();
  await page.waitForTimeout(1200);
  await nav(page, "Atención").click();
  await page.locator("main h1").first().waitFor();
  await page.waitForTimeout(800);
  await page.evaluate(() => { window.__esqueleto = false; });
  const m2 = peticiones.length;
  await nav(page, "Dashboard").click();
  await page.locator("main h1", { hasText: "Dashboard" }).waitFor();
  const vistoEsqueleto = await page.evaluate(() => window.__esqueleto);
  assert.equal(vistoEsqueleto, false, "una vista ya vista no debe pasar por el esqueleto");
  const contenidoInmediato = await page.locator("main").innerText();
  assert.ok(contenidoInmediato.length > 200, "la vista ya vista debe mostrar sus datos de inmediato");
  await page.waitForTimeout(800);
  assert.ok(peticiones.slice(m2).some((p) => p.ruta === "/api/panel"), "la vista se actualiza en segundo plano");

  // 4. Ninguna navegación entre pestañas recargó el documento.
  assert.equal(documentos(), antes, "cambiar de pestaña no debe recargar la página");

  // 5. La ficha no pide foto de la persona ni documentos fuera del trámite.
  let citaId = "";
  for (let dias = -10; dias <= 10 && !citaId; dias += 1) {
    const lista = await page.evaluate(async (fecha) => (await (await fetch(`/api/lista-dia?fecha=${fecha}`)).json()), fechaEn(dias));
    citaId = lista.citas?.find((c) => c.agenda_id === "GENERAL")?.id ?? "";
  }
  assert.ok(citaId, "debe haber una cita de prueba");
  await page.goto(`${base}/citas/${citaId}`);
  await page.locator("main h1, article h1, article h2").first().waitFor();
  await page.waitForTimeout(500);
  const ficha = await page.locator("body").innerText();
  assert.doesNotMatch(ficha, /Foto persona|Otros documentos|Otro documento|Selfie|Retrato/i);
  assert.equal(await page.getByRole("button", { name: /Foto persona/i }).count(), 0);
  const rechazo = await page.evaluate(async (id) => {
    const csrf = decodeURIComponent((document.cookie.split("; ").find((x) => x.startsWith("lic_csrf=")) ?? "").slice(9));
    const r = await fetch(`/api/citas/${id}/foto?tipo=FOTO_CIUDADANO`, { method: "POST", headers: { "content-type": "image/jpeg", "x-csrf-token": csrf }, body: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])]) });
    return r.status;
  }, citaId);
  assert.equal(rechazo, 400, "la API rechaza la foto de la persona");

  // 6. Al salir se vacía lo guardado: otra cuenta no ve datos de la anterior y todo se pide de nuevo.
  await page.goto(`${base}/`);
  await page.locator("main h1", { hasText: "Dashboard" }).waitFor();
  // 6. Dashboard del admin: solo lo accionable; los rankings quedan plegados; calendario con leyenda y cupos por día.
  await nav(page, "Dashboard").click();
  await page.getByRole("heading", { name: "Próxima cita" }).waitFor();
  for (const titulo of ["Hoy", "Pendientes", "Período"]) await page.getByRole("heading", { name: titulo, exact: true }).waitFor();
  const tablero = await page.locator("main").innerText();
  assert.doesNotMatch(tablero, /Registro por persona|Últimos movimientos|Repetidas|Ocupación/, "los rankings no se muestran de entrada");
  assert.ok((await page.locator(".mes-dia").count()) > 20, "el calendario mensual marca cada día");
  assert.equal(await page.locator("ul[aria-label='Leyenda'] li").count() >= 8, true, "leyenda mínima de colores en ambos calendarios");
  await page.getByText("Más estadísticas").click();
  await page.getByRole("heading", { name: "Registro por persona" }).waitFor();
  await page.getByRole("button", { name: "Salir" }).click();
  await page.waitForURL(/\/login/);
  const m3 = peticiones.length;
  await entrar(page, "recepcion@ejemplo.cl", clave("LICENCIAS_CLAVE_RECEPCION"));
  await page.locator("main h1").first().waitFor();
  await page.waitForTimeout(600);
  assert.ok(peticiones.slice(m3).some((p) => p.ruta === "/api/lista-dia"), "tras ingresar se piden los datos de la cuenta nueva");
  assert.equal(await nav(page, "Administración").count(), 0, "recepción no ve administración");
  console.log("navegacion e2e ok");
} finally {
  await browser.close();
}
