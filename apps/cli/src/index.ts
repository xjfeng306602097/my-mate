#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { Command, CommanderError, Option } from "commander";
import { ApiClient } from "./client.js";
import { CliConfigError, resolveCliConfig, type CliGlobalOptions } from "./config.js";
import { executeDoctor } from "./commands/doctor.js";
import { executeExec, readPrompt } from "./commands/exec.js";
import { executeApprovalDecision, executeApprovalsList } from "./commands/approvals.js";
import { executeEvaluation } from "./commands/evaluation.js";
import { executeRun } from "./commands/run.js";
import { executeScorecard } from "./commands/scorecard.js";
import { executeSupervise } from "./commands/supervise.js";
import { executeTrace } from "./commands/trace.js";
import { executeReplay } from "./commands/replay.js";
import { executeReplayPlan } from "./commands/replay-plan.js";
import { executeRecovery } from "./commands/recovery.js";
import { executeFailureReplay } from "./commands/failure-replay.js";
import { executeRerun } from "./commands/rerun.js";
import { executeAudit, executeWhoAmI, executeWorkspaces } from "./commands/identity.js";
import {
  executeGovernanceDecision,
  executeGovernanceList,
  executeGovernancePolicy,
  executeGovernancePropose,
} from "./commands/governance.js";
import { executeCostReport } from "./commands/cost-report.js";
import { executeMissionMaterializer } from "./commands/mission-materializer.js";
import { processIo } from "./output.js";

function clientFor(command: Command): ApiClient {
  const globals = command.optsWithGlobals() as CliGlobalOptions;
  return new ApiClient(resolveCliConfig({ options: globals }));
}

