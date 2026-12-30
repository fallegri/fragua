import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { homeDir } from "./config.js";
import { withoutCredentials } from "./env.js";
import { runAgent, type AgentContext } from "./agent.js";
import type {
  AgentEvent,
  ChatMessage,
  EscalationReason,
  Provider,
  ToolDef,
  Usage,
} from "./types.js";

/**
 * Circuit Breaker determinístico (F5).
 *
 * - Hasta 2 intentos con el modelo local; tras cada intento con cambios se
 *   ejecuta una verificación determinística configurada (lint/type/test).
 * - Si falla, el intento 2 recibe el stacktrace exacto.
 * - Si vuelve a fallar, se escala UNA vez al modelo frontier configurado con
 *   únicamente: micro-especificación, diff, stacktrace y versiones del entorno.
 * - Al aprobar la verificación, guarda la solución como `SKILL.md` local y
 *   registra el evento de enrutamiento (`llm_routing_events`).
 */

export type VerifyKind = "lint" | "type" | "test";

export interface VerificationCommand {
  name: string;
  cmd: string;
  kind?: VerifyKind;
}

export interface VerificationCheckResult {
  name: string;
  cmd: string;
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  output: string;
}

export interface VerificationResult {
  ok: boolean;
  reason: EscalationReason;
  output: string;
  checks: VerificationCheckResult[];
}

export interface ModelTarget {
  provider: Provider;
  model: string;
  ref: string;
  label?: string;
}

export interface RoutingEventRecord {
  phase: "design" | "code" | "ocr" | "speech";
  localAttempts: number;
  escalated: boolean;
  escalationReason: EscalationReason;
  modelUsed: string;
  tokensIn: number;
  tokensOut: number;
}

export interface SavedSkillInfo {
  path: string;
  name: string;
  slug: string;
}

export interface SavedSkillInput {
  microSpec: string;
  reason: EscalationReason;
  modelUsed: string;
  diff: string;
  stacktrace: string;
  commands: VerificationCommand[];
  attempts: number;
}

export interface CircuitBreakerOptions {
  local: ModelTarget;
  frontier?: ModelTarget;
  /** Error de configuración del modelo frontier (solo para diagnóstico). */
  frontierError?: string;
  /** System prompt del modelo local (p. ej. buildSystemPrompt). */
  system: string;
  /** Micro-especificación original del usuario. */
  microSpec?: string;
  /** Conversación compartida; el llamador la persiste. */
  messages: ChatMessage[];
  tools: ToolDef[];
  ctx: AgentContext;
  maxSteps?: number;
  temperature?: number;
  vision?: boolean;
  commands: VerificationCommand[];
  timeoutMs?: number;
  maxLocalAttempts?: number;
  phase?: RoutingEventRecord["phase"];
  recordRouting?: (event: RoutingEventRecord) => void;
}

const MAX_VERIFY_OUTPUT = 30_000;
const MAX_PROMPT_DIFF = 20_000;
const MAX_PROMPT_STACK = 20_000;
const MUTATING_TOOLS = new Set(["write_file", "edit_file", "run_bash"]);

