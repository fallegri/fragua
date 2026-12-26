import { normalizeClaimKey, type FileClaim, type TeamStore } from "./team.js";

export type PolicyDecision = "allow" | "deny";

/** Alcance de escritura/lectura para una tarea (columna `sessions.scope_json`). */
export interface Scope {
  /** Globs permitidos para escritura (normalizados, en minúsculas al comparar). */
  write: string[];
  /** Globs permitidos para lectura; vacío = sin restricción salvo `deny`. */
  read: string[];
  /** Siempre prohibido, aunque encaje en `write`. */
  deny: string[];
  /** Herramientas habilitadas. Vacío = ninguna. */
  tools: string[];
  /** Rutas que solo un escritor a la vez (claims siempre exclusivos). */
  hotspots: string[];
}

/** Hotspots por defecto si el alcance no los declara (F2.4 los leerá del manifiesto). */
export const DEFAULT_HOTSPOTS = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "tsconfig*.json",
  "db/migrations/**",
  "fragua.project.json",
];

export function emptyScope(): Scope {
  return { write: [], read: [], deny: [], tools: [], hotspots: [] };
}

/** Normaliza una ruta relativa: `/`, sin `./` ni `/` inicial, minúsculas. */
export function normalizeRelPath(p: string): string {
  return normalizeClaimKey(p);
}

function hasTraversal(normalized: string): boolean {
  return (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.endsWith("/..")
  );
}

/** Reconstruye un `Scope` válido desde `sessions.scope_json`. */
export function parseScopeJson(json: string | null | undefined): Scope | undefined {
  if (!json) return undefined;
  try {
    const raw = JSON.parse(json) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const list = (value: unknown) =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    return {
      write: list(obj.write),
      read: list(obj.read),
      deny: list(obj.deny),
      tools: list(obj.tools),
      hotspots: list(obj.hotspots),
    };
  } catch {
    return undefined;
  }
}

function globToRegExp(glob: string): RegExp {
  const pattern = normalizeRelPath(glob) || "**";
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") i++;
        if (pattern[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

export function matchGlob(glob: string, relPath: string): boolean {
  return globToRegExp(glob).test(normalizeRelPath(relPath));
}

function matchesAny(patterns: string[], normalizedPath: string): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(normalizedPath));
}

/** ¿Puede esta tarea escribir `relPath`? `deny` gana siempre. */
export function checkWrite(scope: Scope, relPath: string): PolicyDecision {
  const normalized = normalizeRelPath(relPath);
  if (!normalized || hasTraversal(normalized)) return "deny";
  if (matchesAny(scope.deny ?? [], normalized)) return "deny";
  return matchesAny(scope.write ?? [], normalized) ? "allow" : "deny";
}

/** ¿Puede esta tarea leer `relPath`? `deny` gana siempre. */
export function checkRead(scope: Scope, relPath: string): PolicyDecision {
  const normalized = normalizeRelPath(relPath);
  if (!normalized || hasTraversal(normalized)) return "deny";
  if (matchesAny(scope.deny ?? [], normalized)) return "deny";
  if ((scope.read?.length ?? 0) === 0) return "allow";
  if (matchesAny(scope.read, normalized)) return "allow";
  return matchesAny(scope.write ?? [], normalized) ? "allow" : "deny";
}

/** ¿Está habilitada la herramienta en el alcance? */
export function checkTool(scope: Scope, tool: string): PolicyDecision {
  const tools = scope.tools ?? [];
  if (tools.includes("*")) return "allow";
  if (tools.includes(tool)) return "allow";
  if (tool === "run_bash" && tools.includes("run_bash:test")) return "allow";
  return "deny";
}

/** ¿Es una ruta sensible/hotspot? Se reclama siempre en exclusiva. */
export function isHotspot(scope: Scope, relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return matchesAny([...DEFAULT_HOTSPOTS, ...(scope.hotspots ?? [])], normalized);
}

export class ClaimBusyError extends Error {
  readonly holder: FileClaim;
  constructor(holder: FileClaim, holderName?: string) {
    const who = holderName || holder.userId;
    super(
      `«${holder.pathKey}» está siendo editado por ${who} (tarea ${holder.sessionId}). ` +
        `Espera, pide el relevo o elige otro archivo.`,
    );
    this.name = "ClaimBusyError";
    this.holder = holder;
  }
}

export interface ClaimServiceOptions {
  /** Vida de un claim sin renovar (por defecto 30 min). */
  ttlMs?: number;
  /** Espera máxima con backoff antes de rendirse (por defecto 60 s). */
  waitMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Adquirente de claims tipo CSMA/CA: reintenta con backoff exponencial y
 * jitter; los claims viven en SQLite (`file_claims`) y caducan por TTL.
 */
export class ClaimService {
  readonly ttlMs: number;
  readonly waitMs: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;

  constructor(
    private readonly team: TeamStore,
    opts: ClaimServiceOptions = {},
  ) {
    this.ttlMs = opts.ttlMs ?? 30 * 60_000;
    this.waitMs = opts.waitMs ?? 60_000;
    this.baseDelayMs = opts.baseDelayMs ?? 200;
    this.maxDelayMs = opts.maxDelayMs ?? 5_000;
  }

  async acquire(input: {
    projectId: string;
    sessionId: string;
    userId: string;
    pathKey: string;
    ownerKind?: "human" | "agent";
    reason?: string | null;
    mode?: "exclusive" | "shared";
  }): Promise<FileClaim> {
    const deadline = Date.now() + this.waitMs;
    let delay = this.baseDelayMs;
    while (true) {
      const res = this.team.tryAcquireClaim({
        ...input,
        ttlMs: this.ttlMs,
      });
      if (res.ok) return res.claim;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const holderName = this.team.getUser(res.holder.userId)?.name;
        throw new ClaimBusyError(res.holder, holderName);
      }
      const jitter = Math.floor(Math.random() * Math.min(100, Math.max(1, delay / 2)));
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(remaining, delay + jitter)),
      );
      delay = Math.min(this.maxDelayMs, delay * 2);
    }
  }
}
