import { useEffect, useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { api } from "../api";
import { useAuth } from "../auth";
import { Aviso, Campo, claseCampo } from "../ui";

export function Login() {
  const { usuario, listo, recargar } = useAuth();
  const [correo, setCorreo] = useState("");
  const [contrasena, setContrasena] = useState("");
  const [error, setError] = useState("");
  const [enviando, setEnviando] = useState(false);

  useEffect(() => {
    document.title = "Ingreso · Licencias Recoleta";
  }, []);

  if (listo && usuario) return <Navigate to={usuario.rol === "RECEPCION" ? "/atencion" : "/"} replace />;

  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    setError("");
    setEnviando(true);
    try {
      await api("/api/auth/login", {
        method: "POST",
        body: { email: correo, contrasena },
      });
      await recargar();
    } catch (falla) {
      setError(falla instanceof Error ? falla.message : "No se pudo ingresar.");
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div className="login-shell">
      <section className="login-brand" aria-label="Licencias de conducir">
        <img
          src="/logo-recoleta-blanco.png"
          alt="Municipalidad de Recoleta. Somos todos."
          width={600}
          height={231}
          fetchPriority="high"
          className="mb-8 h-auto w-[min(100%,220px)]"
        />
      </section>
      <div className="login-form-area">
        <div className="w-full max-w-[400px]">
          <form onSubmit={enviar} className="superficie grid gap-4 p-6 shadow-[var(--shadow-pop)] sm:p-8" noValidate>
            <h1 className="txt-lg font-semibold">Ingreso</h1>
            {error ? <Aviso>{error}</Aviso> : null}
            <Campo id="correo" etiqueta="Correo">
              <input id="correo" className={claseCampo} type="email" autoComplete="username" required value={correo} onChange={(e) => setCorreo(e.target.value)} />
            </Campo>
            <Campo id="contrasena" etiqueta="Contraseña">
              <input id="contrasena" className={claseCampo} type="password" autoComplete="current-password" required value={contrasena} onChange={(e) => setContrasena(e.target.value)} />
            </Campo>
            <button className="btn btn-primario mt-2" disabled={enviando}>
              {enviando ? "Entrando…" : "Entrar"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