function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncado ${text.length - max} caracteres]`;
}

/** Clasifica una salida de verificación cuando el comando no declara `kind`. */
export function classifyVerificationFailure(
  kind: VerifyKind | undefined,
  output: string,
): EscalationReason {
  if (kind === "lint") return "lint_error";
  if (kind === "type") return "type_error";
  if (kind === "test") return "test_failure";
  if (
    /\b(?:TS\d{3,5}|error TS\d+|TypeError|SyntaxError: .*type|type error|mypy|pyright|py_type)\b/i.test(
      output,
    ) ||
    /\btsc\b.*\berror\b/i.test(output)
  ) {
    return "type_error";
  }
  if (
    /\b(?:eslint|prettier|biome|ruff|flake8|pylint|pycodestyle|lint(?:er)?)\b/i.test(output)
  ) {
    return "lint_error";
  }
  return "test_failure";
}

interface ShellResult {
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

function runShellCommand(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  shell = false,
  maxOutput = MAX_VERIFY_OUTPUT,
): Promise<ShellResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, timedOut: false, stdout: "", stderr: "", error: "cancelado" });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd,
        shell,
        windowsHide: true,
        env: withoutCredentials(),
      });
    } catch (err) {
      resolve({
        code: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        error: (err as Error).message,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const killTree = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const onAbort = () => {
      killTree();
      finish(null, "cancelado");
    };
    const detachAbort = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (code: number | null, error?: string) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      detachAbort();
      resolve({ code, timedOut, stdout, stderr, ...(error ? { error } : {}) });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = capText(stdout + chunk.toString("utf8"), maxOutput);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = capText(stderr + chunk.toString("utf8"), maxOutput);
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));
    timer = setTimeout(() => {
      timedOut = true;
      killTree();
      setTimeout(() => finish(null), 1500);
    }, timeoutMs);
    (child as ChildProcess).unref?.();
  });
}

async function runVerificationCommand(
  check: VerificationCommand,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<VerificationCheckResult> {
  const result = await runShellCommand(check.cmd, [], cwd, timeoutMs, signal, true);
  const parts = [`[${check.name}] $ ${check.cmd}`];
  if (result.stdout.trim()) parts.push(result.stdout.trimEnd());
  if (result.stderr.trim()) parts.push(result.stderr.trimEnd());
  if (result.error && result.error !== "cancelado") parts.push(`[error] ${result.error}`);
  if (result.timedOut) parts.push(`[exit timeout ${timeoutMs} ms]`);
  else parts.push(`[exit ${result.code ?? "?"}]`);
  return {
    name: check.name,
    cmd: check.cmd,
    ok: result.code === 0 && !result.timedOut && !result.error,
    code: result.code,
    timedOut: result.timedOut,
    output: parts.join("\n"),
  };
}

/** Ejecuta los comandos de verificación en orden; para en el primer fallo. */
export async function runVerification(
  commands: VerificationCommand[],
  cwd: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<VerificationResult> {
  const checks: VerificationCheckResult[] = [];
  let failed: VerificationCheckResult | null = null;
  let failedCheck: VerificationCommand | null = null;
  for (const command of commands) {
    if (signal?.aborted) throw new Error("Ejecución cancelada");
    const result = await runVerificationCommand(command, cwd, timeoutMs, signal);
    checks.push(result);
    if (!result.ok) {
      failed = result;
      failedCheck = command;
      break;
    }
  }
  if (!failed || !failedCheck) {
    return { ok: true, reason: "none", output: checks.map((c) => c.output).join("\n"), checks };
  }
  return {
    ok: false,
    reason: classifyVerificationFailure(failedCheck.kind, failed.output),
    output: failed.output,
    checks,
  };
}

async function gitOutput(workspace: string, args: string[]): Promise<string | null> {
  const res = await runShellCommand("git", args, workspace, 15_000, undefined, false, 40_000);
  if (res.error || res.code !== 0) return null;
  return res.stdout;
}

/** Diff actual del workspace + aviso de archivos sin seguimiento (acotado). */
export async function collectWorkspaceDiff(workspace: string): Promise<string> {
  const diff = await gitOutput(workspace, ["diff", "--no-color"]);
  if (diff === null) {
    return "(diff no disponible: el workspace no es un repositorio git o git falló)";
  }
  const staged = (await gitOutput(workspace, ["diff", "--staged", "--no-color"])) ?? "";
  const status = (await gitOutput(workspace, ["status", "--short"])) ?? "";
  const parts: string[] = [];
  if (diff.trim()) parts.push(diff.trimEnd());
  if (staged.trim()) parts.push(`# staged\n${staged.trimEnd()}`);
  // Archivos nuevos (untracked) relevantes: incluimos un extracto para que el
  // modelo frontier vea lo que el local creó aunque no esté en `git diff`.
  const untracked = status
    .split(/\r?\n/)
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3).trim())
    .filter((rel) => rel && !rel.startsWith(".fragua/") && !rel.includes("node_modules/"));
  let untrackedBudget = 12_000;
  for (const rel of untracked.slice(0, 8)) {
    if (untrackedBudget <= 0) break;
    try {
      const file = path.resolve(workspace, rel);
      const info = await readFile(file, "utf8");
      const snippet = capText(info, Math.min(4000, untrackedBudget));
      untrackedBudget -= snippet.length;
      parts.push(`# archivo nuevo ${rel}\n${snippet}`);
    } catch {
      // binario o ilegible: se ignora
    }
  }
  if (!parts.length) {
    return status.trim()
      ? `(sin diff de texto; estado git:\n${status.trimEnd()})`
      : "(sin cambios en el workspace)";
  }
  return capText(parts.join("\n"), 40_000);
}

