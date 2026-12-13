import { createHash } from "node:crypto";
import { mkdir, open, rm, stat, truncate, writeFile } from "node:fs/promises";
import type { DownloadProgress } from "./types.js";

export function hfResolveUrl(repo: string, file: string): string {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/${repo}/resolve/main/${encoded}`;
}

/** Sha256 hexadecimal de un Buffer (síncrono). */
export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Normaliza errores de red para que el mensaje sea legible. */
function friendlyError(err: unknown): string {
  const msg = (err as Error)?.message ?? String(err);
  if (/terminated|aborted|ECONNRESET|socket hang up/i.test(msg)) {
    return "se cortó la conexión antes de terminar";
  }
  return msg;
}

/** Sha256 de un archivo en disco (streaming, asíncrono). */
export async function sha256File(file: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Información exacta de un archivo en Hugging Face (tamaño y sha256). */
export async function hfFileInfo(
  repo: string,
  file: string,
  token?: string,
): Promise<{ size?: number; sha256?: string }> {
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

/** Descarga un rango de bytes [start, end] inclusive y devuelve un Buffer. */
function downloadRange(url: string, start: number, end: number, token?: string): Promise<Buffer> {
  const headers: Record<string, string> = {};
  if (start > 0) headers.range = `bytes=${start}-${end}`;
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(url, { headers, redirect: "follow" }).then((res) => {
    if (!res.ok) throw new Error(`Rango HTTP ${res.status}`);
    if (res.status !== 206) throw new Error(`Servidor no soporta rangos`);
    return res.arrayBuffer().then((buf) => Buffer.from(buf));
  });
}

/** Descarga un archivo, con reanudación y modo paralelo opcional. */
export async function downloadFile(
  url: string,
  dest: string,
  onProgress: (p: DownloadProgress) => void,
  signal?: AbortSignal,
  token?: string,
  parallelChunks: number = 1,
  expectedSize?: number,
): Promise<void> {
  await mkdir(dest.replace(/[\\/][^\\/]+$/, ""), { recursive: true });

  let fileSize = 0;
  try {
    const st = await stat(dest);
    fileSize = st.size;
  } catch {}

  // Si el archivo ya tiene el tamaño esperado (o más), nada que hacer.
  if (expectedSize !== undefined && fileSize >= expectedSize) {
    onProgress({ received: fileSize, total: expectedSize });
    return;
  }

  const headers: Record<string, string> = {};
  if (fileSize > 0) headers.range = `bytes=${fileSize}-`;
  if (token) headers.authorization = `Bearer ${token}`;

  if (signal?.aborted) throw new Error("Descarga cancelada");

  let res: Response;
  try {
    res = await fetch(url, { headers, redirect: "follow", signal });
  } catch (err) {
    if (signal?.aborted) throw new Error("Descarga cancelada");
    throw new Error(`Descarga fallida: ${friendlyError(err)}`);
  }
  if (!res.ok) {
    throw new Error(`Descarga fallida: HTTP ${res.status} ${res.statusText}`);
  }

  // --- MODO LEGACY: descarga completa de un solo hilo (streaming a disco) ---
  if (parallelChunks <= 1) {
    if (!res.body) throw new Error("Descarga fallida: respuesta sin cuerpo");

    // Si el servidor declara content-length, ese es el tamaño esperado total.
    const declared = res.headers.get("content-length");
    const expected =
      expectedSize ?? (declared ? fileSize + Number(declared) : undefined);

    // Si falla a mitad, conservamos el prefijo ya escrito para poder reanudar.
    let received = fileSize;
    const restore = async (): Promise<void> => {
      if (received > 0) await truncate(dest, received).catch(() => undefined);
      else await rm(dest, { force: true }).catch(() => undefined);
    };

    const reader = res.body.getReader();
    const fh = await open(dest, fileSize > 0 ? "a" : "w");
    let lastEmit = 0;
    let failure: unknown;

    try {
      onProgress({ received, total: expected });
      for (;;) {
        if (signal?.aborted) throw new Error("Descarga cancelada");
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await fh.write(value, offset, value.byteLength - offset);
          offset += bytesWritten;
        }
        received += value.byteLength;
        // El manager ya limita los eventos SSE a ~400 ms; avisar aquí permite
        // que la tarjeta muestre el porcentaje mientras el archivo crece.
        const now = Date.now();
        if (now - lastEmit >= 250) {
          lastEmit = now;
          onProgress({ received, total: expected });
        }
      }
    } catch (err) {
      failure = err;
    } finally {
      await fh.close().catch(() => undefined);
    }

    if (failure) {
      await restore();
      if (signal?.aborted) throw new Error("Descarga cancelada");
      throw new Error(`Descarga interrumpida: ${friendlyError(failure)}`);
    }

    const finalSize = (await stat(dest)).size;
    // Verificación OBLIGATORIA: si esperábamos un tamaño y el archivo es corto, lanzar error.
    if (expected !== undefined && finalSize < expected) {
      await restore();
      throw new Error(`Descarga incompleta: ${finalSize} de ${expected} bytes`);
    }
    onProgress({ received: finalSize, total: expected });
    return;
  }

  // --- MODO PARALELO: fragmentar lo que falta ---
  const total = expectedSize ?? (res.headers.get("content-length") ? Number(res.headers.get("content-length")) + fileSize : undefined);
  const remaining = total !== undefined ? Math.max(0, total - fileSize) : 0;
  if (remaining <= 0) {
    onProgress({ received: fileSize, total });
    return;
  }

  const chunkSize = Math.ceil(remaining / parallelChunks);
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < parallelChunks; i++) {
    const s = fileSize + i * chunkSize;
    const e = Math.min(fileSize + (i + 1) * chunkSize - 1, fileSize + remaining - 1);
    if (s <= e) ranges.push({ start: s, end: e });
  }
  if (ranges.length === 0) {
    onProgress({ received: fileSize, total });
    return;
  }

  // Descarga cada rango en paralelo.
  const controller = new AbortController();
  const promises = ranges.map(({ start: rs, end: re }) =>
    downloadRange(url, rs, re, token).then((buf) => ({ buf, start: rs, end: re })).catch((err) => {
      return Promise.reject({ range: { start: rs, end: re }, error: err });
    })
  );

  let results: Array<{ buf: Buffer; start: number; end: number }>;
  try {
    const settled = await Promise.allSettled(promises);
    const ok: Array<{ buf: Buffer; start: number; end: number }> = [];
    for (const s of settled) {
      if (s.status === "fulfilled") {
        ok.push(s.value as { buf: Buffer; start: number; end: number });
      }
    }
    // Retry fallidos de forma secuencial.
    for (const s of settled) {
      if (s.status !== "fulfilled") {
        const reason = s.reason as { range?: { start: number; end: number } };
        const r = reason?.range ?? { start: -1, end: -1 };
        try {
          const buf = await downloadRange(url, r.start, r.end, token);
          ok.push({ buf, start: r.start, end: r.end });
        } catch {
          // segundo intento fallido: se detecta abajo por tamaño
        }
      }
    }
    results = ok;
  } catch (e) {
    await rm(dest, { force: true }).catch(() => undefined);
    throw new Error(`Descarga incompleta: ${(e as Error).message}`);
  } finally {
    controller.abort();
  }

  // Concatenar en orden creciente de start.
  results.sort((a, b) => a.start - b.start);
  const finalBuf = Buffer.concat(results.map((r) => r.buf));

  // Escribir archivo completo (sobrescribimos el parcial).
  await writeFile(dest, finalBuf);
  // Verificación OBLIGATORIA para paralelo también.
  const finalSize = (await stat(dest)).size;
  if (expectedSize !== undefined && finalSize < expectedSize) {
    await rm(dest, { force: true }).catch(() => undefined);
    throw new Error(`Descarga incompleta: ${finalSize} de ${expectedSize} bytes`);
  }
  onProgress({ received: finalSize, total: expectedSize });
}
