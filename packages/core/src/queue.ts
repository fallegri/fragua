import { randomUUID } from "node:crypto";

/**
 * Semáforo justo (FIFO) por carril para el servidor llama.cpp (F5).
 *
 * Cada carril (`local`, `helper`, `external`, ...) tiene un límite de
 * peticiones activas. El resto espera en una cola FIFO con posición visible y
 * puede cancelarse con `AbortSignal` mientras espera. No bloquea el event loop.
 */

export interface QueueMeta {
  runId?: string;
  sessionId?: string;
  model?: string;
  label?: string;
  [key: string]: unknown;
}

export interface QueueEntryInfo {
  id: string;
  lane: string;
  meta: QueueMeta;
  enqueuedAt: string;
  waitMs: number;
}

export interface QueueLaneSnapshot {
  limit: number;
  active: number;
  queued: number;
  activeEntries: QueueEntryInfo[];
  entries: QueueEntryInfo[];
}

export interface QueueSnapshot {
  lanes: Record<string, QueueLaneSnapshot>;
  totalActive: number;
  totalQueued: number;
  at: string;
}

export interface QueueUpdate {
  state: "queued" | "update" | "started";
  lane: string;
  position: number;
  active: number;
  limit: number;
}

export interface QueueAcquireOptions {
  lane: string;
  meta?: QueueMeta;
  signal?: AbortSignal;
  onUpdate?: (update: QueueUpdate) => void;
}

export interface QueueLease {
  id: string;
  lane: string;
  release(): void;
}

interface WaitItem {
  id: string;
  lane: string;
  meta: QueueMeta;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  onUpdate?: (update: QueueUpdate) => void;
  resolve: (lease: QueueLease) => void;
  reject: (err: Error) => void;
}

interface LaneState {
  limit: number;
  active: Map<string, WaitItem>;
  queue: WaitItem[];
}

function abortError(): Error {
  const err = new Error("Ejecución cancelada en cola");
  err.name = "AbortError";
  return err;
}

function safeUpdate(item: WaitItem, update: QueueUpdate): void {
  try {
    item.onUpdate?.(update);
  } catch {
    // un listener de UI/SSE nunca debe romper el semáforo
  }
}

export class FairQueue {
  private lanes = new Map<string, LaneState>();

  constructor(private onChange?: (snapshot: QueueSnapshot) => void) {}

  setChangeListener(listener: ((snapshot: QueueSnapshot) => void) | undefined): void {
    this.onChange = listener;
  }

  ensureLane(lane: string, limit = 1): void {
    if (!this.lanes.has(lane)) {
      this.lanes.set(lane, { limit: Math.max(1, Math.floor(limit)), active: new Map(), queue: [] });
    }
  }

  getLimit(lane: string): number {
    return this.lanes.get(lane)?.limit ?? 1;
  }

  setLimit(lane: string, limit: number): void {
    const next = Math.max(1, Math.floor(limit));
    this.ensureLane(lane, next);
    const state = this.lanes.get(lane)!;
    if (state.limit === next) return;
    state.limit = next;
    this.drain(lane);
    this.emitChange();
  }

