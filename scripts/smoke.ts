import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTools, toolMap, type ToolContext } from "@fragua/core";
import {
  CATALOG,
  LlamaSupervisor,
  ModelStore,
  RuntimeManager,
  buildReport,
  downloadFile,
  modelsDir,
  parseLlamaDevices,
  type HardwareProfile,
} from "@fragua/runtime";

const dir = await mkdtemp(path.join(tmpdir(), "fragua-smoke-"));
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
  { path: "src/hello.ts", old_string: "'world'", new_string: "'fragua'" },
  ctx,
);
check("edit_file", !edit.isError, edit.content);
const updated = await readFile(path.join(dir, "src/hello.ts"), "utf8");
check("edit_file contenido", updated.includes("fragua"));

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

const grep = await tools.get("grep")!.run({ pattern: "fragua" }, ctx);
check("grep", grep.content.includes("hello.ts"), grep.content);

const list = await tools.get("list_dir")!.run({ path: "src" }, ctx);
check("list_dir", list.content.includes("hello.ts"), list.content);

const bash = await tools
  .get("run_bash")!
  .run({ command: 'node -e "console.log(6*7)"' }, ctx);
check("run_bash", bash.content.includes("42"), bash.content.trim());

// runtime: localización del binario de llama.cpp
const binHome = await mkdtemp(path.join(tmpdir(), "fragua-bin-"));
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

const rtHome = await mkdtemp(path.join(tmpdir(), "fragua-rt-"));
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
  1,
  1000,
)
  .then(() => null)
  .catch((err: Error) => err);
check("runtime: detecta descarga truncada", shortErr instanceof Error, shortErr?.message ?? "");
http.close();

// La descarga avisa del progreso mientras el archivo crece, no solo al acabar.
const slow = createServer((_req, res) => {
  res.writeHead(200, { "content-length": "1000" });
  let sent = 0;
  const timer = setInterval(() => {
    const chunk = Math.min(300, 1000 - sent);
    res.write(Buffer.alloc(chunk, 7));
    sent += chunk;
    if (sent >= 1000) {
      clearInterval(timer);
      res.end();
    }
  }, 150);
  res.on("close", () => clearInterval(timer));
});
await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
const slowPort = (slow.address() as AddressInfo).port;
const seen: number[] = [];
await downloadFile(
  `http://127.0.0.1:${slowPort}/x`,
  path.join(rtHome, "slow.bin"),
  ({ received }) => seen.push(received),
  undefined,
  undefined,
  1,
  1000,
);
slow.close();
check(
  "runtime: progreso de descarga en streaming",
  seen.some((n) => n > 0 && n < 1000),
  seen.join(","),
);
check(
  "runtime: el progreso termina en el tamaño esperado",
  seen.at(-1) === 1000,
  seen.join(","),
);

// hardware: parser de llama-server + recomendación de modelos
const devices = parseLlamaDevices(
  "Available devices:\n" +
    "  Vulkan0: NVIDIA GeForce GTX 1070 (8274 MiB, 7500 MiB free)\n" +
    "  Vulkan1: Intel(R) UHD Graphics 630 (16312 MiB, 15544 MiB free)\n",
);
check("hardware: parsea dispositivos", devices.length === 2, devices.map((d) => d.backend).join(","));

const profile: HardwareProfile = {
  os: "test",
  cpu: { model: "test cpu", cores: 12 },
  ramTotalBytes: 32 * 1024 ** 3,
  ramFreeBytes: 16 * 1024 ** 3,
  diskFreeBytes: 200 * 1024 ** 3,
  gpus: [
    {
      backend: "Vulkan0",
      name: "NVIDIA GeForce GTX 1070",
      totalBytes: 8 * 1024 ** 3,
      freeBytes: 7 * 1024 ** 3,
      source: "llama",
    },
  ],
  bestGpu: {
    backend: "Vulkan0",
    name: "NVIDIA GeForce GTX 1070",
    totalBytes: 8 * 1024 ** 3,
    freeBytes: 7 * 1024 ** 3,
    source: "llama",
  },
  vramBudgetBytes: Math.floor(8 * 1024 ** 3 * 0.92),
  notes: [],
};
const report = buildReport(profile, CATALOG);
const fit7 = report.fits.find((f) => f.id === "qwen2.5-coder-7b-q4")!;
const fit14 = report.fits.find((f) => f.id === "qwen2.5-coder-14b-q4")!;
const fit3 = report.fits.find((f) => f.id === "llama-3.2-3b-q4")!;
check("hardware: 7B entra en 8 GB", fit7.vram !== "no", fit7.note);
check("hardware: 7B limita el contexto", fit7.maxContext > 0 && fit7.maxContext <= 16384, String(fit7.maxContext));
check("hardware: 14B no entra en 8 GB", fit14.vram === "no", fit14.note);
check("hardware: 3B entra completo", fit3.vram === "full", fit3.note);
check("hardware: headline útil", report.headline.includes("VRAM") || report.headline.includes("CPU"), report.headline);

const cpuOnly = buildReport(
  { ...profile, gpus: [], bestGpu: undefined, vramBudgetBytes: 0 },
  CATALOG,
);
check(
  "hardware: sin GPU no promete VRAM",
  cpuOnly.fits.every((f) => f.vram === "no"),
  cpuOnly.headline,
);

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
