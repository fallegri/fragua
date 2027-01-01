import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OpenAIProvider,
  TextToolCallFilter,
  buildSystemPrompt,
  createTools,
  discoverAgentsInstructions,
  extractTextToolCalls,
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

// --- Tool calls escritas como texto (modelos locales pequeños) -------------
{
  const fenced =
    '```json\n{"name": "write_file", "arguments": {"path": "a.txt", "content": "hola"}}\n```';
  const filter = new TextToolCallFilter(["write_file"]);
  let visible = "";
  for (const ch of fenced) visible += filter.push(ch);
  const end = filter.finish();
  visible += end.text;
  check(
    "texto: detecta tool call en bloque ```json (streaming por caracteres)",
    end.calls.length === 1 &&
      end.calls[0].name === "write_file" &&
      end.calls[0].args.path === "a.txt" &&
      visible.trim() === "",
    JSON.stringify({ visible, calls: end.calls }),
  );

  const bare =
    '{\n  "name": "write_file",\n  "arguments": {\n    "path": "b.txt",\n    "content": "x"\n  }\n}';
  const parsedBare = extractTextToolCalls(bare, ["write_file"]);
  check(
    "texto: detecta JSON multilínea suelto",
    parsedBare.calls.length === 1 &&
      parsedBare.calls[0].args.content === "x" &&
      parsedBare.text.trim() === "",
    JSON.stringify(parsedBare),
  );

  const tagged =
    'Voy a crear el archivo.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "c.txt", "content": "y"}}\n</tool_call>';
  const parsedTagged = extractTextToolCalls(tagged, ["write_file"]);
  check(
    "texto: detecta <tool_call> y conserva la prosa",
    parsedTagged.calls.length === 1 &&
      parsedTagged.text.includes("Voy a crear") &&
      !parsedTagged.text.includes("<tool_call>"),
    JSON.stringify(parsedTagged),
  );

  const angle = '<{"name": "write_file", "arguments": {"path": "d.txt", "content": "z"}}>';
  const parsedAngle = extractTextToolCalls(angle, ["write_file"]);
  check(
    "texto: detecta <{...}>",
    parsedAngle.calls.length === 1 && parsedAngle.calls[0].args.path === "d.txt",
    JSON.stringify(parsedAngle),
  );

  const func = `<function name="write_file" arguments='{"path":"e.txt","content":"w"}'/>`;
  const parsedFunc = extractTextToolCalls(func, ["write_file"]);
  check(
    "texto: detecta <function name=... arguments=.../>",
    parsedFunc.calls.length === 1 && parsedFunc.calls[0].args.content === "w",
    JSON.stringify(parsedFunc),
  );

  const stray = '```json\n{"name": "write_file", "arguments": {"path": "f.txt", "content": "x"}}}\n```\nListo.';
  const parsedStray = extractTextToolCalls(stray, ["write_file"]);
  check(
    "texto: bloque ```json con llave extra no deja restos",
    parsedStray.calls.length === 1 &&
      parsedStray.calls[0].args.path === "f.txt" &&
      parsedStray.text.trim() === "Listo.",
    JSON.stringify(parsedStray),
  );

  const unknown = '```json\n{"name": "no_existe", "arguments": {}}\n```';
  const parsedUnknown = extractTextToolCalls(unknown, ["write_file"]);
  check(
    "texto: nombre desconocido no se ejecuta y queda como texto",
    parsedUnknown.calls.length === 0 && parsedUnknown.text.includes("no_existe"),
    JSON.stringify(parsedUnknown),
  );

  const python = '```python\nprint("hola")\n```';
  const parsedPython = extractTextToolCalls(python, ["write_file"]);
  check(
    "texto: bloque de código normal se conserva intacto",
    parsedPython.calls.length === 0 && parsedPython.text === python,
    JSON.stringify(parsedPython),
  );
}

// --- OpenAIProvider local: tool call en texto se traduce a tool_call --------
{
  const PORT2 = 8900;
  const captured: { role?: string; content?: unknown }[][] = [];
  const textMock = await startMockLlm(PORT2, {
    onRequest: (payload) => captured.push(payload.messages ?? []),
    decide: (_payload, index) =>
      index === 0
        ? {
            text: '```json\n{"name": "write_file", "arguments": {"path": "fallback.txt", "content": "desde texto"}}\n```',
          }
        : { text: "Listo." },
  });
  const fallbackFile = path.join(workspace, "fallback.txt");
  await rm(fallbackFile, { force: true });
  const messages: ChatMessage[] = [{ role: "user", text: "crea fallback.txt" }];
  const events: AgentEvent[] = [];
  const text = await runAgent({
    provider: new OpenAIProvider("mock-local", `http://127.0.0.1:${PORT2}/v1`, "test", {
      toolUseHint: true,
    }),
    model: "mock-local-1",
    system: "test",
    messages,
    tools,
    ctx: {
      workspace,
      mode: "build",
      autoApprove: true,
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
      approve: async () => true,
    },
  });
  check(
    "openai local: tool call en texto se ejecuta",
    existsSync(fallbackFile) &&
      (await readFile(fallbackFile, "utf8")) === "desde texto" &&
      events.some(
        (e) => e.type === "tool_end" && !e.isError && e.call.name === "write_file",
      ),
    JSON.stringify(events.map((e) => e.type)),
  );
  check(
    "openai local: el JSON de la llamada no se muestra como texto",
    !events.some(
      (e) =>
        e.type === "text" &&
        (e.delta.includes("write_file") || e.delta.includes("```")),
    ) && text.includes("Listo"),
    text,
  );
  const firstReq = captured[0] ?? [];
  const firstLast = firstReq[firstReq.length - 1];
  const firstText = typeof firstLast?.content === "string" ? firstLast.content : "";
  check(
    "openai local: recordatorio de herramientas en build sobre el turno del usuario",
    firstLast?.role === "user" &&
      firstText.includes("IMPORTANTE") &&
      firstText.includes("write_file") &&
      firstText.includes("crea fallback.txt"),
    firstText.slice(-120),
  );
  const secondReq = captured[1] ?? [];
  const secondHasHint = secondReq.some(
    (m) => typeof m.content === "string" && m.content.includes("IMPORTANTE"),
  );
  check(
    "openai local: no repite el recordatorio tras el resultado de la herramienta",
    secondReq.length > 0 && !secondHasHint,
  );
  await rm(fallbackFile, { force: true });
  textMock.close();
}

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
