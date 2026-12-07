import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { DIAGNOSTICS_DIR } from "./config.js";

export type RuntimeMemoryPressure = "normal" | "warning" | "critical";

export interface RuntimeMemorySample {
  captured_at: string;
  rss_bytes: number;
  heap_used_bytes: number;
  heap_total_bytes: number;
  heap_limit_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  heap_used_ratio: number;
  growth_bytes_per_minute: number | null;
}

export interface RuntimeMemoryStatus {
  pressure: RuntimeMemoryPressure;
  reasons: string[];
  admission_allowed: boolean;
  observed_at: string;
  sample: RuntimeMemorySample;
  heap_snapshot_path: string | null;
}

interface PersistedRuntimeMemoryState {
  schema_version: 1;
  samples: RuntimeMemorySample[];
  alerts: RuntimeMemoryStatus[];
  current: RuntimeMemoryStatus | null;
}

export interface RuntimeMemoryMonitorOptions {
  diagnosticsDir?: string;
  sampleIntervalMs?: number;
  warningHeapRatio?: number;
  criticalHeapRatio?: number;
  recoveryHeapRatio?: number;
  growthWindowMs?: number;
  growthWarningBytesPerMinute?: number;
  maxSamples?: number;
  maxAlerts?: number;
  maxSnapshots?: number;
  snapshotOnWarning?: boolean;
  /** Minimum interval between synchronous heap snapshots (default 30 minutes). */
  snapshotCooldownMs?: number;
  now?: () => Date;
  memoryUsage?: () => NodeJS.MemoryUsage;
  heapStatistics?: () => ReturnType<typeof v8.getHeapStatistics>;
  writeHeapSnapshot?: (filename?: string) => string;
  logger?: Pick<Console, "warn" | "error">;
}

function bounded(value: number, fallback: number, minimum: number, maximum: number): number {
  return Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;
}

function parsePositive(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  return bounded(Number(value), fallback, minimum, maximum);
}

function trimToLimit<T>(items: T[], limit: number): T[] {
  return items.length <= limit ? items : items.slice(-limit);
}

function safeRead(filePath: string): PersistedRuntimeMemoryState {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<PersistedRuntimeMemoryState>;
    return {
      schema_version: 1,
      samples: Array.isArray(raw.samples) ? raw.samples : [],
      alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
      current: raw.current && typeof raw.current === "object" ? raw.current as RuntimeMemoryStatus : null,
    };
  } catch {
    return { schema_version: 1, samples: [], alerts: [], current: null };
  }
}

