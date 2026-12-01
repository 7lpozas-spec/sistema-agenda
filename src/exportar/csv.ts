/**
 * Celdas de CSV que solo llevan datos. Toda celda va entre comillas, así el
 * separador ";" y los saltos de línea no rompen columnas. Si empieza con
 * = + - @ tabulador o retorno, se antepone un apóstrofo para que la planilla
 * no la interprete como fórmula.
 */
export function celdaCsv(valor: unknown): string {
  let texto = valor === null || valor === undefined ? "" : String(valor);
  if (/^[\t\r]/.test(texto) || /^\s*[=+\-@]/.test(texto)) texto = `'${texto}`;
  texto = texto.replace(/\r\n|\r|\n/g, " ");
  return `"${texto.replace(/"/g, '""')}"`;
}

export function lineaCsv(valores: unknown[]): string {
  return valores.map(celdaCsv).join(";");
}

export function documentoCsv(lineas: unknown[][]): string {
  return `\uFEFF${lineas.map(lineaCsv).join("\r\n")}`;
}