/** Versiones del entorno para el prompt de escalado. */
export function environmentVersions(): string {
  return [
    `node: ${process.version}`,
    `platform: ${process.platform} ${process.arch}`,
    `os: ${os.type()} ${os.release()}`,
  ].join("\n");
}

function slugify(text: string): string {
  const base = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const hash = createHash("sha1").update(text).digest("hex").slice(0, 8);
  return `${base || "solucion"}-${hash}`;
}

/** Guarda la solución verificada como `SKILL.md` local en `%APPDATA%/fragua/skills`. */
export async function saveSolutionSkill(input: SavedSkillInput): Promise<SavedSkillInfo> {
  const slug = `skill-${slugify(input.microSpec)}`;
  const name = `skill-${slugify(input.microSpec)}`;
  const dir = path.join(homeDir(), "skills", slug);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  const description = input.microSpec.replace(/\s+/g, " ").trim().slice(0, 180);
  const checks = input.commands.map((c) => `- \`${c.name}\`: \`${c.cmd}\``).join("\n") || "- (ninguno)";
  const content = [
    "---",
    `name: ${slug}`,
    `description: ${JSON.stringify(description || "Solución verificada por el Circuit Breaker")}`,
    `created: ${new Date().toISOString()}`,
    `model: ${JSON.stringify(input.modelUsed)}`,
    `verification_reason: ${input.reason}`,
    `attempts: ${input.attempts}`,
    "---",
    "",
    `# ${description || "Solución verificada"}`,
    "",
    "## Micro-especificación",
    "",
    input.microSpec.trim() || "(sin texto)",
    "",
    "## Verificación",
    "",
    checks,
    "",
    "## Stacktrace / salida que motivó la corrección",
    "",
    "```text",
    input.stacktrace.trim() || "(sin fallo previo)",
    "```",
    "",
    "## Diff de la solución",
    "",
    "```diff",
    input.diff.trim() || "(sin diff)",
    "```",
    "",
  ].join("\n");
  await writeFile(file, content, "utf8");
  return { path: file, name, slug };
}

function addUsage(total: Usage, next: Usage | undefined): Usage {
  if (!next) return total;
  return {
    inputTokens: (total.inputTokens ?? 0) + (next.inputTokens ?? 0),
    outputTokens: (total.outputTokens ?? 0) + (next.outputTokens ?? 0),
  };
}

function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && m.text.trim()) return m.text;
  }
  return "";
}

function retryPrompt(failure: VerificationResult, attempt: number, maxLocal: number): string {
  return [
    `La verificación determinística falló tras el intento local ${attempt}/${maxLocal} (${failure.reason}).`,
    "Corrige el código para que la verificación pase. Este es el stacktrace/salida exacta:",
    "",
    "```text",
    capText(failure.output, 24_000),
    "```",
    "",
    "Edita los archivos necesarios con las herramientas y luego responde.",
  ].join("\n");
}

/**
 * Ejecuta un turno completo con Circuit Breaker. Devuelve el texto final y
 * muta `opts.messages` igual que `runAgent`.
 */
