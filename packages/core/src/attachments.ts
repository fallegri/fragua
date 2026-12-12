import type { ChatAttachment } from "./types.js";

/** Tamaño legible para humanos (1.2 MB, 34 KB, 512 B). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/**
 * Convierte el texto del usuario + sus adjuntos en el contenido que ve el
 * modelo. Los adjuntos viven en el workspace, así que además del extracto se
 * indica la ruta para que el agente pueda leer el archivo completo con tools.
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
