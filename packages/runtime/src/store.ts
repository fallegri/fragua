import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import type { LocalModel } from "./types.js";

export function modelsDir(home: string): string {
  return path.join(home, "models");
}

export function modelFile(home: string, model: LocalModel): string {
  if (model.filePath) return model.filePath;
  return path.join(modelsDir(home), model.id, path.basename(model.file));
}

/** Local path of the mmproj (vision encoder), if the model declares one. */
export function mmprojFile(home: string, model: LocalModel): string | undefined {
  if (model.mmprojPath) return model.mmprojPath;
  if (!model.mmprojFile) return undefined;
  return path.join(modelsDir(home), model.id, path.basename(model.mmprojFile));
}

export class ModelStore {
  private file: string;
  private models: LocalModel[] = [];

  constructor(private readonly home: string) {
    mkdirSync(modelsDir(home), { recursive: true });
    this.file = path.join(home, "models.json");
    if (existsSync(this.file)) {
      try {
        this.models = JSON.parse(readFileSync(this.file, "utf8")) as LocalModel[];
      } catch {
        this.models = [];
      }
    }
  }

  list(): LocalModel[] {
    return this.models.map((m) => {
      const file = modelFile(this.home, m);
      const exists = existsSync(file);
      let sizeOk = true;
      let actual = 0;
      // Downloaded models have a known size: a short file is a truncated
      // download, not a usable model.
      if (exists && !m.filePath && m.sizeBytes) {
        try {
          actual = statSync(file).size;
          sizeOk = actual === m.sizeBytes;
        } catch {
          sizeOk = false;
        }
      }

      const mmproj = mmprojFile(this.home, m);
      const needsMmproj = Boolean(mmproj);
      const mmprojExists = mmproj ? existsSync(mmproj) : true;
      let mmprojSizeOk = true;
      let mmprojActual = 0;
      // A half-downloaded mmproj makes the model unusable for vision: the
      // supervisor refuses to load it and asks for a re-download.
      if (mmprojExists && mmproj && !m.mmprojPath && m.mmprojSizeBytes) {
        try {
          mmprojActual = statSync(mmproj).size;
          mmprojSizeOk = mmprojActual === m.mmprojSizeBytes;
        } catch {
          mmprojSizeOk = false;
        }
      }
      const mmprojOk = mmprojExists && mmprojSizeOk;
      const mmprojMissing = needsMmproj && exists && !mmprojOk;

      let error = m.error;
      if (!sizeOk) {
        error =
          m.error && m.error.startsWith("Descarga cancelada")
            ? m.error
            : `Archivo incompleto: ${actual} de ${m.sizeBytes} bytes`;
      } else if (mmprojMissing && !mmprojExists) {
        error = "Falta el mmproj (visión): vuelve a descargar el modelo";
      } else if (mmprojMissing) {
        error = `mmproj incompleto: ${mmprojActual} de ${m.mmprojSizeBytes} bytes`;
      }

      return {
        ...m,
        downloaded: exists && sizeOk && mmprojOk,
        missing: Boolean(m.filePath) && !exists,
        mmprojMissing,
        error,
      };
    });
  }

  get(id: string): LocalModel | undefined {
    return this.list().find((m) => m.id === id);
  }

  upsert(model: LocalModel): void {
    const idx = this.models.findIndex((m) => m.id === model.id);
    if (idx >= 0) this.models[idx] = { ...this.models[idx], ...model };
    else this.models.push(model);
    this.save();
  }

  remove(id: string): void {
    this.models = this.models.filter((m) => m.id !== id);
    this.save();
  }

  private save(): void {
    writeFileSync(this.file, JSON.stringify(this.models, null, 2), "utf8");
  }
}
