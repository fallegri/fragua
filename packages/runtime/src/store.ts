import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { LocalModel } from "./types.js";

export function modelsDir(home: string): string {
  return path.join(home, "models");
}

export function modelFile(home: string, model: LocalModel): string {
  if (model.filePath) return model.filePath;
  return path.join(modelsDir(home), model.id, path.basename(model.file));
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
      const downloaded = existsSync(modelFile(this.home, m));
      return {
        ...m,
        downloaded,
        missing: Boolean(m.filePath) && !downloaded,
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
