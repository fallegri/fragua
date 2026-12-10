import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./routes.js";
import { AppState } from "./state.js";

const state = new AppState();
const app = createApp(state);

const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(here, "../../web/dist");
if (existsSync(webDist)) {
  app.use("/*", serveStatic({ root: webDist }));
  app.get("*", serveStatic({ root: webDist, path: "index.html" }));
}

const port = Number(process.env.PORT ?? 7317);

const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  console.log(`codeAI server  → http://127.0.0.1:${info.port}`);
  console.log(`workspace      → ${state.config.workspace}`);
  console.log(
    `llama-server   → ${state.runtime.supervisor.resolveBinary() ?? "no instalado"}`,
  );
});

async function shutdown(): Promise<void> {
  try {
    await state.runtime.unload();
  } catch {
    // ignore
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
