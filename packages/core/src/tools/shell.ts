import { spawn, type ChildProcess } from "node:child_process";
import type { ToolDef } from "../types.js";
import { optNum, str, truncate } from "./util.js";

const MAX_OUTPUT = 120_000;

export const bashTool: ToolDef = {
  name: "run_bash",
  description:
    "Ejecuta un comando de shell en el workspace. En Windows usa cmd.exe. Devuelve stdout, stderr y el código de salida.",
  mutating: true,
  schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Comando a ejecutar" },
      timeout: { type: "number", description: "Timeout en ms (por defecto 120000)" },
    },
    required: ["command"],
    additionalProperties: false,
  },
  title: (a) => `$ ${truncate(String(a.command ?? ""), 80)}`,
  run(args, ctx) {
    const command = str(args, "command");
    const timeout = Math.min(600_000, Math.max(1_000, optNum(args, "timeout") ?? 120_000));
    const isWin = process.platform === "win32";

    return new Promise((resolve) => {
      // Sin credenciales de GitHub en el entorno del comando del agente.
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^(GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN)$/i.test(key)) {
          delete env[key];
        }
      }
      const child = spawn(command, {
        cwd: ctx.workspace,
        shell: true,
        windowsHide: true,
        env,
      });

      let stdout = "";
      let stderr = "";
      let killedReason: string | undefined;
      let settled = false;

      child.stdout?.on("data", (d: Buffer) => {
        stdout = truncate(stdout + d.toString("utf8"), MAX_OUTPUT);
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr = truncate(stderr + d.toString("utf8"), MAX_OUTPUT);
      });

      const killTree = () => {
        if (!child.pid) return;
        if (isWin) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            windowsHide: true,
          });
        } else {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };

      const timer = setTimeout(() => {
        killedReason = `timeout ${timeout} ms`;
        killTree();
      }, timeout);

      const onAbort = () => {
        killedReason = "cancelado";
        killTree();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      const finish = (code: number | null, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        const parts: string[] = [`$ ${command}`];
        if (stdout.trim()) parts.push(`--- stdout ---\n${stdout.trimEnd()}`);
        if (stderr.trim()) parts.push(`--- stderr ---\n${stderr.trimEnd()}`);
        if (killedReason) parts.push(`--- ${killedReason} ---`);
        if (error) parts.push(`--- error ---\n${error.message}`);
        parts.push(`[exit ${code ?? "?"}]`);
        resolve({
          content: parts.join("\n"),
          isError: code !== 0 || Boolean(error) || Boolean(killedReason),
          data: { code, stdout, stderr, killedReason },
        });
      };

      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
      // Anti-hang for shells that keep stdio open after the parent exits.
      (child as ChildProcess).unref?.();
    });
  },
};
