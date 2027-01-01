import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import {
  FairQueue,
  OpenAIProvider,
  type QueueLease,
  type QueueSnapshot,
} from "@fragua/core";
import {
  buildLlamaArgs,
  estimateParallelResources,
  resolveLoadContext,
  validateParallelBudget,
} from "@fragua/runtime";
import { startMockLlm, type MockLlmDecision, type MockLlmPayload } from "./mock-llm.js";

const LLM_PORT = 8897;
const API_PORT = 7319;
const base = `http://127.0.0.1:${API_PORT}`;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failures++;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 4000,
  intervalMs = 25,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return false;
}

// --- 1. FairQueue (semáforo justo FIFO, cancelación y límites) --------------

{
  let changeEvents = 0;
  const queue = new FairQueue(() => {
    changeEvents++;
  });
  queue.ensureLane("local", 1);
  const updates: { lane: string; state: string; position: number; active: number }[] = [];
  const a = await queue.acquire({
    lane: "local",
    meta: { label: "A" },
    onUpdate: (u) => updates.push({ lane: u.lane, state: u.state, position: u.position, active: u.active }),
  });
  check("queue: A obtiene la ranura al instante", a.lane === "local" && queue.status().lanes.local?.active === 1);

  const bAc = new AbortController();
  const bPromise = queue.acquire({
    lane: "local",
    meta: { label: "B" },
    signal: bAc.signal,
    onUpdate: (u) => updates.push({ lane: u.lane, state: u.state, position: u.position, active: u.active }),
  });
  const cPromise = queue.acquire({
    lane: "local",
    meta: { label: "C" },
    onUpdate: (u) => updates.push({ lane: u.lane, state: u.state, position: u.position, active: u.active }),
  });
  await sleep(0);
  let snap = queue.status();
  check(
    "queue: B y C esperan en FIFO",
    snap.lanes.local?.active === 1 &&
      snap.lanes.local?.queued === 2 &&
      snap.lanes.local?.entries.map((e) => e.meta.label).join(",") === "B,C",
    JSON.stringify(snap.lanes.local?.entries.map((e) => e.meta.label)),
  );
  check(
    "queue: posición visible en onUpdate",
    updates.some((u) => u.state === "queued" && u.position === 1) &&
      updates.some((u) => u.state === "queued" && u.position === 2),
  );

  // Cancelar B mientras espera: se rechaza con AbortError y C sube a posición 1.
  bAc.abort();
  let abortErr: Error | null = null;
  try {
    await bPromise;
  } catch (err) {
    abortErr = err as Error;
  }
  check(
    "queue: cancelar en espera rechaza con AbortError",
    abortErr?.name === "AbortError" && /cancelada en cola/.test(abortErr?.message ?? ""),
    abortErr?.message ?? "",
  );
  snap = queue.status();
  check(
    "queue: al cancelar B, C pasa a posición 1",
    snap.lanes.local?.queued === 1 &&
      snap.lanes.local?.entries[0]?.meta.label === "C" &&
      updates.some((u) => u.state === "update" && u.position === 1),
  );

  const dPromise = queue.acquire({ lane: "local", meta: { label: "D" } });
  const releasedA = queue.status().lanes.local?.activeEntries[0]?.meta.label;
  check("queue: A es la entrada activa", releasedA === "A");
  let cLease: QueueLease | undefined;
  const cStarted = cPromise.then((lease) => {
    cLease = lease;
    return lease;
  });
  // Aún con D en cola, liberar A debe promover a C (FIFO), no a D.
  a.release();
  await sleep(0);
  await cStarted;
  snap = queue.status();
  check(
    "queue: liberar A promueve a C (FIFO) y D sigue esperando",
    snap.lanes.local?.active === 1 &&
      snap.lanes.local?.activeEntries[0]?.meta.label === "C" &&
      snap.lanes.local?.queued === 1 &&
      snap.lanes.local?.entries[0]?.meta.label === "D",
  );

  // Subir el límite drena la cola sin liberar C.
  queue.setLimit("local", 2);
  await sleep(0);
  const dLease = await dPromise;
  snap = queue.status();
  check(
    "queue: subir límite a 2 activa a D",
    snap.lanes.local?.limit === 2 &&
      snap.lanes.local?.active === 2 &&
      snap.lanes.local?.queued === 0,
  );
  cLease!.release();
  dLease.release();
  snap = queue.status();
  check("queue: todo liberado", snap.totalActive === 0 && snap.totalQueued === 0);
  check("queue: emite snapshots por cambio", changeEvents >= 4, String(changeEvents));

  // Cancelación antes de entrar (signal ya abortado).
  const pre = new AbortController();
  pre.abort();
  let preErr: Error | null = null;
  try {
    await queue.acquire({ lane: "local", signal: pre.signal });
  } catch (err) {
    preErr = err as Error;
  }
  check("queue: signal ya abortado se rechaza sin encolar", preErr?.name === "AbortError");
}

