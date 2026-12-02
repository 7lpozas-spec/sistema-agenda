/**
 * Control de intentos de ingreso. Vive en memoria dentro de un Durable Object:
 * ningún intento fallido escribe en D1.
 *
 * - Por IP y cuenta: espera corta creciente tras cada fallo y bloqueo de 15
 *   minutos al quinto fallo. Solo afecta a esa combinación, así que nadie
 *   puede dejar sin acceso a otra persona desde su propia IP.
 * - Por IP: tope de fallos sumando todas las cuentas, para frenar barridos.
 * - Por cuenta: con muchos fallos desde varias IP, un intento por segundo.
 *   Es un freno corto, nunca un bloqueo.
 */
export const MAX_FALLOS_PAR = 5;
export const BLOQUEO_MS = 15 * 60_000;
export const VENTANA_MS = 15 * 60_000;
export const MAX_FALLOS_IP = 30;
export const UMBRAL_FALLOS_CUENTA = 20;
export const ESPACIO_CUENTA_MS = 1_000;
export const ESPERAS_MS = [0, 1_000, 2_000, 4_000, 8_000];
export const MAX_REGISTROS = 5_000;

export type Revision =
  | { permitido: true }
  | { permitido: false; codigo: "BLOQUEADO" | "ESPERA"; esperaSeg: number };

interface Par { fallos: number; primero: number; ultimo: number; hasta: number }
interface Contador { fallos: number[]; ultimoIntento: number }

export class ControlIngreso {
  private pares = new Map<string, Par>();
  private ips = new Map<string, Contador>();
  private cuentas = new Map<string, Contador>();
  private ultimaPoda = 0;

  revisar(ip: string, cuenta: string, ahora: number): Revision {
    this.podar(ahora);
    const par = this.pares.get(clavePar(ip, cuenta));
    if (par && par.hasta > ahora) return { permitido: false, codigo: "BLOQUEADO", esperaSeg: segundos(par.hasta - ahora) };
    if (par && par.fallos > 0 && par.fallos < MAX_FALLOS_PAR) {
      const libre = par.ultimo + (ESPERAS_MS[par.fallos] ?? 8_000);
      if (libre > ahora) return { permitido: false, codigo: "ESPERA", esperaSeg: segundos(libre - ahora) };
    }
    const porIp = this.ips.get(ip);
    if (porIp) {
      const recientes = porIp.fallos.filter((t) => t > ahora - VENTANA_MS);
      if (recientes.length >= MAX_FALLOS_IP) return { permitido: false, codigo: "BLOQUEADO", esperaSeg: segundos(recientes[0] + VENTANA_MS - ahora) };
    }
    const porCuenta = this.cuentas.get(cuenta);
    if (porCuenta) {
      const recientes = porCuenta.fallos.filter((t) => t > ahora - VENTANA_MS).length;
      if (recientes >= UMBRAL_FALLOS_CUENTA && porCuenta.ultimoIntento + ESPACIO_CUENTA_MS > ahora) {
        return { permitido: false, codigo: "ESPERA", esperaSeg: 1 };
      }
      porCuenta.ultimoIntento = ahora;
    }
    return { permitido: true };
  }

  fallo(ip: string, cuenta: string, ahora: number): Revision {
    const clave = clavePar(ip, cuenta);
    const previo = this.pares.get(clave);
    const vigente = previo && previo.primero > ahora - VENTANA_MS && previo.hasta <= ahora ? previo : null;
    const par: Par = vigente ?? { fallos: 0, primero: ahora, ultimo: ahora, hasta: 0 };
    par.fallos += 1;
    par.ultimo = ahora;
    if (par.fallos >= MAX_FALLOS_PAR) par.hasta = ahora + BLOQUEO_MS;
    this.pares.set(clave, par);
    sumar(this.ips, ip, ahora);
    sumar(this.cuentas, cuenta, ahora);
    this.limitarTamano();
    return par.hasta > ahora ? { permitido: false, codigo: "BLOQUEADO", esperaSeg: segundos(par.hasta - ahora) } : { permitido: true };
  }

  exito(ip: string, cuenta: string): void {
    this.pares.delete(clavePar(ip, cuenta));
  }

  tamano(): number {
    return this.pares.size + this.ips.size + this.cuentas.size;
  }

  private podar(ahora: number): void {
    if (ahora - this.ultimaPoda < 10_000) return;
    this.ultimaPoda = ahora;
    for (const [clave, par] of this.pares) {
      if (par.hasta <= ahora && par.ultimo <= ahora - VENTANA_MS) this.pares.delete(clave);
    }
    for (const mapa of [this.ips, this.cuentas]) {
      for (const [clave, contador] of mapa) {
        contador.fallos = contador.fallos.filter((t) => t > ahora - VENTANA_MS);
        if (contador.fallos.length === 0 && contador.ultimoIntento <= ahora - VENTANA_MS) mapa.delete(clave);
      }
    }
  }

  private limitarTamano(): void {
    for (const mapa of [this.pares, this.ips, this.cuentas] as Map<string, unknown>[]) {
      while (mapa.size > MAX_REGISTROS) {
        const primera = mapa.keys().next().value;
        if (primera === undefined) break;
        mapa.delete(primera);
      }
    }
  }
}

function clavePar(ip: string, cuenta: string): string {
  return `${ip}\u0000${cuenta}`;
}
function segundos(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}
function sumar(mapa: Map<string, Contador>, clave: string, ahora: number): void {
  const contador = mapa.get(clave) ?? { fallos: [], ultimoIntento: 0 };
  contador.fallos.push(ahora);
  if (contador.fallos.length > MAX_FALLOS_IP * 4) contador.fallos.splice(0, contador.fallos.length - MAX_FALLOS_IP * 4);
  mapa.delete(clave);
  mapa.set(clave, contador);
}
