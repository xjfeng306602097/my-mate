import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { buildAgentHarnessResult } from "./agent-result.js";
import { CodexProviderSession } from "../provider-adapters/codex.js";
import type { HarnessClient, RuntimeWorkerJob } from "../types.js";
import { completedToolResultsPrompt, workspaceContextPrompt } from "../workspace-context.js";
import { artifactOutputPrompt } from "../artifact-collector.js";
import { assertBudgetAvailable, readToolRoundBudget } from "./tool-budget.js";
import { checkpointEvidence } from "./checkpoint-evidence.js";
import { createTaskContextReader, taskContextToolName, taskContextToolSchema } from "./task-context.js";
import { createConversationTools } from "./conversation-tools.js";
import { stopHarnessProcess } from "./process-tree.js";
import { nativeSandboxInvocation } from "@my-mate/execution-runtime/native-sandbox";
import { codexProviderConfigArgs } from "./codex-provider-config.js";

const MUTABLE_TOOL_PATTERN = /(?:^|[-_.])(write|edit|patch|apply_patch|save|delete|remove|rename|move|shell|terminal|exec|command|bash|powershell|cmd|git)(?:$|[-_.])/i;

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class CodexAppServerSession {
  private process: ChildProcess | null = null;
  private readline: ReadlineInterface | null = null;
  private requestId = 0;
  private pending = new Map<number, PendingRequest>();
  private notifications: Record<string, unknown>[] = [];
  private waiters: Array<{
    resolve: (notification: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private stderr = "";
  private stopping: Promise<void> | null = null;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly job: RuntimeWorkerJob) {
    this.env = { ...process.env, ...job.provision.env };
    if (!job.provision.env.OPENAI_API_KEY && job.provision.env.CODEX_API_KEY) {
      this.env.OPENAI_API_KEY = job.provision.env.CODEX_API_KEY;
    }
  }

  async run(emit: Parameters<HarnessClient["execute"]>[1], signal: AbortSignal, context?: Parameters<HarnessClient["execute"]>[3]) {
    const budget = readToolRoundBudget(this.job);
    assertBudgetAvailable(budget);
    if (budget.remaining !== null) {
      // app-server item/started notifications are post-admission. Keep the
      // direct Worker API fail-closed; the Control Plane routes bounded Codex
      // jobs through its Direct boundary before a Worker lease is acquired.
      throw Object.assign(new Error("Bounded Codex execution requires the Direct dispatcher boundary."), {
        code: "runtime_worker_tool_budget_requires_direct_boundary",
        max_tool_rounds: budget.limit,
        accumulated_tool_rounds: budget.accumulated,
      });
    }
    const contextReader = createTaskContextReader(this.job, emit);
    const conversationTools = createConversationTools(this.job, emit, signal, context);
    this.start();
    const abort = () => { void this.stop().catch(error => this.rejectAll(error instanceof Error ? error : new Error(String(error)))); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      await this.request("initialize", {
        clientInfo: { name: "my_mate_runtime_worker", title: "My Mate Runtime Worker", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      let model = this.job.harness.runtime_agent_ref || this.job.harness.provider_connection?.model || null;
      if (!model) {
        const catalog = await this.request("model/list", { limit: 100, includeHidden: false });
        const defaults = Array.isArray(catalog.data) ? catalog.data.filter(item => item && typeof item === "object" && (item as Record<string, unknown>).isDefault === true) : [];
        const selected = defaults[0] as Record<string, unknown> | undefined;
        const candidate = selected?.model || selected?.id;
        if (typeof candidate !== "string" || !candidate.trim()) throw Object.assign(new Error("Codex returned no default model; select a model explicitly for this account."), { code: "codex_default_model_unavailable" });
        model = candidate;
      }
      const adapter = new CodexProviderSession(model);
      const thread = await this.request("thread/start", {
        cwd: this.env.MY_MATE_WORKSPACE || process.cwd(),
        model,
        approvalPolicy: "never",
        sandbox: this.job.harness.allowed_tools.some((tool) => MUTABLE_TOOL_PATTERN.test(tool))
          ? "workspace-write"
          : "read-only",
        ephemeral: true,
        dynamicTools: [
          ...(contextReader ? [{ name: taskContextToolName, description: "Read a bounded page of this job's verified frozen task inputs.", inputSchema: taskContextToolSchema }] : []),
          ...(conversationTools?.definitions.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema })) || []),
        ],
      });
      const threadId = typeof thread.threadId === "string"
        ? thread.threadId
        : typeof thread.thread_id === "string"
          ? thread.thread_id
          : (thread.thread as Record<string, unknown> | undefined)?.id;
      if (typeof threadId !== "string") throw new Error("Codex thread/start returned no thread id.");
      const envelope = this.job.envelope as Record<string, unknown>;
      const intent = typeof envelope.intent === "string" ? envelope.intent : `Execute ${this.job.node_name}`;
      const prompt = [
        intent,
        completedToolResultsPrompt(this.job),
        workspaceContextPrompt(this.job),
        artifactOutputPrompt(this.job),
        contextReader?.prompt,
      ].filter(Boolean).join("\n\n");
      await this.request("turn/start", {
        threadId,
        cwd: this.env.MY_MATE_WORKSPACE || process.cwd(),
        model: this.job.harness.runtime_agent_ref || null,
        input: [{ type: "text", text: prompt, text_elements: [] }],
      });
      let completed = false;
      let providerError: string | null = null;
      while (!completed && !signal.aborted) {
        const notification = await this.nextNotification();
        const method = String(notification.method || "");
        if (method === "item/tool/call") {
          const params = notification.params as { tool?: string; arguments?: Record<string, unknown>; callId?: string };
          let images: Array<{ data: string; mime_type: string }> = [];
          const result = params.tool === taskContextToolName && contextReader
            ? await contextReader.read(params.arguments || {}, params.callId)
            : conversationTools && typeof params.tool === "string"
              ? await conversationTools.execute(params.tool, params.arguments || {}, params.callId).then(result => { images = result.images || []; return { ...result.content, ok: !result.is_error }; })
              : { ok: false, code: "runtime_worker_tool_bridge_unavailable", message: "Tool is not authorized or its bridge is unavailable for this job." };
          this.process?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: notification.id, result: { contentItems: [
            { type: "inputText", text: JSON.stringify(result) },
            ...images.map(image => ({ type: "inputImage", imageUrl: `data:${image.mime_type};base64,${image.data}` })),
          ], success: result.ok === true } })}\n`);
          continue;
        }
        const item = (notification.params as { item?: { type?: string; tool?: string } } | undefined)?.item;
        if ((item?.type === "dynamicToolCall" || item?.type === "dynamic_tool_call") &&
          (item.tool === taskContextToolName && contextReader || conversationTools?.definitions.some(tool => tool.name === item.tool))) continue;
        for (const event of adapter.ingest(notification)) {
          if (event.kind === "error") providerError = event.summary;
          await emit(event);
          const checkpoint = checkpointEvidence(event);
          if (checkpoint) await emit(checkpoint);
        }
        completed = method.replaceAll("/", ".") === "turn.completed";
      }
      for (const event of adapter.finish()) await emit(event);
      if (signal.aborted) throw new Error("Codex app-server execution was aborted.");
      if (providerError) throw new Error(providerError);
      const output = adapter.getOutputText();
      const terminalOutcome = adapter.getTerminalOutcome();
      if (!terminalOutcome) throw new Error("Codex app-server ended before a turn terminal event.");
      if (!output && terminalOutcome === "completed") throw new Error("Codex app-server completed without model text.");
      return buildAgentHarnessResult({
        job: this.job,
        output: output || "",
        backend: "codex-appserver",
        terminalOutcome: terminalOutcome === "completed" && contextReader && !contextReader.wasRead() ? "incomplete" : terminalOutcome,
        terminalMessage: `Codex app-server turn ${terminalOutcome}.`,
      });
    } catch (error) {
      const detail = this.stderr.trim();
      const message = signal.aborted
        ? "Codex app-server execution was aborted."
        : error instanceof Error ? error.message : String(error);
      throw new Error(detail ? `${message}: ${detail.slice(-1500)}` : message);
    } finally {
      signal.removeEventListener("abort", abort);
      await this.stop();
    }
  }

  private start(): void {
    const binary = this.env.MY_MATE_CODEX_BIN || "codex";
    let args = ["app-server", "--stdio"];
    if (this.env.MY_MATE_CODEX_APP_SERVER_ARGS_JSON) {
      const configured = JSON.parse(this.env.MY_MATE_CODEX_APP_SERVER_ARGS_JSON) as unknown;
      if (!Array.isArray(configured) || !configured.every((item) => typeof item === "string")) {
        throw new Error("MY_MATE_CODEX_APP_SERVER_ARGS_JSON must be a JSON string array.");
      }
      args = configured;
    }
    args = [...codexProviderConfigArgs(this.job.harness.provider_connection, this.env), ...args];
    const cwd = this.env.MY_MATE_WORKSPACE || process.cwd();
    const invocation = nativeSandboxInvocation(binary, args, { cwd, env: this.env });
    this.process = spawn(invocation.executable, invocation.args, {
      cwd,
      env: this.env,
      shell:
        process.platform === "win32" &&
        (!path.isAbsolute(binary) || /\.(?:cmd|bat|ps1)$/i.test(binary)),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.process.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf-8")}`.slice(-4000);
    });
    this.process.once("error", (error) => this.rejectAll(error));
    this.process.once("exit", (code) => this.rejectAll(new Error(`Codex app-server exited with code ${code}.`)));
    if (!this.process.stdout) throw new Error("Codex app-server stdout is unavailable.");
    this.readline = createInterface({ input: this.process.stdout });
    this.readline.on("line", (line) => this.handleLine(line));
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.notifications.push(message);
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    const rpcError = message.error as { code?: number; message?: string } | undefined;
    if (rpcError) pending.reject(new Error(`Codex JSON-RPC ${rpcError.code}: ${rpcError.message}`));
    else pending.resolve((message.result as Record<string, unknown>) || {});
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.process?.stdin) return Promise.reject(new Error("Codex app-server is not running."));
    const id = ++this.requestId;
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex JSON-RPC request ${method} timed out.`));
      }, Math.max(5_000, Number(this.env.MY_MATE_AGENT_REQUEST_TIMEOUT_MS) || 60_000));
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  private nextNotification(): Promise<Record<string, unknown>> {
    if (this.notifications.length > 0) return Promise.resolve(this.notifications.shift()!);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
          reject(new Error("Codex app-server notification timed out."));
        }, Math.max(5_000, Number(this.env.MY_MATE_AGENT_TURN_TIMEOUT_MS) || 120_000)),
      };
      this.waiters.push(waiter);
    });
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.rejectAll(new Error("Codex app-server stopped."));
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Codex app-server stopped."));
    }
    this.readline?.close();
    this.readline = null;
    const child = this.process;
    this.process = null;
    if (!child || child.exitCode !== null) return;
    // Stop the Windows tree before closing stdin can make its wrapper exit.
    this.stopping = stopHarnessProcess(child);
    await this.stopping;
  }
}

export function createCodexAppServerHarness(): HarnessClient {
  return {
    async execute(job, emit, signal, context) {
      return await new CodexAppServerSession(job).run(emit, signal, context);
    },
  };
}
