/** Llamada a herramienta detectada en texto plano (sin `tool_calls` nativo). */
export interface TextToolCall {
  name: string;
  args: Record<string, unknown>;
}

type Resolution =
  | { kind: "hold" }
  | { kind: "reject" }
  | { kind: "call"; consumed: number; calls: TextToolCall[] };

/**
 * Modelos locales pequeños (p. ej. Qwen2.5-Coder con llama.cpp) a veces
 * escriben la llamada en el contenido en lugar de usar `tool_calls`:
 *
 *   ```json
 *   {"name": "write_file", "arguments": {"path": "a.txt", "content": "hola"}}
 *   ```
 *
 * o con etiquetas `<tool_call>…</tool_call>`, `<{"name": …}>`, etc. Este
 * filtro las detecta al vuelo, las convierte en `tool_call` y oculta el JSON
 * del texto visible. Solo acepta nombres de herramientas conocidas.
 */
export class TextToolCallFilter {
  private buf = "";
  private calls: TextToolCall[] = [];
  private readonly allowed: Set<string>;

  constructor(toolNames: Iterable<string>) {
    this.allowed = new Set(toolNames);
  }

  /** Añade un delta de contenido y devuelve el texto seguro para mostrar. */
  push(delta: string): string {
    this.buf += delta;
    return this.drain(false);
  }

  /** Vacía lo pendiente al cerrar el stream y entrega las llamadas detectadas. */
  finish(): { text: string; calls: TextToolCall[] } {
    const text = this.drain(true);
    const calls = this.calls;
    this.calls = [];
    return { text, calls };
  }

  private drain(final: boolean): string {
    let out = "";
    while (this.buf.length) {
      const idx = this.findCandidateStart(this.buf);
      if (idx < 0) {
        if (final) {
          out += this.buf;
          this.buf = "";
          break;
        }
        const keep = this.unsafeSuffixLength(this.buf);
        const cut = this.buf.length - keep;
        if (cut <= 0) break;
        out += this.buf.slice(0, cut);
        this.buf = this.buf.slice(cut);
        break;
      }
      if (idx > 0) {
        const prefix = this.buf.slice(0, idx);
        if (prefix.trim() !== "") {
          out += prefix;
          this.buf = this.buf.slice(idx);
          continue;
        }
        // Prefijo solo con espacios: si el candidato es una llamada real,
        // esos espacios también sobran.
        const res = this.tryResolve(this.buf.slice(idx), final);
        if (res.kind === "hold") break;
        if (res.kind === "call") {
          this.calls.push(...res.calls);
          this.buf = this.buf.slice(idx + res.consumed);
          continue;
        }
        out += prefix + this.buf[idx];
        this.buf = this.buf.slice(idx + 1);
        continue;
      }

      const res = this.tryResolve(this.buf, final);
      if (res.kind === "hold") break;
      if (res.kind === "reject") {
        out += this.buf[0];
        this.buf = this.buf.slice(1);
        continue;
      }
      this.calls.push(...res.calls);
      this.buf = this.buf.slice(res.consumed);
    }
    if (final && this.buf.length) {
      out += this.buf;
      this.buf = "";
    }
    return out;
  }

  private tryResolve(s: string, final: boolean): Resolution {
    const lower = s.toLowerCase();
    if (s.startsWith("```")) return this.resolveFence(s, final);
    if (lower.startsWith("<tool_call")) return this.resolveToolCallTag(s, final);
    if (s.startsWith("<{")) return this.resolveAngleJson(s, final);
    if (lower.startsWith("<function")) return this.resolveFunctionTag(s, final);
    if (s.startsWith("{")) return this.resolveBareJson(s, final);
    return { kind: "reject" };
  }

