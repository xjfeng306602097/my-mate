import { randomUUID } from "node:crypto";
import type { ProcessOutput } from "@my-mate/execution-runtime/process-output";

export type DockerExec = (
  executable: string,
  args: string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string; stderr: string }>;

interface DockerContainerState {
  Running?: boolean;
  ExitCode?: number;
  OOMKilled?: boolean;
  Error?: string;
}

export function isDockerUnavailableError(error: unknown): boolean {
  const detail = error && typeof error === "object" ? error as Record<string, unknown> : {};
  if (detail.killed === true || /^(?:ETIMEDOUT|ABORT_ERR)$/u.test(String(detail.code))) return false;
  return detail.code === "ENOENT" || /cannot connect to (?:the )?docker|failed to connect to the docker api|(?:docker )?daemon is not running|docker (?:desktop|engine|daemon) (?:is )?(?:not running|unavailable)|(?:named\s+)?pipe[\s\S]{0,160}(?:cannot find|not found|does not exist)/iu
    .test([detail.stderr, detail.stdout, detail.message].map(part => String(part || "")).join("\n"));
}

function interrupted(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error("Docker container execution was interrupted."), { code: "ABORT_ERR" });
}

function waitForPoll(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      done();
      resolve();
    }, 250);
    const onAbort = () => {
      clearTimeout(timer);
      done();
      reject(interrupted(signal!));
    };
    function done(): void {
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isMissingContainer(error: unknown): boolean {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  return /no such container/iu.test([value.message, value.stderr, value.stdout].map(String).join("\n"));
}

export async function forceRemoveDockerContainer(
  execute: DockerExec,
  executable: string,
  containerName: string,
  options: Record<string, unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await execute(executable, ["rm", "--force", containerName], options);
      return;
    } catch (error) {
      if (!isMissingContainer(error)) throw error;
      if (attempt === 2) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

const RUN_OPTIONS_WITH_VALUE = new Set([
  "--add-host", "--annotation", "--attach", "--blkio-weight", "--cap-add", "--cap-drop", "--cgroup-parent",
  "--cidfile", "--cpu-period", "--cpu-quota", "--cpu-rt-period", "--cpu-rt-runtime", "--cpus", "--cpuset-cpus",
  "--cpuset-mems", "--device", "--device-cgroup-rule", "--device-read-bps", "--device-read-iops", "--device-write-bps",
  "--device-write-iops", "--dns", "--dns-option", "--dns-search", "--domainname", "--entrypoint", "--env", "--env-file",
  "--expose", "--gpus", "--group-add", "--health-cmd", "--health-interval", "--health-retries", "--health-start-interval",
  "--health-start-period", "--health-timeout", "--hostname", "--ip", "--ip6", "--ipc", "--label", "--label-file",
  "--link", "--link-local-ip", "--log-driver", "--log-opt", "--mac-address", "--memory", "--memory-reservation",
  "--memory-swap", "--memory-swappiness", "--mount", "--name", "--network", "--network-alias", "--oom-score-adj",
  "--pid", "--pids-limit", "--platform", "--publish", "--pull", "--restart", "--runtime", "--security-opt", "--shm-size",
  "--stop-signal", "--stop-timeout", "--storage-opt", "--sysctl", "--tmpfs", "--ulimit", "--user", "--userns", "--uts",
  "--volume", "--volume-driver", "--volumes-from", "--workdir",
]);
const RUN_SHORT_OPTIONS_WITH_VALUE = new Set(["-a", "-e", "-h", "-l", "-m", "-p", "-u", "-v", "-w"]);

function createArgsFromRunArgs(args: string[], containerName: string): string[] {
  let imageSeen = false;
  const createArgs = ["create", "--name", containerName];
  for (let index = 1; index < args.length; index += 1) {
    const value = args[index]!;
    if (imageSeen) {
      createArgs.push(value);
      continue;
    }
    if (value === "--rm") continue;
    createArgs.push(value);
    const option = value.split("=", 1)[0]!;
    if (!value.includes("=") && (RUN_OPTIONS_WITH_VALUE.has(option) || RUN_SHORT_OPTIONS_WITH_VALUE.has(option))) {
      const optionValue = args[index + 1];
      if (optionValue !== undefined) createArgs.push(optionValue);
      index += 1;
      continue;
    }
    if (!value.startsWith("-")) imageSeen = true;
  }
  return createArgs;
}

/** Creates a named container, starts it only after creation succeeds, then force-removes only that container. */
export async function runDockerContainer(input: {
  executable: string;
  args: string[];
  options: Record<string, unknown>;
  timeoutMs: number;
  namePrefix: string;
  execute: DockerExec;
  signal?: AbortSignal;
  collectLogs?: (name: string, options: Record<string, unknown>) => Promise<ProcessOutput>;
  classifyExit?: (state: DockerContainerState, logs: { stdout: string; stderr: string }) => Error | null;
}): Promise<ProcessOutput> {
  if (input.signal?.aborted) throw interrupted(input.signal);
  const containerName = `${input.namePrefix}-${randomUUID()}`;
  const { signal: _ignoredSignal, ...baseOptions } = input.options;
  const deadline = Date.now() + input.timeoutMs;
  const executionOptions = (): Record<string, unknown> => ({
    ...baseOptions,
    timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
    signal: input.signal,
  });
  const cleanupOptions = { ...baseOptions, timeout: 15_000 };
  const createArgs = createArgsFromRunArgs(input.args, containerName);
  let cleanupRequired = false;
  let created = false;
  let primaryError: unknown = null;
  try {
    cleanupRequired = true;
    await input.execute(input.executable, createArgs, executionOptions());
    created = true;
    if (input.signal?.aborted) throw interrupted(input.signal);
    if (Date.now() >= deadline) throw Object.assign(new Error("Docker container timed out before start."), { code: "ETIMEDOUT", killed: true });
    await input.execute(input.executable, ["start", containerName], executionOptions());
    while (Date.now() < deadline) {
      if (input.signal?.aborted) throw interrupted(input.signal);
      const inspected = await input.execute(
        input.executable,
        ["inspect", "--format", "{{json .State}}", containerName],
        executionOptions(),
      );
      const state = JSON.parse(inspected.stdout.trim()) as DockerContainerState;
      if (state.Running === false) {
        const logs = input.collectLogs
          ? await input.collectLogs(containerName, executionOptions())
          : await input.execute(input.executable, ["logs", containerName], executionOptions());
        const exitCode = Number.isFinite(state.ExitCode) ? Number(state.ExitCode) : 1;
        const classified = input.classifyExit?.(state, logs);
        if (classified) throw classified;
        if (exitCode !== 0) {
          throw Object.assign(new Error(`Docker container exited with code ${exitCode}.`), {
            code: exitCode,
            ...logs,
            stderr: logs.stderr || state.Error || "",
          });
        }
        return logs;
      }
      await waitForPoll(input.signal);
    }
    throw Object.assign(new Error("Docker container timed out."), { code: "ETIMEDOUT", killed: true });
  } catch (error) {
    primaryError = error;
    if (!created && isDockerUnavailableError(error)) {
      cleanupRequired = false;
    }
    throw error;
  } finally {
    if (cleanupRequired) {
      try {
        await forceRemoveDockerContainer(input.execute, input.executable, containerName, cleanupOptions);
      } catch (cleanupError) {
        throw Object.assign(
          new AggregateError(
            primaryError ? [primaryError, cleanupError] : [cleanupError],
            "Docker container cleanup could not be confirmed.",
            { cause: primaryError || cleanupError },
          ),
          {
            code: "docker_container_cleanup_failed",
            primary_code: primaryError && typeof primaryError === "object" && "code" in primaryError
              ? String(primaryError.code)
              : null,
          },
        );
      }
    }
  }
}
