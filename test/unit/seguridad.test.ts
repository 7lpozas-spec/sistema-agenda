import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { celdaCsv, documentoCsv, lineaCsv } from "../../src/exportar/csv";
import { ControlIngreso, BLOQUEO_MS, MAX_FALLOS_IP, MAX_REGISTROS, UMBRAL_FALLOS_CUENTA, VENTANA_MS } from "../../src/security/ingreso";
import { POLITICA_CSP } from "../../src/security/cabeceras";
import { puedeExportar } from "../../src/domain/permisos";

const T0 = Date.UTC(2026, 11, 1, 15, 0, 0);

/** Falla respetando la espera corta entre intentos. */
function fallar(control: ControlIngreso, ip: string, cuenta: string, desde: number, veces: number): number {
  let ahora = desde;
  for (let i = 0; i < veces; i += 1) {
    let revision = control.revisar(ip, cuenta, ahora);
    while (!revision.permitido && revision.codigo === "ESPERA") {
      ahora += revision.esperaSeg * 1000;
      revision = control.revisar(ip, cuenta, ahora);
    }
    expect(revision.permitido).toBe(true);
    control.fallo(ip, cuenta, ahora);
  }
  return ahora;
}

describe("control de ingreso sin escrituras", () => {
  it("bloquea la combinación IP y cuenta al quinto fallo y no a la misma cuenta desde otra IP", () => {
    const control = new ControlIngreso();
    const fin = fallar(control, "203.0.113.5", "ana@ejemplo.cl", T0, 5);
    const bloqueo = control.revisar("203.0.113.5", "ana@ejemplo.cl", fin + 1);
    expect(bloqueo).toMatchObject({ permitido: false, codigo: "BLOQUEADO" });
    expect(control.revisar("198.51.100.7", "ana@ejemplo.cl", fin + 1)).toEqual({ permitido: true });
    expect(control.revisar("203.0.113.5", "otra@ejemplo.cl", fin + 1)).toEqual({ permitido: true });
  });

  it("aplica una espera corta y creciente entre fallos", () => {
    const control = new ControlIngreso();
    control.fallo("203.0.113.5", "ana@ejemplo.cl", T0);
    expect(control.revisar("203.0.113.5", "ana@ejemplo.cl", T0 + 100)).toMatchObject({ permitido: false, codigo: "ESPERA", esperaSeg: 1 });
    expect(control.revisar("203.0.113.5", "ana@ejemplo.cl", T0 + 1000)).toEqual({ permitido: true });
    control.fallo("203.0.113.5", "ana@ejemplo.cl", T0 + 1000);
    expect(control.revisar("203.0.113.5", "ana@ejemplo.cl", T0 + 1500)).toMatchObject({ codigo: "ESPERA", esperaSeg: 2 });
  });

  it("libera el bloqueo después de 15 minutos y un ingreso correcto reinicia la cuenta", () => {
    const control = new ControlIngreso();
    const fin = fallar(control, "203.0.113.5", "ana@ejemplo.cl", T0, 5);
    expect(control.revisar("203.0.113.5", "ana@ejemplo.cl", fin + BLOQUEO_MS + 1)).toEqual({ permitido: true });
    const otro = new ControlIngreso();
    fallar(otro, "203.0.113.5", "ana@ejemplo.cl", T0, 2);
    otro.exito("203.0.113.5", "ana@ejemplo.cl");
    expect(otro.revisar("203.0.113.5", "ana@ejemplo.cl", T0 + 3_000)).toEqual({ permitido: true });
  });

  it("frena una IP que prueba muchas cuentas", () => {
    const control = new ControlIngreso();
    let ahora = T0;
    for (let i = 0; i < MAX_FALLOS_IP; i += 1) {
      expect(control.revisar("203.0.113.9", `c${i}@ejemplo.cl`, ahora).permitido).toBe(true);
      control.fallo("203.0.113.9", `c${i}@ejemplo.cl`, ahora);
      ahora += 10;
    }
    expect(control.revisar("203.0.113.9", "nueva@ejemplo.cl", ahora)).toMatchObject({ permitido: false, codigo: "BLOQUEADO" });
    expect(control.revisar("203.0.113.9", "nueva@ejemplo.cl", T0 + VENTANA_MS + 1_000)).toEqual({ permitido: true });
  });

  it("muchos fallos ajenos sobre una cuenta solo la frenan un segundo, nunca la bloquean", () => {
    const control = new ControlIngreso();
    for (let i = 0; i < UMBRAL_FALLOS_CUENTA + 10; i += 1) control.fallo(`198.51.100.${i}`, "ana@ejemplo.cl", T0 + i);
    const ahora = T0 + 5_000;
    expect(control.revisar("192.0.2.1", "ana@ejemplo.cl", ahora)).toEqual({ permitido: true });
    expect(control.revisar("192.0.2.1", "ana@ejemplo.cl", ahora + 10)).toMatchObject({ permitido: false, codigo: "ESPERA", esperaSeg: 1 });
    expect(control.revisar("192.0.2.1", "ana@ejemplo.cl", ahora + 1_100)).toEqual({ permitido: true });
  });

  it("mantiene acotada la memoria", () => {
    const control = new ControlIngreso();
    for (let i = 0; i < MAX_REGISTROS + 500; i += 1) control.fallo(`10.0.${Math.floor(i / 250)}.${i % 250}`, `x${i}@ejemplo.cl`, T0);
    expect(control.tamano()).toBeLessThanOrEqual(MAX_REGISTROS * 3);
  });
});

