import type { HarnessEvidenceEvent, TerminalOutcome } from "../types.js";

export interface ProviderAdapterSession {
  ingest(value: unknown): HarnessEvidenceEvent[];
  finish(): HarnessEvidenceEvent[];
  getOutputText(): string | null;
  recognizedEventCount(): number;
  usageEventCount(): number;
  /** Normalized provider terminal state, when the provider emitted one. */
  getTerminalOutcome(): TerminalOutcome | null;
}

export interface ProviderAdapterOptions {
  model?: string | null;
}
