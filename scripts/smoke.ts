import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTools, toolMap, type ToolContext } from "@codeai/core";
import { LlamaSupervisor } from "@codeai/runtime";

const dir = await mkdtemp(path.join(tmpdir(), "codeai-smoke-"));
const tools = toolMap(createTools());
const ctx: ToolContext = { workspace: dir, signal: new AbortController().signal };

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const write = await tools.get("write_file")!.run(
  { path: "src/hello.ts", content: "export const hello = 'world';\n" },
  ctx,
);
check("write_file", !write.isError, write.content);

const read = await tools.get("read_file")!.run({ path: "src/hello.ts" }, ctx);
check("read_file", read.content.includes("hello"), read.content.split("\n")[0]);

const edit = await tools.get("edit_file")!.run(
  { path: "src/hello.ts", old_string: "'world'", new_string: "'codeAI'" },
  ctx,
);
check("edit_file", !edit.isError, edit.content);
const updated = await readFile(path.join(dir, "src/hello.ts"), "utf8");
check("edit_file contenido", updated.includes("codeAI"));

const ambiguous = await tools
  .get("edit_file")!
  .run({ path: "src/hello.ts", old_string: "l", new_string: "L" }, ctx)
  .catch((err: Error) => ({ content: err.message, isError: true }));
check("edit_file ambiguo falla", Boolean(ambiguous.isError), ambiguous.content);

const jail = await tools
  .get("read_file")!
  .run({ path: "../../etc/passwd" }, ctx)
  .catch((err: Error) => ({ content: err.message, isError: true }));
check("path jail", Boolean(jail.isError), jail.content);

const globbed = await tools.get("glob")!.run({ pattern: "**/*.ts" }, ctx);
check("glob", globbed.content.includes("src/hello.ts"), globbed.content);

const grep = await tools.get("grep")!.run({ pattern: "codeAI" }, ctx);
check("grep", grep.content.includes("hello.ts"), grep.content);

const list = await tools.get("list_dir")!.run({ path: "src" }, ctx);
check("list_dir", list.content.includes("hello.ts"), list.content);

const bash = await tools
  .get("run_bash")!
  .run({ command: 'node -e "console.log(6*7)"' }, ctx);
check("run_bash", bash.content.includes("42"), bash.content.trim());

// runtime: localización del binario de llama.cpp
const binHome = await mkdtemp(path.join(tmpdir(), "codeai-bin-"));
const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
const nested = path.join(binHome, "bin", "llama-b9999", exeName);
await mkdir(path.dirname(nested), { recursive: true });
await writeFile(nested, "fake-binary");
const supervisor = new LlamaSupervisor({ home: binHome });
check(
  "runtime: encuentra binario en bin/<tag>/",
  supervisor.resolveBinary() === nested,
  supervisor.resolveBinary() ?? "null",
);

const custom = path.join(binHome, "custom", exeName);
await mkdir(path.dirname(custom), { recursive: true });
await writeFile(custom, "fake-binary");
supervisor.setBinaryPath(custom);
check("runtime: setBinaryPath en caliente", supervisor.resolveBinary() === custom);

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