  /**
   * Toma una ranura o espera en FIFO. Si `signal` se aborta estando en cola,
   * la promesa se rechaza y la posición del resto se actualiza.
   */
  acquire(opts: QueueAcquireOptions): Promise<QueueLease> {
    const lane = opts.lane || "default";
    this.ensureLane(lane, 1);
    const state = this.lanes.get(lane)!;
    const { signal } = opts;
    if (signal?.aborted) return Promise.reject(abortError());

    const id = `q_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const meta = opts.meta ?? {};

    if (state.active.size < state.limit) {
      const item: WaitItem = {
        id,
        lane,
        meta,
        enqueuedAt: Date.now(),
        signal,
        onUpdate: opts.onUpdate,
        resolve: () => undefined,
        reject: () => undefined,
      };
      this.attachAbort(item, state);
      state.active.set(id, item);
      safeUpdate(item, {
        state: "started",
        lane,
        position: 0,
        active: state.active.size,
        limit: state.limit,
      });
      this.emitChange();
      return Promise.resolve(this.lease(lane, id));
    }

    return new Promise<QueueLease>((resolve, reject) => {
      const item: WaitItem = {
        id,
        lane,
        meta,
        enqueuedAt: Date.now(),
        signal,
        onUpdate: opts.onUpdate,
        resolve,
        reject,
      };
      state.queue.push(item);
      this.attachAbort(item, state);
      const position = state.queue.findIndex((entry) => entry.id === id) + 1;
      safeUpdate(item, {
        state: "queued",
        lane,
        position,
        active: state.active.size,
        limit: state.limit,
      });
      this.emitChange();
    });
  }

  status(): QueueSnapshot {
    const lanes: Record<string, QueueLaneSnapshot> = {};
    let totalActive = 0;
    let totalQueued = 0;
    const now = Date.now();
    for (const [name, state] of this.lanes) {
      const toInfo = (item: WaitItem): QueueEntryInfo => ({
        id: item.id,
        lane: item.lane,
        meta: item.meta,
        enqueuedAt: new Date(item.enqueuedAt).toISOString(),
        waitMs: Math.max(0, now - item.enqueuedAt),
      });
      const activeEntries = [...state.active.values()].map(toInfo);
      const entries = state.queue.map(toInfo);
      lanes[name] = {
        limit: state.limit,
        active: activeEntries.length,
        queued: entries.length,
        activeEntries,
        entries,
      };
      totalActive += activeEntries.length;
      totalQueued += entries.length;
    }
    return {
      lanes,
      totalActive,
      totalQueued,
      at: new Date(now).toISOString(),
    };
  }

  private lease(lane: string, id: string): QueueLease {
    let released = false;
    return {
      id,
      lane,
      release: () => {
        if (released) return;
        released = true;
        this.release(lane, id);
      },
    };
  }

  private release(lane: string, id: string): void {
    const state = this.lanes.get(lane);
    if (!state) return;
    const item = state.active.get(id);
    if (!item) return;
    this.detachAbort(item);
    state.active.delete(id);
    this.drain(lane);
    this.emitChange();
  }

  private drain(lane: string): void {
    const state = this.lanes.get(lane);
    if (!state) return;
    while (state.active.size < state.limit && state.queue.length) {
      const next = state.queue.shift()!;
      this.detachAbort(next);
      // Un aborte que llegó justo antes de promover se descarta.
      if (next.signal?.aborted) {
        next.reject(abortError());
        continue;
      }
      state.active.set(next.id, next);
      safeUpdate(next, {
        state: "started",
        lane,
        position: 0,
        active: state.active.size,
        limit: state.limit,
      });
      next.resolve(this.lease(lane, next.id));
    }
    // Actualiza la posición de los que siguen esperando.
    state.queue.forEach((item, index) => {
      safeUpdate(item, {
        state: "update",
        lane,
        position: index + 1,
        active: state.active.size,
        limit: state.limit,
      });
    });
  }

  private attachAbort(item: WaitItem, state: LaneState): void {
    const signal = item.signal;
    if (!signal) return;
    const onAbort = () => {
      const index = state.queue.findIndex((entry) => entry.id === item.id);
      if (index < 0) return;
      state.queue.splice(index, 1);
      this.detachAbort(item);
      item.reject(abortError());
      // Recalcula posiciones de la cola restante.
      state.queue.forEach((entry, i) => {
        safeUpdate(entry, {
          state: "update",
          lane: item.lane,
          position: i + 1,
          active: state.active.size,
          limit: state.limit,
        });
      });
      this.emitChange();
    };
    item.onAbort = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
  }

  private detachAbort(item: WaitItem): void {
    if (item.signal && item.onAbort) {
      item.signal.removeEventListener("abort", item.onAbort);
    }
    item.onAbort = undefined;
  }

  private emitChange(): void {
    try {
      this.onChange?.(this.status());
    } catch {
      // nunca romper el semáforo por un listener
    }
  }
}