export function buildProgram(): Command {
  const program = new Command()
    .name("my-mate")
    .description("Operate and verify My Mate runs through API Gateway")
    .version("0.1.0")
    .option("--base-url <url>", "API Gateway base URL")
    .option("--api-key <key>", "API Gateway Bearer token")
    .option("--workspace <id>", "Workspace ID")
    .option("--config <path>", "CLI config file path")
    .showHelpAfterError();

  program
    .command("whoami")
    .option("--json", "Print the identity response as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeWhoAmI(clientFor(command), options, processIo);
    });

  program
    .command("workspaces")
    .option("--json", "Print the workspace list as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeWorkspaces(clientFor(command), options, processIo);
    });

  program
    .command("audit")
    .option("--limit <count>", "Maximum events", (value) => Number(value), 50)
    .addOption(new Option("--outcome <outcome>").choices(["allowed", "denied", "error"]))
    .option("--actor <principal_id>", "Filter by principal")
    .option("--json", "Print the audit response as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeAudit(clientFor(command), options, processIo);
    });

  const governance = program
    .command("governance")
    .description("Propose, review, and apply governed registry changes");

  governance
    .command("list")
    .addOption(new Option("--status <status>").choices(["pending", "approved", "rejected", "applied", "conflicted"]))
    .addOption(new Option("--action <action>").choices(["agent_profile.upsert", "agent_profile.disable", "skill.upsert", "skill.disable", "template.publish", "template.archive"]))
    .option("--limit <count>", "Maximum changes", (value) => Number(value), 100)
    .option("--json", "Print the change list as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeGovernanceList(clientFor(command), options, processIo);
    });

  governance
    .command("policy")
    .addOption(new Option("--mode <mode>").choices(["advisory", "enforced"]))
    .option("--required-approvals <count>", "Required independent approvals", (value) => Number(value))
    .addOption(new Option("--self-approval <policy>").choices(["allow", "deny"]))
    .option("--protected-actions <csv>", "Comma-separated protected actions")
    .option("--json", "Print the policy as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeGovernancePolicy(clientFor(command), options, processIo);
    });

  governance
    .command("propose")
    .requiredOption("--action <action>", "Protected action")
    .requiredOption("--resource-id <id>", "Registry or template resource ID")
    .requiredOption("--reason <text>", "Audit reason")
    .option("--payload <json>", "JSON object payload", "{}")
    .option("--json", "Print the change as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeGovernancePropose(clientFor(command), options, processIo);
    });

  for (const decision of ["approve", "reject", "apply"] as const) {
    const command = governance.command(decision).argument("<change_id>");
    if (decision !== "apply") command.option("--comment <text>", "Review comment");
    command.option("--json", "Print the change as JSON").action(async (changeId, options, actionCommand) => {
      process.exitCode = await executeGovernanceDecision(
        clientFor(actionCommand),
        changeId,
        decision,
        options,
        processIo,
      );
    });
  }

  program
    .command("cost-report")
    .description("Report attributed model cost by agent, provider/model, or work package")
    .option("--window-hours <hours>", "Observation window", (value) => Number(value), 24)
    .addOption(new Option("--status <status>").choices(["all", "active", "terminal", "completed", "failed", "cancelled"]).default("all"))
    .addOption(new Option("--group-by <dimension>").choices(["agent", "model", "work-package"]).default("agent"))
    .option("--limit <count>", "Maximum attribution groups", (value) => Number(value), 20)
    .option("--json", "Print the cost report as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeCostReport(clientFor(command), options, processIo);
    });

  program
    .command("doctor")
    .addOption(new Option("--mode <mode>").choices(["quick", "docker", "model"]).default("quick"))
    .addOption(new Option("--runtime <runtime>").choices(["local", "docker-worker", "codex", "claude-sdk", "kimi", "glm"]))
    .option("--provider-connection <id>", "Verify a workspace Provider Connection")
    .option("--model-probe", "Perform an opt-in live provider request")
    .option("--json", "Print the API response as JSON")
    .action(async (options, command) => {
      process.exitCode = await executeDoctor(clientFor(command), options, processIo);
    });

  program
    .command("supervise")
    .argument("<run_id>")
    .option("--follow", "Poll until the run is terminal and settled")
    .option("--cursor <cursor>", "Resume from an opaque supervision cursor")
    .option("--interval <ms>", "Override poll interval", (value) => Number(value))
    .option("--timeout <sec>", "Stop following after this duration", (value) => Number(value))
    .option("--json", "Print one JSON response")
    .option("--json-lines", "Print one compact JSON object per poll")
    .action(async (runId, options, command) => {
      const outcome = await executeSupervise(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("scorecard")
    .argument("<run_id>")
    .option("--profile <profile>", "Scorecard profile", "pipeline-v1")
    .option("--allow-incomplete", "Create a diagnostic scorecard before terminal settling")
    .option("--json", "Print the API response as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeScorecard(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("eval")
    .argument("<run_id>")
    .option("--evaluator <id>", "Evaluator id: none, deterministic-v1, or model-v1", "none")
    .option("--allow-incomplete", "Create a diagnostic evaluation before terminal settling")
    .option("--require-quality", "Fail when semantic quality was not evaluated")
    .option("--interval <ms>", "Model evaluation polling interval", (value) => Number(value))
    .option("--timeout <sec>", "Model evaluation timeout", (value) => Number(value), 120)
    .option("--json", "Print the terminal evaluation as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeEvaluation(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("trace")
    .argument("<run_id>")
    .option("--node <node_run_id>", "Scope trace to one node")
    .addOption(new Option("--kind <kind>").choices(["run", "node", "job", "model", "tool", "handoff", "artifact", "control"]))
    .option("--json", "Print the trace projection as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeTrace(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("replay")
    .argument("<run_id>")
    .option("--json", "Print the replay result as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeReplay(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("replay-plan")
    .argument("<run_id>")
    .option("--scorecard <id>", "Use a specific scorecard")
    .option("--evaluation <id>", "Use a specific evaluation")
    .option("--json", "Print the replay plan as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeReplayPlan(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("rerun")
    .argument("<run_id>")
    .requiredOption("--reason <text>", "Audit reason for the rerun")
    .option("--input <key=value...>", "Override an original input; repeat for multiple values", (value, values: string[]) => [...values, value], [])
    .option("--idempotency-key <key>", "Stable key for safe command retries")
    .option("--json", "Print the linked rerun as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeRerun(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("recovery")
    .argument("<run_id>")
    .option("--scan", "Run deadline detection and continue pending compensation")
    .option("--json", "Print the recovery contract as JSON")
    .action(async (runId, options, command) => {
      const outcome = await executeRecovery(clientFor(command), runId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("mission-materializer")
    .argument("<session_id>")
    .option("--rebuild", "Rebuild the Mission projection from its event log")
    .option("--verify", "Compare materialized and direct Mission projections")
    .option("--json", "Print the materializer contract as JSON")
    .action(async (sessionId, options, command) => {
      const outcome = await executeMissionMaterializer(
        clientFor(command),
        sessionId,
        options,
        processIo,
      );
      process.exitCode = outcome.exitCode;
    });

  program
    .command("failure-replay")
    .argument("<run_id>")
    .argument("<node_run_id>")
    .option("--idempotency-key <key>", "Stable key for safe replay retries")
    .option("--json", "Print the execution replay as JSON")
    .action(async (runId, nodeRunId, options, command) => {
      const outcome = await executeFailureReplay(clientFor(command), runId, nodeRunId, options, processIo);
      process.exitCode = outcome.exitCode;
    });

  program
    .command("run")
    .requiredOption("--template-id <id>", "Published workflow template ID")
    .requiredOption("--intent <text>", "Run intent")
    .option("--input <key=value...>", "Run input; repeat for multiple values", (value, values: string[]) => [...values, value], [])
    .addOption(new Option("--validation-mode <mode>").choices(["warn", "strict", "bypass"]).default("warn"))
    .option("--follow", "Follow the run until terminal and settled")
    .option("--scorecard", "Create pipeline-v1 scorecard after following")
    .option("--timeout <sec>", "Follow timeout", (value) => Number(value))
    .option("--json", "Print JSON output")
    .action(async (options, command) => {
      process.exitCode = await executeRun(clientFor(command), options, processIo);
    });

  program
    .command("exec")
    .description("Run one conversation task headlessly (use global --workspace <id> to select the Workspace)")
    .argument("[prompt]", "Task prompt; '-' or piped stdin reads it from stdin")
    .option("--model <model>", "Model id (use with --connection)")
    .option("--connection <id>", "Provider Connection id")
    .addOption(new Option("--autonomy <mode>").choices(["review_first", "assisted", "autopilot"]).default("assisted"))
    .option("--auto-approve-safe", "Approve pending actions the server classifies low-risk (needs MY_MATE_HEADLESS_APPROVALS); anything else exits 3")
    .option("--timeout <sec>", "Overall timeout in seconds (default 1800)", (value) => Number(value))
    .addOption(new Option("--output <format>", "Output format").choices(["text", "json", "stream-json"]).default("text"))
    .option("--resume <conversationId>", "Continue an existing conversation")
    .option("--max-turns <n>", "Per-turn tool-round budget (clamped to the server maximum)", (value) => Number(value))
    .option("--max-tool-calls <n>", "Per-turn tool-call budget (clamped to the server maximum)", (value) => Number(value))
    .option("--cwd <path>", "Bind this local folder as the task workspace (server must set MY_MATE_HEADLESS_WORKSPACE_ROOTS)")
    .option("-q, --quiet", "Suppress progress on stderr")
    .action(async (promptArg: string | undefined, options, command) => {
      const prompt = await readPrompt(promptArg, process.stdin);
      const client = clientFor(command);
      const config = resolveCliConfig({ options: command.optsWithGlobals() as CliGlobalOptions });
      process.exitCode = await executeExec(client, { ...options, prompt }, processIo, {
        config,
        onSigint: (handler) => {
          process.once("SIGINT", handler);
          return () => process.off("SIGINT", handler);
        },
      });
    });

  const approvals = program.command("approvals").description("List, approve or reject pending conversation-action approvals headlessly");
  approvals.command("list").requiredOption("--session <id>", "Conversation/session id").option("--json", "Print JSON")
    .action(async (options, command) => {
      process.exitCode = await executeApprovalsList(clientFor(command), options, processIo);
    });
  for (const decision of ["approve", "reject"] as const) {
    const sub = approvals.command(`${decision} <actionId>`).requiredOption("--session <id>", "Conversation/session id").option("--json", "Print JSON");
    if (decision === "approve") sub.option("--only-if-low-risk", "Refuse unless the server classifies the action low-risk");
    sub.action(async (actionId: string, options, command) => {
      process.exitCode = await executeApprovalDecision(clientFor(command), decision, { ...options, action: actionId }, processIo);
    });
  }

  return program;
}

export async function main(argv = process.argv): Promise<number> {
  const program = buildProgram();
  program.exitOverride();
  try {
    await program.parseAsync(argv);
    return Number(process.exitCode || 0);
  } catch (error) {
    if (error instanceof CommanderError) return error.code === "commander.helpDisplayed" ? 0 : 2;
    if (error instanceof CliConfigError) {
      processIo.stderr(error.message);
      return 2;
    }
    processIo.stderr(error instanceof Error ? error.message : "CLI failed.");
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
