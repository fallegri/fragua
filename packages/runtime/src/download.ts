import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DownloadProgress } from "./types.js";

export function hfResolveUrl(repo: string, file: string): string {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/${repo}/resolve/main/${encoded}`;
}

export interface HfFileInfo {
  size?: number;
  sha256?: string;
}

/** Exact size and LFS sha256 for a file inside a Hugging Face repo. */
export async function hfFileInfo(
  repo: string,
  file: string,
  token?: string,
): Promise<HfFileInfo> {
  try {
    const res = await fetch(`https://huggingface.co/api/models/${repo}?blobs=true`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return {};
    const data = (await res.json()) as {
      siblings?: { rfilename: string; size?: number; lfs?: { size?: number; oid?: string } }[];
    };
    const sib = (data.siblings ?? []).find((s) => s.rfilename === file);
    if (!sib) return {};
    return { size: sib.lfs?.size ?? sib.size, sha256: sib.lfs?.oid };
  } catch {
    return {};
  }
}

export async function downloadFile(
  url: string,
  dest: string,
  onProgress: (p: DownloadProgress) => void,
  signal?: AbortSignal,
  token?: string,
  expectedSize?: number,
): Promise<void> {
  await mkdir(dest.replace(/[\\/][^\\/]+$/, ""), { recursive: true });

  let start = 0;
  try {
    start = (await stat(dest)).size;
  } catch {
    start = 0;
  }

  const headers: Record<string, string> = {};
  if (start > 0) headers.range = `bytes=${start}-`;
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers, redirect: "follow", signal });
  if (!res.ok || !res.body) {
    throw new Error(`Descarga fallida: HTTP ${res.status} ${res.statusText}`);
  }

  const append = res.status === 206 && start > 0;
  if (start > 0 && !append) start = 0;

  const contentLength = res.headers.get("content-length");
  const encoded = res.headers.get("content-encoding");
  const total = contentLength ? Number(contentLength) + start : expectedSize;

  let received = start;
  const out = createWriteStream(dest, { flags: append ? "a" : "w" });
  const body = Readable.fromWeb(res.body as never);
  body.on("data", (chunk: Buffer) => {
    received += chunk.length;
    onProgress({ received, total });
  });
  await pipeline(body, out);

  // A truncated response can end the stream cleanly; never accept a short body.
  if (total && !encoded && received !== total) {
    throw new Error(
      `Descarga incompleta: ${received} de ${total} bytes (${((received / total) * 100).toFixed(1)}%)`,
    );
  }
  onProgress({ received, total: total ?? received });
}

/** sha256 of a file, streaming (no full read into memory). */
export async function sha256File(file: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}