// --- 2. Runtime: --parallel, estimación y presupuesto VRAM ------------------

{
  const args1 = buildLlamaArgs({ model: "m.gguf", parallel: 1 });
  const args3 = buildLlamaArgs({ model: "m.gguf", parallel: 3 });
  check(
    "runtime: buildLlamaArgs emite --parallel",
    args1.includes("--parallel") &&
      args1[args1.indexOf("--parallel") + 1] === "1" &&
      args3[args3.indexOf("--parallel") + 1] === "3",
    args3.join(" "),
  );
  const args2Ctx = buildLlamaArgs({ model: "m.gguf", context: 7680, parallel: 2 });
  check(
    "runtime: buildLlamaArgs multiplica ctx-size por ranura",
    args2Ctx[args2Ctx.indexOf("--ctx-size") + 1] === "15360" &&
      args2Ctx[args2Ctx.indexOf("--parallel") + 1] === "2",
    args2Ctx.join(" "),
  );
  const e1 = estimateParallelResources({ modelSizeBytes: 4 * 1024 ** 3, context: 8192, parallel: 1 });
  const e4 = estimateParallelResources({ modelSizeBytes: 4 * 1024 ** 3, context: 8192, parallel: 4 });
  check(
    "runtime: --parallel no duplica pesos, multiplica KV",
    e1.weightsBytes === e4.weightsBytes &&
      e1.kvTotalBytes === e1.kvPerSlotBytes &&
      e4.kvTotalBytes === e1.kvPerSlotBytes * 4 &&
      e4.totalBytes > e1.totalBytes,
    `${e1.totalBytes} -> ${e4.totalBytes}`,
  );
  check(
    "runtime: contexto configurado manda sobre el del modelo",
    resolveLoadContext({ requested: 4096, configured: 8192, model: 16384 }) === 4096 &&
      resolveLoadContext({ configured: 7680, model: 8192 }) === 7680 &&
      resolveLoadContext({ model: 16384 }) === 16384 &&
      resolveLoadContext({}) === 8192,
  );
  const over = validateParallelBudget(
    {
      bestGpu: { backend: "CUDA0", name: "GPU test", totalBytes: 8 * 1024 ** 3, freeBytes: 6 * 1024 ** 3, source: "nvidia-smi" },
      vramBudgetBytes: Math.floor(4 * 1024 ** 3),
    },
    e4,
  );
  const under = validateParallelBudget(
    {
      bestGpu: { backend: "CUDA0", name: "GPU test", totalBytes: 8 * 1024 ** 3, freeBytes: 6 * 1024 ** 3, source: "nvidia-smi" },
      vramBudgetBytes: Math.floor(4 * 1024 ** 3),
    },
    estimateParallelResources({ modelSizeBytes: 1024 ** 3, context: 2048, parallel: 1 }),
  );
  check(
    "runtime: validateParallelBudget detecta exceso y holgura",
    over.ok === false && /excede el presupuesto de VRAM/.test(over.message) && under.ok === true,
    `${over.ok}/${under.ok}`,
  );
}

// --- 3. Setup del servidor con proveedor local + frontier mock ---------------

const home = await mkdtemp(path.join(tmpdir(), "fragua-f5-home-"));
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-f5-ws-"));
process.env.FRAGUA_HOME = home;

