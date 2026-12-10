import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DownloadProgress } from "./types.js";

export function hfResolveUrl(repo: string, file: string): string {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/${repo}/resolve/main/${encoded}`;
}

export async function downloadFile(
  url: string,
  dest: string,
  onProgress: (p: DownloadProgress) => void,
  signal?: AbortSignal,
  token?: string,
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
  const total = contentLength ? Number(contentLength) + start : undefined;

  let received = start;
  const out = createWriteStream(dest, { flags: append ? "a" : "w" });
  const body = Readable.fromWeb(res.body as never);
  body.on("data", (chunk: Buffer) => {
    received += chunk.length;
    onProgress({ received, total });
  });
  await pipeline(body, out);
  onProgress({ received, total: total ?? received });
}
