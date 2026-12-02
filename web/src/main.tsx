import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import { App } from "./app";
import { ProveedorAuth } from "./auth";
import { precargarCodigoDeLaDireccion } from "./precarga";
import { Toaster } from "./ui";
import "./styles.css";

// Tras una publicación nueva, una pestaña abierta puede pedir un archivo con nombre antiguo que ya no existe.
// En ese caso se recarga una vez para tomar la versión vigente.
window.addEventListener("vite:preloadError", (evento) => {
  evento.preventDefault();
  const ultima = Number(sessionStorage.getItem("lic_recarga") ?? "0");
  if (Date.now() - ultima < 30_000) return;
  sessionStorage.setItem("lic_recarga", String(Date.now()));
  location.reload();
});

precargarCodigoDeLaDireccion(location.pathname);

const raiz = document.getElementById("root");
if (!raiz) throw new Error("No está el contenedor de la aplicación.");

createRoot(raiz).render(
  <StrictMode>
    <BrowserRouter>
        <ProveedorAuth>
          <App />
          <Toaster />
        </ProveedorAuth>
    </BrowserRouter>
  </StrictMode>,
);
