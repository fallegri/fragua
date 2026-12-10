import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTools, toolMap, type ToolContext } from "@codeai/core";
import {
  LlamaSupervisor,
  ModelStore,
  RuntimeManager,
  downloadFile,
  modelsDir,
} from "@codeai/runtime";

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

const rtHome = await mkdtemp(path.join(tmpdir(), "codeai-rt-"));
const manager = new RuntimeManager({ home: rtHome });
const gguf = path.join(rtHome, "my-model.gguf");
await writeFile(gguf, Buffer.from("GGUF\0\0\0\0"));
const imported = await manager.importModel({ path: gguf });
check("runtime: importa GGUF existente", imported.filePath === gguf, imported.id);
check("runtime: el import aparece descargado", manager.get(imported.id)?.downloaded === true);
check(
  "runtime: no duplica ids al importar",
  (await manager.importModel({ path: gguf })).id !== imported.id,
);

const fakeGguf = path.join(rtHome, "not-a-model.gguf");
await writeFile(fakeGguf, "esto no es un gguf");
const badMagic = await manager
  .importModel({ path: fakeGguf })
  .then(() => null)
  .catch((err: Error) => err);
check("runtime: import valida la cabecera GGUF", badMagic instanceof Error, badMagic?.message ?? "");

// Un archivo más pequeño que el tamaño esperado es una descarga truncada.
const truncated = path.join(modelsDir(rtHome), "trunc", "trunc.gguf");
await mkdir(path.dirname(truncated), { recursive: true });
await writeFile(truncated, "GGUF");
const store = new ModelStore(rtHome);
store.upsert({
  id: "trunc",
  label: "truncado",
  repo: "local",
  file: "trunc.gguf",
  context: 4096,
  sizeBytes: 1000,
});
const listed = store.list().find((m) => m.id === "trunc");
check("runtime: detecta archivo incompleto", listed?.downloaded === false, listed?.error ?? "");

// El stream puede terminar "bien" con menos bytes que content-length.
const http = createServer((_req, res) => {
  res.writeHead(200, { "content-length": "1000" });
  res.end("corto");
});
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const port = (http.address() as AddressInfo).port;
const short = path.join(rtHome, "short.bin");
const shortErr = await downloadFile(
  `http://127.0.0.1:${port}/x`,
  short,
  () => {},
  undefined,
  undefined,
  1000,
)
  .then(() => null)
  .catch((err: Error) => err);
check("runtime: detecta descarga truncada", shortErr instanceof Error, shortErr?.message ?? "");
http.close();

const notGguf = path.join(rtHome, "model.bin");
await writeFile(notGguf, "x");
const wrongType = await manager
  .importModel({ path: notGguf })
  .then(() => null)
  .catch((err: Error) => err);
check("runtime: import exige .gguf", wrongType instanceof Error, wrongType?.message ?? "");

const missingPath = await manager
  .importModel({ path: path.join(rtHome, "nope.gguf") })
  .then(() => null)
  .catch((err: Error) => err);
check("runtime: import valida que exista", missingPath instanceof Error);

console.log(failures ? `\n${failures} fallo(s)` : "\ntodo correcto");
process.exit(failures ? 1 : 0);
