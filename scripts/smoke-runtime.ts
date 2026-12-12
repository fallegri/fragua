import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CATALOG,
  ModelStore,
  RuntimeManager,
  buildLlamaArgs,
  mmprojFile,
  modelsDir,
  type LocalModel,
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
} finally {
  await rm(home, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} fallo(s)`);
  process.exit(1);
}
console.log("\ntodo correcto");
