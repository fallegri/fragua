import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import {
  assertValidLlamaServer,
  buildFromBinaryPath,
  checkLlamaUpdate,
  isNewerLlamaBuild,
  type FetchLike,
  type LlamaSupervisor,
  type LlamaUpdateInfo,
  type LocalModel,
  type RuntimeStatus,
  type SupervisorOptions,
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

// --- validación del llama-server extraído ------------------------------------
const peHeader = Buffer.from([0x4d, 0x5a]);
const binaryHeader =
  process.platform === "win32"
    ? peHeader
    : process.platform === "darwin"
      ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe])
      : Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const validError = (fn: () => void): string | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return (err as Error).message;
  }
};
{
  const dir = await mkdtemp(path.join(tmpdir(), "fragua-bincheck-"));
  try {
    const padded = (header: Buffer, size: number) => {
      const buf = Buffer.alloc(size);
      header.copy(buf);
      return buf;
    };
    const bigExe = path.join(dir, "big", "llama-server");
    await mkdir(path.dirname(bigExe), { recursive: true });
    await writeFile(bigExe, padded(binaryHeader, 1_100_000));
    check("binario extraído válido (>=1 MB con cabecera)", validError(() => assertValidLlamaServer(bigExe)) === null);

    const junk = path.join(dir, "junk");
    await mkdir(junk, { recursive: true });
    const junkExe = path.join(junk, "llama-server.exe");
    await writeFile(junkExe, padded(Buffer.from("NO"), 1_100_000));
    const junkErr = validError(() => assertValidLlamaServer(junkExe));
    check(
      "binario sin cabecera ejecutable se rechaza",
      junkErr !== null && /no es un ejecutable válido/.test(junkErr),
      junkErr ?? "",
    );

    const smallDir = path.join(dir, "small");
    await mkdir(smallDir, { recursive: true });
    const smallExe = path.join(smallDir, "llama-server.exe");
    await writeFile(smallExe, padded(binaryHeader, 10240));
    const smallErr = validError(() => assertValidLlamaServer(smallExe));
    check(
      "exe pequeño sin DLL compañera se rechaza",
      smallErr !== null && /parece inválido \(10240 bytes\)/.test(smallErr),
      smallErr ?? "",
    );

    if (process.platform === "win32") {
      const launcherDir = path.join(dir, "launcher");
      await mkdir(launcherDir, { recursive: true });
      const launcherExe = path.join(launcherDir, "llama-server.exe");
      const implDll = path.join(launcherDir, "llama-server-impl.dll");
      await writeFile(launcherExe, padded(peHeader, 10240));
      await writeFile(implDll, padded(peHeader, 1_050_000));
      check(
        "lanzador de Windows de 10 KB con llama-server-impl.dll se acepta",
        validError(() => assertValidLlamaServer(launcherExe)) === null,
        validError(() => assertValidLlamaServer(launcherExe)) ?? "",
      );
      await writeFile(implDll, Buffer.alloc(512));
      const brokenImplErr = validError(() => assertValidLlamaServer(launcherExe));
      check(
        "lanzador con DLL compañera corrupta se rechaza",
        brokenImplErr !== null && /llama-server-impl\.dll/.test(brokenImplErr),
        brokenImplErr ?? "",
      );
      await writeFile(implDll, padded(peHeader, 512));
      const tinyImplErr = validError(() => assertValidLlamaServer(launcherExe));
      check(
        "lanzador con DLL compañera demasiado pequeña se rechaza",
        tinyImplErr !== null && /parece inválido/.test(tinyImplErr),
        tinyImplErr ?? "",
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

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
const nextBinaryDir = path.join(home, "bin", "b2000-vulkan");
const nextBinary = path.join(
  nextBinaryDir,
  process.platform === "win32" ? "llama-server.exe" : "llama-server",
);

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
let installCalls = 0;
let beforeExtractCalls = 0;
let releaseInstall: (() => void) | null = null;
const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");

class FakeSupervisor {
  status: RuntimeStatus = { state: "idle", log: [] };
  loadCalls = 0;
  unloadCalls = 0;
  lastOpts: Record<string, unknown> = {};
  private binaryPath?: string;

  constructor(
    private readonly opts: SupervisorOptions,
    private readonly mode: "main" | "helper",
  ) {}

  get running(): boolean {
    return this.status.state === "ready" || this.status.state === "loading";
  }

  resolveBinary(): string {
    return this.binaryPath ?? fakeBinary;
  }

  setBinaryPath(binaryPath?: string): void {
    this.binaryPath = binaryPath;
  }

  async load(model: LocalModel, loadOpts: Record<string, unknown> = {}): Promise<RuntimeStatus> {
    this.loadCalls++;
    this.lastOpts = loadOpts;
    this.status = {
      state: "loading",
      modelId: model.id,
      modelLabel: model.label,
      port: typeof loadOpts.port === "number" ? loadOpts.port : 8133,
      pid: this.mode === "main" ? 5555 : 5556,
      startedAt: new Date().toISOString(),
      context: typeof loadOpts.context === "number" ? loadOpts.context : model.context,
      ngl: this.mode === "main" ? 99 : 0,
      log: [],
    };
    this.opts.onStatus?.(this.status);
    this.status = {
      ...this.status,
      state: "ready",
      baseURL: "http://127.0.0.1:1/v1",
    };
    this.opts.onStatus?.(this.status);
    return this.status;
  }

  async unload(): Promise<void> {
    this.unloadCalls++;
    this.status = { state: "idle", log: this.status.log };
    this.opts.onStatus?.(this.status);
  }
}

let fakeMain: FakeSupervisor | undefined;
let fakeHelper: FakeSupervisor | undefined;

const state = new AppState({
  createSupervisor: (opts) => {
    fakeMain = new FakeSupervisor(opts, "main");
    return fakeMain as unknown as LlamaSupervisor;
  },
  createHelperSupervisor: (opts) => {
    fakeHelper = new FakeSupervisor(opts, "helper");
    return fakeHelper as unknown as LlamaSupervisor;
  },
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
    if (installed === "b2000") {
      return {
        status: "up-to-date",
        installed,
        latest: "b2000",
        updateAvailable: false,
        checkedAt: new Date().toISOString(),
      };
    }
    return {
      status: "available",
      installed,
      latest: "b2000",
      updateAvailable: true,
      checkedAt: new Date().toISOString(),
    };
  },
  installLlama: async (_home, backend, onLog, options) => {
    installCalls++;
    options.onProgress?.({ phase: "resolving", backend });
    options.onProgress?.({
      phase: "downloading",
      backend,
      version: "b2000",
      asset: "llama-b2000-bin.zip",
      received: 40,
      total: 100,
      progress: 0.4,
    });
    onLog("fake: descargando llama.cpp");
    await new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    options.onProgress?.({
      phase: "extracting",
      backend,
      version: "b2000",
      asset: "llama-b2000-bin.zip",
      progress: 1,
    });
    await options.beforeExtract?.();
    beforeExtractCalls++;
    await mkdir(nextBinaryDir, { recursive: true });
    await writeFile(nextBinary, "fake-llama-server-b2000");
    options.onProgress?.({
      phase: "done",
      backend,
      version: "b2000",
      asset: "llama-b2000-bin.zip",
      progress: 1,
    });
    return nextBinary;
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

  // --- estado de GPU (solo lectura) -----------------------------------------
  const gpuRes = await req(member.cookie, "GET", "/api/gpu");
  check(
    "member lee GET /api/gpu con usage (o null si no hay nvidia-smi)",
    gpuRes.status === 200 && "usage" in gpuRes.body,
    JSON.stringify(gpuRes.body).slice(0, 140),
  );

  // --- permisos y parada del servicio ---------------------------------------
  const memberStop = await req(member.cookie, "POST", "/api/models/stop");
  check("member no puede parar el servicio (403)", memberStop.status === 403, String(memberStop.status));
  const anonStop = await req("", "POST", "/api/models/stop");
  check("sin sesión no puede parar el servicio (401)", anonStop.status === 401, String(anonStop.status));
  const ownerStop = await req(owner.cookie, "POST", "/api/models/stop");
  check(
    "owner para el servicio (200)",
    ownerStop.status === 200 && ownerStop.body.ok === true,
    JSON.stringify(ownerStop.body),
  );
  const afterStop = await req(owner.cookie, "GET", "/api/models");
  check(
    "parar servicio deja principal y ayudante idle",
    afterStop.body.runtime?.state === "idle" && afterStop.body.helper?.state === "idle",
    JSON.stringify({ runtime: afterStop.body.runtime?.state, helper: afterStop.body.helper?.state }),
  );

  // --- modelos activos antes de actualizar: se detienen y se reinician -------
  const activeFile = path.join(workspace, "modelo-activo.gguf");
  await writeFile(activeFile, "GGUF-modelo-activo");
  const importedRes = await req(owner.cookie, "POST", "/api/models/import", {
    path: activeFile,
    label: "Modelo activo",
  });
  const importedId = String(importedRes.body.model?.id ?? "");
  check(
    "importar GGUF para probar el reinicio tras actualizar",
    importedRes.status === 200 && Boolean(importedId),
    JSON.stringify(importedRes.body),
  );
  const loadMainRes = await req(owner.cookie, "POST", `/api/models/${importedId}/load`);
  check("cargar principal antes de actualizar (202)", loadMainRes.status === 202, String(loadMainRes.status));
  const waitReady = async (key: "runtime" | "helper") => {
    const until = Date.now() + 3000;
    while (Date.now() < until) {
      const res = await req(owner.cookie, "GET", "/api/models");
      if (res.body[key]?.state === "ready") return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  };
  check("principal listo antes de actualizar", await waitReady("runtime"));
  const helperSave = await req(owner.cookie, "PUT", "/api/models/helper/config", {
    modelId: importedId,
    context: 2048,
    threads: 1,
    port: 8125,
    autostart: false,
  });
  const loadHelperRes = await req(owner.cookie, "POST", "/api/models/helper/load");
  check(
    "ayudante configurado y cargado antes de actualizar",
    helperSave.status === 200 && loadHelperRes.status === 202 && (await waitReady("helper")),
    `${helperSave.status}/${loadHelperRes.status}`,
  );

  // --- instalación/actualización con progreso y SSE -------------------------
  const mainLoadsBefore = fakeMain?.loadCalls ?? 0;
  const mainUnloadsBefore = fakeMain?.unloadCalls ?? 0;
  const helperLoadsBefore = fakeHelper?.loadCalls ?? 0;
  const helperUnloadsBefore = fakeHelper?.unloadCalls ?? 0;
  const installSse = openModelEvents(owner.cookie);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const installStart = await req(owner.cookie, "POST", "/api/models/binary/install", {
    backend: "vulkan",
  });
  check(
    "owner inicia instalación (202 started)",
    installStart.status === 202 && installStart.body.started === true,
    JSON.stringify(installStart),
  );
  const during = await req(admin.cookie, "GET", "/api/models");
  check(
    "durante la instalación /api/models expone fase downloading y progreso",
    during.body.llamaInstall?.phase === "downloading" &&
      during.body.llamaInstall?.progress === 0.4 &&
      during.body.llamaInstall?.received === 40 &&
      during.body.llamaInstall?.total === 100 &&
      during.body.llamaInstall?.version === "b2000",
    JSON.stringify(during.body.llamaInstall ?? null),
  );
  const infoDuring = await req(member.cookie, "GET", "/api/info");
  check(
    "durante la instalación /api/info expone llamaInstall",
    infoDuring.body.llamaInstall?.phase === "downloading" &&
      infoDuring.body.llamaInstall?.progress === 0.4,
    JSON.stringify(infoDuring.body.llamaInstall ?? null),
  );
  const duplicateInstall = await req(owner.cookie, "POST", "/api/models/binary/install", {
    backend: "vulkan",
  });
  check(
    "segunda instalación simultánea devuelve 409",
    duplicateInstall.status === 409 && typeof duplicateInstall.body.error === "string",
    `${duplicateInstall.status} ${JSON.stringify(duplicateInstall.body)}`,
  );
  const loadDuring = await req(owner.cookie, "POST", "/api/models/mock/load");
  check(
    "cargar modelo durante la instalación devuelve 409",
    loadDuring.status === 409 && typeof loadDuring.body.error === "string",
    `${loadDuring.status} ${JSON.stringify(loadDuring.body)}`,
  );

  releaseInstall?.();
  const deadline = Date.now() + 4000;
  let finalInstall: Record<string, any> = {};
  while (Date.now() < deadline) {
    const res = await req(owner.cookie, "GET", "/api/info");
    finalInstall = res.body;
    if (finalInstall.llamaInstall?.phase === "done" || finalInstall.llamaInstall?.phase === "error") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  check(
    "instalación termina en done con versión, backend y modelos reiniciados",
    finalInstall.llamaInstall?.phase === "done" &&
      finalInstall.llamaInstall?.version === "b2000" &&
      finalInstall.llamaInstall?.backend === "vulkan" &&
      finalInstall.llamaInstall?.progress === 1 &&
      finalInstall.llamaInstall?.restarted === true,
    JSON.stringify(finalInstall.llamaInstall ?? null),
  );
  const afterRestart = await req(owner.cookie, "GET", "/api/models");
  check(
    "tras actualizar se recargan principal y ayudante con el mismo modelo",
    afterRestart.body.runtime?.state === "ready" &&
      afterRestart.body.runtime?.modelId === importedId &&
      afterRestart.body.helper?.state === "ready" &&
      afterRestart.body.helper?.modelId === importedId &&
      fakeMain?.unloadCalls === mainUnloadsBefore + 1 &&
      fakeMain?.loadCalls === mainLoadsBefore + 1 &&
      fakeHelper?.unloadCalls === helperUnloadsBefore + 1 &&
      fakeHelper?.loadCalls === helperLoadsBefore + 1,
    JSON.stringify({
      runtime: afterRestart.body.runtime,
      helper: afterRestart.body.helper,
      main: { loads: fakeMain?.loadCalls, unloads: fakeMain?.unloadCalls },
      helperFake: { loads: fakeHelper?.loadCalls, unloads: fakeHelper?.unloadCalls },
    }),
  );
  check(
    "el ayudante se reinicia con su contexto/puerto configurados",
    fakeHelper?.lastOpts.context === 2048 &&
      fakeHelper?.lastOpts.port === 8125 &&
      fakeHelper?.lastOpts.threads === 1,
    JSON.stringify(fakeHelper?.lastOpts ?? null),
  );
  check(
    "instalación detiene modelos antes de extraer y actualiza binario/config",
    beforeExtractCalls === 1 &&
      state.config.local.llamaServerPath === nextBinary &&
      finalInstall.binary === nextBinary,
    JSON.stringify({
      beforeExtractCalls,
      installCalls,
      configPath: state.config.local.llamaServerPath,
      binary: finalInstall.binary,
    }),
  );

  await new Promise((resolve) => setTimeout(resolve, 80));
  await installSse.close();
  const installEvents = installSse.events.filter((e) => e.type === "llama_install");
  const phases = installEvents.map((e) => e.install?.phase).join(",");
  check(
    "SSE emite llama_install con fases resolving/downloading/extracting/restarting/done",
    ["resolving", "downloading", "extracting", "restarting", "done"].every((phase) =>
      installEvents.some((e) => e.install?.phase === phase),
    ),
    phases,
  );
  check(
    "SSE incluye progreso de descarga (40 de 100)",
    installEvents.some(
      (e) =>
        e.install?.phase === "downloading" &&
        e.install?.progress === 0.4 &&
        e.install?.received === 40 &&
        e.install?.total === 100,
    ),
  );
  const updateDeadline = Date.now() + 2000;
  let afterInstallUpdate: Record<string, any> = {};
  while (Date.now() < updateDeadline) {
    const res = await req(owner.cookie, "GET", "/api/info");
    afterInstallUpdate = res.body.llamaUpdate ?? {};
    if (afterInstallUpdate.installed === "b2000") break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  check(
    "tras instalar se recompueba la actualización con el build b2000",
    afterInstallUpdate.installed === "b2000" && afterInstallUpdate.status === "up-to-date",
    JSON.stringify(afterInstallUpdate),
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
