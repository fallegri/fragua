import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_HOTSPOTS,
  checkWrite,
  matchGlob,
  normalizeRelPath,
  parseScopeJson,
  type Scope,
} from "./policy.js";
import { normalizeClaimKey } from "./team.js";

/** Error de negocio de alcance/manifiesto/orquestador (status HTTP sugerido). */
export class ScopeError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ScopeError";
  }
}

export interface ManifestDomain {
  /** Globs que puede escribir un miembro con la especialidad del dominio. */
  write: string[];
}

export interface ManifestCheck {
  name: string;
  cmd: string;
  /** Tipo de verificación para clasificar el fallo del Circuit Breaker (F5). */
  kind?: "lint" | "type" | "test";
}

export interface ProjectManifest {
  hotspots: string[];
  domains: Record<string, ManifestDomain>;
  deny: string[];
  sensitive: string[];
  /** Checks de merge; si falta, `MergeService` usa package.json. */
  checks?: ManifestCheck[];
}

/** Capacidades de aprobación conocidas (F2.4). */
export const KNOWN_CAPABILITIES = [
  "approve:merge",
  "approve:data",
  "approve:security",
  "approve:schema",
  "approve:infra",
] as const;

/** Especialidades de ejemplo del plan; el manifiesto puede añadir más dominios. */
export const KNOWN_SPECIALTIES = [
  "frontend",
  "middle",
  "backend",
  "dba",
  "procedures",
  "security",
  "qa",
  "docs",
  "devops",
  "architect",
] as const;

/** Alias de especialidad → dominio del manifiesto. */
const SPECIALTY_DOMAIN_ALIASES: Record<string, string> = {
  procedures: "dba",
  database: "dba",
  front: "frontend",
  api: "backend",
  infra: "devops",
};

const DEFAULT_DENY = [".env", ".env.*", ".git/**", ".fragua/**", "backups/**"];

const MANIFEST_FILE = "fragua.project.json";

export const DEFAULT_MANIFEST: ProjectManifest = {
  hotspots: [...DEFAULT_HOTSPOTS],
  domains: {},
  deny: [...DEFAULT_DENY],
  sensitive: [],
};

const SPECIALTY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const CAPABILITY_RE = /^approve:[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?$/;

function normalizePattern(value: string): string {
  return normalizeClaimKey(value);
}

function cleanPatterns(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`«${field}» debe ser una lista de strings`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`«${field}» debe ser una lista de strings`);
    const normalized = normalizePattern(item);
    if (!normalized) continue;
    if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
      throw new Error(`«${field}» contiene una ruta con traversal: ${item}`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** Valida y normaliza un `fragua.project.json` ya parseado. */
export function parseManifest(raw: unknown): ProjectManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("el manifiesto debe ser un objeto JSON");
  }
  const obj = raw as Record<string, unknown>;
  const hotspots = cleanPatterns(obj.hotspots, "hotspots");
  const deny = cleanPatterns(obj.deny, "deny");
  const sensitive = cleanPatterns(obj.sensitive, "sensitive");

  let checks: ManifestCheck[] | undefined;
  if (obj.checks !== undefined && obj.checks !== null) {
    if (!Array.isArray(obj.checks)) {
      throw new Error("«checks» debe ser una lista");
    }
    checks = obj.checks.map((item, index) => {
      if (typeof item === "string") {
        const cmd = item.trim();
        if (!cmd) throw new Error(`checks[${index}] está vacío`);
        return { name: `check-${index + 1}`, cmd };
      }
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const entry = item as { name?: unknown; cmd?: unknown; kind?: unknown };
        if (typeof entry.cmd !== "string" || !entry.cmd.trim()) {
          throw new Error(`checks[${index}].cmd debe ser un comando no vacío`);
        }
        if (
          entry.kind !== undefined &&
          entry.kind !== "lint" &&
          entry.kind !== "type" &&
          entry.kind !== "test"
        ) {
          throw new Error(`checks[${index}].kind debe ser lint, type o test`);
        }
        return {
          name:
            typeof entry.name === "string" && entry.name.trim()
              ? entry.name.trim()
              : `check-${index + 1}`,
          cmd: entry.cmd.trim(),
          ...(entry.kind ? { kind: entry.kind } : {}),
        };
      }
      throw new Error(`checks[${index}] inválido`);
    });
  }

  const domains: Record<string, ManifestDomain> = {};
  if (obj.domains !== undefined && obj.domains !== null) {
    if (typeof obj.domains !== "object" || Array.isArray(obj.domains)) {
      throw new Error("«domains» debe ser un objeto { dominio: { write: [...] } }");
    }
    for (const [rawName, rawDomain] of Object.entries(obj.domains as Record<string, unknown>)) {
      const name = rawName.trim().toLowerCase();
      if (!SPECIALTY_RE.test(name)) {
        throw new Error(`nombre de dominio inválido: «${rawName}»`);
      }
      if (!rawDomain || typeof rawDomain !== "object" || Array.isArray(rawDomain)) {
        throw new Error(`dominio «${name}»: se esperaba un objeto con { write }`);
      }
      const write = cleanPatterns((rawDomain as { write?: unknown }).write, `domains.${name}.write`);
      domains[name] = { write };
    }
  }
  return {
    hotspots,
    domains,
    deny,
    sensitive,
    ...(checks !== undefined ? { checks } : {}),
  };
}

