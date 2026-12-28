import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import {
  buildFromBinaryPath,
  checkLlamaUpdate,
  isNewerLlamaBuild,
  type FetchLike,
  type LlamaUpdateInfo,
} from "@fragua/runtime";

const PORT = 7327;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// --- helpers de versión de llama.cpp ----------------------------------------
check(
  "ruta Windows bin/<tag>-<backend> detecta build",
  buildFromBinaryPath("C:\\Users\\x\\AppData\\Roaming\\fragua\\bin\\b13586-vulkan\\llama-server.exe") ===
    "b13586",
);
check(
  "ruta POSIX bin/<tag>/llama-server detecta build",
  buildFromBinaryPath("/home/u/.fragua/bin/b1500-cuda/llama-server") === "b1500",
);
check(
  "ruta sin build devuelve null",
  buildFromBinaryPath("C:\\tools\\llama-server.exe") === null,
);
check("ruta vacía devuelve null", buildFromBinaryPath(null) === null && buildFromBinaryPath("") === null);
check("build nuevo detectado", isNewerLlamaBuild("b2000", "b1500") === true);
check("build igual no es nuevo", isNewerLlamaBuild("b1500", "b1500") === false);
check("build más viejo no es nuevo", isNewerLlamaBuild("b1000", "b1500") === false);
check("comparación numérica y no lexicográfica", isNewerLlamaBuild("b10000", "b9999") === true);

const plat = process.platform === "win32" ? "win" : process.platform === "darwin" ? "macos" : "ubuntu";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const assetName = (tag: string) => `llama-${tag}-bin-${plat}-${arch}.zip`;
const releaseJson = (releases: { tag_name: string; assets: { name: string }[] }[]) =>
  JSON.stringify(
    releases.map((r) => ({
      ...r,
      assets: r.assets.map((a) => ({
        ...a,
        browser_download_url: `https://example.test/${a.name}`,
        size: 100,
      })),
    })),
  );
const binaryB1500 =
  process.platform === "win32"
    ? "C:\\fragua\\bin\\b1500-vulkan\\llama-server.exe"
    : "/fragua/bin/b1500-vulkan/llama-server";

{
  let calls = 0;
  const notCalled: FetchLike = async () => {
    calls++;
    throw new Error("no debería consultar la red");
  };
  const none = await checkLlamaUpdate({ binaryPath: null, fetcher: notCalled });
  check(
    "sin llama.cpp instalado no consulta la red",
    none.status === "not-installed" && calls === 0 && none.installed === null,
    JSON.stringify(none),
  );
}

