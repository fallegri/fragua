/**
 * Limitador de intentos fallidos en memoria.
 *
 * No sustituye a un WAF ni a un sistema distribuido: frena el sondeo de
 * contraseñas en una instalación LAN con un único proceso. Al reiniciar el
 * servidor se reinician los contadores.
 */
export interface FailureLimiterOptions {
  /** Ventana en la que se cuentan los fallos. */
  windowMs: number;
  /** Fallos permitidos dentro de la ventana. */
  max: number;
  /** Penalización adicional al superar el máximo (bloqueo temporal). */
  blockMs?: number;
}

interface Entry {
  count: number;
  reset: number;
  blockedUntil: number;
}

export class FailureLimiter {
  private entries = new Map<string, Entry>();

  constructor(private readonly opts: FailureLimiterOptions) {}

  /** Segundos que faltan para poder reintentar, o 0 si está libre. */
  retryAfter(key: string, now = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    if (entry.blockedUntil > now) {
      return Math.ceil((entry.blockedUntil - now) / 1000);
    }
    if (entry.reset <= now) {
      this.entries.delete(key);
      return 0;
    }
    return 0;
  }

  /** Registra un fallo. Devuelve los segundos de bloqueo si acaba de bloquearse. */
  fail(key: string, now = Date.now()): number {
    const current = this.entries.get(key);
    const entry: Entry =
      current && current.reset > now
        ? current
        : { count: 0, reset: now + this.opts.windowMs, blockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= this.opts.max) {
      entry.blockedUntil = now + (this.opts.blockMs ?? this.opts.windowMs);
      entry.count = 0;
      entry.reset = entry.blockedUntil;
    }
    this.entries.set(key, entry);
    this.prune(now);
    return entry.blockedUntil > now ? Math.ceil((entry.blockedUntil - now) / 1000) : 0;
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  private prune(now: number): void {
    if (this.entries.size < 512) return;
    for (const [key, entry] of this.entries) {
      if (entry.blockedUntil <= now && entry.reset <= now) this.entries.delete(key);
    }
  }
}