export interface LoadedManifest {
  manifest: ProjectManifest;
  exists: boolean;
  error: string | null;
}

/** Lee `fragua.project.json` de la raíz del repo; si falta o es inválido, default. */
export function readProjectManifest(repoRoot: string): LoadedManifest {
  const file = path.join(repoRoot, MANIFEST_FILE);
  if (!existsSync(file)) {
    return { manifest: cloneManifest(DEFAULT_MANIFEST), exists: false, error: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return { manifest: parseManifest(parsed), exists: true, error: null };
  } catch (err) {
    return {
      manifest: cloneManifest(DEFAULT_MANIFEST),
      exists: true,
      error: `fragua.project.json inválido: ${(err as Error).message}`,
    };
  }
}

export function cloneManifest(manifest: ProjectManifest): ProjectManifest {
  return {
    hotspots: [...manifest.hotspots],
    domains: Object.fromEntries(
      Object.entries(manifest.domains).map(([name, domain]) => [
        name,
        { write: [...domain.write] },
      ]),
    ),
    deny: [...manifest.deny],
    sensitive: [...manifest.sensitive],
    ...(manifest.checks !== undefined
      ? { checks: manifest.checks.map((check) => ({ ...check })) }
      : {}),
  };
}

export function manifestHasDomains(manifest: ProjectManifest): boolean {
  return Object.keys(manifest.domains).length > 0;
}

/** Normaliza y valida una lista de especialidades (etiquetas). */
export function normalizeSpecialties(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ScopeError(400, "«specialties» debe ser una lista de strings");
  }
  const out: string[] = [];
  for (const raw of value as string[]) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (!SPECIALTY_RE.test(token)) {
      throw new ScopeError(400, `especialidad inválida: «${raw}»`);
    }
    if (!out.includes(token)) out.push(token);
    if (out.length > 20) throw new ScopeError(400, "demasiadas especialidades");
  }
  return out;
}

/** Normaliza y valida una lista de capacidades (`approve:*`). */
export function normalizeCapabilities(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ScopeError(400, "«capabilities» debe ser una lista de strings");
  }
  const out: string[] = [];
  for (const raw of value as string[]) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (!CAPABILITY_RE.test(token)) {
      throw new ScopeError(400, `capacidad inválida: «${raw}» (usa approve:<dominio>)`);
    }
    if (!out.includes(token)) out.push(token);
    if (out.length > 20) throw new ScopeError(400, "demasiadas capacidades");
  }
  return out;
}

/** Dominio del manifiesto que corresponde a una especialidad, si existe. */
export function domainForSpecialty(
  manifest: ProjectManifest,
  specialty: string,
): string | undefined {
  const token = specialty.trim().toLowerCase();
  if (manifest.domains[token]) return token;
  const alias = SPECIALTY_DOMAIN_ALIASES[token];
  if (alias && manifest.domains[alias]) return alias;
  return undefined;
}

/** Globos de escritura asociados a una lista de especialidades. */
export function writeForSpecialties(
  manifest: ProjectManifest,
  specialties: string[],
): { write: string[]; domains: string[] } {
  const write: string[] = [];
  const domains: string[] = [];
  for (const specialty of specialties) {
    const domain = domainForSpecialty(manifest, specialty);
    if (!domain || domains.includes(domain)) continue;
    domains.push(domain);
    for (const glob of manifest.domains[domain]!.write) {
      if (!write.includes(glob)) write.push(glob);
    }
  }
  return { write, domains };
}

