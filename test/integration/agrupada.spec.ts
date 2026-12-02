import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { armarPanel } from "../../src/servicios/panel";
import { agruparLecturas } from "../../src/db-agrupada";
import { partesEnZona } from "../../src/domain/tiempo";

describe("lecturas agrupadas de D1", () => {
  it("las consultas del mismo turno viajan en un solo lote y devuelven lo mismo que sin agrupar", async () => {
    let lotes = 0;
    const original = env.DB.batch.bind(env.DB);
    env.DB.batch = (async (sentencias: D1PreparedStatement[]) => {
      lotes += 1;
      return original(sentencias);
    }) as D1Database["batch"];
    try {
      const db = agruparLecturas(env.DB);
      const [a, b, c, d] = await Promise.all([
        db.prepare("SELECT ? AS x").bind(1).first<{ x: number }>(),
        db.prepare("SELECT ? AS x UNION ALL SELECT ?").bind(2, 3).all<{ x: number }>(),
        db.prepare("SELECT ? AS x").bind(4).first<number>("x"),
        db.prepare("SELECT 1 AS x WHERE 0").first(),
      ]);
      expect(lotes).toBe(1);
      expect(a).toEqual({ x: 1 });
      expect(b.results).toEqual([{ x: 2 }, { x: 3 }]);
      expect(c).toBe(4);
      expect(d).toBeNull();
      await db.prepare("SELECT 5 AS x").first();
      expect(lotes).toBe(1);
    } finally {
      env.DB.batch = original;
    }
  });

  it("un error en el lote lo reciben todas las consultas pendientes", async () => {
    const db = agruparLecturas(env.DB);
    const resultados = await Promise.allSettled([
      db.prepare("SELECT 1 AS x").first(),
      db.prepare("SELECT * FROM tabla_que_no_existe").first(),
    ]);
    expect(resultados.every((r) => r.status === "rejected")).toBe(true);
  });

  it("el panel agrupado es idéntico al panel sin agrupar", async () => {
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const ahora = new Date();
    for (const rol of ["ADMIN", "OPERADOR_AGENDA", "INSTRUCTOR", "RECEPCION"] as const) {
      const sin = await armarPanel(env.DB, rol, "2026-11-01", hoy, hoy.slice(0, 7), ahora, hoy);
      const con = await armarPanel(agruparLecturas(env.DB), rol, "2026-11-01", hoy, hoy.slice(0, 7), ahora, hoy);
      expect(con, rol).toEqual(sin);
    }
  });

  it("las actividades recientes siguen siendo las 8 últimas de la consulta original", async () => {
    const hoy = partesEnZona(new Date(), "America/Santiago").fecha;
    const usuario = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO usuarios (id, email, nombre, rol, password_hash, creado_at) VALUES (?, ?, 'Ana Prueba', 'ADMIN', 'x', ?)").bind(usuario, `${usuario}@test.local`, hoy).run();
    for (let n = 0; n < 14; n += 1) {
      const ciudadano = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO ciudadanos (id, rut, nombres, apellidos, sin_correo, creado_at, actualizado_at) VALUES (?, ?, ?, 'Ficticia', 1, ?, ?)")
        .bind(ciudadano, `4000${n}00${n}`, `Nombre${n}`, hoy, hoy).run();
      const creado = `${hoy}T08:${String(10 + n).padStart(2, "0")}:00.000Z`;
      const asistencia = n % 3 === 0 ? `${hoy}T09:${String(10 + n).padStart(2, "0")}:00.000Z` : null;
      await env.DB.prepare(
        `INSERT INTO citas (id, agenda_id, ciudadano_id, tipo_tramite_id, clases, fecha, hora, estado, es_sobrecupo, canal, declara_domicilio_recoleta, docs_requeridos, docs_cargados, creado_por, creado_at, asistencia_marcada_por, asistencia_at)
         VALUES (?, 'GENERAL', ?, 'CONTROL_RENOVACION', '["B"]', ?, '09:00', 'AGENDADA', 0, 'PRESENCIAL', 1, 4, 0, ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), ciudadano, hoy, usuario, creado, asistencia ? usuario : null, asistencia).run();
    }
    const original = await env.DB.prepare(
      `SELECT c.creado_at AS at, COALESCE(u.nombre, 'Sin registro') AS quien, 'Creó' AS accion,
              ci.apellidos || ', ' || ci.nombres AS persona, c.agenda_id AS agenda, c.fecha, c.hora
       FROM citas c LEFT JOIN usuarios u ON u.id = c.creado_por JOIN ciudadanos ci ON ci.id = c.ciudadano_id
       WHERE c.agenda_id IN ('GENERAL','PRIMERA_VEZ')
       UNION ALL
       SELECT COALESCE(c.asistencia_at, c.actualizado_at) AS at, COALESCE(u.nombre, 'Sin registro'), 'Asistencia',
              ci.apellidos || ', ' || ci.nombres, c.agenda_id, c.fecha, c.hora
       FROM citas c LEFT JOIN usuarios u ON u.id = c.asistencia_marcada_por JOIN ciudadanos ci ON ci.id = c.ciudadano_id
       WHERE c.asistencia_marcada_por IS NOT NULL AND c.agenda_id IN ('GENERAL','PRIMERA_VEZ')
       UNION ALL
       SELECT a.llegada_at, COALESCE(u.nombre, 'Sin registro'), 'Registró sin hora', a.nombre, 'MESON', a.fecha, ''
       FROM atenciones_meson a LEFT JOIN usuarios u ON u.id = a.registrado_por
       ORDER BY 1 DESC LIMIT 8`,
    ).all();
    const panel = await armarPanel(agruparLecturas(env.DB), "ADMIN", hoy, hoy, hoy.slice(0, 7), new Date(), hoy, true);
    expect(original.results).toHaveLength(8);
    expect(panel.actividad.recientes).toEqual(original.results);
    // Sin pedir el detalle, el panel no calcula rankings ni actividad (son las consultas que más filas leen).
    const liviano = await armarPanel(agruparLecturas(env.DB), "ADMIN", hoy, hoy, hoy.slice(0, 7), new Date(), hoy);
    expect(liviano.actividad.recientes).toEqual([]);
    expect(liviano.actividad.filas).toEqual([]);
    expect(liviano.relevantes.tramites).toEqual([]);
    expect(liviano.hoy.citados).toBe(panel.hoy.citados);
    expect(liviano.kpis).toEqual(panel.kpis);
  });
});
