import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OpenAIProvider } from "./provider/openai.js";
import { configureSqlite } from "./sqlite.js";
import { AnthropicProvider } from "./provider/anthropic.js";
import type { Provider } from "./types.js";

export type UserProviderKind = "openai" | "anthropic";

/** Modelo declarado por un proveedor personal («Mi IA»). */
export interface UserProviderModel {
  /** Nombre exacto que espera el endpoint (p. ej. `Qwen3VL-4B-Instruct`). */
  id: string;
  label?: string;
  /** El modelo acepta imágenes (vision). Habilita adjuntar fotos/PDF. */
  vision?: boolean;
  context?: number;
}

/** Fila pública: nunca incluye la API key. */
export interface UserProvider {
  id: string;
  userId: string;
  label: string;
  kind: UserProviderKind;
  baseUrl: string;
  models: UserProviderModel[];
  hasKey: boolean;
  created: string;
  updated: string;
}

export interface UserProviderInput {
  label: string;
  kind?: UserProviderKind;
  baseUrl: string;
  apiKey?: string;
  models: UserProviderModel[];
}

export interface ResolvedUserModel {
  record: UserProvider;
  model: UserProviderModel;
}

function newId(): string {
  return `prv_${randomBytes(9).toString("hex")}`;
}

function normalizeModels(models: unknown): UserProviderModel[] {
  if (!Array.isArray(models)) return [];
  const out: UserProviderModel[] = [];
  for (const raw of models) {
    if (typeof raw === "string") {
      const id = raw.trim();
      if (id) out.push({ id });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      ...(typeof item.label === "string" && item.label ? { label: item.label } : {}),
      ...(item.vision === true ? { vision: true } : {}),
      ...(typeof item.context === "number" ? { context: item.context } : {}),
    });
  }
  return out;
}

/**
 * Guarda los endpoints de inferencia que añade cada usuario («Mi IA»).
 *
 * La API key se cifra con AES-256-GCM usando una clave derivada de `auth.key`.
 * `list()`/`get()` nunca devuelven la clave: solo `hasKey`.
 */
export class UserProviderStore {
  private db: DatabaseSync;
  private cipherKey: Buffer;

  constructor(file: string, secret: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    configureSqlite(this.db);
    this.cipherKey = createHash("sha256").update(`fragua:user-providers:${secret}`).digest();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_providers (
        id         TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        label      TEXT NOT NULL,
        kind       TEXT NOT NULL,
        base_url   TEXT NOT NULL,
        models     TEXT NOT NULL,
        api_key_enc TEXT,
        created    TEXT NOT NULL,
        updated    TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_providers_user ON user_providers(user_id);
    `);
  }

  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.cipherKey, iv);
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${data.toString("base64url")}`;
  }

  private decrypt(value: string): string | undefined {
    const parts = value.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") return undefined;
    try {
      const iv = Buffer.from(parts[1]!, "base64url");
      const tag = Buffer.from(parts[2]!, "base64url");
      const data = Buffer.from(parts[3]!, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.cipherKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return undefined;
    }
  }

  private toView(row: Record<string, unknown>): UserProvider {
    let models: UserProviderModel[] = [];
    try {
      models = normalizeModels(JSON.parse(String(row.models ?? "[]")));
    } catch {
      models = [];
    }
    return {
      id: String(row.id),
      userId: String(row.user_id),
      label: String(row.label),
      kind: row.kind === "anthropic" ? "anthropic" : "openai",
      baseUrl: String(row.base_url),
      models,
      hasKey: Boolean(row.api_key_enc),
      created: String(row.created),
      updated: String(row.updated),
    };
  }

  list(userId: string): UserProvider[] {
    const rows = this.db
      .prepare("SELECT * FROM user_providers WHERE user_id = ? ORDER BY created")
      .all(userId) as unknown as Record<string, unknown>[];
    return rows.map((row) => this.toView(row));
  }

  get(id: string, userId: string): UserProvider | undefined {
    const row = this.db
      .prepare("SELECT * FROM user_providers WHERE id = ? AND user_id = ?")
      .get(id, userId) as unknown as Record<string, unknown> | undefined;
    return row ? this.toView(row) : undefined;
  }

  create(userId: string, input: UserProviderInput): UserProvider {
    const now = new Date().toISOString();
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO user_providers
           (id, user_id, label, kind, base_url, models, api_key_enc, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        input.label.trim() || "Mi IA",
        input.kind === "anthropic" ? "anthropic" : "openai",
        input.baseUrl.trim().replace(/\/+$/, ""),
        JSON.stringify(normalizeModels(input.models)),
        input.apiKey ? this.encrypt(input.apiKey) : null,
        now,
        now,
      );
    return this.get(id, userId)!;
  }

  update(
    id: string,
    userId: string,
    patch: Partial<UserProviderInput>,
  ): UserProvider | undefined {
    const current = this.get(id, userId);
    if (!current) return undefined;
    const label = patch.label?.trim() || current.label;
    const kind = patch.kind ?? current.kind;
    const baseUrl = (patch.baseUrl ?? current.baseUrl).trim().replace(/\/+$/, "");
    const models = patch.models ? normalizeModels(patch.models) : current.models;
    // apiKey === "" borra la clave; undefined la mantiene.
    if (patch.apiKey !== undefined) {
      this.db
        .prepare("UPDATE user_providers SET api_key_enc = ? WHERE id = ? AND user_id = ?")
        .run(patch.apiKey ? this.encrypt(patch.apiKey) : null, id, userId);
    }
    this.db
      .prepare(
        `UPDATE user_providers
            SET label = ?, kind = ?, base_url = ?, models = ?, updated = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(
        label,
        kind,
        baseUrl,
        JSON.stringify(models),
        new Date().toISOString(),
        id,
        userId,
      );
    return this.get(id, userId);
  }

  remove(id: string, userId: string): boolean {
    const before = this.get(id, userId);
    if (!before) return false;
    this.db
      .prepare("DELETE FROM user_providers WHERE id = ? AND user_id = ?")
      .run(id, userId);
    return true;
  }

  /** Clave descifrada, solo para hablar con el endpoint. */
  apiKey(id: string, userId: string): string | undefined {
    const row = this.db
      .prepare("SELECT api_key_enc FROM user_providers WHERE id = ? AND user_id = ?")
      .get(id, userId) as unknown as { api_key_enc?: string | null } | undefined;
    if (!row?.api_key_enc) return undefined;
    return this.decrypt(row.api_key_enc);
  }

  /** Construye el provider HTTP que se usará para inferir. */
  provider(record: UserProvider): Provider {
    const apiKey = this.apiKey(record.id, record.userId);
    return record.kind === "anthropic"
      ? new AnthropicProvider(`mine:${record.label}`, record.baseUrl, apiKey)
      : new OpenAIProvider(`mine:${record.label}`, record.baseUrl, apiKey);
  }

  /**
   * Interpreta una ref `mine/<providerId>/<modelo>`. Devuelve `undefined` si no
   * existe o pertenece a otro usuario.
   */
  resolve(ref: string, userId: string): ResolvedUserModel | undefined {
    if (!ref.startsWith("mine/")) return undefined;
    const rest = ref.slice("mine/".length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return undefined;
    const providerId = rest.slice(0, slash);
    const modelId = rest.slice(slash + 1);
    const record = this.get(providerId, userId);
    if (!record) return undefined;
    const model = record.models.find((m) => m.id === modelId);
    if (!model) return undefined;
    return { record, model };
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
