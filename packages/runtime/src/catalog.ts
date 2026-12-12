import type { LocalModel } from "./types.js";

/**
 * Curated GGUF catalogue. Sizes are approximate (Q4_K_M).
 * Ids are stable: they name the folder under `models/`.
 */
export const CATALOG: LocalModel[] = [
  {
    id: "qwen2.5-coder-7b-q4",
    label: "Qwen2.5 Coder 7B · Q4_K_M",
    repo: "bartowski/Qwen2.5-Coder-7B-Instruct-GGUF",
    file: "Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf",
    context: 16384,
    sizeBytes: 4_680_000_000,
  },
  {
    id: "qwen2.5-coder-14b-q4",
    label: "Qwen2.5 Coder 14B · Q4_K_M",
    repo: "bartowski/Qwen2.5-Coder-14B-Instruct-GGUF",
    file: "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
    context: 8192,
    sizeBytes: 8_990_000_000,
  },
  {
    id: "llama-3.2-3b-q4",
    label: "Llama 3.2 3B · Q4_K_M",
    repo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    file: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    context: 8192,
    sizeBytes: 2_020_000_000,
  },
  {
    id: "qwen3-vl-4b-q4",
    label: "Qwen3-VL 4B · Q4_K_M",
    repo: "Qwen/Qwen3-VL-4B-Instruct-GGUF",
    file: "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
    mmprojFile: "mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf",
    context: 8192,
    sizeBytes: 2_400_000_000,
    mmprojSizeBytes: 500_000_000,
    vision: true,
  },
];

async function listHfFiles(repo: string): Promise<string[]> {
  const res = await fetch(`https://huggingface.co/api/models/${repo}`);
  if (!res.ok) throw new Error(`HuggingFace HTTP ${res.status} para ${repo}`);
  const json = (await res.json()) as { siblings?: { rfilename: string }[] };
  return (json.siblings ?? []).map((s) => s.rfilename);
}

export async function listHfGguf(repo: string): Promise<string[]> {
  return (await listHfFiles(repo)).filter(
    (f) => f.toLowerCase().endsWith(".gguf") && !/mmproj/i.test(f),
  );
}

/** Vision projector shipped next to the model, if the repo has one. */
export async function resolveHfMmproj(repo: string): Promise<string | undefined> {
  const files = (await listHfFiles(repo)).filter(
    (f) => f.toLowerCase().endsWith(".gguf") && /^mmproj[-_.]/i.test(f),
  );
  const lower = (f: string) => f.toLowerCase();
  return (
    files.find((f) => lower(f).includes("q8_0")) ??
    files.find((f) => lower(f).includes("f16")) ??
    files[0]
  );
}

/** Pick the best default quantization from a repo (Q4_K_M > Q4_K_S > any). */
export async function resolveHfFile(repo: string): Promise<string> {
  const files = await listHfGguf(repo);
  if (!files.length) throw new Error(`El repo ${repo} no contiene archivos GGUF`);
  const lower = (f: string) => f.toLowerCase();
  return (
    files.find((f) => lower(f).includes("q4_k_m")) ??
    files.find((f) => lower(f).includes("q4_k_s")) ??
    files.find((f) => lower(f).includes("q4")) ??
    files.sort((a, b) => a.length - b.length)[0]!
  );
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
