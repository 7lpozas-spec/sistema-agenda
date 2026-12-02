import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, X } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { documentosRequeridos } from "../../../src/domain/catalogo";
import { bloquePosterior } from "../../../src/domain/tiempo";
import { api, cargarApi, fechaHoy } from "../api";
import { urlDisponibilidad } from "../precarga";
import { useAuth } from "../auth";
import { mascaraRut, normalizarRut } from "../../../src/domain/rut";
import { Fecha, textoFecha } from "../fecha";
import { Aviso, Campo, Docs, claseCampo } from "../ui";

interface Tipo {
  id: string;
  nombre: string;
  requiere_agenda: number;
  agenda_id: "GENERAL" | "PRIMERA_VEZ" | null;
  orden: number;
  requiere_carnet?: number;
  requiere_licencia?: number;
}
interface Bloque {
  hora: string;
  capacidad: number;
  usados: number;
  reservable?: boolean;
}

export function NuevaCita() {
  const { usuario } = useAuth();
  const [params] = useSearchParams();
  const [tipos, setTipos] = useState<Tipo[]>([]);
  const [tipoId, setTipoId] = useState("");
  const [fecha, setFecha] = useState(params.get("fecha") || fechaHoy());
  const [hora, setHora] = useState(params.get("hora") || "");
  const [bloques, setBloques] = useState<Bloque[]>([]);
  const [rut, setRut] = useState(() => mascaraRut(params.get("rut") ?? ""));
  const [nombres, setNombres] = useState("");
  const [apellidos, setApellidos] = useState("");
  const [email, setEmail] = useState("");
  const [sinCorreo, setSinCorreo] = useState(false);
  const [telefono, setTelefono] = useState("");
  const [nacimiento, setNacimiento] = useState("");
  const [licencia, setLicencia] = useState("");
  const [nacionalidad, setNacionalidad] = useState("Española");
  const [clases, setClases] = useState<string[]>(["B"]);
  const [domicilio, setDomicilio] = useState(false);
  const [error, setError] = useState("");
  const [creada, setCreada] = useState("");
  const [guardando, setGuardando] = useState(false);
  const enviando = useRef(false);
  const intento = useRef({ cuerpo: "", clave: "" });
  const [buscando, setBuscando] = useState(false);
  const [avisoPersona, setAvisoPersona] = useState("");
  const [activas, setActivas] = useState<
    { id: string; fecha: string; hora: string }[]
  >([]);
  const consultaRut = useRef(0);
  const [cargandoHoras, setCargandoHoras] = useState(false);
  const [errorHoras, setErrorHoras] = useState("");
  const [revisionHoras, setRevisionHoras] = useState(0);
  const [examen, setExamen] = useState<{
    habilitado: boolean;
    codigo?: string;
    mensaje?: string;
    examenActivo?: { id: string; fecha: string; hora: string };
  } | null>(null);

  async function buscarPersona() {
    const normalizado = normalizarRut(rut);
    if (!normalizado) {
      setAvisoPersona("Revise el RUT y su dígito verificador.");
      return;
    }
    const numero = ++consultaRut.current;
    setBuscando(true);
    setAvisoPersona("");
    setActivas([]);
    try {
      const datos = await api<{
        ciudadano: {
          nombres: string;
          apellidos: string;
          email: string | null;
          sin_correo: number;
          telefono: string | null;
          fecha_nacimiento: string | null;
        } | null;
        citasActivas: { id: string; fecha: string; hora: string }[];
        alertaInasistencias: boolean;
        examen?: {
          habilitado: boolean;
          codigo?: string;
          mensaje?: string;
          examenActivo?: { id: string; fecha: string; hora: string };
          clases?: string[];
        };
      }>(`/api/ciudadanos?rut=${encodeURIComponent(normalizado)}`);
      if (numero !== consultaRut.current) return;
      setRut(normalizado);
      setActivas(datos.citasActivas);
      const modoExamenLocal = params.get("agenda") === "primera_vez";
      if (modoExamenLocal) {
        const estado = datos.examen ?? { habilitado: false, mensaje: "No está habilitado para el examen práctico." };
        setExamen(estado);
        if (datos.ciudadano) {
          const c = datos.ciudadano;
          setNombres(c.nombres);
          setApellidos(c.apellidos);
          setEmail(c.email ?? "");
          setSinCorreo(c.sin_correo === 1);
          setTelefono(c.telefono ?? "");
          setNacimiento(c.fecha_nacimiento ?? "");
          if (estado.clases?.length) setClases(estado.clases);
        }
        setAvisoPersona("");
        setError(estado.habilitado ? "" : (estado.mensaje ?? "No está habilitado para el examen práctico."));
        return;
      }
      setExamen(null);
      if (datos.ciudadano) {
        const c = datos.ciudadano;
        setNombres(c.nombres);
        setApellidos(c.apellidos);
        setEmail(c.email ?? "");
        setSinCorreo(c.sin_correo === 1);
        setTelefono(c.telefono ?? "");
        setNacimiento(c.fecha_nacimiento ?? "");
        setAvisoPersona(
          datos.alertaInasistencias
            ? "Datos recuperados. La persona registra dos o más inasistencias."
            : "Datos recuperados.",
        );
      } else
        setAvisoPersona(
          "No hay registros para este RUT. Complete los datos de la persona.",
        );
    } catch (falla) {
      if (numero === consultaRut.current)
        setAvisoPersona(
          falla instanceof Error
            ? falla.message
            : "No se pudo consultar el RUT.",
        );
    } finally {
      if (numero === consultaRut.current) setBuscando(false);
    }
  }

  const tipo = tipos.find((item) => item.id === tipoId);
  useEffect(() => {
    document.title = "Nueva cita · Agendamiento Licencias";
    void api<{ tipos: Tipo[] }>("/api/tipos-tramite")
      .then((datos) => {
        const propios = usuario?.rol === "INSTRUCTOR" ? [] : datos.tipos;
        const pedida = params.get("agenda");
        const preferido = propios.find((item) =>
          pedida === "primera_vez"
            ? item.id === "EXAMEN_PRACTICO" || item.agenda_id === "PRIMERA_VEZ"
            : pedida === "general"
              ? item.id === "CONTROL_RENOVACION"
              : item.requiere_agenda === 1,
        );
        setTipos(propios);
        setTipoId(preferido?.id ?? propios[0]?.id ?? "");
      })
      .catch((falla: unknown) =>
        setError(
          falla instanceof Error
            ? falla.message
            : "No se pudo leer el catálogo.",
        ),
      );
  }, [params, usuario?.rol]);

  useEffect(() => {
    if (params.get("rut") && normalizarRut(params.get("rut") ?? "")) void buscarPersona();
    // Solo al abrir con un RUT ya indicado (ficha o cola de pendientes).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const controlador = new AbortController();
    setBloques([]);
    setErrorHoras("");
    if (!tipo?.agenda_id) {
      setCargandoHoras(false);
      return;
    }
    setCargandoHoras(true);
    void api<{ bloques: Bloque[] }>(
      `/api/agendas/${tipo.agenda_id}/dia/${fecha}`,
      { signal: controlador.signal },
    )
      .then((datos) => {
        setBloques(datos.bloques);
        setHora((actual) =>
          datos.bloques.some((b) => b.hora === actual && horaVigente(fecha, b))
            ? actual
            : "",
        );
      })
      .catch((falla: unknown) => {
        if (!controlador.signal.aborted)
          setErrorHoras(
            falla instanceof Error
              ? falla.message
              : "No se pudieron cargar los horarios.",
          );
      })
      .finally(() => {
        if (!controlador.signal.aborted) setCargandoHoras(false);
      });
    return () => controlador.abort();
  }, [tipo?.agenda_id, fecha, revisionHoras]);

  function alternarClase(codigo: string) {
    setClases((actual) =>
      actual.includes(codigo)
        ? actual.filter((item) => item !== codigo)
        : [...actual, codigo],
    );
  }

  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    if (enviando.current) return;
    setError("");
    if (!normalizarRut(rut)) {
      setError("Revise el RUT y su dígito verificador.");
      return;
    }
    if (
      !hora ||
      !bloques.some((b) => b.hora === hora && horaVigente(fecha, b))
    ) {
      setError("Seleccione un horario disponible.");
      return;
    }
    enviando.current = true;
    setGuardando(true);
    try {
      const cuerpo = {
        tipoTramiteId: tipoId,
        fecha,
        hora,
        clases,
        licenciaObtenidaEl: licencia || undefined,
        nacionalidad: tipoId === "CANJE_EXTRANJERA" ? nacionalidad : undefined,
        declaraDomicilioRecoleta: domicilio,
        ciudadano: {
          rut,
          nombres,
          apellidos,
          email: sinCorreo ? undefined : email,
          sinCorreo,
          telefono: telefono || undefined,
          fechaNacimiento: nacimiento || undefined,
        },
      };
      const serializado = JSON.stringify(cuerpo);
      if (intento.current.cuerpo !== serializado)
        intento.current = { cuerpo: serializado, clave: crypto.randomUUID() };
      const respuesta = await api<{
        cita: { id: string };
        alertaInasistencias: boolean;
      }>("/api/citas", {
        method: "POST",
        body: cuerpo,
        idempotencyKey: intento.current.clave,
      });
      setCreada(respuesta.cita.id);
      if (respuesta.alertaInasistencias)
        setAvisoPersona("La persona registra dos o más inasistencias.");
    } catch (falla) {
      setError(falla instanceof Error ? falla.message : "No se pudo reservar.");
      enviando.current = false;
    } finally {
      setGuardando(false);
    }
  }

  const destino = params.get("volver");
  const volver =
    destino && /^\/agenda\/(general|primera_vez)(\?|$)/.test(destino)
      ? destino
      : params.get("agenda") === "primera_vez"
        ? "/agenda/primera_vez"
        : params.get("agenda") === "general"
          ? "/agenda/general"
          : "/";

  const navegar = useNavigate();
  useEffect(() => {
    function tecla(evento: KeyboardEvent) {
      if (evento.key === "Escape" && !guardando) navegar(volver);
    }
    window.addEventListener("keydown", tecla);
    return () => window.removeEventListener("keydown", tecla);
  }, [guardando, navegar, volver]);

  // Días con cupos de la agenda: sirven de atajo y para saltar al próximo día disponible.
  const agendaId = tipo?.agenda_id ?? null;
  const [diasConCupos, setDiasConCupos] = useState<string[]>([]);
  useEffect(() => {
    if (!agendaId) { setDiasConCupos([]); return; }
    let vigente = true;
    const hoyIso = fechaHoy();
    const meses = [...new Set([hoyIso.slice(0, 7), fecha.slice(0, 7), siguienteMes(hoyIso.slice(0, 7)), siguienteMes(fecha.slice(0, 7))])];
    void Promise.all(meses.map((mes) => cargarApi<{ dias: { fecha: string; libres: number }[] }>(urlDisponibilidad(agendaId, mes), { frescoMs: 15000 }).catch(() => ({ dias: [] }))))
      .then((respuestas) => {
        if (!vigente) return;
        const lista = respuestas.flatMap((r) => r.dias).filter((d) => d.libres > 0).map((d) => d.fecha);
        setDiasConCupos([...new Set(lista)].sort());
      });
    return () => { vigente = false; };
  }, [agendaId, fecha, revisionHoras]);
  const hoyIso = fechaHoy();
  const sugeridos = diasConCupos.filter((dia) => dia >= hoyIso).slice(0, 5);
  const proximoDia = diasConCupos.find((dia) => dia > fecha) ?? null;

  const modoExamen = params.get("agenda") === "primera_vez";
  const horasVigentes = bloques.filter((bloque) => horaVigente(fecha, bloque));
  const sinCupos = !cargandoHoras && !errorHoras && Boolean(tipo?.agenda_id) && horasVigentes.length === 0;
  const numeros = modoExamen
    ? { tramite: 0, dia: 2, hora: 3, datos: 0 }
    : { tramite: 2, dia: 3, hora: 4, datos: 5 };
  const contactoListo = Boolean(nombres && apellidos && (sinCorreo || email));
  const resumen = hora && tipo ? `${modoExamen ? "Examen práctico" : tipo.nombre} · ${textoFecha(fecha).slice(0, 5)} · ${hora}` : "";
  const documentosDelTipo = tipo ? documentosRequeridos({ agenda_id: tipo.agenda_id, tipo_tramite_id: tipo.id, requiere_carnet: tipo.requiere_carnet, requiere_licencia: tipo.requiere_licencia }) : [];

  if (creada) {
    return (
      <div className="modal-fondo">
        <section className="modal max-w-md" role="dialog" aria-modal="true" aria-labelledby="titulo-creada">
          <div className="modal-cab">
            <span className="grid h-8 w-8 place-items-center rounded-full bg-ok-bg text-ok"><Check size={18} aria-hidden /></span>
            <h1 id="titulo-creada" className="txt-lg font-semibold">Cita agendada</h1>
          </div>
          <div className="modal-cuerpo">
            <div className="grid gap-1">
              <p className="txt-md font-semibold">{nombres} {apellidos}</p>
              <p className="txt-sm text-muted tabular-nums">{fecha.split("-").reverse().join("-")} · {hora}</p>
            </div>
            {avisoPersona.includes("inasistencias") ? <Aviso tono="info">{avisoPersona}</Aviso> : null}
            {documentosDelTipo.length > 0 ? (
              <p className="flex items-center gap-2 txt-sm font-semibold text-warn">
                <Docs cargados={0} requeridos={documentosDelTipo.length} />
                Documentos pendientes
              </p>
            ) : (
              <a className="btn btn-secundario" href={`/api/citas/${creada}/comprobante.pdf`} target="_blank" rel="noreferrer">Comprobante PDF</a>
            )}
          </div>
          <div className="modal-pie">
            <div className="modal-acciones justify-end">
              <Link className="btn btn-secundario" to={volver}>Volver a la agenda</Link>
              <Link className="btn btn-primario" to={`/citas/${creada}`}>{documentosDelTipo.length > 0 ? "Fotografiar documentos" : "Abrir"}</Link>
            </div>
          </div>
        </section>
      </div>
    );
  }

  const deshabilitado =
    guardando || buscando || cargandoHoras || Boolean(errorHoras) || !tipo?.requiere_agenda || !hora ||
    (modoExamen && !examen?.habilitado);

  return (
    <div className="modal-fondo">
      <form onSubmit={enviar} className="modal" role="dialog" aria-modal="true" aria-labelledby="titulo-nueva">
        <div className="modal-cab">
          <h1 id="titulo-nueva" className="txt-lg min-w-0 flex-1 truncate font-semibold">{modoExamen ? "Examen práctico" : "Nueva cita"}</h1>
          <Link className="btn btn-fantasma btn-icono shrink-0" to={volver} aria-label="Cerrar"><X size={20} aria-hidden /></Link>
        </div>
        <div className="modal-cuerpo">
          <Paso n={1} titulo="Persona" hecho={contactoListo || Boolean(examen?.habilitado)}>
            <fieldset className="grid gap-2" disabled={guardando}>
              <div className="grid gap-1">
                <label htmlFor="rut" className="etiqueta">RUT</label>
                <div className="flex gap-2">
                  <input
                    id="rut"
                    className={`${claseCampo} min-w-0 flex-1`}
                    autoFocus
                    inputMode="text"
                    autoComplete="off"
                    value={rut}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void buscarPersona();
                      }
                    }}
                    onChange={(e) => {
                      consultaRut.current++;
                      setBuscando(false);
                      setRut(mascaraRut(e.target.value));
                      setAvisoPersona("");
                      setExamen(null);
                      setError("");
                      setActivas([]);
                      setNombres("");
                      setApellidos("");
                      setEmail("");
                      setSinCorreo(false);
                      setTelefono("");
                      setNacimiento("");
                    }}
                    required
                  />
                  <button type="button" disabled={buscando} className="btn btn-secundario shrink-0" onClick={() => void buscarPersona()}>
                    {buscando ? "Buscando…" : "Buscar RUT"}
                  </button>
                </div>
              </div>
              {avisoPersona ? <p role="status" className="txt-sm text-muted">{avisoPersona}</p> : null}
              {activas.map((cita) => (
                <Link key={cita.id} className="txt-sm font-semibold text-sky hover:underline" to={`/citas/${cita.id}`}>
                  Cita activa: {cita.fecha} a las {cita.hora}. Abrir ficha
                </Link>
              ))}
              {modoExamen && examen?.examenActivo ? (
                <Link className="txt-sm font-semibold text-sky hover:underline" to={`/citas/${examen.examenActivo.id}`}>
                  Examen práctico {examen.examenActivo.fecha} {examen.examenActivo.hora}
                </Link>
              ) : null}
              {modoExamen && examen?.habilitado ? <p className="txt-md font-semibold">{nombres} {apellidos}</p> : null}
            </fieldset>
          </Paso>

          {modoExamen && !examen?.habilitado ? null : (
            <>
              {!modoExamen ? (
                <Paso n={numeros.tramite} titulo="Trámite" hecho={Boolean(tipoId)}>
                  <Campo id="tipo" etiqueta="Tipo de trámite">
                    <select id="tipo" className={claseCampo} value={tipoId} onChange={(e) => setTipoId(e.target.value)} required>
                      {tipos.map((item) => (
                        <option key={item.id} value={item.id}>{item.nombre}</option>
                      ))}
                    </select>
                  </Campo>
                  {tipo?.id.startsWith("CONTROL_") ? (
                    <Fecha id="licencia" etiqueta="Licencia obtenida el" valor={licencia} alCambiar={setLicencia} />
                  ) : null}
                  {tipoId === "CANJE_EXTRANJERA" ? (
                    <Campo id="nacionalidad" etiqueta="Nacionalidad">
                      <input id="nacionalidad" className={claseCampo} value={nacionalidad} onChange={(e) => setNacionalidad(e.target.value)} />
                    </Campo>
                  ) : null}
                  {tipo && !tipo.requiere_agenda ? <Aviso tono="info">Este trámite no requiere reserva en esta agenda.</Aviso> : null}
                </Paso>
              ) : null}

              <Paso n={numeros.dia} titulo="Día" hecho={!sinCupos && !cargandoHoras && Boolean(tipo?.agenda_id)}>
                {sugeridos.length > 0 ? (
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Próximos días con cupos">
                    {sugeridos.map((dia) => (
                      <button key={dia} type="button" className="chip" aria-pressed={dia === fecha} onClick={() => setFecha(dia)}>
                        {diaCorto(dia)}
                      </button>
                    ))}
                  </div>
                ) : null}
                <Fecha id="dia" etiqueta="Otro día" valor={fecha} alCambiar={setFecha} />
              </Paso>

              <Paso n={numeros.hora} titulo="Hora" hecho={Boolean(hora)}>
                {errorHoras ? (
                  <Aviso>
                    {errorHoras}{" "}
                    <button type="button" className="underline" onClick={() => setRevisionHoras((n) => n + 1)}>Reintentar horarios</button>
                  </Aviso>
                ) : null}
                {cargandoHoras ? (
                  <div className="flex flex-wrap gap-2" role="status" aria-label="Cargando horarios">
                    {Array.from({ length: 8 }, (_, i) => <span key={i} className="h-10 w-20 animate-pulse rounded-full bg-line" />)}
                  </div>
                ) : null}
                {sinCupos ? (
                  <div className="sin-cupos" role="status">
                    <span>Sin cupos el {textoFecha(fecha)}</span>
                    {proximoDia ? (
                      <button type="button" className="btn btn-secundario" onClick={() => setFecha(proximoDia)}>Ir al {diaCorto(proximoDia)}</button>
                    ) : null}
                  </div>
                ) : null}
                {horasVigentes.length > 0 ? (
                  <fieldset className="flex flex-wrap gap-2">
                    <legend className="sr-only">Hora</legend>
                    {horasVigentes.map((bloque) => (
                      <label key={bloque.hora} className="chip">
                        <input className="sr-only" type="radio" name="hora" value={bloque.hora} checked={hora === bloque.hora} onChange={() => setHora(bloque.hora)} required />
                        {bloque.hora}
                      </label>
                    ))}
                  </fieldset>
                ) : null}
              </Paso>

              {!modoExamen ? (
                <Paso n={numeros.datos} titulo="Datos de contacto" hecho={contactoListo}>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Campo id="nombres" etiqueta="Nombres">
                      <input id="nombres" className={claseCampo} value={nombres} onChange={(e) => setNombres(e.target.value)} required />
                    </Campo>
                    <Campo id="apellidos" etiqueta="Apellidos">
                      <input id="apellidos" className={claseCampo} value={apellidos} onChange={(e) => setApellidos(e.target.value)} required />
                    </Campo>
                    <Campo id="email" etiqueta="Correo">
                      <input id="email" className={claseCampo} type="email" value={email} onChange={(e) => setEmail(e.target.value)} disabled={sinCorreo} required={!sinCorreo} />
                    </Campo>
                    <Campo id="telefono" etiqueta="Teléfono">
                      <input id="telefono" className={claseCampo} value={telefono} onChange={(e) => setTelefono(e.target.value)} />
                    </Campo>
                    <Fecha id="nacimiento" etiqueta="Fecha de nacimiento" valor={nacimiento} alCambiar={setNacimiento} />
                    <fieldset className="grid gap-1">
                      <legend className="etiqueta mb-1">Clases</legend>
                      <div className="flex h-10 items-center gap-4">
                        {["B", "C"].map((codigo) => (
                          <label key={codigo} className="marca-check !min-h-0">
                            <input type="checkbox" checked={clases.includes(codigo)} onChange={() => alternarClase(codigo)} />
                            Clase {codigo}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  </div>
                  <div className="flex flex-wrap gap-x-6">
                    <label className="marca-check">
                      <input type="checkbox" checked={sinCorreo} onChange={(e) => setSinCorreo(e.target.checked)} />
                      No tiene correo
                    </label>
                    <label className="marca-check">
                      <input type="checkbox" checked={domicilio} onChange={(e) => setDomicilio(e.target.checked)} />
                      Domicilio en Recoleta
                    </label>
                  </div>
                </Paso>
              ) : null}
            </>
          )}
        </div>
        <div className="modal-pie">
          {error ? <Aviso>{error}</Aviso> : null}
          <div className="modal-acciones">
            <p className="txt-sm min-w-0 flex-1 truncate font-semibold tabular-nums" aria-live="polite">{resumen}</p>
            <Link className="btn btn-secundario shrink-0" to={volver}>Cancelar</Link>
            <button type="submit" disabled={deshabilitado} className="btn btn-primario shrink-0" aria-busy={guardando}>
              {guardando ? "Guardando reserva…" : "Confirmar reserva"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

function Paso({ n, titulo, hecho, children }: { n: number; titulo: string; hecho?: boolean; children: React.ReactNode }) {
  return (
    <section className={`paso ${hecho ? "paso-hecho" : ""}`}>
      <h2 className="paso-cab">
        <span className="paso-num" aria-hidden>{hecho ? <Check size={14} /> : n}</span>
        {titulo}
      </h2>
      {children}
    </section>
  );
}

function siguienteMes(mes: string): string {
  const [anio, numero] = mes.split("-").map(Number);
  return new Date(Date.UTC(anio, numero, 1)).toISOString().slice(0, 7);
}

function diaCorto(iso: string): string {
  return new Intl.DateTimeFormat("es-CL", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })
    .format(new Date(`${iso}T12:00:00Z`)).replace(",", "").replace(/\./g, "");
}

function horaVigente(fecha: string, bloque: Bloque): boolean {
  if (bloque.reservable === false) return false;
  if (bloque.usados >= bloque.capacidad) return false;
  return bloque.reservable === true || bloquePosterior(fecha, bloque.hora, new Date());
}
