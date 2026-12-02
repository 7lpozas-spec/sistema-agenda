import { fechaHoy, precargarApi } from "./api";
import type { Rol } from "./auth";

/** Direcciones de las lecturas iniciales de cada vista. Las páginas y la precarga usan las mismas, para que coincidan. */
export function sumarDias(iso: string, dias: number): string {
  const [anio, mes, dia] = iso.split("-").map(Number);
  return new Date(Date.UTC(anio, mes - 1, dia + dias)).toISOString().slice(0, 10);
}

export function urlPanel(desde: string, hasta: string, mes: string): string {
  return `/api/panel?${new URLSearchParams({ desde, hasta, mes })}`;
}
export function urlPanelInicial(): string {
  const hoy = fechaHoy();
  return urlPanel(sumarDias(hoy, -21), hoy, hoy.slice(0, 7));
}
export function urlListaDia(fecha: string, agenda = "", q = ""): string {
  const p = new URLSearchParams({ fecha });
  if (agenda) p.set("agenda", agenda);
  if (q) p.set("q", q);
  return `/api/lista-dia?${p}`;
}
export function urlMeson(fecha: string, q = ""): string {
  const p = new URLSearchParams({ fecha });
  if (q) p.set("q", q);
  return `/api/meson?${p}`;
}
export function urlDisponibilidad(agendaId: string, mes: string): string {
  return `/api/agendas/${agendaId}/disponibilidad?mes=${mes}`;
}
export function urlDiaAgenda(agendaId: string, fecha: string): string {
  return `/api/agendas/${agendaId}/dia/${fecha}`;
}
export const URL_PENDIENTES_EXAMEN = "/api/examen/pendientes";

export function rutasDe(href: string, rol: Rol): string[] {
  const hoy = fechaHoy();
  if (href === "/") return rol === "ADMIN" ? [urlPanelInicial(), URL_PENDIENTES_EXAMEN] : [urlPanelInicial()];
  if (href === "/atencion") {
    const lista = [urlListaDia(hoy)];
    if (rol === "RECEPCION" || rol === "ADMIN") lista.push(urlMeson(hoy));
    return lista;
  }
  if (href === "/agenda/general") return [urlDisponibilidad("GENERAL", hoy.slice(0, 7)), urlDiaAgenda("GENERAL", hoy)];
  if (href === "/agenda/primera_vez") {
    return [urlDisponibilidad("PRIMERA_VEZ", hoy.slice(0, 7)), urlDiaAgenda("PRIMERA_VEZ", hoy), URL_PENDIENTES_EXAMEN];
  }
  if (href === "/admin" && rol === "ADMIN") return ["/api/parametros"];
  return [];
}

const cargadores: Record<string, () => Promise<unknown>> = {
  "/": () => import("./paginas/inicio"),
  "/atencion": () => import("./paginas/atencion"),
  "/agenda/general": () => import("./paginas/agenda"),
  "/agenda/primera_vez": () => import("./paginas/agenda"),
  "/citas/nueva": () => import("./paginas/nueva"),
  "/citas": () => import("./paginas/cita"),
  "/admin": () => import("./paginas/admin"),
};

/** Trae el código de la vista (si aún no está) y sus datos iniciales. */
export function precargarRuta(href: string, rol: Rol, soloCodigo = false): void {
  void cargadores[href]?.().catch(() => undefined);
  if (soloCodigo) return;
  for (const ruta of rutasDe(href, rol)) precargarApi(ruta);
}

export function precargarCodigoDeTodo(): void {
  for (const cargar of Object.values(cargadores)) void cargar().catch(() => undefined);
}

/** Al abrir la app, empieza a traer el código de la vista de la dirección actual sin esperar al enrutador. */
export function precargarCodigoDeLaDireccion(ruta: string): void {
  if (ruta.startsWith("/citas/") && ruta !== "/citas/nueva") void import("./paginas/cita").catch(() => undefined);
  else void cargadores[ruta]?.().catch(() => undefined);
}
