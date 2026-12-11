import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OpenAIProvider,
  createTools,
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

server.close();
console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
