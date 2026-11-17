import type { ServerResponse } from "node:http";

type SseResponse = Pick<ServerResponse, "write" | "once" | "removeListener">;

/**
 * Keeps an SSE response bounded when the peer stops reading. `write(false)`
 * means Node owns a full outbound buffer already; we retain at most one lazy
 * refresh factory and replace it on subsequent state changes. The factory is
 * evaluated only after `drain`, so it represents the latest state rather than
 * another stale snapshot.
 */
export class LatestOnlySseWriter {
  private blocked = false;
  private closed = false;
  private latestFactory: (() => string | null) | null = null;
  private readonly onDrain = () => {
    if (this.closed) return;
    this.blocked = false;
    const factory = this.latestFactory;
    this.latestFactory = null;
    if (factory) {
      const payload = factory();
      if (payload) this.write(payload);
    }
  };

  constructor(private readonly response: SseResponse) {}

  get isBlocked(): boolean {
    return this.blocked;
  }

  get pendingPayloadCount(): number {
    return this.latestFactory ? 1 : 0;
  }

  write(payload: string): boolean {
    if (this.closed || this.blocked) return false;
    const accepted = this.response.write(payload);
    if (!accepted) {
      this.blocked = true;
      this.response.once("drain", this.onDrain);
    }
    return accepted;
  }

  writeLatest(factory: () => string | null): boolean {
    if (this.closed) return false;
    if (this.blocked) {
      this.latestFactory = factory;
      return false;
    }
    const payload = factory();
    return payload ? this.write(payload) : true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.latestFactory = null;
    this.response.removeListener("drain", this.onDrain);
  }
}

export function formatSseEvent(eventId: string, type: string, data: unknown): string {
  return `id: ${eventId}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