export async function runWithCircuitBreaker(opts: CircuitBreakerOptions): Promise<string> {
  const { ctx, local, frontier, messages, tools, commands } = opts;
  const maxLocal = Math.max(1, Math.floor(opts.maxLocalAttempts ?? 2));
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const phase = opts.phase ?? "code";
  const microSpec = (opts.microSpec ?? lastUserText(messages)).trim();
  let everMutated = false;
  let localAttempts = 0;
  let tokens: Usage = {};
  let lastFailure: VerificationResult | null = null;
  let finalText = "";

  const record = (
    localCount: number,
    escalated: boolean,
    reason: EscalationReason,
    modelUsed: string,
  ): void => {
    try {
      opts.recordRouting?.({
        phase,
        localAttempts: localCount,
        escalated,
        escalationReason: reason,
        modelUsed,
        tokensIn: tokens.inputTokens ?? 0,
        tokensOut: tokens.outputTokens ?? 0,
      });
    } catch {
      // la auditoría nunca debe romper la ejecución
    }
  };

  const runAttempt = async (
    target: ModelTarget,
    _attempt: number,
    maxSteps: number | undefined,
    attemptCtx: AgentContext,
    attemptMessages: ChatMessage[],
  ): Promise<{ text: string; usage: Usage }> => {
    let usage: Usage = {};
    const wrapped: AgentContext = {
      ...attemptCtx,
      onEvent: (event: AgentEvent) => {
        if (event.type === "done") {
          usage = addUsage({}, event.usage);
          return;
        }
        if (
          event.type === "tool_end" &&
          !event.isError &&
          MUTATING_TOOLS.has(event.call.name)
        ) {
          everMutated = true;
        }
        ctx.onEvent(event);
      },
    };
    const text = await runAgent({
      provider: target.provider,
      model: target.model,
      system: opts.system,
      messages: attemptMessages,
      tools,
      maxSteps,
      temperature: opts.temperature,
      vision: opts.vision,
      ctx: wrapped,
    });
    tokens = addUsage(tokens, usage);
    return { text, usage };
  };

  // --- Intentos locales -----------------------------------------------------
  for (let attempt = 1; attempt <= maxLocal; attempt++) {
    if (ctx.signal.aborted) throw new Error("Ejecución cancelada");
    localAttempts = attempt;
    ctx.onEvent({
      type: "attempt",
      attempt,
      maxLocalAttempts: maxLocal,
      modelRef: local.ref,
      phase: "local",
    });
    // El prompt de reintento con el stacktrace es transitorio: se envía al
    // modelo pero no se persiste como mensaje de usuario en el chat.
    let attemptMessages = messages;
    if (attempt > 1 && lastFailure) {
      const baseLen = messages.length;
      const transient: ChatMessage[] = [
        ...messages,
        { role: "user", text: retryPrompt(lastFailure, attempt - 1, maxLocal) },
      ];
      attemptMessages = transient;
      const result = await runAttempt(local, attempt, opts.maxSteps, ctx, attemptMessages);
      // El prompt de reintento es efímero; los mensajes reales del intento sí
      // se conservan para el historial y para el diff.
      messages.push(...transient.slice(baseLen + 1));
      finalText = result.text;
    } else {
      const result = await runAttempt(local, attempt, opts.maxSteps, ctx, attemptMessages);
      finalText = result.text;
    }
    if (ctx.signal.aborted) throw new Error("Ejecución cancelada");

    if (!everMutated) {
      // Nada que verificar: respuesta puramente conversacional.
      record(localAttempts, false, "none", local.ref);
      ctx.onEvent({ type: "done", usage: tokens });
      return finalText;
    }

    ctx.onEvent({
      type: "verify_start",
      attempt,
      checks: commands.map((c) => c.name),
    });
    const verification = await runVerification(commands, ctx.workspace, timeoutMs, ctx.signal);
    if (ctx.signal.aborted) throw new Error("Ejecución cancelada");
    lastFailure = verification;
    ctx.onEvent({
      type: "verify_end",
      attempt,
      ok: verification.ok,
      reason: verification.reason,
      output: capText(verification.output, 6000),
    });
    if (verification.ok) {
      return await finishSuccess(localAttempts, false, "none", local.ref, attempt);
    }
    ctx.audit?.("circuit.verify_fail", {
      attempt,
      reason: verification.reason,
      output: capText(verification.output, 2000),
    });
  }

  const failure = lastFailure!;
  const failureReason = failure.reason === "none" ? "test_failure" : failure.reason;

  // --- Escalado a frontier --------------------------------------------------
  if (!frontier) {
    record(localAttempts, false, failureReason, local.ref);
    ctx.audit?.("circuit.escalation_unavailable", {
      reason: failureReason,
      localAttempts,
    });
    throw new Error(
      `La verificación falló tras ${localAttempts} intentos locales (${failureReason}) y no hay modelo frontier configurado para escalar.` +
        (opts.frontierError ? ` (escalation.model: ${opts.frontierError})` : ""),
    );
  }

  ctx.onEvent({
    type: "escalation",
    reason: failureReason,
    localAttempts,
    fromModel: local.ref,
    toModel: frontier.ref,
    message: `Escalando a ${frontier.label ?? frontier.ref} tras ${localAttempts} intentos locales fallidos (${failureReason}).`,
  });
  ctx.audit?.("circuit.escalation", {
    reason: failureReason,
    localAttempts,
    fromModel: local.ref,
    toModel: frontier.ref,
  });

  const diffBefore = await collectWorkspaceDiff(ctx.workspace);
  const frontierPrompt = [
    "Micro-especificación:",
    microSpec || "(sin micro-especificación)",
    "",
    "Diff actual:",
    "```diff",
    capText(diffBefore, MAX_PROMPT_DIFF),
    "```",
    "",
    "Stacktrace / salida de verificación:",
    "```text",
    capText(failure.output, MAX_PROMPT_STACK),
    "```",
    "",
    "Versiones del entorno:",
    environmentVersions(),
  ].join("\n");

  const frontierSystem =
    "Eres un modelo frontier de corrección de código. Recibes únicamente la " +
    "micro-especificación, el diff, el stacktrace y las versiones del entorno. " +
    "Corrige el problema en el workspace usando las herramientas disponibles y " +
    "responde de forma breve.";

  const frontierMessages: ChatMessage[] = [{ role: "user", text: frontierPrompt }];
  ctx.onEvent({
    type: "attempt",
    attempt: maxLocal + 1,
    maxLocalAttempts: maxLocal,
    modelRef: frontier.ref,
    phase: "escalated",
  });
  let frontierText = "";
  try {
    const run = await runAgent({
      provider: frontier.provider,
      model: frontier.model,
      system: frontierSystem,
      messages: frontierMessages,
      tools,
      maxSteps: opts.maxSteps,
      temperature: opts.temperature,
      vision: opts.vision,
      ctx: {
        ...ctx,
        onEvent: (event: AgentEvent) => {
          if (event.type === "done") {
            tokens = addUsage(tokens, event.usage);
            return;
          }
          if (
            event.type === "tool_end" &&
            !event.isError &&
            MUTATING_TOOLS.has(event.call.name)
          ) {
            everMutated = true;
          }
          ctx.onEvent(event);
        },
      },
    });
    frontierText = run;
    // Persistimos solo los mensajes reales del frontier (assistant/tool); el
    // prompt de escalado (micro-spec/diff/stacktrace/versiones) es efímero y se
    // refleja en la UI con los eventos `escalation`.
    for (const m of frontierMessages.slice(1)) messages.push(m);
  } catch (err) {
    record(localAttempts, true, failureReason, frontier.ref);
    throw new Error(
      `El intento escalado con ${frontier.ref} falló: ${(err as Error).message}`,
    );
  }
  finalText = frontierText;

  ctx.onEvent({
    type: "verify_start",
    attempt: maxLocal + 1,
    checks: commands.map((c) => c.name),
  });
  const finalVerification = await runVerification(commands, ctx.workspace, timeoutMs, ctx.signal);
  if (ctx.signal.aborted) throw new Error("Ejecución cancelada");
  ctx.onEvent({
    type: "verify_end",
    attempt: maxLocal + 1,
    ok: finalVerification.ok,
    reason: finalVerification.reason,
    output: capText(finalVerification.output, 6000),
  });
  if (finalVerification.ok) {
    return await finishSuccess(localAttempts, true, failureReason, frontier.ref, maxLocal + 1);
  }
  ctx.audit?.("circuit.verify_fail", {
    attempt: maxLocal + 1,
    escalated: true,
    reason: finalVerification.reason,
    output: capText(finalVerification.output, 2000),
  });
  record(localAttempts, true, failureReason, frontier.ref);
  throw new Error(
    `La verificación también falló tras escalar a ${frontier.ref} (${finalVerification.reason}).`,
  );

  async function finishSuccess(
    localCount: number,
    escalated: boolean,
    escalationReason: EscalationReason,
    modelUsed: string,
    attempts: number,
  ): Promise<string> {
    record(localCount, escalated, escalationReason, modelUsed);
    // ADR-004: se guarda el patrón verificado cuando el modelo frontier
    // resuelve un escalado. Las respuestas locales correctas no crean skills.
    if (escalated) {
      try {
        const diff = await collectWorkspaceDiff(ctx.workspace);
        const saved = await saveSolutionSkill({
          microSpec,
          reason: escalationReason,
          modelUsed,
          diff,
          stacktrace: lastFailure?.output ?? "",
          commands,
          attempts,
        });
        ctx.onEvent({ type: "skill_saved", path: saved.path, name: saved.name });
        ctx.audit?.("circuit.skill_save", {
          path: saved.path,
          name: saved.name,
          modelUsed,
          escalated,
        });
      } catch (err) {
        ctx.audit?.("circuit.skill_save_error", { error: (err as Error).message });
      }
    }
    ctx.onEvent({ type: "done", usage: tokens });
    return finalText;
  }
}