const verifyScript = `const fs = require("node:fs");
const got = fs.existsSync("done.txt") ? fs.readFileSync("done.txt", "utf8").trim() : "(missing)";
if (got !== "ok") {
  console.error("AssertionError: se esperaba ok y se obtuvo " + got);
  console.error("    at check (verify.cjs:4:11)");
  process.exit(1);
}
console.log("verify ok");
`;
await writeFile(path.join(workspace, "verify.cjs"), verifyScript, "utf8");
await writeFile(path.join(workspace, "done.txt"), "bad-0\n", "utf8");
let gitWorkspace = true;
try {
  execFileSync("git", ["init", "-q"], { cwd: workspace, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["add", "verify.cjs", "done.txt"], { cwd: workspace, windowsHide: true, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.email=f5@example.test",
      "-c",
      "user.name=Fragua F5",
      "commit",
      "-q",
      "-m",
      "baseline f5",
    ],
    { cwd: workspace, windowsHide: true, stdio: "ignore" },
  );
} catch {
  gitWorkspace = false;
}
check("workspace git inicializado para el diff", gitWorkspace);

await writeFile(
  path.join(home, "config.json"),
  JSON.stringify({
    defaultModel: "local/local-1",
    workspace,
    autoApprove: true,
    local: { parallel: 1, context: 8192 },
    providers: [
      {
        id: "mock",
        kind: "openai",
        baseURL: `http://127.0.0.1:${LLM_PORT}/v1`,
        apiKeyEnv: null,
        models: ["frontier-1"],
      },
    ],
    verify: {
      enabled: true,
      commands: [{ name: "tests", cmd: "node verify.cjs", kind: "test" }],
      useManifestChecks: false,
      timeoutMs: 20_000,
    },
    escalation: { model: "mock/frontier-1" },
    concurrency: { external: 2, helper: 1 },
  }),
);

type MockMode = "fail-twice" | "local-ok" | "chat-only" | "slow";
let mockMode: MockMode = "fail-twice";
let mockDelayMs = 0;
let localStarts = 0;
let mockCalls: { model: string; role: string; content: string }[] = [];

const mock = await startMockLlm(LLM_PORT, {
  decide: async (payload: MockLlmPayload): Promise<MockLlmDecision> => {
    const messages = payload.messages ?? [];
    const last = messages[messages.length - 1];
    const lastText =
      typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
    const modelName = payload.model ?? "";
    if (last?.role === "user") {
      mockCalls.push({ model: modelName, role: last.role, content: lastText });
    }
    if (modelName === "frontier-1") {
      if (last?.role === "user") {
        return {
          toolCall: { name: "write_file", args: { path: "done.txt", content: "ok" } },
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        };
      }
      return { text: "Corregido por frontier.", usage: { prompt_tokens: 5, completion_tokens: 3 } };
    }
    if (modelName === "local-1") {
      if (last?.role === "user") {
        if (mockMode === "slow") {
          await sleep(mockDelayMs);
          return { text: "Respuesta lenta.", usage: { prompt_tokens: 3, completion_tokens: 2 } };
        }
        if (mockMode === "chat-only") {
          return { text: "Solo charla, sin archivos.", usage: { prompt_tokens: 3, completion_tokens: 2 } };
        }
        localStarts++;
        const content = mockMode === "local-ok" ? "ok" : `bad-${localStarts}`;
        return {
          toolCall: { name: "write_file", args: { path: "done.txt", content } },
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        };
      }
      return { text: "Hecho local.", usage: { prompt_tokens: 6, completion_tokens: 2 } };
    }
    return { text: `Modelo desconocido: ${modelName}`, usage: { prompt_tokens: 1, completion_tokens: 1 } };
  },
});

const { AppState } = await import("../apps/server/src/state.js");
const { createApp } = await import("../apps/server/src/routes.js");
const state = new AppState();
// Proveedor local simulado (el runtime real no arranca llama-server en smoke).
state.registry.add(
  new OpenAIProvider("local", `http://127.0.0.1:${LLM_PORT}/v1`, "local"),
  ["local-1"],
  { local: true, label: "Local F5" },
);
const app = createApp(state);
const server = serve({ fetch: app.fetch, port: API_PORT, hostname: "127.0.0.1" });

async function apiJson<T = Record<string, any>>(
  urlPath: string,
  init: RequestInit = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${base}${urlPath}`, init);
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function readSse(res: Response): Promise<{ type: string; [k: string]: unknown }[]> {
  const events: { type: string; [k: string]: unknown }[] = [];
  if (!res.body) return events;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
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
        events.push(JSON.parse(data) as { type: string; [k: string]: unknown });
      } catch {
        // ping
      }
    }
  }
  return events;
}

async function createSession(model = "local/local-1"): Promise<string> {
  const res = await apiJson<{ session: { id: string } }>("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, mode: "build" }),
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`no se pudo crear sesión: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.session.id;
}

async function chat(sessionId: string, text: string) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const events = await readSse(res);
  return { status: res.status, events };
}

async function getQueue(): Promise<QueueSnapshot> {
  const res = await apiJson<{ queue: QueueSnapshot }>("/api/queue");
  return res.data.queue;
}

