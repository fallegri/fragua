import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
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
const host =
  state.config.host || process.env.FRAGUA_HOST || process.env.CODEAI_HOST || "0.0.0.0";

const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  console.log(`fragua server  → http://${host}:${info.port}`);
  for (const url of lanUrls(host, info.port)) {
    console.log(`  LAN           → ${url}`);
  }
  console.log(`workspace      → ${state.config.workspace}`);
  console.log(
    `llama-server   → ${state.runtime.supervisor.resolveBinary() ?? "no instalado"}`,
  );
  console.log(
    `auth           → ${state.team.hasUsers() ? "activada" : "modo local (sin usuarios)"}`,
  );
});

// Al iniciar el servicio se busca en segundo plano si hay un llama.cpp más
// nuevo. Si no hay internet queda como «offline» sin afectar al arranque.
const updateCheckRaw =
  process.env.FRAGUA_UPDATE_CHECK ?? process.env.CODEAI_UPDATE_CHECK ?? "";
if (!/^(0|off|false|no)$/i.test(updateCheckRaw.trim())) {
  void state.checkLlamaUpdate().then((update) => {
    console.log(
      `llama.cpp check → ${update.status}${update.error ? ` (${update.error})` : ""}`,
    );
  });
}

function lanUrls(bindHost: string, port: number): string[] {
  if (bindHost !== "0.0.0.0" && bindHost !== "::") return [];
  const urls: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

async function shutdown(): Promise<void> {
  try {
    await state.runtime.unloadAll();
  } catch {
    // ignore
  }
  state.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