  private resolveFence(s: string, final: boolean): Resolution {
    const after = s.slice(3);
    let info = "";
    let bodyStart = -1;
    const nl = after.search(/\r?\n/);
    if (nl >= 0) {
      info = after.slice(0, nl).trim().toLowerCase();
      bodyStart = 3 + nl + (after[nl] === "\r" ? 2 : 1);
    } else {
      const brace = after.search(/[{\[]/);
      if (brace >= 0) {
        info = after.slice(0, brace).trim().toLowerCase();
        bodyStart = 3 + brace;
      } else {
        info = after.trim().toLowerCase();
        if (info === "" || "json".startsWith(info)) {
          return final ? { kind: "reject" } : { kind: "hold" };
        }
        return { kind: "reject" };
      }
    }
    if (info !== "" && info !== "json") return { kind: "reject" };

    let pos = bodyStart;
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    if (pos >= s.length) return final ? { kind: "reject" } : { kind: "hold" };
    const end = scanJsonEnd(s, pos);
    if (end < 0) return final ? { kind: "reject" } : { kind: "hold" };
    const calls = parseJsonToolCalls(s.slice(pos, end), this.allowed);
    if (!calls) return { kind: "reject" };

    let afterJson = end;
    while (afterJson < s.length) {
      const ch = s[afterJson];
      if (/\s/.test(ch)) {
        afterJson++;
        continue;
      }
      // Algunos modelos cierran el objeto con una llave extra (`}}}`) antes
      // del fence; se ignora para no dejar basura en el chat.
      if (ch === "}") {
        afterJson++;
        continue;
      }
      break;
    }
    const closing = s.slice(afterJson);
    if (closing.startsWith("```")) {
      return { kind: "call", consumed: afterJson + 3, calls };
    }
    if (closing === "") {
      return final
        ? { kind: "call", consumed: s.length, calls }
        : { kind: "hold" };
    }
    if ("```".startsWith(closing)) {
      return final ? { kind: "reject" } : { kind: "hold" };
    }
    return { kind: "reject" };
  }

  private resolveToolCallTag(s: string, final: boolean): Resolution {
    const openEnd = s.indexOf(">");
    if (openEnd < 0) return final ? { kind: "reject" } : { kind: "hold" };
    const header = s.slice(0, openEnd + 1).toLowerCase();
    if (!/^<tool_call\b[^>]*>$/.test(header)) return { kind: "reject" };
    const rest = s.slice(openEnd + 1);
    const close = rest.toLowerCase().indexOf("</tool_call>");
    if (close < 0) {
      if (!final) return { kind: "hold" };
      const calls = parseJsonToolCalls(rest.trim(), this.allowed);
      return calls ? { kind: "call", consumed: s.length, calls } : { kind: "reject" };
    }
    const calls = parseJsonToolCalls(rest.slice(0, close).trim(), this.allowed);
    if (!calls) return { kind: "reject" };
    return {
      kind: "call",
      consumed: openEnd + 1 + close + "</tool_call>".length,
      calls,
    };
  }

  private resolveAngleJson(s: string, final: boolean): Resolution {
    const end = scanJsonEnd(s, 1);
    if (end < 0) return final ? { kind: "reject" } : { kind: "hold" };
    const calls = parseJsonToolCalls(s.slice(1, end), this.allowed);
    if (!calls) return { kind: "reject" };
    const tail = s.slice(end);
    const m = /^\s*>/.exec(tail);
    if (m) return { kind: "call", consumed: end + m[0].length, calls };
    if (!final && tail.trim() === "") return { kind: "hold" };
    return { kind: "call", consumed: end, calls };
  }

  private resolveFunctionTag(s: string, final: boolean): Resolution {
    const tagEnd = findTagEnd(s, 0);
    if (tagEnd < 0) return final ? { kind: "reject" } : { kind: "hold" };
    const tag = s.slice(0, tagEnd + 1);
    const selfContained = /\/\s*>$/.test(tag) || /\barguments\s*=/i.test(tag);
    const attrName = readAttribute(tag, "name");
    const attrArgs = readAttribute(tag, "arguments");
    if (attrName && selfContained) {
      const calls = buildCall(attrName, attrArgs ?? "{}", this.allowed);
      if (!calls) return { kind: "reject" };
      let consumed = tagEnd + 1;
      const restLower = s.slice(consumed).toLowerCase();
      if (restLower.startsWith("</function>")) consumed += "</function>".length;
      return { kind: "call", consumed, calls };
    }
    const eq = /^<function\s*=\s*["']?([\w.-]+)["']?\s*>/i.exec(tag);
    if (eq) {
      const rest = s.slice(tagEnd + 1);
      const closeIdx = rest.toLowerCase().indexOf("</function>");
      if (closeIdx < 0) return final ? { kind: "reject" } : { kind: "hold" };
      const calls = buildCall(eq[1], rest.slice(0, closeIdx).trim(), this.allowed);
      if (!calls) return { kind: "reject" };
      return {
        kind: "call",
        consumed: tagEnd + 1 + closeIdx + "</function>".length,
        calls,
      };
    }
    const named = /^<function\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>/i.exec(tag);
    if (!named) return { kind: "reject" };
    const rest = s.slice(tagEnd + 1);
    const closeIdx = rest.toLowerCase().indexOf("</function>");
    if (closeIdx < 0) return final ? { kind: "reject" } : { kind: "hold" };
    const calls = buildCall(named[1], rest.slice(0, closeIdx).trim(), this.allowed);
    if (!calls) return { kind: "reject" };
    return {
      kind: "call",
      consumed: tagEnd + 1 + closeIdx + "</function>".length,
      calls,
    };
  }

  private resolveBareJson(s: string, final: boolean): Resolution {
    const end = scanJsonEnd(s, 0);
    if (end < 0) return final ? { kind: "reject" } : { kind: "hold" };
    const calls = parseJsonToolCalls(s.slice(0, end), this.allowed);
    if (!calls) return { kind: "reject" };
    return { kind: "call", consumed: end, calls };
  }

  private findCandidateStart(s: string): number {
    let best = -1;
    const consider = (i: number) => {
      if (i >= 0 && (best < 0 || i < best)) best = i;
    };
    const lower = s.toLowerCase();
    for (const marker of ["<tool_call", "<function"]) {
      consider(lower.indexOf(marker));
    }
    consider(s.indexOf("```"));
    consider(s.indexOf("<{"));
    const re = /(^|\n)([ \t]*)\{\s*"name"\s*:/g;
    const m = re.exec(s);
    if (m) consider(m.index + m[1].length + m[2].length);
    return best;
  }

  /** Longitud del sufijo que podría ser el comienzo de un candidato. */
  private unsafeSuffixLength(s: string): number {
    let keep = 0;
    const lower = s.toLowerCase();
    for (const marker of ["<tool_call", "<function"]) {
      for (let n = 1; n < marker.length; n++) {
        if (lower.endsWith(marker.slice(0, n))) {
          keep = Math.max(keep, n);
          break;
        }
      }
    }
    if (s.endsWith("`")) keep = Math.max(keep, s.endsWith("``") ? 2 : 1);
    if (s.endsWith("<")) keep = Math.max(keep, 1);
    // JSON suelto al inicio de línea: puede cruzar saltos de línea antes de
    // `"name"` (p. ej. `{\n  "name": ...`).
    const lineStartRe = /(^|\n)[ \t]*\{/g;
    let m: RegExpExecArray | null;
    let lastLineStart = -1;
    let lastBrace = -1;
    while ((m = lineStartRe.exec(s))) {
      lastLineStart = m.index + m[1].length;
      lastBrace = lineStartRe.lastIndex - 1;
    }
    if (lastLineStart >= 0 && lastBrace >= 0) {
      const rest = s.slice(lastBrace + 1).trim();
      if (
        rest === "" ||
        /^"(?:n(?:a(?:m(?:e)?)?)?)?"?\s*:?$/.test(rest)
      ) {
        keep = Math.max(keep, s.length - lastLineStart);
      }
    }
    return keep;
  }
}

/** Extrae llamadas escritas como texto en una respuesta completa. */
export function extractTextToolCalls(
  content: string,
  toolNames: Iterable<string>,
): { calls: TextToolCall[]; text: string } {
  const filter = new TextToolCallFilter(toolNames);
  const first = filter.push(content);
  const end = filter.finish();
  return { text: first + end.text, calls: end.calls };
}

function buildCall(
  name: string,
  rawArgs: string | undefined,
  allowed: Set<string>,
): TextToolCall[] | null {
  if (!allowed.has(name)) return null;
  const text = (rawArgs ?? "").trim();
  let args: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }
  return [{ name, args }];
}

function parseJsonToolCalls(text: string, allowed: Set<string>): TextToolCall[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const items = Array.isArray(value) ? value : [value];
  if (!items.length) return null;
  const calls: TextToolCall[] = [];
  for (const item of items) {
    const call = parseOneCall(item, allowed);
    if (!call) return null;
    calls.push(call);
  }
  return calls;
}

function parseOneCall(value: unknown, allowed: Set<string>): TextToolCall | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  // { type: "function", function: { name, arguments } }
  if (obj.function && typeof obj.function === "object" && !Array.isArray(obj.function)) {
    return parseOneCall(obj.function, allowed);
  }
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name || !allowed.has(name)) return null;
  const rawArgs = obj.arguments ?? obj.parameters ?? {};
  let args: Record<string, unknown>;
  if (typeof rawArgs === "string") {
    if (!rawArgs.trim()) {
      args = {};
    } else {
      try {
        const parsed = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        args = parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    args = rawArgs as Record<string, unknown>;
  } else {
    return null;
  }
  return { name, args };
}

function scanJsonEnd(s: string, start: number): number {
  const open = s[start];
  if (open !== "{" && open !== "[") return -1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function findTagEnd(s: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

function readAttribute(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(tag);
  if (!m) return undefined;
  return decodeEntities(m[1] ?? m[2] ?? "");
}

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}
