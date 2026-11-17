import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const repo = path.resolve(import.meta.dirname, "../../..");
const output = process.env.MY_MATE_RELIABILITY_OUTPUT || path.join(repo, 'output/live-dag-reliability', new Date().toISOString().replace(/[:.]/g, '-'));
const action = process.argv[2];
const cycle = Number(process.argv[3] || 0);
const cycleRoot = path.join(output, `cycle-${cycle}`);
const manifestFile = path.join(cycleRoot, 'manifest.json');
const loader = pathToFileURL(path.join(repo, 'services/control-plane/node_modules/tsx/dist/loader.mjs')).href;
const load = (name: string) => import(pathToFileURL(path.join(repo, `services/control-plane/src/${name}.ts`)).href);
if (!action) {
  fs.mkdirSync(output, { recursive: true });
  const attempts: any[] = [];
  for (let index = 0; index < 2; index += 1) {
    for (const step of ['seed', 'run', 'revise', 'run-revised', 'seed-restart', 'crash-after-live-checkpoint', 'recover', 'cancel']) {
      const folder = path.join(output, `cycle-${index}`);
      fs.mkdirSync(folder, { recursive: true });
      const child = spawn(process.execPath, ['--experimental-sqlite', '--import', loader, import.meta.filename, step, String(index)], {
        cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, MY_MATE_RELIABILITY_OUTPUT: output, MY_MATE_DATA_DIR: path.join(folder, 'data'), MY_MATE_STORAGE_BACKEND: 'file-json', MY_MATE_ALLOW_DEV_IDENTITY: '1', MY_MATE_AGENT_DAG_LEASE_TTL_MS: '3000' },
      });
      let log = '';
      child.stdout.on('data', value => { log += value; });
      child.stderr.on('data', value => { log += value; });
      let killedAtCheckpoint = false;
      const poll = setInterval(() => {
        if (step === 'crash-after-live-checkpoint' && fs.existsSync(path.join(folder, 'checkpoint-ready.json'))) {
          killedAtCheckpoint = true;
          child.kill('SIGKILL');
        }
      }, 100);
      const timeout = setTimeout(() => child.kill(), 180_000);
      const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => { clearInterval(poll); clearTimeout(timeout); });
      fs.writeFileSync(path.join(folder, `${step}.log`), log);
      attempts.push({ cycle: index, step, exit_code: code, killed_after_durable_live_checkpoint: killedAtCheckpoint, passed: killedAtCheckpoint ? code !== 0 : code === 0 });
      fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: attempts.every(item => item.passed), route: { connection_id: 'deepseek', model: 'deepseek-v4-pro', boundary: 'control-plane-in-process' }, evidence_kind: 'live_provider_with_actual_process_crash_after_completed_checkpoint', attempts }, null, 2));
      assert.ok(attempts.at(-1).passed, `${step} failed\n${log.slice(-6000)}`);
      if (killedAtCheckpoint) await new Promise(resolve => setTimeout(resolve, 3300));
    }
  }
  console.log(JSON.stringify({ ok: true, cycles: 2, output }));
  process.exit(0);
}

fs.mkdirSync(cycleRoot, { recursive: true });
if (action === 'seed') {
  const db = new DatabaseSync(path.join(repo, 'services/control-plane/data/_storage/control-plane.sqlite3'), { readOnly: true });
  try {
    for (const parent of ['provider-connections', 'provider-secrets']) {
      const row = db.prepare('SELECT json_text FROM json_records WHERE parent_path=? AND name=?').get(parent, 'deepseek.json') as any;
      assert.ok(row?.json_text);
      const record = JSON.parse(row.json_text);
      if (parent === 'provider-connections') {
        assert.equal(record.default_model, 'deepseek-v4-pro');
        assert.equal(record.status, 'active');
        assert.equal(record.verification.status, 'verified');
        // Reasoning tokens share the output budget. A bounded continuation is
        // needed to exercise DAG reliability rather than force hidden-reasoning
        // truncation before the synthesis node can emit its JSON result.
        Object.assign(record, { max_input_tokens: 32_768, max_output_tokens: 4096, max_tool_rounds: 4, max_continuation_rounds: 1 });
      }
      const directory = path.join(process.env.MY_MATE_DATA_DIR!, parent);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'deepseek.json'), JSON.stringify(record));
    }
  } finally { db.close(); }
}

