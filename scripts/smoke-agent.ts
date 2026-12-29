import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OpenAIProvider,
  buildSystemPrompt,
  createTools,
  discoverAgentsInstructions,
  runAgent,
  type AgentEvent,
  type ChatMessage,
  type Mode,
} from "@fragua/core";
import { startMockLlm } from "./mock-llm.js";

const PORT = 8899;
const server = await startMockLlm(PORT);
const workspace = await mkdtemp(path.join(tmpdir(), "fragua-agent-"));
const tools = createTools();

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

async function scenario(mode: Mode, approve: (() => boolean) | null) {
  const messages: ChatMessage[] = [{ role: "user", text: "crea out.txt" }];
  const events: AgentEvent[] = [];
  let asked = 0;

  const text = await runAgent({
    provider: new OpenAIProvider("mock", `http://127.0.0.1:${PORT}/v1`, "test"),
    model: "mock-1",
    system: "test",
    messages,
    tools,
    ctx: {
      workspace,
      mode,
      autoApprove: approve === null,
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
      approve: async () => {
        asked++;
        return approve ? approve() : true;
      },
    },
  });

  return { text, events, asked };
}

const outFile = path.join(workspace, "out.txt");

const build = await scenario("build", null);
check("build: escribe archivo", existsSync(outFile));
check("build: streaming de texto", build.events.some((e) => e.type === "text"));
check("build: tool_end ok", build.events.some((e) => e.type === "tool_end" && !e.isError));
check("build: respuesta final", build.text.includes("Hecho"), build.text.trim());

await rm(outFile, { force: true });
const plan = await scenario("plan", null);
check("plan: no escribe archivo", !existsSync(outFile));
check(
  "plan: deniega con mensaje",
  plan.events.some(
    (e) => e.type === "tool_end" && e.isError && e.content.includes("modo plan"),
  ),
);

await rm(outFile, { force: true });
const denied = await scenario("build", () => false);
check("aprobación: se pidió permiso", denied.asked === 1);
check("aprobación: rechazo no escribe", !existsSync(outFile));

const accepted = await scenario("build", () => true);
check("aprobación: aceptada escribe", existsSync(outFile));
check("aprobación: contenido", (await readFile(outFile, "utf8")) === "hola");

// --- F4: instrucciones AGENTS.md (global → proyecto → subdirectorios) ------
{
  const root = await mkdtemp(path.join(tmpdir(), "fragua-agents-"));
  const fakeHome = path.join(root, "home");
  const repo = path.join(root, "repo");
  const ws = path.join(repo, "apps", "demo");
  const sub = path.join(ws, "packages", "api");
  const noise = path.join(ws, "node_modules", "pkg");
  await mkdir(fakeHome, { recursive: true });
  await mkdir(sub, { recursive: true });
  await mkdir(noise, { recursive: true });
  await mkdir(path.join(repo, ".git"), { recursive: true });
  await writeFile(path.join(fakeHome, "AGENTS.md"), "MARCA_GLOBAL");
  await writeFile(path.join(repo, "AGENTS.md"), "MARCA_RAIZ");
  await writeFile(path.join(ws, "AGENTS.md"), "MARCA_WORKSPACE");
  await writeFile(path.join(sub, "AGENTS.md"), "MARCA_SUBDIR");
  await writeFile(path.join(noise, "AGENTS.md"), "MARCA_NODE_MODULES");

  const prevHome = process.env.FRAGUA_HOME;
  process.env.FRAGUA_HOME = fakeHome;
  try {
    const files = discoverAgentsInstructions(ws, { maxSubdirDepth: 2 });
    check(
      "AGENTS.md: orden global → proyecto → subdirectorio",
      files.map((f) => f.content).join("|") ===
        "MARCA_GLOBAL|MARCA_RAIZ|MARCA_WORKSPACE|MARCA_SUBDIR",
      files.map((f) => `${f.scope}:${path.basename(path.dirname(f.path))}`).join(", "),
    );
    check(
      "AGENTS.md: ignora node_modules",
      !files.some((f) => f.path.includes("node_modules")),
    );

    const prompt = buildSystemPrompt({ workspace: ws, mode: "build" });
    const positions = ["MARCA_GLOBAL", "MARCA_RAIZ", "MARCA_WORKSPACE", "MARCA_SUBDIR"].map(
      (m) => prompt.indexOf(m),
    );
    check(
      "AGENTS.md: se inyecta en buildSystemPrompt en orden",
      positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1])) &&
        !prompt.includes("MARCA_NODE_MODULES") &&
        prompt.includes("Modo BUILD"),
    );
    const planPrompt = buildSystemPrompt({ workspace: ws, mode: "plan" });
    check(
      "AGENTS.md: no anula el modo plan",
      planPrompt.includes("Modo PLAN") && planPrompt.includes("no pueden desactivar"),
    );

    const big = path.join(root, "big");
    await mkdir(big, { recursive: true });
    await writeFile(path.join(big, "AGENTS.md"), "B".repeat(300));
    const limited = discoverAgentsInstructions(big, {
      home: path.join(root, "sin-home"),
      maxSubdirDepth: 0,
      maxFileBytes: 100,
      maxTotalChars: 500,
    });
    check(
      "AGENTS.md: trunca por archivo y lo marca",
      limited.length === 1 &&
        limited[0].truncated &&
        limited[0].content.length === 100 &&
        limited[0].content === "B".repeat(100),
      String(limited[0]?.content.length),
    );

    const many = path.join(root, "many");
    const manySub = path.join(many, "a");
    await mkdir(manySub, { recursive: true });
    await writeFile(path.join(many, "AGENTS.md"), "C".repeat(80));
    await writeFile(path.join(manySub, "AGENTS.md"), "D".repeat(80));
    const capped = discoverAgentsInstructions(many, {
      home: path.join(root, "sin-home"),
      maxSubdirDepth: 2,
      maxFileBytes: 1000,
      maxTotalChars: 100,
    });
    const totalChars = capped.reduce((n, f) => n + f.content.length, 0);
    check(
      "AGENTS.md: respeta el límite total",
      totalChars <= 100 && capped.every((f) => f.scope !== "global"),
      `${capped.length} archivo(s), ${totalChars} chars`,
    );

    const missing = discoverAgentsInstructions(path.join(root, "no-existe"), {
      home: path.join(root, "sin-home"),
    });
    check("AGENTS.md: workspace inexistente no lanza", missing.length === 0);
  } finally {
    if (prevHome === undefined) delete process.env.FRAGUA_HOME;
    else process.env.FRAGUA_HOME = prevHome;
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

server.close();
console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
