import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ChatAttachment } from "./types.js";

/** Tamaño legible para humanos (1.2 MB, 34 KB, 512 B). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function isImageAttachment(attachment: ChatAttachment): boolean {
  return attachment.kind === "image";
}

/**
 * Rutas del workspace que hay que enviar como imágenes al modelo:
 * una imagen suelta o las páginas renderizadas de un PDF escaneado.
 */
export function attachmentImagePaths(attachment: ChatAttachment): string[] {
  if (attachment.kind === "image") return [attachment.path];
  if (attachment.kind === "pdf") return attachment.images ?? [];
  return [];
}

/**
 * Convierte el texto del usuario + sus adjuntos en el contenido que ve el
 * modelo. Las imágenes no se meten aquí: cada provider las añade como content
 * parts (base64) porque el formato es distinto en OpenAI y Anthropic.
 */
export function renderUserContent(
  text: string,
  attachments?: ChatAttachment[],
): string {
  const trimmed = text.trim();
  if (!attachments?.length) return text;

  const parts: string[] = [];
  if (trimmed) parts.push(trimmed);

  for (const attachment of attachments) {
    if (isImageAttachment(attachment)) {
      parts.push(
        `[Imagen adjunta: ${attachment.name} (${formatBytes(attachment.size)}) — ruta en el workspace: ${attachment.path}]`,
      );
      continue;
    }

    if (attachment.kind === "pdf") {
      const pages = attachment.pages ? `, ${attachment.pages} páginas` : "";
      const lines = [
        `[PDF adjunto: ${attachment.name} (${formatBytes(attachment.size)}${pages}) — ruta en el workspace: ${attachment.path}]`,
      ];
      if (attachment.preview?.trim()) {
        lines.push("Texto extraído (extracto inicial):");
        lines.push("```");
        lines.push(attachment.preview.trimEnd());
        lines.push("```");
        lines.push(
          "El extracto puede estar truncado: usa read_file (con offset/limit) o bash para leer el resto si hace falta.",
        );
      } else {
        lines.push(
          "El PDF no tiene capa de texto (escaneo). Se envían páginas como imágenes cuando el modelo tiene visión.",
        );
      }
      parts.push(lines.join("\n"));
      continue;
    }

    const lines = [
      `[Adjunto: ${attachment.name} (${formatBytes(attachment.size)}) — ruta en el workspace: ${attachment.path}]`,
    ];
    if (attachment.preview?.trim()) {
      lines.push("Extracto inicial del archivo:");
      lines.push("```");
      lines.push(attachment.preview.trimEnd());
      lines.push("```");
      lines.push(
        "El extracto puede estar truncado: usa read_file (con offset/limit) o bash para leer el resto si hace falta.",
      );
    } else {
      lines.push(
        "Sin extracto de texto (archivo binario o vacío): ábrelo con las herramientas si necesitas su contenido.",
      );
    }
    parts.push(lines.join("\n"));
  }

  return parts.join("\n\n");
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export function imageMime(file: string): string {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "image/png";
}

/**
 * Lee una imagen del workspace y la devuelve en base64.
 * Se cachea por ruta+mtime: el loop del agente repite la petición en cada
 * paso y no queremos re-codificar el mismo PNG 20 veces.
 */
const imageCache = new Map<string, { mime: string; data: string }>();

export async function readImageFile(
  relPath: string,
  workspace?: string,
  mimeHint?: string,
): Promise<{ mime: string; data: string }> {
  if (!workspace) {
    throw new Error(`El adjunto "${relPath}" es una imagen y falta el workspace para leerla`);
  }
  const root = path.resolve(workspace);
  const full = path.resolve(root, relPath);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Adjunto fuera del workspace: ${relPath}`);
  }

  const info = await stat(full);
  const key = `${full}:${info.mtimeMs}:${info.size}`;
  const cached = imageCache.get(key);
  if (cached) return cached;

  const buffer = await readFile(full);
  const result = {
    mime: mimeHint || imageMime(full),
    data: buffer.toString("base64"),
  };
  imageCache.set(key, result);
  // Cache pequeño: las conversaciones largas no deben retener MBs.
  if (imageCache.size > 8) {
    const oldest = imageCache.keys().next().value;
    if (oldest) imageCache.delete(oldest);
  }
  return result;
}

/** Imágenes de un adjunto, listas para el provider (base64). */
export async function readAttachmentImages(
  attachment: ChatAttachment,
  workspace?: string,
): Promise<{ mime: string; data: string }[]> {
  const out: { mime: string; data: string }[] = [];
  for (const relPath of attachmentImagePaths(attachment)) {
    // El mime del PDF es application/pdf: para sus páginas se deduce del .png.
    const hint = attachment.kind === "image" ? attachment.mime : undefined;
    out.push(await readImageFile(relPath, workspace, hint));
  }
  return out;
}

export async function readImageDataUrl(
  attachment: ChatAttachment,
  workspace?: string,
): Promise<string> {
  const images = await readAttachmentImages(attachment, workspace);
  const first = images[0];
  if (!first) throw new Error(`El adjunto "${attachment.name}" no tiene imágenes`);
  return `data:${first.mime};base64,${first.data}`;
}
