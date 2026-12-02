import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { partesEnZona } from "../../src/domain/tiempo";
import { entrar, llamar, subirDocumento } from "../soporte";

const hoy = () => partesEnZona(new Date(), "America/Santiago").fecha;
let n = 0;

async function citaDirecta(tipo: string): Promise<string> {
  n += 1;
  const ciudadano = crypto.randomUUID();
  const cita = crypto.randomUUID();
  const ahora = new Date().toISOString();
  await env.DB.prepare("INSERT INTO ciudadanos (id, rut, nombres, apellidos, sin_correo, creado_at, actualizado_at) VALUES (?, ?, 'Nora', 'Documentos', 1, ?, ?)")
    .bind(ciudadano, `31${String(Date.now()).slice(-5)}${n}`, ahora, ahora).run();
  await env.DB.prepare(
    `INSERT INTO citas (id, agenda_id, ciudadano_id, tipo_tramite_id, clases, fecha, hora, estado, es_sobrecupo, canal, declara_domicilio_recoleta, docs_requeridos, docs_cargados, creado_por, creado_at, actualizado_at)
     VALUES (?, 'GENERAL', ?, ?, '["B"]', ?, '09:00', 'AGENDADA', 0, 'PRESENCIAL', 1, 4, 0, 'demo', ?, ?)`,
  ).bind(cita, ciudadano, tipo, hoy(), ahora, ahora).run();
  return cita;
}

describe("documentos del trámite", () => {
  it("no acepta foto de la persona ni otros tipos: solo cédula por ambos lados y licencia", async () => {
    const admin = await entrar("ADMIN");
    const cita = await citaDirecta("CONTROL_RENOVACION");
    for (const tipo of ["FOTO_CIUDADANO", "CEDULA", "DOCUMENTO", "SELFIE", ""]) {
      const respuesta = await subirDocumento(cita, tipo, admin);
      expect(respuesta.status, tipo).toBe(400);
    }
    const sin = await env.DB.prepare("SELECT COUNT(*) AS n FROM documentos WHERE cita_id = ?").bind(cita).first<{ n: number }>();
    expect(sin?.n).toBe(0);
    for (const tipo of ["CARNET_FRENTE", "CARNET_REVERSO", "LICENCIA_FRENTE", "LICENCIA_REVERSO"]) {
      expect((await subirDocumento(cita, tipo, admin)).status, tipo).toBe(201);
    }
    const ficha = await llamar(`/citas/${cita}`, { sesion: admin });
    expect(ficha.json).toMatchObject({ requeridos: ["CARNET_FRENTE", "CARNET_REVERSO", "LICENCIA_FRENTE", "LICENCIA_REVERSO"], faltantes: [], comprobante: true });
  });

  it("un registro antiguo de foto de la persona no rompe la ficha ni cuenta como documento", async () => {
    const admin = await entrar("ADMIN");
    const cita = await citaDirecta("CONTROL_RENOVACION");
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO documentos (id, cita_id, tipo, drive_file_id, drive_folder_id, ruta, mime, bytes, sha256, vigente, subido_por, subido_at, contenido, pagina)
       VALUES (?, ?, 'FOTO_CIUDADANO', ?, 'x', 'x/y.jpg', 'image/jpeg', 4, 'x', 1, 'demo', ?, ?, 1)`,
    ).bind(id, cita, id, new Date().toISOString(), new Uint8Array([0xff, 0xd8, 0xff, 0xd9])).run();
    const ficha = await llamar(`/citas/${cita}`, { sesion: admin });
    expect(ficha.status).toBe(200);
    const cuerpo = ficha.json as { documentos: { tipo: string }[]; faltantes: string[]; requeridos: string[] };
    expect(cuerpo.documentos).toEqual([]);
    expect(cuerpo.requeridos).not.toContain("FOTO_CIUDADANO");
    expect(cuerpo.faltantes).toHaveLength(4);
  });

  it("la migración deja sin vigencia los documentos de otros tipos y conserva los del trámite", async () => {
    const cita = await citaDirecta("CONTROL_RENOVACION");
    const ahora = new Date().toISOString();
    for (const tipo of ["FOTO_CIUDADANO", "DOCUMENTO", "CARNET_FRENTE"]) {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO documentos (id, cita_id, tipo, drive_file_id, drive_folder_id, ruta, mime, bytes, sha256, vigente, subido_por, subido_at, pagina)
         VALUES (?, ?, ?, ?, 'x', 'x/y.jpg', 'image/jpeg', 4, 'x', 1, 'demo', ?, 1)`,
      ).bind(id, cita, tipo, id, ahora).run();
    }
    await env.DB.prepare(
      "UPDATE documentos SET vigente = 0 WHERE vigente = 1 AND tipo NOT IN ('CARNET_FRENTE', 'CARNET_REVERSO', 'LICENCIA_FRENTE', 'LICENCIA_REVERSO')",
    ).run();
    const filas = await env.DB.prepare("SELECT tipo, vigente FROM documentos WHERE cita_id = ? ORDER BY tipo").bind(cita).all<{ tipo: string; vigente: number }>();
    expect(filas.results).toEqual([
      { tipo: "CARNET_FRENTE", vigente: 1 },
      { tipo: "DOCUMENTO", vigente: 0 },
      { tipo: "FOTO_CIUDADANO", vigente: 0 },
    ]);
  });
});
