import { createApp, tareasProgramadas } from "./app";
import { AgendaLock, CaptureSession, GuardiaIngreso } from "./locks";

const app = createApp();

export { AgendaLock, CaptureSession, GuardiaIngreso };

export default {
  fetch: app.fetch,
  scheduled(_controlador: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(tareasProgramadas(env));
  },
};