{
  let requestedUrl = "";
  const fetcher: FetchLike = async (input) => {
    requestedUrl = String(input);
    return new Response(
      releaseJson([
        // Un release sin build para esta plataforma se ignora.
        { tag_name: "b2001-rc", assets: [{ name: "llama-b2001-rc-bin-otra-x64.zip" }] },
        { tag_name: "b2000", assets: [{ name: assetName("b2000") }] },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const info = await checkLlamaUpdate({ binaryPath: binaryB1500, fetcher });
  check(
    "actualización disponible detectada (b1500 → b2000)",
    info.status === "available" &&
      info.installed === "b1500" &&
      info.latest === "b2000" &&
      info.updateAvailable === true &&
      Boolean(info.checkedAt),
    JSON.stringify(info),
  );
  check(
    "consulta los releases de llama.cpp",
    requestedUrl.includes("api.github.com/repos/ggml-org/llama.cpp/releases"),
    requestedUrl,
  );
}

{
  const upToDate = await checkLlamaUpdate({
    binaryPath: binaryB1500,
    fetcher: async () =>
      new Response(releaseJson([{ tag_name: "b1500", assets: [{ name: assetName("b1500") }] }]), {
        status: 200,
      }),
  });
  check(
    "build al día detectado",
    upToDate.status === "up-to-date" && upToDate.latest === "b1500" && !upToDate.updateAvailable,
    JSON.stringify(upToDate),
  );
}

{
  const unknown = await checkLlamaUpdate({
    binaryPath: process.platform === "win32" ? "C:\\tools\\llama-server.exe" : "/tools/llama-server",
    fetcher: async () =>
      new Response(releaseJson([{ tag_name: "b2000", assets: [{ name: assetName("b2000") }] }]), {
        status: 200,
      }),
  });
  check(
    "build desconocido en la ruta devuelve unknown con última versión",
    unknown.status === "unknown" && unknown.latest === "b2000" && unknown.installed === null,
    JSON.stringify(unknown),
  );
}

{
  const httpError = await checkLlamaUpdate({
    binaryPath: binaryB1500,
    fetcher: async () => new Response("límite", { status: 403 }),
  });
  check(
    "GitHub no-ok devuelve error",
    httpError.status === "error" && httpError.error?.includes("403") === true,
    JSON.stringify(httpError),
  );
}

{
  const offline = await checkLlamaUpdate({
    binaryPath: binaryB1500,
    fetcher: async () => {
      throw new Error("fetch failed");
    },
  });
  check(
    "sin internet devuelve offline sin lanzar",
    offline.status === "offline" && offline.installed === "b1500",
    JSON.stringify(offline),
  );
}

// --- integración con el servidor: estado, SSE, permisos y explorador --------
const home = await mkdtemp(path.join(tmpdir(), "fragua-models-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-models-ws-"));
process.env.FRAGUA_HOME = home;

const fakeBinaryDir = path.join(home, "bin", "b1500-vulkan");
const fakeBinary = path.join(
  fakeBinaryDir,
  process.platform === "win32" ? "llama-server.exe" : "llama-server",
);
await mkdir(fakeBinaryDir, { recursive: true });
await writeFile(fakeBinary, "fake-llama-server");

await writeFile(
  path.join(home, "config.json"),
  JSON.stringify({
    defaultModel: "mock/mock-1",
    workspace,
    autoApprove: true,
    local: { llamaServerPath: fakeBinary },
    providers: [
      {
        id: "mock",
        kind: "openai",
        baseURL: "http://127.0.0.1:8898/v1",
        apiKeyEnv: null,
        models: ["mock-1"],
      },
    ],
  }),
);

let updateCalls = 0;
const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");

const state = new AppState({
  checkLlamaUpdate: async (binaryPath): Promise<LlamaUpdateInfo> => {
    updateCalls++;
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (!binaryPath) {
      return {
        status: "not-installed",
        installed: null,
        latest: null,
        updateAvailable: false,
        checkedAt: new Date().toISOString(),
      };
    }
    const installed = buildFromBinaryPath(binaryPath);
    return {
      status: "available",
      installed,
      latest: "b2000",
      updateAvailable: true,
      checkedAt: new Date().toISOString(),
    };
  },
});
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${PORT}`;

async function req(
  cookie: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, body: parsed };
}

async function register(email: string, name: string, invite?: string) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      name,
      password: "password123",
      ...(invite ? { invite } : {}),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  const cookie = res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return { status: res.status, body, cookie };
}

async function inviteAs(cookie: string, email: string, role: "admin" | "member") {
  const res = await req(cookie, "POST", "/api/users/invites", { email, role });
  return typeof res.body.invite?.token === "string" ? res.body.invite.token : "";
}

function openModelEvents(cookie: string) {
  const ac = new AbortController();
  const events: Record<string, any>[] = [];
  const res = fetch(`${base}/api/models/events`, {
    signal: ac.signal,
    headers: { cookie },
  });
  const done = res
    .then(async (r) => {
      if (!r.body) return;
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!data || data === "{}") continue;
          try {
            events.push(JSON.parse(data) as Record<string, any>);
          } catch {
            // ping
          }
        }
      }
    })
    .catch((err) => {
      if ((err as Error).name !== "AbortError") throw err;
    });
  return {
    events,
    close: async () => {
      ac.abort();
      await done;
    },
  };
}

try {
  // --- estado inicial expuesto en /api/info y /api/models -------------------
  const info0 = await req("", "GET", "/api/info");
  check(
    "GET /api/info expone llamaUpdate idle con build instalado",
    info0.body.llamaUpdate?.status === "idle" &&
      info0.body.llamaUpdate?.installed === "b1500" &&
      info0.body.llamaUpdate?.checkedAt === null,
    JSON.stringify(info0.body.llamaUpdate ?? null),
  );
  const models0 = await req("", "GET", "/api/models");
  check(
    "GET /api/models expone llamaUpdate",
    models0.body.llamaUpdate?.status === "idle" &&
      models0.body.llamaUpdate?.installed === "b1500",
  );

  // --- cuentas: owner, admin y member ---------------------------------------
  const owner = await register("owner@example.com", "Owner");
  check("primer usuario es owner", owner.status === 201 && owner.body.user?.serverRole === "owner");
  const adminInvite = await inviteAs(owner.cookie, "admin@example.com", "admin");
  const admin = await register("admin@example.com", "Admin", adminInvite);
  check("admin invitado creado", admin.status === 201 && admin.body.user?.serverRole === "admin");
  const memberInvite = await inviteAs(owner.cookie, "member@example.com", "member");
  const member = await register("member@example.com", "Member", memberInvite);
  check("member invitado creado", member.status === 201 && member.body.user?.serverRole === "member");

  // --- permisos: solo owner/admin -------------------------------------------
  const memberCheck = await req(member.cookie, "POST", "/api/models/binary/check-update");
  check("member no puede comprobar actualización (403)", memberCheck.status === 403, String(memberCheck.status));
  const anonCheck = await req("", "POST", "/api/models/binary/check-update");
  check("sin sesión no puede comprobar actualización (401)", anonCheck.status === 401, String(anonCheck.status));
  const memberBrowse = await req(member.cookie, "GET", "/api/models/browse");
  check("member no puede explorar archivos (403)", memberBrowse.status === 403, String(memberBrowse.status));
  const anonBrowse = await req("", "GET", "/api/models/browse");
  check("sin sesión no puede explorar archivos (401)", anonBrowse.status === 401, String(anonBrowse.status));

  // --- comprobación manual + SSE ---------------------------------------------
  const sse = openModelEvents(owner.cookie);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const checkRes = await req(owner.cookie, "POST", "/api/models/binary/check-update");
  check(
    "admin/owner comprueba actualización y recibe estado available",
    checkRes.status === 200 &&
      checkRes.body.llamaUpdate?.status === "available" &&
      checkRes.body.llamaUpdate?.latest === "b2000" &&
      checkRes.body.llamaUpdate?.updateAvailable === true,
    JSON.stringify(checkRes.body),
  );
  check("comprobación consultó una sola vez", updateCalls === 1, String(updateCalls));
  const info1 = await req(owner.cookie, "GET", "/api/info");
  check(
    "GET /api/info refleja la actualización disponible",
    info1.body.llamaUpdate?.status === "available" && info1.body.llamaUpdate?.latest === "b2000",
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  await sse.close();
  const updateEvents = sse.events.filter((e) => e.type === "llama_update");
  check(
    "SSE emite llama_update checking y available",
    updateEvents.some((e) => e.update?.status === "checking") &&
      updateEvents.some((e) => e.update?.status === "available" && e.update?.latest === "b2000"),
    updateEvents.map((e) => e.update?.status).join(","),
  );

  // Dos comprobaciones simultáneas se deduplican.
  const [a, b] = await Promise.all([
    req(admin.cookie, "POST", "/api/models/binary/check-update"),
    req(owner.cookie, "POST", "/api/models/binary/check-update"),
  ]);
  check(
    "comprobaciones simultáneas se deduplican",
    a.status === 200 && b.status === 200 && updateCalls === 2,
    `calls=${updateCalls}`,
  );

  // --- explorador de GGUF (solo owner/admin) --------------------------------
  const browseDir = path.join(workspace, "modelos-gguf");
  const subDir = path.join(browseDir, "subcarpeta");
  await mkdir(subDir, { recursive: true });
  const gguf = path.join(browseDir, "modelo-grande.gguf");
  await writeFile(gguf, "GGUF-contenido");
  await writeFile(path.join(browseDir, "mmproj-vision.gguf"), "GGUF-mmproj");
  await writeFile(path.join(browseDir, "notas.txt"), "no es un modelo");

  const listing = await req(
    owner.cookie,
    "GET",
    `/api/models/browse?path=${encodeURIComponent(browseDir)}`,
  );
  const names = (listing.body.entries ?? []).map((e: { name: string }) => e.name);
  check(
    "owner lista carpeta: solo dirs y .gguf con tamaño",
    listing.status === 200 &&
      listing.body.path === browseDir &&
      names.join(",") === "subcarpeta,mmproj-vision.gguf,modelo-grande.gguf",
    `${listing.status} ${names.join(",")}`,
  );
  const big = (listing.body.entries ?? []).find(
    (e: { name: string }) => e.name === "modelo-grande.gguf",
  );
  check(
    "entrada gguf incluye ruta absoluta y tamaño",
    big?.type === "file" &&
      big?.path === gguf &&
      big?.sizeBytes === "GGUF-contenido".length,
    JSON.stringify(big ?? null),
  );
  const dirEntry = (listing.body.entries ?? []).find(
    (e: { name: string }) => e.name === "subcarpeta",
  );
  check("carpeta aparece como dir", dirEntry?.type === "dir" && dirEntry?.path === subDir);
  check(
    "resultado incluye padre, raíces y accesos rápidos",
    listing.body.parent === workspace &&
      Array.isArray(listing.body.roots) &&
      (listing.body.roots as unknown[]).length > 0 &&
      Array.isArray(listing.body.quick) &&
      (listing.body.quick as { label: string }[]).some((q) => q.label === "Workspace"),
    JSON.stringify({ parent: listing.body.parent, quick: listing.body.quick }),
  );

  const adminListing = await req(
    admin.cookie,
    "GET",
    `/api/models/browse?path=${encodeURIComponent(browseDir)}`,
  );
  check("admin también puede explorar archivos (200)", adminListing.status === 200);

  const fromFile = await req(
    owner.cookie,
    "GET",
    `/api/models/browse?path=${encodeURIComponent(gguf)}`,
  );
  check(
    "si la ruta es un archivo abre su carpeta",
    fromFile.status === 200 && fromFile.body.path === browseDir,
    JSON.stringify(fromFile.body.path),
  );

  const missing = await req(
    owner.cookie,
    "GET",
    `/api/models/browse?path=${encodeURIComponent(path.join(browseDir, "no-existe"))}`,
  );
  check(
    "ruta inexistente devuelve 400 con error legible",
    missing.status === 400 && typeof missing.body.error === "string",
    `${missing.status} ${JSON.stringify(missing.body)}`,
  );

  const homeListing = await req(owner.cookie, "GET", "/api/models/browse");
  check(
    "sin ruta abre una carpeta inicial con raíces",
    homeListing.status === 200 &&
      typeof homeListing.body.path === "string" &&
      Array.isArray(homeListing.body.roots),
    `${homeListing.status} ${JSON.stringify(homeListing.body.error ?? homeListing.body.path)}`,
  );
} finally {
  await state.runtime.unloadAll().catch(() => undefined);
  state.close();
  server.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