function writeState(filePath: string, state: PersistedRuntimeMemoryState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

export class RuntimeMemoryMonitor {
  private readonly directory: string;
  private readonly statePath: string;
  private readonly snapshotDirectory: string;
  private readonly now: () => Date;
  private readonly memoryUsage: () => NodeJS.MemoryUsage;
  private readonly heapStatistics: () => ReturnType<typeof v8.getHeapStatistics>;
  private readonly writeHeapSnapshot: (filename?: string) => string;
  private readonly logger: Pick<Console, "warn" | "error">;
  private readonly warningHeapRatio: number;
  private readonly criticalHeapRatio: number;
  private readonly recoveryHeapRatio: number;
  private readonly growthWindowMs: number;
  private readonly growthWarningBytesPerMinute: number;
  private readonly maxSamples: number;
  private readonly maxAlerts: number;
  private readonly maxSnapshots: number;
  private readonly snapshotOnWarning: boolean;
  private readonly sampleIntervalMs: number;
  private readonly snapshotCooldownMs: number;
  private lastSnapshotAtMs: number | null = null;
  private state: PersistedRuntimeMemoryState;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: RuntimeMemoryMonitorOptions = {}) {
    this.directory = path.join(options.diagnosticsDir || DIAGNOSTICS_DIR, "runtime-memory");
    this.statePath = path.join(this.directory, "state.json");
    this.snapshotDirectory = path.join(this.directory, "heap-snapshots");
    this.now = options.now || (() => new Date());
    this.memoryUsage = options.memoryUsage || (() => process.memoryUsage());
    this.heapStatistics = options.heapStatistics || (() => v8.getHeapStatistics());
    this.writeHeapSnapshot = options.writeHeapSnapshot || ((filename) => v8.writeHeapSnapshot(filename));
    this.logger = options.logger || console;
    this.warningHeapRatio = bounded(options.warningHeapRatio ?? parsePositive(process.env.MY_MATE_MEMORY_WARNING_HEAP_RATIO, 0.7, 0.5, 0.95), 0.7, 0.5, 0.95);
    this.criticalHeapRatio = bounded(options.criticalHeapRatio ?? parsePositive(process.env.MY_MATE_MEMORY_CRITICAL_HEAP_RATIO, 0.85, 0.55, 0.98), 0.85, 0.55, 0.98);
    this.recoveryHeapRatio = bounded(options.recoveryHeapRatio ?? parsePositive(process.env.MY_MATE_MEMORY_RECOVERY_HEAP_RATIO, 0.6, 0.3, 0.9), 0.6, 0.3, 0.9);
    this.growthWindowMs = bounded(options.growthWindowMs ?? parsePositive(process.env.MY_MATE_MEMORY_GROWTH_WINDOW_MS, 300_000, 10_000, 3_600_000), 300_000, 10_000, 3_600_000);
    this.growthWarningBytesPerMinute = bounded(options.growthWarningBytesPerMinute ?? parsePositive(process.env.MY_MATE_MEMORY_GROWTH_WARNING_MB_PER_MINUTE, 96, 1, 4_096) * 1024 * 1024, 96 * 1024 * 1024, 1024 * 1024, 4_096 * 1024 * 1024);
    this.maxSamples = Math.floor(bounded(options.maxSamples ?? parsePositive(process.env.MY_MATE_MEMORY_MAX_SAMPLES, 720, 1, 10_000), 720, 1, 10_000));
    this.maxAlerts = Math.floor(bounded(options.maxAlerts ?? parsePositive(process.env.MY_MATE_MEMORY_MAX_ALERTS, 100, 1, 2_000), 100, 1, 2_000));
    this.maxSnapshots = Math.floor(bounded(options.maxSnapshots ?? parsePositive(process.env.MY_MATE_MEMORY_MAX_HEAP_SNAPSHOTS, 2, 0, 10), 2, 0, 10));
    this.snapshotOnWarning = options.snapshotOnWarning ?? String(process.env.MY_MATE_MEMORY_HEAP_SNAPSHOT_ON_WARNING || "true").toLowerCase() !== "false";
    this.sampleIntervalMs = Math.floor(bounded(options.sampleIntervalMs ?? parsePositive(process.env.MY_MATE_MEMORY_SAMPLE_INTERVAL_MS, 15_000, 1_000, 300_000), 15_000, 1_000, 300_000));
    this.snapshotCooldownMs = Math.floor(bounded(options.snapshotCooldownMs ?? parsePositive(process.env.MY_MATE_MEMORY_HEAP_SNAPSHOT_COOLDOWN_MS, 1_800_000, 0, 86_400_000), 1_800_000, 0, 86_400_000));
    if (this.criticalHeapRatio <= this.warningHeapRatio) throw new Error("Runtime memory critical threshold must be greater than the warning threshold.");
    if (this.recoveryHeapRatio >= this.warningHeapRatio) throw new Error("Runtime memory recovery threshold must be lower than the warning threshold.");
    this.state = safeRead(this.statePath);
    this.state.samples = trimToLimit(this.state.samples, this.maxSamples);
    this.state.alerts = trimToLimit(this.state.alerts, this.maxAlerts);
  }

  start(): RuntimeMemoryStatus {
    const status = this.sample();
    if (!this.timer) {
      this.timer = setInterval(() => {
        try {
          this.sample();
        } catch (error) {
          this.logger.error("Runtime memory monitor sample failed:", error);
        }
      }, this.sampleIntervalMs);
      this.timer.unref();
    }
    return status;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getStatus(): RuntimeMemoryStatus | null {
    return this.state.current ? structuredClone(this.state.current) : null;
  }

  admission(): { allowed: boolean; status: RuntimeMemoryStatus | null } {
    const status = this.getStatus();
    return { allowed: status?.admission_allowed !== false, status };
  }

  sample(): RuntimeMemoryStatus {
    const timestamp = this.now();
    const usage = this.memoryUsage();
    const heap = this.heapStatistics();
    let previous: RuntimeMemorySample | null = null;
    for (let index = this.state.samples.length - 1; index >= 0; index -= 1) {
      const candidate = this.state.samples[index];
      if (timestamp.getTime() - Date.parse(candidate.captured_at) >= this.growthWindowMs) {
        previous = candidate;
        break;
      }
    }
    const growthBytesPerMinute = previous
      ? (usage.heapUsed - previous.heap_used_bytes) / Math.max(1, (timestamp.getTime() - Date.parse(previous.captured_at)) / 60_000)
      : null;
    const sample: RuntimeMemorySample = {
      captured_at: timestamp.toISOString(),
      rss_bytes: usage.rss,
      heap_used_bytes: usage.heapUsed,
      heap_total_bytes: usage.heapTotal,
      heap_limit_bytes: heap.heap_size_limit,
      external_bytes: usage.external,
      array_buffers_bytes: usage.arrayBuffers,
      heap_used_ratio: heap.heap_size_limit > 0 ? usage.heapUsed / heap.heap_size_limit : 0,
      growth_bytes_per_minute: growthBytesPerMinute,
    };
    const reasons: string[] = [];
    if (sample.heap_used_ratio >= this.criticalHeapRatio) reasons.push("heap_critical");
    else if (sample.heap_used_ratio >= this.warningHeapRatio) reasons.push("heap_warning");
    if (growthBytesPerMinute !== null && growthBytesPerMinute >= this.growthWarningBytesPerMinute) reasons.push("heap_growth_warning");
    const currentPressure = this.state.current?.pressure || "normal";
    let pressure: RuntimeMemoryPressure = reasons.includes("heap_critical") ? "critical" : reasons.length ? "warning" : "normal";
    if (currentPressure !== "normal" && pressure === "normal" && sample.heap_used_ratio > this.recoveryHeapRatio) pressure = currentPressure;
    const enteredPressure = currentPressure === "normal" && pressure !== "normal";
    let heapSnapshotPath: string | null = this.state.current?.heap_snapshot_path || null;
    // v8.writeHeapSnapshot is synchronous and roughly doubles heap usage while it
    // runs; on a ~1 GB heap it blocks the event loop for seconds. GC sawtooth makes
    // growth-only warnings flap, so snapshot only for absolute heap pressure and at
    // most once per cooldown window.
    const ratioPressure = reasons.includes("heap_warning") || reasons.includes("heap_critical");
    const lastSnapshotAt = this.lastSnapshotAtMs ?? -Infinity;
    if (enteredPressure && ratioPressure && this.snapshotOnWarning && this.maxSnapshots > 0
      && timestamp.getTime() - lastSnapshotAt >= this.snapshotCooldownMs) {
      heapSnapshotPath = this.captureHeapSnapshot(timestamp);
      this.lastSnapshotAtMs = timestamp.getTime();
    }
    const status: RuntimeMemoryStatus = {
      pressure,
      reasons,
      admission_allowed: pressure !== "critical",
      observed_at: sample.captured_at,
      sample,
      heap_snapshot_path: heapSnapshotPath,
    };
    this.state.samples = trimToLimit([...this.state.samples, sample], this.maxSamples);
    if (enteredPressure || (this.state.current?.pressure !== pressure && pressure !== "normal")) {
      this.state.alerts = trimToLimit([...this.state.alerts, status], this.maxAlerts);
      this.logger.warn(`Runtime memory ${pressure}: ${reasons.join(", ") || "threshold recovered"}.`);
    }
    this.state.current = status;
    writeState(this.statePath, this.state);
    return structuredClone(status);
  }

  private captureHeapSnapshot(timestamp: Date): string | null {
    try {
      fs.mkdirSync(this.snapshotDirectory, { recursive: true });
      const target = path.join(this.snapshotDirectory, `heap-${timestamp.toISOString().replace(/[:.]/gu, "-")}-${process.pid}.heapsnapshot`);
      const written = this.writeHeapSnapshot(target);
      const snapshots = fs.readdirSync(this.snapshotDirectory)
        .filter((name) => name.endsWith(".heapsnapshot"))
        .map((name) => path.join(this.snapshotDirectory, name))
        .sort((left, right) => fs.statSync(left).mtimeMs - fs.statSync(right).mtimeMs);
      for (const stale of snapshots.slice(0, Math.max(0, snapshots.length - this.maxSnapshots))) fs.rmSync(stale, { force: true });
      return written;
    } catch (error) {
      this.logger.error("Runtime heap snapshot failed:", error);
      return null;
    }
  }
}