const [orchestration, runtime, sessions, stateEdits, { AgentDagRunner }, { createApp }, costs, { agentDagTimingProjection }] = await Promise.all([
  load('agent-orchestration-store'), load('agent-runtime-store'), load('session-store'), load('agent-dag-state-edit-store'), load('agent-dag-runner'), load('app'), load('agent-execution-cost'), load('agent-dag-timing'),
]);
const model = 'deepseek-v4-pro';
if (action === 'seed') {
  for (const [agentId, role] of [['reliability-main', 'orchestrator'], ['reliability-worker', 'worker']]) runtime.upsertAgentDefinition({ agentId, name: agentId, createdBy: 'p0-p2-acceptance', version: {
    role, system_prompt: 'Return the requested compact JSON object. Perform the arithmetic carefully. This is a bounded reasoning task; do not create files or request tools.',
    model_policy: { deployment_id: null, provider_connection_id: 'deepseek', model, allow_runtime_override: false },
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] }, autonomy_ceiling: 'autopilot', runtime_policy: { runtime: 'native', sandbox: 'none', timeout_seconds: 120 },
  } });
  const binding = runtime.createAgentBindingSnapshot({ agentId: 'reliability-main' });
  const worker = runtime.createAgentBindingSnapshot({ agentId: 'reliability-worker' });
  const root = sessions.createSession({ title: 'Live reliability arithmetic', agent_id: binding.agent_id, provider_connection_id: 'deepseek', model });
  sessions.saveSession(root);
  const dag = orchestration.createAgentDag({ workspaceId: 'default', sessionId: root.session_id, idempotencyKey: `live-${cycle}`, title: 'Live dependency revision', objective: 'Read input.value, double it, independently compute 7, then add the two authoritative branch outputs.', orchestratorBinding: binding, policy: { max_concurrency: 2, max_total_agent_runs: 12, max_runtime_seconds: 900 }, initialState: { input: { value: 3 } }, createdBy: 'p0-p2-acceptance' });
  const changed = orchestration.addAgentDagTask({ dag, binding: worker, name: 'Mutable branch', objective: 'Read value in the supplied state input. Return only JSON {"answer": value * 2}.', stateInput: { value: 'input.value' }, humanGate: { gate_type: 'input', prompt: 'Revise input', input_schema: {}, auto_resume: false, editable_paths: ['input.value'] }, idempotencyKey: 'mutable' });
  const fixed = orchestration.addAgentDagTask({ dag, binding: worker, name: 'Stable branch', objective: 'Return only JSON {"answer": 7}.', idempotencyKey: 'stable' });
  const joined = orchestration.addAgentDagTask({ dag, binding: worker, name: 'Join', objective: 'Read both authoritative upstream typed_output answers. These are numeric values already in the upstream bundle; if a reader is needed, use page=1 with result_id, field and digest, without path or mode=complete (complete is for text). Return only JSON {"answer": sum of both answers}.', dependsOn: [changed.node.node_id, fixed.node.node_id], purpose: 'synthesis', idempotencyKey: 'join' });
  fs.writeFileSync(manifestFile, JSON.stringify({ dagId: dag.dag_id, rootSessionId: root.session_id, changed: changed.node.node_id, fixed: fixed.node.node_id, joined: joined.node.node_id, tasks: [changed.task.task_id, fixed.task.task_id, joined.task.task_id], estimate: costs.estimateDagCost(dag) }, null, 2));
  console.log(JSON.stringify({ ok: true, action, dag_id: dag.dag_id, model }));
  process.exit(0);
}
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
if (action === 'revise') {
  const before = runtime.listAgentRuns('default').filter((run: any) => run.workflow_run_id === manifest.dagId);
  const edit = stateEdits.createAgentDagStateEdit({ workspaceId: 'default', dagId: manifest.dagId, nodeId: manifest.changed, changes: { 'input.value': 5 }, reason: 'Target only the mutable branch and its dependent sum.', requestedBy: 'acceptance-user' });
  assert.deepEqual(new Set(edit.affected_nodes), new Set([manifest.changed, manifest.joined]));
  stateEdits.applyAgentDagStateEdit({ workspaceId: 'default', editId: edit.edit_id, appliedBy: 'acceptance-user' });
  manifest.beforeCounts = Object.fromEntries([manifest.changed, manifest.fixed, manifest.joined].map(id => [id, before.filter((run: any) => run.node_run_id === id).length]));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ ok: true, action, affected: edit.affected_nodes }));
  process.exit(0);
}
if (action === 'seed-restart') {
  const binding = runtime.createAgentBindingSnapshot({ agentId: 'reliability-worker' });
  const root = sessions.createSession({ title: 'Live checkpoint crash', agent_id: binding.agent_id, provider_connection_id: 'deepseek', model });
  sessions.saveSession(root);
  const dag = orchestration.createAgentDag({ workspaceId: 'default', sessionId: root.session_id, idempotencyKey: `restart-${cycle}`, title: 'Live checkpoint crash', objective: 'Recover a completed live result without another provider invocation.', orchestratorBinding: binding, policy: { max_total_agent_runs: 4 }, createdBy: 'p0-p2-acceptance' });
  const task = orchestration.addAgentDagTask({ dag, binding, name: 'Durable arithmetic branch', objective: 'Return only JSON {"answer": 42}. This is offline arithmetic without using tools.', idempotencyKey: 'durable-live' });
  manifest.restartDagId = dag.dag_id;
  manifest.restartTaskId = task.task.task_id;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ ok: true, action }));
  process.exit(0);
}
let cancelling: AbortController | undefined;
let cancelledAt = 0;
let providerInvocations = 0;
const { providerFetch } = await load('provider-fetch');
const app = createApp({ agentDagExecutionBoundary: 'control-plane-in-process', conversation: { fetchImpl: (...args: any[]) => {
  providerInvocations += 1;
  if (cancelling) setTimeout(() => {
    cancelledAt = Date.now();
    cancelling!.abort(Object.assign(new Error('Acceptance user cancelled'), { code: 'conversation_manual_interrupt' }));
  }, 200);
  return providerFetch(...args);
} } });
const liveTurn = async (input: any) => app.locals.streamConversationTurn({ ...input, providerConnectionId: 'deepseek', model, maxOutputTokens: 4096 });
if (action === 'cancel') {
  const session = sessions.createSession({ title: 'Live cancellation', agent_id: 'reliability-worker', provider_connection_id: 'deepseek', model });
  sessions.saveSession(session);
  cancelling = new AbortController();
  await assert.rejects(liveTurn({ sessionId: session.session_id, content: 'Compute the sum of integers from 1 to 100000 and explain the derivation.', allowedToolNames: [], signal: cancelling.signal, onDelta: () => {} }), { code: 'conversation_interrupted' });
  assert.ok(cancelling.signal.aborted);
  assert.ok(providerInvocations > 0);
  const { getLatestTaskCheckpoint } = await load('task-checkpoint-store');
  const checkpoint = getLatestTaskCheckpoint(session.session_id);
  assert.equal(checkpoint?.status, 'resumable');
  assert.equal(checkpoint?.reason, 'manual_interrupt');
  assert.equal(checkpoint?.resume_attempts, 0);
  assert.ok(cancelledAt > 0 && Date.now() - cancelledAt < 10_000, 'Manual cancellation must stop promptly.');
  console.log(JSON.stringify({ ok: true, action, provider_invocations: providerInvocations, checkpoint: checkpoint.status, reason: checkpoint.reason, cancellation_stop_ms: Date.now() - cancelledAt }));
  process.exit(0);
}
if (action === 'run') {
  const plan = await liveTurn({ sessionId: manifest.rootSessionId, content: 'Give a brief arithmetic plan for doubling an input, independently obtaining seven, then summing the two results. Return JSON with a plan string, no tools.', allowedToolNames: [], onDelta: () => {} });
  fs.writeFileSync(path.join(cycleRoot, 'live-planning.json'), JSON.stringify({ text: plan.assistantMessage.content.text, evidence: plan.providerEvidence }, null, 2));
  assert.equal(plan.providerEvidence?.response_source, 'provider');
  const planningRun = runtime.getAgentRun(plan.providerEvidence.provider_attempt_id);
  assert.ok(planningRun && planningRun.session_id === manifest.rootSessionId && planningRun.workspace_id === 'default');
  assert.ok(!planningRun.workflow_run_id || planningRun.workflow_run_id === manifest.dagId);
  runtime.saveAgentRun({ ...planningRun, workflow_run_id: manifest.dagId,
    metadata: { ...planningRun.metadata, orchestration_phase: 'planning', provider_invocation: true } });
}
if (action === 'recover') {
  const recovery = orchestration.recoverInterruptedAgentDags('default');
  fs.writeFileSync(path.join(cycleRoot, 'recovery.json'), JSON.stringify(recovery));
}
const restart = ['recover', 'crash-after-live-checkpoint'].includes(action);
const dagId = restart ? manifest.restartDagId : manifest.dagId;
const runner = new AgentDagRunner({ ownerId: `live-reliability-${process.pid}`, leaseTtlMs: 3000, turnHandler: async (input: any) => {
  if (action === 'recover') throw new Error('A completed live checkpoint must not dispatch another provider turn.');
  const result = await liveTurn(input);
  if (action === 'crash-after-live-checkpoint') {
    const { getLatestTaskCheckpoint } = await load('task-checkpoint-store');
    assert.equal(getLatestTaskCheckpoint(input.sessionId)?.status, 'completed');
    fs.writeFileSync(path.join(cycleRoot, 'checkpoint-ready.json'), JSON.stringify({ session_id: input.sessionId, provider_invocations: providerInvocations }));
    await new Promise(() => {});
  }
  return result;
} });
const outcome = await runner.run({ workspaceId: 'default', dagId });
const dag = orchestration.getAgentDag('default', dagId);
const runs = runtime.listAgentRuns('default').filter((run: any) => run.workflow_run_id === dagId);
const results = dag.nodes.map((node: any) => ({ node_id: node.node_id, results: orchestration.listAgentResults(node.task_id) }));
const { agentDagTraceProjection } = await load("agent-dag-trace");
const { listConversationActions } = await load("conversation-action-store");
const actions = [...new Set(runs.map((run: any) => run.session_id).filter(Boolean))].flatMap((id: any) => listConversationActions(id));
fs.writeFileSync(path.join(cycleRoot, `${action}-unified-trace.json`), JSON.stringify(agentDagTraceProjection({ dag, runs, actions, gates: orchestration.listAgentDagGates("default", dagId), originalEstimate: manifest.estimate }), null, 2));
fs.writeFileSync(path.join(cycleRoot, `${action}-trace.json`), JSON.stringify({ outcome, dag, runs, results, estimate: manifest.estimate, timing: agentDagTimingProjection(dag, runs, orchestration.listAgentDagGates('default', dagId)), provider_invocations: providerInvocations }, null, 2));
assert.equal(outcome.status, 'completed');
if (action === 'run-revised') {
  assert.equal(runs.filter((run: any) => run.node_run_id === manifest.fixed).length, manifest.beforeCounts[manifest.fixed]);
  for (const id of [manifest.changed, manifest.joined]) assert.equal(runs.filter((run: any) => run.node_run_id === id).length, manifest.beforeCounts[id] + 1);
}
if (!restart) {
  const latest = orchestration.listAgentResults(manifest.tasks[2]).at(-1);
  assert.equal(latest.output.answer, action === 'run-revised' ? 17 : 13);
} else assert.equal(providerInvocations, 0);
console.log(JSON.stringify({ ok: true, action, dag_id: dagId, provider_invocations: providerInvocations, runs: runs.length }));
process.exit(0);
