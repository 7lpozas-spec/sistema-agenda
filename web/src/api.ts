export class ErrorApi extends Error {
  constructor(
    readonly codigo: string,
    mensaje: string,
  ) {
    super(mensaje);
  }
}

function csrf(): string {
  const par = document.cookie
    .split("; ")
    .find((item) => item.startsWith("lic_csrf="));
  return par ? decodeURIComponent(par.slice("lic_csrf=".length)) : "";
}

export async function api<T>(
  ruta: string,
  opciones: {
    method?: string;
    body?: unknown;
    form?: FormData;
    texto?: string;
    idempotencyKey?: string;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const method = opciones.method ?? "GET";
  const headers = new Headers();
  if (method !== "GET" && method !== "HEAD")
    headers.set("x-csrf-token", csrf());
  if (opciones.idempotencyKey)
    headers.set("idempotency-key", opciones.idempotencyKey);
  let body: BodyInit | undefined;
  if (opciones.form) body = opciones.form;
  else if (opciones.texto !== undefined) {
    headers.set("content-type", "text/csv; charset=utf-8");
    body = opciones.texto;
  } else if (opciones.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opciones.body);
  }
  const respuesta = await fetch(ruta, {
    method,
    headers,
    body,
    credentials: "same-origin",
    signal: opciones.signal,
  });
  if (method !== "GET" && method !== "HEAD" && respuesta.ok) limpiarCache();
  if (respuesta.status === 401) limpiarCache();
  const tipo = respuesta.headers.get("content-type") ?? "";
  const datos = tipo.includes("json") ? await respuesta.json() : null;
  if (!respuesta.ok) {
    const codigo = datos?.codigo ?? datos?.error?.codigo ?? "ERROR";
    const mensaje =
      datos?.mensaje ??
      datos?.error?.mensaje ??
      "No se pudo completar la operación.";
    throw new ErrorApi(codigo, mensaje);
  }
  return datos as T;
}

export function fechaHoy(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Santiago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function fechaHumana(iso: string): string {
  const [anio, mes, dia] = iso.split("-").map(Number);
  const texto = new Intl.DateTimeFormat("es-CL", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(anio, mes - 1, dia)));
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

export function formatearRut(rut: string): string {
  const [cuerpo, dv] = rut.split("-");
  return `${cuerpo.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}-${dv}`;
}

/**
 * Caché de lecturas en memoria (no se guarda en disco ni entre pestañas del navegador).
 * Sirve para mostrar una vista al instante con lo último que se vio y refrescarla en segundo plano.
 * Se vacía al ingresar, salir, ante un 401 y después de cualquier cambio (POST, PATCH, DELETE).
 */
const EDAD_MAXIMA_MS = 5 * 60_000;
const memoria = new Map<string, { datos: unknown; at: number }>();
const enVuelo = new Map<string, Promise<unknown>>();
let generacion = 0;

export function limpiarCache(): void {
  generacion += 1;
  memoria.clear();
  enVuelo.clear();
}

export function leerCache<T>(ruta: string): T | undefined {
  const entrada = memoria.get(ruta);
  if (!entrada) return undefined;
  if (Date.now() - entrada.at > EDAD_MAXIMA_MS) {
    memoria.delete(ruta);
    return undefined;
  }
  return entrada.datos as T;
}

function edadCache(ruta: string): number {
  const entrada = memoria.get(ruta);
  return entrada ? Date.now() - entrada.at : Number.POSITIVE_INFINITY;
}

/** Lee una ruta GET. Comparte la petición si ya hay una igual en curso y, con `frescoMs`, reutiliza una lectura reciente. */
export function cargarApi<T>(ruta: string, opciones: { frescoMs?: number } = {}): Promise<T> {
  const fresco = opciones.frescoMs ?? 0;
  if (fresco > 0 && edadCache(ruta) < fresco) return Promise.resolve(memoria.get(ruta)!.datos as T);
  const previa = enVuelo.get(ruta);
  if (previa) return previa as Promise<T>;
  const mia = generacion;
  const promesa = api<T>(ruta).then(
    (datos) => {
      if (mia === generacion) {
        memoria.set(ruta, { datos, at: Date.now() });
        enVuelo.delete(ruta);
      }
      return datos;
    },
    (error: unknown) => {
      if (mia === generacion) enVuelo.delete(ruta);
      throw error;
    },
  );
  enVuelo.set(ruta, promesa);
  return promesa;
}

/** Pide por adelantado una ruta que se va a necesitar, sin avisar de errores. */
export function precargarApi(ruta: string): void {
  if (edadCache(ruta) < 8_000) return;
  void cargarApi(ruta).catch(() => undefined);
}
