import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import os from "node:os";
import type { LocalModel } from "./types.js";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export interface GpuInfo {
  backend: string;
  name: string;
  totalBytes: number;
  freeBytes: number;
  source: "llama" | "nvidia-smi";
}

export interface HardwareProfile {
  os: string;
  cpu: { model: string; cores: number };
  ramTotalBytes: number;
  ramFreeBytes: number;
  diskFreeBytes?: number;
  gpus: GpuInfo[];
  /** Discrete GPU with the most VRAM, if any. */
  bestGpu?: GpuInfo;
  /** Safe VRAM budget for one model (total * 0.92). */
  vramBudgetBytes: number;
  notes: string[];
}

export type FitLevel = "full" | "partial" | "no";

export interface ModelFit {
  id: string;
  label: string;
  sizeBytes: number;
  context: number;
  /** Fits entirely in VRAM at its configured context. */
  vram: FitLevel;
  /** Largest context that still fits in VRAM (0 = does not fit). */
  maxContext: number;
  /** Could run on CPU RAM (slow) if it does not fit in VRAM. */
  cpuOk: boolean;
  note: string;
}

export interface HardwareReport {
  profile: HardwareProfile;
  fits: ModelFit[];
  /** One-line recommendation in Spanish. */
  headline: string;
}

/** Uso en vivo de la GPU (vía `nvidia-smi`). */
export interface GpuUsage {
  name?: string;
  usedBytes: number;
  totalBytes: number;
  temperatureC?: number;
  utilizationPct?: number;
  source: "nvidia-smi";
}

/** Lee uso/total de VRAM, temperatura y utilización de la GPU; `null` si no hay `nvidia-smi`. */
export async function readGpuUsage(timeoutMs = 4000): Promise<GpuUsage | null> {
  const out = await run(
    "nvidia-smi",
    [
      "--query-gpu=name,memory.used,memory.total,temperature.gpu,utilization.gpu",
      "--format=csv,noheader,nounits",
    ],
    timeoutMs,
  );
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;
    const used = Number(parts[1]);
    const total = Number(parts[2]);
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) continue;
    const temp = parts[3] !== undefined && parts[3] !== "" ? Number(parts[3]) : NaN;
    const util = parts[4] !== undefined && parts[4] !== "" ? Number(parts[4]) : NaN;
    return {
      ...(parts[0] ? { name: parts[0] } : {}),
      usedBytes: used * MiB,
      totalBytes: total * MiB,
      ...(Number.isFinite(temp) ? { temperatureC: temp } : {}),
      ...(Number.isFinite(util) ? { utilizationPct: util } : {}),
      source: "nvidia-smi",
    };
  }
  return null;
}

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(file, args, { windowsHide: true });
    } catch {
      resolve("");
      return;
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.on("data", (d) => (out += String(d)));
    child.stderr?.on("data", (d) => (out += String(d)));
    child.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

/** `llama-server --list-devices` prints `Vulkan0: Name (8192 MiB, 7500 MiB free)`. */
export function parseLlamaDevices(out: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z]+)(\d+):\s+(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)/.exec(line);
    if (!m) continue;
    gpus.push({
      backend: `${m[1]}${m[2]}`,
      name: m[3]!.trim(),
      totalBytes: Number(m[4]) * MiB,
      freeBytes: Number(m[5]) * MiB,
      source: "llama",
    });
  }
  return gpus;
}

async function nvidiaGpus(): Promise<GpuInfo[]> {
  const out = await run(
    "nvidia-smi",
    ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
    8000,
  );
  const gpus: GpuInfo[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(.*?),\s*(\d+),\s*(\d+)\s*$/.exec(line.trim());
    if (!m) continue;
    gpus.push({
      backend: "CUDA",
      name: m[1]!.trim(),
      totalBytes: Number(m[2]) * MiB,
      freeBytes: Number(m[3]) * MiB,
      source: "nvidia-smi",
    });
  }
  return gpus;
}