describe("CSV solo con datos", () => {
  it("neutraliza celdas que empiezan con = + - @ tabulador o retorno", () => {
    expect(celdaCsv("=1+1")).toBe(`"'=1+1"`);
    expect(celdaCsv("+56 9 1234")).toBe(`"'+56 9 1234"`);
    expect(celdaCsv("-2+3")).toBe(`"'-2+3"`);
    expect(celdaCsv("@SUMA(A1)")).toBe(`"'@SUMA(A1)"`);
    expect(celdaCsv("\t=1")).toBe(`"'\t=1"`);
    expect(celdaCsv("\r=1")).toBe(`"' =1"`);
    expect(celdaCsv("  =HYPERLINK(1)")).toBe(`"'  =HYPERLINK(1)"`);
  });

  it("encierra el separador, las comillas y los saltos de línea", () => {
    expect(celdaCsv("Pérez; Soto")).toBe(`"Pérez; Soto"`);
    expect(celdaCsv('dice "hola"')).toBe(`"dice ""hola"""`);
    expect(celdaCsv("linea1\nlinea2")).toBe(`"linea1 linea2"`);
    expect(celdaCsv(null)).toBe(`""`);
    expect(celdaCsv(12)).toBe(`"12"`);
    expect(lineaCsv(["a;b", "=c"])).toBe(`"a;b";"'=c"`);
    const doc = documentoCsv([["x"], ["=y"]]);
    expect(doc.startsWith("\uFEFF")).toBe(true);
    expect(doc.split("\r\n")).toEqual(["\uFEFF\"x\"", `"'=y"`]);
  });
});

describe("cabeceras del HTML", () => {
  const archivo = readFileSync(new URL("../../web/public/_headers", import.meta.url), "utf8");
  const reglaGeneral = archivo.split(/\n\s*\n/)[0];

  it("publica en todas las rutas la misma CSP que la API, sin marcos y con nosniff", () => {
    expect(reglaGeneral.startsWith("/*")).toBe(true);
    expect(reglaGeneral).toContain(`Content-Security-Policy: ${POLITICA_CSP}`);
    expect(reglaGeneral).toContain("frame-ancestors 'none'");
    expect(reglaGeneral).toContain("X-Frame-Options: DENY");
    expect(reglaGeneral).toContain("X-Content-Type-Options: nosniff");
    expect(reglaGeneral).toContain("Referrer-Policy: strict-origin-when-cross-origin");
    expect(reglaGeneral).toContain("Strict-Transport-Security: max-age=31536000");
  });
});

describe("exportación", () => {
  it("solo administración exporta", () => {
    expect(puedeExportar("ADMIN")).toBe(true);
    expect(puedeExportar("OPERADOR_AGENDA")).toBe(false);
    expect(puedeExportar("INSTRUCTOR")).toBe(false);
    expect(puedeExportar("RECEPCION")).toBe(false);
  });
});