export function defaultDenyPatterns(manifest: ProjectManifest): string[] {
  return unique([...DEFAULT_DENY, ...manifest.deny]);
}

export function defaultHotspotPatterns(manifest: ProjectManifest): string[] {
  return unique([...DEFAULT_HOTSPOTS, MANIFEST_FILE, ...manifest.hotspots]);
}

export function manifestFileName(): string {
  return MANIFEST_FILE;
}

function unique(list: string[]): string[] {
  const out: string[] = [];
  for (const item of list) if (!out.includes(item)) out.push(item);
  return out;
}

/** ¿El patrón pedido cabe dentro de alguno de los globs permitidos? */
export function patternCoveredBy(allowed: string[], requested: string): boolean {
  const target = normalizePattern(requested);
  if (!target) return false;
  const hasGlob = /[*?]/.test(target);
  for (const glob of allowed) {
    const normalized = normalizePattern(glob);
    if (normalized === "**") return true;
    if (matchGlob(normalized, target)) return true;
    if (!hasGlob && matchGlob(normalized, `${target}/**`)) return true;
  }
  return false;
}

export function isFullWriteScope(write: string[]): boolean {
  return write.some((glob) => normalizePattern(glob) === "**");
}

/** Intersección aproximada de dos globs (suficiente para RTS/CTS y avisos). */
export function globIntersects(aRaw: string, bRaw: string): boolean {
  const a = normalizePattern(aRaw);
  const b = normalizePattern(bRaw);
  if (!a || !b) return false;
  if (a === b || a === "**" || b === "**") return true;
  const aHasGlob = /[*?]/.test(a);
  const bHasGlob = /[*?]/.test(b);
  if (!aHasGlob && matchGlob(b, a)) return true;
  if (!bHasGlob && matchGlob(a, b)) return true;
  if (!aHasGlob && !bHasGlob) return false;
  const prefix = (p: string) => p.slice(0, p.search(/[*?]/));
  const pa = prefix(a);
  const pb = prefix(b);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

export function writesOverlap(a: string[], b: string[]): boolean {
  for (const x of a) for (const y of b) if (globIntersects(x, y)) return true;
  return false;
}

export interface DerivedTaskScope {
  scope: Scope;
  domains: string[];
  specialties: string[];
  /** El writeSet salió de dominios del manifiesto (no es el `**` heredado). */
  restricted: boolean;
  warnings: string[];
}

export interface BuildTaskScopeInput {
  manifest: ProjectManifest;
  specialties?: string[];
  /** Rutas/globs concretos que la tarea pide tocar; estrechan el writeSet. */
  paths?: string[];
  /** Herramientas disponibles del servidor (se excluye run_bash por defecto). */
  availableTools?: string[];
  /** Alcance explícito (API/tests): se sanea y se le añaden deny/hotspots. */
  explicitScope?: Scope | null;
  denyRunBash?: boolean;
}

/**
 * Calcula el `writeSet` de una tarea a partir del manifiesto (F2.4):
 * - especialidades con dominio → unión de sus `write`;
 * - si el manifiesto no define dominios o no hay especialidades → `**` (legado);
 * - `paths` estrecha el alcance y se valida contra los dominios;
 * - deny/hotspots siempre incluyen los del manifiesto y los seguros.
 */
export function buildTaskScope(input: BuildTaskScopeInput): DerivedTaskScope {
  const { manifest } = input;
  const warnings: string[] = [];
  const deny = defaultDenyPatterns(manifest);
  const hotspots = defaultHotspotPatterns(manifest);

  if (input.explicitScope) {
    const explicit = input.explicitScope;
    return {
      scope: {
        write: unique(explicit.write.map(normalizePattern).filter(Boolean)),
        read: unique(explicit.read.map(normalizePattern).filter(Boolean)),
        deny: unique([...deny, ...explicit.deny.map(normalizePattern).filter(Boolean)]),
        tools: explicit.tools,
        hotspots: unique([
          ...hotspots,
          ...explicit.hotspots.map(normalizePattern).filter(Boolean),
        ]),
      },
      domains: [],
      specialties: [],
      restricted: false,
      warnings,
    };
  }

  const specialties = normalizeSpecialties(input.specialties ?? []);
  if (
    input.paths !== undefined &&
    (!Array.isArray(input.paths) || input.paths.some((p) => typeof p !== "string"))
  ) {
    throw new ScopeError(400, "«paths» debe ser una lista de strings");
  }
  const requestedPaths = (input.paths ?? [])
    .map((p) => normalizePattern(p))
    .filter(Boolean);
  for (const p of requestedPaths) {
    if (p === ".." || p.startsWith("../") || p.includes("/../")) {
      throw new ScopeError(400, `ruta con traversal: ${p}`);
    }
  }

  let write: string[];
  let domains: string[] = [];
  let restricted = false;

  if (manifestHasDomains(manifest) && specialties.length > 0) {
    const found = writeForSpecialties(manifest, specialties);
    if (!found.domains.length) {
      throw new ScopeError(
        400,
        `ninguna especialidad tuya (${specialties.join(", ")}) tiene dominio en el manifiesto ` +
          `(dominios: ${Object.keys(manifest.domains).join(", ")})`,
      );
    }
    write = found.write;
    domains = found.domains;
    restricted = true;
    if (requestedPaths.length) {
      for (const p of requestedPaths) {
        if (!patternCoveredBy(write, p)) {
          throw new ScopeError(
            403,
            `la ruta «${p}» está fuera de tu alcance (dominios: ${domains.join(", ")}); ` +
              `pide una expansión de alcance o usa una tarea del dominio correspondiente`,
          );
        }
      }
      write = requestedPaths;
    }
  } else {
    write = requestedPaths.length ? requestedPaths : ["**"];
    if (manifestHasDomains(manifest) && specialties.length === 0) {
      warnings.push("sin especialidades asignadas: alcance completo ** (asigna una especialidad al miembro)");
    }
  }

  const tools = (input.availableTools ?? []).filter(
    (tool) => !(input.denyRunBash !== false && tool === "run_bash"),
  );
  return {
    scope: {
      write: unique(write),
      read: [],
      deny,
      tools,
      hotspots,
    },
    domains,
    specialties,
    restricted,
    warnings,
  };
}

/**
 * Devuelve las zonas sensibles del manifiesto tocadas por `files`, agrupadas
 * por capacidad de aprobación (`approve:schema`, `approve:security`, ...).
 */
export interface RequiredCapability {
  capability: string;
  patterns: string[];
  files: string[];
}

export function capabilityForSensitivePattern(pattern: string): string {
  const p = normalizePattern(pattern);
  if (
    p.startsWith("db/") ||
    p.includes("migration") ||
    p.includes("schema") ||
    p.endsWith(".sql") ||
    p.includes("/sql/")
  ) {
    return "approve:schema";
  }
  if (
    p.startsWith("infra") ||
    p.startsWith(".github") ||
    p.includes("deploy") ||
    p.includes("docker") ||
    p.includes("ci/")
  ) {
    return "approve:infra";
  }
  if (p.startsWith("data") || p.includes("seed") || p.includes("dataset")) {
    return "approve:data";
  }
  return "approve:security";
}

export function requiredCapabilitiesForPaths(
  manifest: ProjectManifest,
  files: string[],
): RequiredCapability[] {
  const byCapability = new Map<string, RequiredCapability>();
  for (const pattern of manifest.sensitive) {
    const capability = capabilityForSensitivePattern(pattern);
    for (const file of files) {
      if (!matchGlob(pattern, file)) continue;
      let entry = byCapability.get(capability);
      if (!entry) {
        entry = { capability, patterns: [], files: [] };
        byCapability.set(capability, entry);
      }
      if (!entry.patterns.includes(pattern)) entry.patterns.push(pattern);
      if (!entry.files.includes(file)) entry.files.push(file);
    }
  }
  return [...byCapability.values()];
}

export function pathsInScope(scope: Scope, paths: string[]): boolean {
  return paths.every((p) => checkWrite(scope, p) === "allow");
}

export interface PlannedScopeCheck {
  ok: boolean;
  scope?: Scope;
  domains?: string[];
  error?: string;
  status?: 400 | 403 | 409;
}

/** Valida que un scope_json legado siga siendo un Scope válido. */
export function parseStoredScope(json: string | null | undefined): Scope | undefined {
  return parseScopeJson(json);
}

export function normalizedManifestPath(relPath: string): string {
  return normalizeRelPath(relPath);
}