export async function detectHardware(opts: {
  binaryPath?: string;
  home: string;
}): Promise<HardwareProfile> {
  const notes: string[] = [];
  let gpus: GpuInfo[] = [];

  if (opts.binaryPath && existsSync(opts.binaryPath)) {
    const out = await run(opts.binaryPath, ["--list-devices"], 12_000);
    gpus = parseLlamaDevices(out);
  }
  if (!gpus.length) gpus = await nvidiaGpus();
  if (!gpus.length) notes.push("No se detectó GPU: los modelos correrán en CPU (lento).");

  // Integrated GPUs report shared system RAM as "free", which would overstate
  // what a model can use. Only a discrete GPU counts as VRAM.
  const discrete = gpus.filter((g) => !/intel/i.test(g.name));
  const usable = discrete.length ? discrete : gpus;
  usable.sort((a, b) => b.totalBytes - a.totalBytes);
  const bestGpu = usable[0];

  if (gpus.length > usable.length) {
    notes.push("Se ignoran GPUs integradas (comparten RAM del sistema).");
  }
  if (gpus.length > 0 && !discrete.length) {
    notes.push(
      "La GPU detectada es integrada: usa RAM del sistema, así que no cuenta como VRAM dedicada.",
    );
  }

  let diskFreeBytes: number | undefined;
  try {
    const s = await statfs(opts.home);
    diskFreeBytes = Number(s.bavail) * Number(s.bsize);
  } catch {
    // optional
  }

  const ramTotalBytes = os.totalmem();
  return {
    os: `${os.type()} ${os.release()} (${process.arch})`,
    cpu: {
      model: os.cpus()[0]?.model.trim() ?? "CPU desconocida",
      cores: os.availableParallelism?.() ?? os.cpus().length,
    },
    ramTotalBytes,
    ramFreeBytes: os.freemem(),
    diskFreeBytes,
    gpus: usable,
    bestGpu: discrete.length ? bestGpu : undefined,
    vramBudgetBytes: discrete.length && bestGpu ? Math.floor(bestGpu.totalBytes * 0.92) : 0,
    notes,
  };
}

/** GiB per 1k tokens, scaled from a 7B Q4 model (~0.11 GiB/1k with GQA). */
function kvPer1kTokens(sizeBytes: number): number {
  return 0.115 * (sizeBytes / (4.7 * GiB));
}

export function buildReport(profile: HardwareProfile, models: LocalModel[]): HardwareReport {
  const budget = profile.vramBudgetBytes;
  const ramUsable = Math.max(0, profile.ramTotalBytes - 4 * GiB);
  const overhead = 0.8 * GiB;

  const fits: ModelFit[] = models.map((m) => {
    const size = (m.sizeBytes ?? 4 * GiB) + (m.mmprojSizeBytes ?? 0);
    const weights = size * 1.05;
    const kv = kvPer1kTokens(size);
    const needAt = (ctx: number) => weights + kv * (ctx / 1000) + overhead;

    let vram: FitLevel = "no";
    let maxContext = 0;
    if (budget > 0) {
      const room = budget * 0.95 - weights - overhead;
      if (room > 0) {
        maxContext = Math.min(m.context, Math.floor((room / kv) * 1000));
        if (maxContext >= 2048) {
          vram = maxContext >= m.context ? "full" : "partial";
        } else {
          maxContext = 0;
        }
      }
    }

    const cpuOk = size * 1.15 <= ramUsable;
    let note: string;
    if (vram === "full") note = `cabe en VRAM con ${Math.round(maxContext / 1024)}k de contexto`;
    else if (vram === "partial") note = `cabe en VRAM solo hasta ~${Math.round(maxContext / 1024)}k de contexto`;
    else if (cpuOk) note = "no cabe en VRAM; solo CPU/RAM (lento)";
    else note = "demasiado grande para este equipo";

    return {
      id: m.id,
      label: m.label,
      sizeBytes: size,
      context: m.context,
      vram,
      maxContext,
      cpuOk,
      note,
    };
  });

  const gpuText = profile.bestGpu
    ? `${profile.bestGpu.name} · ${(profile.bestGpu.totalBytes / GiB).toFixed(1)} GB VRAM`
    : "sin GPU";
  const ramText = `${(profile.ramTotalBytes / GiB).toFixed(0)} GB RAM`;

  const full = fits.filter((f) => f.vram === "full").sort((a, b) => b.sizeBytes - a.sizeBytes);
  const partial = fits
    .filter((f) => f.vram === "partial")
    .sort((a, b) => b.maxContext - a.maxContext);
  const onCpu = fits.filter((f) => f.cpuOk).sort((a, b) => b.sizeBytes - a.sizeBytes);

  let headline: string;
  if (full.length) {
    const best = full[0]!;
    headline = `Máximo cómodo: ${best.label} (~${(best.sizeBytes / GiB).toFixed(1)} GB de VRAM) en ${gpuText}.`;
  } else if (partial.length) {
    const best = partial[0]!;
    headline = `Con ${gpuText} cabe ${best.label} si recortas el contexto a ~${Math.round(best.maxContext / 1024)}k.`;
  } else if (onCpu.length) {
    const best = onCpu[0]!;
    headline = profile.bestGpu
      ? `${gpuText} no carga el catálogo en VRAM; ${best.label} funcionaría en CPU (lento).`
      : `Sin GPU compatible: como máximo ${best.label} en CPU con ${ramText} (lento).`;
  } else {
    headline = "Este equipo no puede cargar ninguno de los modelos del catálogo.";
  }

  return { profile, fits, headline };
}

