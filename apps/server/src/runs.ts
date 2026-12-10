import { randomUUID } from "node:crypto";
import type { AgentEvent, ChatMessage } from "@codeai/core";

/**
 * One agent execution. Holds the event queue consumed by the SSE response and
 * the pending approval promises resolved by the approve endpoint.
 */
export class Run {
  readonly id: string;
  readonly ac = new AbortController();
  private queue: AgentEvent[] = [];
  private waiters: ((event: AgentEvent | null) => void)[] = [];
  private closed = false;
  private pending = new Map<string, (ok: boolean) => void>();

  constructor(
    readonly sessionId: string,
    readonly messages: ChatMessage[],
  ) {
    this.id = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }

  emit(event: AgentEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(event);
    else this.queue.push(event);
  }

  next(): Promise<AgentEvent | null> {
    const event = this.queue.shift();
    if (event) return Promise.resolve(event);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  waitApproval(approvalId: string): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(approvalId);
        resolve(false);
      }, 10 * 60 * 1000);
      this.pending.set(approvalId, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
    });
  }

  resolveApproval(approvalId: string, approved: boolean): boolean {
    const fn = this.pending.get(approvalId);
    if (!fn) return false;
    this.pending.delete(approvalId);
    fn(approved);
    return true;
  }

  cancel(): void {
    this.ac.abort();
    for (const [id, fn] of this.pending) {
      this.pending.delete(id);
      fn(false);
    }
  }
}