async function skillDirs(): Promise<string[]> {
  try {
    return (await readdir(path.join(home, "skills"))).sort();
  } catch {
    return [];
  }
}

try {
  // --- 4. APIs F5: info, modelos, cola, auditoría, estimación --------------
  {
    const info = await apiJson<any>("/api/info");
    check(
      "info expone config F5 y cola",
      info.status === 200 &&
        info.data.local?.parallel === 1 &&
        info.data.verify?.enabled === true &&
        info.data.verify?.commands?.[0]?.cmd === "node verify.cjs" &&
        info.data.escalation?.model === "mock/frontier-1" &&
        info.data.concurrency?.external === 2 &&
        info.data.concurrency?.helper === 1 &&
        info.data.queue?.lanes?.local?.limit === 1 &&
        info.data.queue?.lanes?.local?.active === 0 &&
        info.data.queue?.lanes?.external?.limit === 2 &&
        info.data.queue?.lanes?.helper?.limit === 1,
      JSON.stringify({
        local: info.data.local,
        concurrency: info.data.concurrency,
        queue: info.data.queue,
      }),
    );

    const models = await apiJson<any>("/api/models");
    check(
      "models expone proveedor local, cola y concurrencia",
      models.status === 200 &&
        models.data.models?.some((m: any) => m.ref === "local/local-1" && m.local === true) &&
        models.data.models?.some((m: any) => m.ref === "mock/frontier-1") &&
        Boolean(models.data.queue?.lanes) &&
        models.data.concurrency?.external === 2,
    );

    const queueRes = await apiJson<any>("/api/queue");
    check(
      "GET /api/queue devuelve carriles local/helper/external",
      queueRes.status === 200 &&
        ["local", "helper", "external"].every((lane) => Boolean(queueRes.data.queue?.lanes?.[lane])),
    );

    const routing0 = await apiJson<any>("/api/routing/events");
    check(
      "GET /api/routing/events vacío al inicio",
      routing0.status === 200 &&
        Array.isArray(routing0.data.events) &&
        routing0.data.events.length === 0 &&
        routing0.data.stats?.total === 0,
      JSON.stringify(routing0.data),
    );

    const estimate = await apiJson<any>("/api/models/parallel-estimate?parallel=4&context=4096");
    check(
      "GET /api/models/parallel-estimate devuelve estimación y check",
      estimate.status === 200 &&
        estimate.data.estimate?.parallel === 4 &&
        estimate.data.estimate?.context === 4096 &&
        estimate.data.estimate?.kvTotalBytes === estimate.data.estimate?.kvPerSlotBytes * 4 &&
        "check" in estimate.data,
      JSON.stringify(estimate.data).slice(0, 300),
    );
    const estimateUnknown = await apiJson<any>("/api/models/parallel-estimate?modelId=no-existe");
    check("parallel-estimate modelo desconocido da 404", estimateUnknown.status === 404);

    // Validaciones de PATCH /api/config
    const badParallel = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ local: { parallel: 0 } }),
    });
    check("PATCH config rechaza parallel 0", badParallel.status === 400);
    const badHelper = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ local: { helper: { context: 4096 } } }),
    });
    check("PATCH config rechaza local.helper", badHelper.status === 400);
    const badVerify = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ verify: { commands: [{ name: "x", cmd: "echo x", kind: "otro" }] } }),
    });
    check("PATCH config rechaza verify.commands.kind inválido", badVerify.status === 400);
    const badConcurrency = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concurrency: { external: 0 } }),
    });
    check("PATCH config rechaza concurrency.external 0", badConcurrency.status === 400);
    const badField = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ foo: true }),
    });
    check("PATCH config rechaza campo desconocido", badField.status === 400);

    // Cambios válidos: límites del semáforo y config normalizada.
    const patch1 = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        local: { parallel: 3, context: 4096 },
        concurrency: { external: 4, helper: 2 },
      }),
    });
    const infoAfter1 = await apiJson<any>("/api/info");
    check(
      "PATCH config actualiza local.parallel/context y concurrencia",
      patch1.status === 200 &&
        infoAfter1.data.local?.parallel === 3 &&
        infoAfter1.data.local?.context === 4096 &&
        infoAfter1.data.concurrency?.external === 4 &&
        infoAfter1.data.concurrency?.helper === 2 &&
        infoAfter1.data.queue?.lanes?.local?.limit === 3 &&
        infoAfter1.data.queue?.lanes?.external?.limit === 4 &&
        infoAfter1.data.queue?.lanes?.helper?.limit === 2,
      JSON.stringify({
        local: infoAfter1.data.local,
        concurrency: infoAfter1.data.concurrency,
        queue: infoAfter1.data.queue?.lanes,
      }),
    );

    // Borrar y restaurar escalation.model
    const patchEscNull = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ escalation: { model: null } }),
    });
    const infoEscNull = await apiJson<any>("/api/info");
    check(
      "PATCH config permite borrar escalation.model",
      patchEscNull.status === 200 &&
        !("model" in (infoEscNull.data.escalation ?? {})) &&
        infoEscNull.data.escalation?.model === undefined,
      JSON.stringify(infoEscNull.data.escalation),
    );
    const patchEscBack = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ escalation: { model: "mock/frontier-1" } }),
    });
    check(
      "PATCH config restaura escalation.model",
      patchEscBack.status === 200 &&
        (await apiJson<any>("/api/info")).data.escalation?.model === "mock/frontier-1",
    );

    // Restaurar valores usados por el resto del smoke (y probar verify/commands por API).
    const patchBack = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        local: { parallel: 1, context: 8192 },
        concurrency: { external: 2, helper: 1 },
        verify: {
          enabled: true,
          commands: [{ name: "tests", cmd: "node verify.cjs", kind: "test" }],
          useManifestChecks: false,
          timeoutMs: 20000,
        },
      }),
    });
    check("PATCH config restaura valores F5", patchBack.status === 200);

    const savedCfg = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as any;
    check(
      "config.json persiste local/verify/escalation/concurrency",
      savedCfg.local?.parallel === 1 &&
        savedCfg.local?.context === 8192 &&
        savedCfg.verify?.commands?.[0]?.name === "tests" &&
        savedCfg.escalation?.model === "mock/frontier-1" &&
        savedCfg.concurrency?.external === 2,
    );
  }

  // --- 5. Circuit Breaker E2E: 2 fallos locales + escalado + SKILL.md ------
  {
    mockMode = "fail-twice";
    localStarts = 0;
    mockCalls = [];
    const sessionId = await createSession();
    const run = await chat(sessionId, "arregla done.txt para F5 escalado");
    const types = run.events.map((e) => e.type);
    const attempts = run.events.filter((e) => e.type === "attempt");
    const verifyEnds = run.events.filter((e) => e.type === "verify_end");
    const escalations = run.events.filter((e) => e.type === "escalation");
    const skills = run.events.filter((e) => e.type === "skill_saved");
    const done = run.events.find((e) => e.type === "done");
    const errors = run.events.filter((e) => e.type === "error");

    check("CB: chat responde SSE 200", run.status === 200);
    check(
      "CB: 3 intentos (2 local + 1 escalado)",
      attempts.length === 3 &&
        attempts[0]?.phase === "local" &&
        attempts[0]?.attempt === 1 &&
        attempts[0]?.modelRef === "local/local-1" &&
        attempts[1]?.phase === "local" &&
        attempts[1]?.attempt === 2 &&
        attempts[2]?.phase === "escalated" &&
        attempts[2]?.attempt === 3 &&
        attempts[2]?.modelRef === "mock/frontier-1",
      JSON.stringify(attempts),
    );
    check(
      "CB: verificación falla en intentos 1 y 2 y pasa tras escalar",
      verifyEnds.length === 3 &&
        verifyEnds[0]?.ok === false &&
        verifyEnds[0]?.reason === "test_failure" &&
        verifyEnds[1]?.ok === false &&
        verifyEnds[1]?.reason === "test_failure" &&
        verifyEnds[2]?.ok === true &&
        verifyEnds[2]?.reason === "none" &&
        String(verifyEnds[0]?.output ?? "").includes("AssertionError"),
      JSON.stringify(verifyEnds.map((v) => ({ a: v.attempt, ok: v.ok, r: v.reason }))),
    );
    check(
      "CB: evento escalation único con motivo y modelos",
      escalations.length === 1 &&
        escalations[0]?.reason === "test_failure" &&
        escalations[0]?.localAttempts === 2 &&
        escalations[0]?.fromModel === "local/local-1" &&
        escalations[0]?.toModel === "mock/frontier-1",
      JSON.stringify(escalations),
    );
    check("CB: sin eventos error", errors.length === 0, JSON.stringify(errors));
    check(
      "CB: done con usage acumulado",
      types.includes("done") &&
        typeof (done?.usage as any)?.inputTokens === "number" &&
        (done?.usage as any)?.inputTokens > 0 &&
        (done?.usage as any)?.outputTokens > 0,
      JSON.stringify(done),
    );

    // Prompts: reintento con stacktrace; frontier solo micro-spec/diff/stack/versiones.
    const localUserCalls = mockCalls.filter((c) => c.model === "local-1");
    const frontierUserCalls = mockCalls.filter((c) => c.model === "frontier-1");
    check(
      "CB: intento 2 local recibe stacktrace exacto",
      localUserCalls.length === 2 &&
        localUserCalls[0]?.content.includes("F5 escalado") &&
        localUserCalls[1]?.content.includes("La verificación determinística falló") &&
        localUserCalls[1]?.content.includes("AssertionError"),
      JSON.stringify(localUserCalls.map((c) => c.content.slice(0, 100))),
    );
    const frontierPrompt = frontierUserCalls[0]?.content ?? "";
    check(
      "CB: frontier recibe micro-spec, diff, stacktrace y versiones",
      frontierUserCalls.length === 1 &&
        frontierPrompt.includes("Micro-especificación:") &&
        frontierPrompt.includes("F5 escalado") &&
        frontierPrompt.includes("Diff actual:") &&
        (!gitWorkspace || frontierPrompt.includes("done.txt")) &&
        frontierPrompt.includes("Stacktrace / salida de verificación:") &&
        frontierPrompt.includes("AssertionError") &&
        frontierPrompt.includes("Versiones del entorno:") &&
        /node: v\d+/.test(frontierPrompt),
      frontierPrompt.slice(0, 260),
    );

    // Historial persistido: sin prompts transitorios (reintento ni escalado).
    const detail = await apiJson<any>(`/api/sessions/${sessionId}`);
    const persisted = JSON.stringify(detail.data.messages ?? []);
    check(
      "CB: no se persisten prompts transitorios de reintento/escalado",
      persisted.includes("arregla done.txt para F5 escalado") &&
        !persisted.includes("La verificación determinística falló") &&
        !persisted.includes("Micro-especificación:") &&
        !persisted.includes("Stacktrace / salida de verificación:"),
    );

    // SKILL.md guardada solo tras resolver el escalado.
    check("CB: evento skill_saved", skills.length === 1, JSON.stringify(skills));
    const skillPath = String(skills[0]?.path ?? "");
    const skillContent = skillPath ? await readFile(skillPath, "utf8").catch(() => "") : "";
    check(
      "CB: SKILL.md bajo home/skills con micro-spec, diff, stacktrace, checks y modelo",
      skillPath.startsWith(path.join(home, "skills")) &&
        skillPath.endsWith("SKILL.md") &&
        skillContent.includes("F5 escalado") &&
        skillContent.includes("mock/frontier-1") &&
        skillContent.includes("test_failure") &&
        skillContent.includes("AssertionError") &&
        skillContent.includes("node verify.cjs") &&
        (!gitWorkspace || skillContent.includes("done.txt")),
      skillPath,
    );
    check(
      "CB: done.txt quedó con la solución verificada",
      (await readFile(path.join(workspace, "done.txt"), "utf8")).trim() === "ok",
    );

    // Auditoría llm_routing_events.
    const routing = await apiJson<any>(`/api/routing/events?sessionId=${sessionId}`);
    const ev = routing.data.events?.[0];
    check(
      "routing: un evento de auditoría con escalado y uso de tokens",
      routing.status === 200 &&
        routing.data.events?.length === 1 &&
        ev?.sessionId === sessionId &&
        ev?.phase === "code" &&
        ev?.localAttempts === 2 &&
        ev?.escalated === true &&
        ev?.escalationReason === "test_failure" &&
        ev?.modelUsed === "mock/frontier-1" &&
        ev?.tokensIn > 0 &&
        ev?.tokensOut > 0,
      JSON.stringify(ev),
    );
    check(
      "routing: stats reflejan 100% de escalado y motivo",
      routing.data.stats?.total === 1 &&
        routing.data.stats?.escalated === 1 &&
        routing.data.stats?.escalationRate === 1 &&
        routing.data.stats?.byReason?.test_failure === 1,
      JSON.stringify(routing.data.stats),
    );
  }

  // --- 6. Éxito local: sin escalado, sin SKILL.md nueva --------------------
  {
    const skillsBefore = await skillDirs();
    mockMode = "local-ok";
    localStarts = 0;
    mockCalls = [];
    const sessionId = await createSession();
    const run = await chat(sessionId, "arregla done.txt en local");
    const attempts = run.events.filter((e) => e.type === "attempt");
    const verifyEnds = run.events.filter((e) => e.type === "verify_end");
    check(
      "CB local OK: un intento, verificación pasa, sin escalado",
      attempts.length === 1 &&
        attempts[0]?.phase === "local" &&
        verifyEnds.length === 1 &&
        verifyEnds[0]?.ok === true &&
        !run.events.some((e) => e.type === "escalation") &&
        !run.events.some((e) => e.type === "skill_saved") &&
        run.events.some((e) => e.type === "done"),
      JSON.stringify(run.events.map((e) => e.type)),
    );
    check("CB local OK: no se crea SKILL.md", JSON.stringify(await skillDirs()) === JSON.stringify(skillsBefore));
    const routing = await apiJson<any>(`/api/routing/events?sessionId=${sessionId}`);
    const ev = routing.data.events?.[0];
    check(
      "routing local OK: escalated=false, reason=none, modelo local",
      routing.data.events?.length === 1 &&
        ev?.localAttempts === 1 &&
        ev?.escalated === false &&
        ev?.escalationReason === "none" &&
        ev?.modelUsed === "local/local-1",
      JSON.stringify(ev),
    );
  }

  // --- 7. Respuesta conversacional (sin mutaciones): no verifica -------------
  {
    mockMode = "chat-only";
    localStarts = 0;
    mockCalls = [];
    const sessionId = await createSession();
    const run = await chat(sessionId, "solo dime hola");
    const routing = await apiJson<any>(`/api/routing/events?sessionId=${sessionId}`);
    check(
      "CB conversacional: no ejecuta verificación y audita enrutamiento",
      run.events.some((e) => e.type === "attempt") &&
        !run.events.some((e) => e.type === "verify_start") &&
        !run.events.some((e) => e.type === "verify_end") &&
        run.events.some((e) => e.type === "done") &&
        routing.data.events?.[0]?.escalated === false &&
        routing.data.events?.[0]?.escalationReason === "none" &&
        routing.data.events?.[0]?.localAttempts === 1,
      JSON.stringify(run.events.map((e) => e.type)),
    );
  }

  // --- 8. Sin frontier configurado: error claro y auditoría -----------------
  {
    await apiJson("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ escalation: { model: null } }),
    });
    mockMode = "fail-twice";
    localStarts = 0;
    mockCalls = [];
    const sessionId = await createSession();
    const run = await chat(sessionId, "falla sin frontier");
    const errorEvent = run.events.find((e) => e.type === "error");
    check(
      "CB sin frontier: 2 intentos locales y error explícito",
      run.events.filter((e) => e.type === "attempt").length === 2 &&
        !run.events.some((e) => e.type === "escalation") &&
        !run.events.some((e) => e.type === "done") &&
        typeof errorEvent?.message === "string" &&
        errorEvent.message.includes("no hay modelo frontier configurado"),
      String(errorEvent?.message ?? ""),
    );
    const routing = await apiJson<any>(`/api/routing/events?sessionId=${sessionId}`);
    check(
      "CB sin frontier: audita intento fallido no escalado",
      routing.data.events?.[0]?.escalated === false &&
        routing.data.events?.[0]?.localAttempts === 2 &&
        routing.data.events?.[0]?.escalationReason === "test_failure" &&
        routing.data.events?.[0]?.modelUsed === "local/local-1",
      JSON.stringify(routing.data.events?.[0]),
    );
    // Restaurar frontier para los siguientes escenarios.
    await apiJson("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ escalation: { model: "mock/frontier-1" } }),
    });
  }

  // --- 9. Semáforo del servidor: 2do chat espera en cola visible ------------
  {
    mockMode = "slow";
    mockDelayMs = 700;
    localStarts = 0;
    const [sessionA, sessionB] = await Promise.all([createSession(), createSession()]);
    const chatA = chat(sessionA, "lento A");
    const aActive = await waitFor(async () => (await getQueue()).lanes.local?.active === 1);
    check("cola E2E: chat A ocupa la ranura local", aActive);

    const chatB = chat(sessionB, "lento B");
    const bQueued = await waitFor(async () => (await getQueue()).lanes.local?.queued === 1);
    const snap = await getQueue();
    check(
      "cola E2E: chat B queda en espera visible en /api/queue",
      bQueued &&
        snap.lanes.local?.active === 1 &&
        snap.lanes.local?.queued === 1 &&
        snap.lanes.local?.entries[0]?.meta?.sessionId === sessionB,
      JSON.stringify(snap.lanes.local),
    );

    const [a, b] = await Promise.all([chatA, chatB]);
    const bQueue = b.events.filter((e) => e.type === "queue");
    check(
      "cola E2E: B recibe eventos queue (queued -> started -> left)",
      bQueue.some((e) => e.state === "queued" && e.lane === "local" && e.position === 1) &&
        bQueue.some((e) => e.state === "started" && e.lane === "local") &&
        bQueue.some((e) => e.state === "left" && e.lane === "local") &&
        bQueue.findIndex((e) => e.state === "queued") <
          bQueue.findIndex((e) => e.state === "started"),
      JSON.stringify(bQueue.map((e) => ({ s: e.state, p: e.position, a: e.active }))),
    );
    check(
      "cola E2E: ambos chats completan",
      a.events.some((e) => e.type === "done") && b.events.some((e) => e.type === "done"),
    );
    const after = await getQueue();
    check(
      "cola E2E: cola vacía al terminar",
      after.lanes.local?.active === 0 && after.lanes.local?.queued === 0,
    );
  }

  // --- 10. Cancelación en cola (unitario) -----------------------------------
  {
    mockMode = "slow";
    mockDelayMs = 600;
    const [sessionA, sessionB] = await Promise.all([createSession(), createSession()]);
    const acB = new AbortController();
    const chatA = chat(sessionA, "lento A2");
    await waitFor(async () => (await getQueue()).lanes.local?.active === 1);
    const resB = await fetch(`${base}/api/sessions/${sessionB}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "cancelar B2" }),
      signal: acB.signal,
    });
    await waitFor(async () => (await getQueue()).lanes.local?.queued === 1);
    acB.abort();
    await resB.text().catch(() => "");
    const freed = await waitFor(async () => {
      const q = await getQueue();
      return q.lanes.local?.queued === 0;
    });
    check("cola E2E: cancelar B en espera libera su puesto", freed, JSON.stringify(await getQueue()));
    const a = await chatA;
    check("cola E2E: A completa tras cancelar B", a.events.some((e) => e.type === "done"));
    const after = await getQueue();
    check(
      "cola E2E: tras cancelación la ranura local queda libre",
      after.lanes.local?.active === 0 && after.lanes.local?.queued === 0,
    );
    check(
      "cola E2E: el run cancelado se limpia (sin 409 al reintentar)",
      await waitFor(async () => state.runs.size === 0),
      String(state.runs.size),
    );
  }

  // --- 11. Auditoría: permisos owner vs member ------------------------------
  {
    const register = async (email: string, name: string, invite?: string) => {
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
      return {
        status: res.status,
        cookie: res.headers.getSetCookie()[0]?.split(";")[0] ?? "",
        body: (await res.json().catch(() => ({}))) as any,
      };
    };
    const owner = await register("owner-f5@example.test", "Owner F5");
    check("F5 auth: registro owner", owner.status === 201, String(owner.status));
    const inviteRes = await apiJson<any>("/api/users/invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: owner.cookie },
      body: JSON.stringify({ email: "member-f5@example.test", role: "member" }),
    });
    const token = inviteRes.data.invite?.token as string | undefined;
    const member = await register("member-f5@example.test", "Member F5", token);
    check("F5 auth: registro member con invitación", member.status === 201);
    const memberRouting = await apiJson<any>("/api/routing/events", {
      headers: { cookie: member.cookie },
    });
    check(
      "routing: member no puede listar toda la auditoría (403)",
      memberRouting.status === 403,
      String(memberRouting.status),
    );
    const ownerRouting = await apiJson<any>("/api/routing/events", {
      headers: { cookie: owner.cookie },
    });
    check(
      "routing: owner puede listar la auditoría",
      ownerRouting.status === 200 && ownerRouting.data.stats?.total >= 4,
      JSON.stringify(ownerRouting.data.stats),
    );
    const memberPatch = await apiJson<any>("/api/config", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: member.cookie },
      body: JSON.stringify({ local: { parallel: 2 } }),
    });
    check(
      "config: member no puede cambiar --parallel (403)",
      memberPatch.status === 403,
      String(memberPatch.status),
    );
  }
} finally {
  server.close();
  mock.close();
  await state.close();
  await rm(home, { recursive: true, force: true }).catch(() => undefined);
  await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
}

if (failures > 0) {
  console.error(`\n${failures} comprobación(es) fallaron.`);
  process.exit(1);
}
console.log("\nSmoke F5 OK");
