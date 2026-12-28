import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { defaultHelperConfig, normalizeHelperConfig } from "@fragua/core";
import {
  CATALOG,
  ModelStore,
  RuntimeManager,
  buildLlamaArgs,
  defaultHelperThreads,
  detectLanAddress,
  endpointForPort,
  isLoopbackURL,
  isPrivateIPv4,
  listLanAddresses,
  mmprojFile,
  modelsDir,
  pickLanAddress,
  resolveLanIP,
  type InterfaceMap,
  type LlamaSupervisor,
  type LocalModel,
  type RuntimeEvent,
  type RuntimeStatus,
  type SupervisorOptions,
} from "@fragua/runtime";

const home = await mkdtemp(path.join(tmpdir(), "fragua-runtime-"));
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

try {
  // --- catálogo -----------------------------------------------------------
  const vl = CATALOG.find((m) => m.id === "qwen3-vl-4b-q4");
  check("catálogo: Qwen3-VL 4B presente", Boolean(vl));
  check("catálogo: declara visión", vl?.vision === true);
  check("catálogo: incluye mmproj", Boolean(vl?.mmprojFile?.toLowerCase().includes("mmproj")));

  // --- args de llama-server ----------------------------------------------
  const baseArgs = buildLlamaArgs({
    model: "C:\\models\\qwen.gguf",
    port: 8123,
    context: 8192,
    ngl: 99,
  });
  check("args: usa --model", baseArgs.includes("--model"));
  check("args: usa --jinja (tool calling)", baseArgs.includes("--jinja"));
  check("args: sin mmproj no lo añade", !baseArgs.includes("--mmproj"));

  const mmArgs = buildLlamaArgs({
    model: "C:\\models\\qwen.gguf",
    mmproj: "C:\\models\\mmproj.gguf",
    port: 8123,
    context: 8192,
    ngl: 99,
  });
  const mmAt = mmArgs.indexOf("--mmproj");
  check(
    "args: añade --mmproj con su ruta",
    mmAt >= 0 && mmArgs[mmAt + 1] === "C:\\models\\mmproj.gguf",
  );
  check("args: sin threads no añade --threads", !baseArgs.includes("--threads"));

  const helperArgs = buildLlamaArgs({
    model: "C:\\models\\qwen.gguf",
    port: 8124,
    context: 4096,
    ngl: 0,
    threads: 4,
  });
  const nglAt = helperArgs.indexOf("-ngl");
  const threadsAt = helperArgs.indexOf("--threads");
  check(
    "args ayudante: -ngl 0",
    nglAt >= 0 && helperArgs[nglAt + 1] === "0",
    helperArgs.join(" "),
  );
  check(
    "args ayudante: --threads 4",
    threadsAt >= 0 && helperArgs[threadsAt + 1] === "4",
  );
  check("args ayudante: sin mmproj", !helperArgs.includes("--mmproj"));
  check(
    "args: por defecto escucha solo en loopback",
    baseArgs[baseArgs.indexOf("--host") + 1] === "127.0.0.1",
  );
  const lanArgs = buildLlamaArgs({
    model: "C:\\models\\qwen.gguf",
    port: 8123,
    context: 8192,
    ngl: 99,
    host: "0.0.0.0",
  });
  check(
    "args: host explícito 0.0.0.0 para publicar en LAN",
    lanArgs[lanArgs.indexOf("--host") + 1] === "0.0.0.0",
  );

  // --- detección de IP de LAN ---------------------------------------------
  const ifaces = (
    entries: Record<string, { address: string; internal?: boolean; family?: string }[]>,
  ): InterfaceMap =>
    Object.fromEntries(
      Object.entries(entries).map(([name, list]) => [
        name,
        list.map((net) => ({
          address: net.address,
          netmask: "255.255.255.0",
          family: net.family ?? "IPv4",
          mac: "00:00:00:00:00:00",
          internal: net.internal ?? false,
          cidr: `${net.address}/24`,
        })),
      ]),
    ) as unknown as InterfaceMap;
  const mixed = ifaces({
    "Loopback Pseudo-Interface 1": [{ address: "127.0.0.1", internal: true }],
    "vEthernet (WSL)": [{ address: "172.24.16.1" }],
    "vEthernet (Docker)": [{ address: "172.17.0.1" }],
    "Wi-Fi": [{ address: "192.168.1.50" }],
    Ethernet: [{ address: "169.254.10.20" }],
  });
  check(
    "red: elige la IPv4 privada física y evita WSL/Docker/APIPA",
    pickLanAddress(mixed) === "192.168.1.50",
    String(pickLanAddress(mixed)),
  );
  check(
    "red: lista IPv4 utilizables por preferencia sin duplicados",
    JSON.stringify(listLanAddresses(mixed)) ===
      JSON.stringify(["192.168.1.50", "172.24.16.1", "172.17.0.1"]),
    JSON.stringify(listLanAddresses(mixed)),
  );
  const publicOnly = ifaces({ eth0: [{ address: "203.0.113.7" }] });
  check(
    "red: si solo hay IPv4 pública la usa como último recurso",
    pickLanAddress(publicOnly) === "203.0.113.7",
  );
  check(
    "red: sin IPv4 externa no publica IP",
    pickLanAddress(ifaces({ lo: [{ address: "127.0.0.1", internal: true }] })) ===
      undefined,
  );
  check("red: 192.168.x.x es privada", isPrivateIPv4("192.168.1.50"));
  check("red: 172.16-31 es privada", isPrivateIPv4("172.20.1.1"));
  check("red: 172.32 no es privada", !isPrivateIPv4("172.32.1.1"));
  check(
    "red: FRAGUA_LAN_IP fuerza una IP concreta",
    resolveLanIP(undefined, { FRAGUA_LAN_IP: "10.0.0.9" }) === "10.0.0.9",
  );
  check(
    "red: FRAGUA_LAN_IP=off desactiva la publicación LAN",
    resolveLanIP(undefined, { FRAGUA_LAN_IP: "off" }) === undefined &&
      detectLanAddress({ FRAGUA_LAN_IP: "off" }) === undefined,
  );
  check(
    "red: FRAGUA_LAN_IP=127.0.0.1 no publica loopback (cae a detección)",
    resolveLanIP(undefined, { FRAGUA_LAN_IP: "127.0.0.1" }) !== "127.0.0.1",
  );
  check(
    "red: lanIp null desactiva aunque haya env",
    resolveLanIP(null, { FRAGUA_LAN_IP: "10.0.0.9" }) === undefined,
  );
  const lanEndpoint = endpointForPort(8123, "192.168.1.50");
  check(
    "red: endpoint publicado usa la IP de LAN y loopback interno",
    lanEndpoint.host === "0.0.0.0" &&
      lanEndpoint.baseURL === "http://192.168.1.50:8123/v1" &&
      lanEndpoint.localURL === "http://127.0.0.1:8123/v1" &&
      !isLoopbackURL(lanEndpoint.baseURL) &&
      isLoopbackURL(lanEndpoint.localURL),
    JSON.stringify(lanEndpoint),
  );
  const localEndpoint = endpointForPort(8123);
  check(
    "red: sin IP de LAN el endpoint queda en loopback",
    localEndpoint.host === "127.0.0.1" &&
      localEndpoint.baseURL === localEndpoint.localURL &&
      localEndpoint.baseURL === "http://127.0.0.1:8123/v1",
    JSON.stringify(localEndpoint),
  );

  // --- config del ayudante -------------------------------------------------
  const helperDefaults = defaultHelperConfig();
  const logical = Math.max(1, availableParallelism());
  check("helper config: contexto 4096", helperDefaults.context === 4096);
  check("helper config: puerto 8124", helperDefaults.port === 8124);
  check("helper config: autostart desactivado", helperDefaults.autostart === false);
  check(
    "helper config: hilos = mitad de lógicos",
    helperDefaults.threads === Math.max(1, Math.floor(logical / 2)) &&
      defaultHelperThreads() === helperDefaults.threads,
    `${helperDefaults.threads} de ${logical}`,
  );
  const normalized = normalizeHelperConfig({
    modelId: "  ",
    context: 1,
    threads: 0,
    port: 80,
    autostart: true,
  });
  check(
    "helper config: normaliza inválidos a defaults",
    normalized.modelId === undefined &&
      normalized.context === 4096 &&
      normalized.threads === helperDefaults.threads &&
      normalized.port === 8124 &&
      normalized.autostart === true,
    JSON.stringify(normalized),
  );
  const normalizedOk = normalizeHelperConfig({
    modelId: " qwen ",
    context: 2048,
    threads: 2,
    port: 8130,
    autostart: false,
  });
  check(
    "helper config: respeta valores válidos",
    normalizedOk.modelId === "qwen" &&
      normalizedOk.context === 2048 &&
      normalizedOk.threads === 2 &&
      normalizedOk.port === 8130 &&
      normalizedOk.autostart === false,
  );

  // --- mmprojFile ---------------------------------------------------------
  const hfModel: LocalModel = {
    id: "vis",
    label: "vis",
    repo: "Qwen/Qwen3-VL-4B-Instruct-GGUF",
    file: "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
    mmprojFile: "mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf",
    context: 8192,
    vision: true,
  };
  check(
    "rutas: mmproj descargado en models/<id>/",
    mmprojFile(home, hfModel) ===
      path.join(modelsDir(home), "vis", "mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf"),
  );
  const importedModel: LocalModel = { ...hfModel, mmprojFile: undefined, mmprojPath: "D:\\x\\mm.gguf" };
  check("rutas: mmproj importado usa su ruta", mmprojFile(home, importedModel) === "D:\\x\\mm.gguf");
  check("rutas: sin mmproj devuelve undefined", mmprojFile(home, { ...hfModel, mmprojFile: undefined }) === undefined);

  // --- ModelStore: el mmproj forma parte de "descargado" ------------------
  const main = path.join(modelsDir(home), "vis", path.basename(hfModel.file));
  const mm = mmprojFile(home, hfModel)!;
  await mkdir(path.dirname(main), { recursive: true });
  await writeFile(main, "GGUF-model");
  await writeFile(mm, "GGUF-mmproj");
  const mainSize = (await stat(main)).size;
  const mmSize = (await stat(mm)).size;

  const store = new ModelStore(home);
  store.upsert({ ...hfModel, sizeBytes: mainSize, mmprojSizeBytes: mmSize });
  let listed = store.get("vis");
  check("store: modelo + mmproj = descargado", listed?.downloaded === true, listed?.error ?? "");
  check("store: sin mmprojMissing", listed?.mmprojMissing === false);

  await rm(mm, { force: true });
  listed = store.get("vis");
  check("store: sin mmproj no está listo", listed?.downloaded === false);
  check("store: marca mmprojMissing", listed?.mmprojMissing === true);
  check(
    "store: error explica el mmproj",
    /mmproj/i.test(listed?.error ?? ""),
    listed?.error ?? "",
  );

  // --- importar GGUF + mmproj existentes ----------------------------------
  const imported = path.join(home, "imported.gguf");
  const importedMm = path.join(home, "imported-mmproj.gguf");
  await writeFile(imported, "GGUF-imported");
  await writeFile(importedMm, "GGUF-imported-mmproj");
  const manager = new RuntimeManager({ home });
  const model = await manager.importModel({ path: imported, mmprojPath: importedMm });
  check("import: marca visión", model.vision === true);
  check("import: guarda mmprojPath", model.mmprojPath === path.resolve(importedMm));
  check("import: queda descargado", manager.get(model.id)?.downloaded === true);

  let missingError = "";
  try {
    await manager.importModel({ path: imported, mmprojPath: path.join(home, "nope.gguf") });
  } catch (err) {
    missingError = (err as Error).message;
  }
  check("import: error claro si falta el mmproj", /No existe el mmproj/.test(missingError), missingError);

  // --- RuntimeManager dual con supervisor falso ----------------------------
  let capturedHelperOpts: SupervisorOptions | undefined;
  let capturedLoad = "";
  const fakeHelper = {
    status: { state: "idle", log: [] } as RuntimeStatus,
    get running() {
      return this.status.state === "ready" || this.status.state === "loading";
    },
    async load(model: LocalModel, loadOpts: {
      ngl?: number;
      context?: number;
      threads?: number;
      includeMmproj?: boolean;
      port?: number;
    } = {}) {
      capturedLoad = JSON.stringify(loadOpts);
      this.status = {
        state: "ready",
        modelId: model.id,
        port: loadOpts.port,
        baseURL: "http://127.0.0.1:1/v1",
        log: ["fake listo"],
      };
      return this.status;
    },
    async unload() {
      this.status = { state: "idle", log: this.status.log };
    },
    setBinaryPath() {},
    resolveBinary: () => "fake-llama-server",
  };
  const dual = new RuntimeManager({
    home,
    createHelperSupervisor: (opts) => {
      capturedHelperOpts = opts;
      return fakeHelper as unknown as LlamaSupervisor;
    },
  });
  check(
    "dual: supervisor ayudante sin GPU y con log propio",
    capturedHelperOpts?.ngl === 0 &&
      capturedHelperOpts?.port === 8124 &&
      capturedHelperOpts?.context === 4096,
  );
  const dualEvents: RuntimeEvent[] = [];
  dual.on((event) => dualEvents.push(event));
  await dual.loadHelper(model.id, { context: 2048, threads: 3, port: 8125 });
  check(
    "dual: loadHelper fuerza -ngl 0 y sin mmproj",
    capturedLoad ===
      JSON.stringify({
        ngl: 0,
        includeMmproj: false,
        context: 2048,
        threads: 3,
        port: 8125,
      }),
    capturedLoad,
  );
  check("dual: estado del ayudante ready", dual.helperStatus().state === "ready");
  check("dual: el principal sigue idle", dual.status().state === "idle");
  check(
    "dual: emite helper_status",
    dualEvents.some(
      (e) => e.type === "helper_status" && e.status.state === "ready",
    ),
  );
  await dual.unloadAll();
  check(
    "dual: unloadAll descarga el ayudante",
    dual.helperStatus().state === "idle" && fakeHelper.status.state === "idle",
  );

  let unknownHelperError = "";
  try {
    await dual.loadHelper("no-existe");
  } catch (err) {
    unknownHelperError = (err as Error).message;
  }
  check(
    "dual: modelo desconocido deja error claro",
    /Modelo desconocido/.test(unknownHelperError),
    unknownHelperError,
  );

  // --- cancelar carga principal durante loading ----------------------------
  let mainOpts: SupervisorOptions | undefined;
  let rejectLoad: (() => void) | null = null;
  const fakeMain = {
    status: { state: "idle", log: [] } as RuntimeStatus,
    get running() {
      return this.status.state === "ready" || this.status.state === "loading";
    },
    resolveBinary: () => "fake-llama-server",
    setBinaryPath() {},
    async load(m: LocalModel) {
      this.status = {
        state: "loading",
        modelId: m.id,
        modelLabel: m.label,
        pid: 4321,
        startedAt: new Date().toISOString(),
        context: 4096,
        ngl: 99,
        log: [],
      };
      mainOpts?.onStatus?.(this.status);
      await new Promise<void>((_, reject) => {
        rejectLoad = () => reject(new Error("llama-server se cerró durante la carga"));
      });
      this.status = {
        ...this.status,
        state: "ready",
        baseURL: "http://127.0.0.1:9/v1",
      };
      mainOpts?.onStatus?.(this.status);
      return this.status;
    },
    async unload() {
      const reject = rejectLoad;
      rejectLoad = null;
      if (reject) reject();
      this.status = { state: "idle", log: this.status.log };
      mainOpts?.onStatus?.(this.status);
    },
  };
  const cancelManager = new RuntimeManager({
    home,
    createSupervisor: (opts) => {
      mainOpts = opts;
      return fakeMain as unknown as LlamaSupervisor;
    },
  });
  const cancelEvents: RuntimeEvent[] = [];
  cancelManager.on((event) => cancelEvents.push(event));
  const pendingLoad = cancelManager.load(model.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  check(
    "principal: estado loading expone pid, contexto, ngl y startedAt",
    cancelManager.status().state === "loading" &&
      cancelManager.status().pid === 4321 &&
      cancelManager.status().context === 4096 &&
      cancelManager.status().ngl === 99 &&
      Boolean(cancelManager.status().startedAt),
    JSON.stringify(cancelManager.status()),
  );
  check(
    "principal: emite status loading con metadatos",
    cancelEvents.some(
      (event) =>
        event.type === "status" &&
        event.status.state === "loading" &&
        event.status.pid === 4321,
    ),
  );
  await cancelManager.unload();
  const cancelled = await pendingLoad;
  check(
    "principal: cancelar durante loading deja idle (no error)",
    cancelled.state === "idle" && cancelManager.status().state === "idle",
    JSON.stringify(cancelled),
  );
  check(
    "principal: emite status idle final",
    cancelEvents.some((event) => event.type === "status" && event.status.state === "idle"),
  );
} finally {
  await rm(home, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} fallo(s)`);
  process.exit(1);
}
console.log("\ntodo correcto");