export interface ParallelResourceEstimate {
  parallel: number;
  context: number;
  perSlotContext: number;
  weightsBytes: number;
  kvPerSlotBytes: number;
  kvTotalBytes: number;
  overheadBytes: number;
  totalBytes: number;
}

/**
 * Estimación conservadora de VRAM para `--parallel` (F5): los pesos no se
 * duplican, pero cada ranura reserva KV/buffers para su contexto.
 */
export function estimateParallelResources(input: {
  modelSizeBytes?: number;
  context: number;
  parallel: number;
  overheadBytes?: number;
}): ParallelResourceEstimate {
  const parallel = Math.max(1, Math.floor(input.parallel));
  const context = Math.max(1, Math.floor(input.context));
  const size = Math.max(1, input.modelSizeBytes ?? 4 * GiB);
  const weightsBytes = Math.round(size * 1.05);
  const kvPerSlotBytes = Math.round(kvPer1kTokens(size) * GiB * (context / 1000));
  const kvTotalBytes = kvPerSlotBytes * parallel;
  const overheadBytes = Math.round(input.overheadBytes ?? 0.8 * GiB);
  return {
    parallel,
    context,
    perSlotContext: context,
    weightsBytes,
    kvPerSlotBytes,
    kvTotalBytes,
    overheadBytes,
    totalBytes: weightsBytes + kvTotalBytes + overheadBytes,
  };
}

export interface ParallelBudgetCheck {
  ok: boolean;
  budgetBytes: number;
  estimate: ParallelResourceEstimate;
  message: string;
}

/** Comprueba la estimación contra el presupuesto de VRAM del perfil. */
export function validateParallelBudget(
  profile: Pick<HardwareProfile, "bestGpu" | "vramBudgetBytes">,
  estimate: ParallelResourceEstimate,
): ParallelBudgetCheck {
  const budgetBytes = profile.vramBudgetBytes;
  if (!profile.bestGpu || budgetBytes <= 0) {
    return {
      ok: true,
      budgetBytes,
      estimate,
      message: "sin GPU dedicada detectada: el presupuesto de VRAM no se puede verificar",
    };
  }
  const budget = Math.floor(budgetBytes * 0.95);
  const ok = estimate.totalBytes <= budget;
  return {
    ok,
    budgetBytes,
    estimate,
    message: ok
      ? `cabe en el presupuesto de VRAM (${(estimate.totalBytes / GiB).toFixed(2)} de ${(budget / GiB).toFixed(2)} GiB)`
      : `excede el presupuesto de VRAM: ${(estimate.totalBytes / GiB).toFixed(2)} GiB estimados frente a ${(budget / GiB).toFixed(2)} GiB disponibles; baja --parallel o el contexto`,
  };
}
