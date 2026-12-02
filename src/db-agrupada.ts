/**
 * Agrupa las lecturas D1 que se piden en el mismo instante en una sola ida y vuelta (`db.batch`).
 *
 * Las vistas que arman varias consultas con `Promise.all` pagaban un viaje al Worker→D1 por cada una.
 * Aquí las consultas que quedan pendientes en el mismo turno se envían juntas; el resultado de cada
 * una es el mismo que con `.all()` o `.first()`. Solo se usa en rutas de lectura: `run` y `raw` van directo.
 */
type Pendiente = {
  sentencia: D1PreparedStatement;
  resolver: (resultado: D1Result<unknown>) => void;
  rechazar: (error: unknown) => void;
};

export function agruparLecturas(db: D1Database): D1Database {
  let cola: Pendiente[] = [];
  let programado = false;

  function vaciar(): void {
    programado = false;
    const lote = cola;
    cola = [];
    if (lote.length === 1) {
      const [uno] = lote;
      uno.sentencia.all().then(uno.resolver, uno.rechazar);
      return;
    }
    db.batch(lote.map((pendiente) => pendiente.sentencia)).then(
      (resultados) => lote.forEach((pendiente, n) => pendiente.resolver(resultados[n])),
      (error) => lote.forEach((pendiente) => pendiente.rechazar(error)),
    );
  }

  function encolar(sentencia: D1PreparedStatement): Promise<D1Result<unknown>> {
    return new Promise((resolver, rechazar) => {
      cola.push({ sentencia, resolver, rechazar });
      if (!programado) {
        programado = true;
        queueMicrotask(vaciar);
      }
    });
  }

  function envolver(sentencia: D1PreparedStatement): D1PreparedStatement {
    const agrupada = {
      bind: (...valores: unknown[]) => envolver(sentencia.bind(...valores)),
      all: <T>() => encolar(sentencia) as Promise<D1Result<T>>,
      first: async (columna?: string) => {
        const resultado = await encolar(sentencia);
        const fila = (resultado.results[0] ?? null) as Record<string, unknown> | null;
        return columna === undefined ? fila : (fila?.[columna] ?? null);
      },
      run: () => sentencia.run(),
      raw: (...args: unknown[]) => (sentencia.raw as (...a: unknown[]) => unknown)(...args),
    };
    return agrupada as unknown as D1PreparedStatement;
  }

  return {
    prepare: (consulta: string) => envolver(db.prepare(consulta)),
    batch: (sentencias: D1PreparedStatement[]) => db.batch(sentencias),
    exec: (consulta: string) => db.exec(consulta),
  } as unknown as D1Database;
}
