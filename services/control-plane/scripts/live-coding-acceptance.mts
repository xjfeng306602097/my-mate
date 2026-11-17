import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const repo = path.resolve(import.meta.dirname, '../../..');
const output = path.resolve(process.env.MY_MATE_CODING_ACCEPTANCE_OUTPUT || path.join(repo, 'output/live-coding-acceptance', new Date().toISOString().replace(/[:.]/gu, '-')));
assert.equal(fs.existsSync(output), false, 'Use a fresh acceptance directory');
fs.mkdirSync(output, { recursive: true });
process.env.MY_MATE_DATA_DIR = path.join(output, 'data');
process.env.MY_MATE_STORAGE_BACKEND = 'file-json';
process.env.MY_MATE_ALLOW_DEV_IDENTITY = '1';
delete process.env.MY_MATE_SQLITE_PATH;
const connectionId = process.env.MY_MATE_ACCEPTANCE_CONNECTION_ID || 'deepseek';
const source = new DatabaseSync(path.join(repo, 'services/control-plane/data/_storage/control-plane.sqlite3'), { readOnly: true });
try {
  for (const parent of ['provider-connections', 'provider-secrets']) {
    const row = source.prepare('SELECT json_text FROM json_records WHERE parent_path=? AND name=?').get(parent, `${connectionId}.json`);
    assert.ok(row && typeof row.json_text === 'string', `Configured ${parent} is required`);
    const directory = path.join(process.env.MY_MATE_DATA_DIR, parent);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `${connectionId}.json`), row.json_text);
  }
} finally { source.close(); }
const [{ createApp }, runtime, orchestration, sessions, edits, workspace, coding, actions, { agentDagTraceProjection }] = await Promise.all([
  import('../src/app.js'), import('../src/agent-runtime-store.js'), import('../src/agent-orchestration-store.js'),
  import('../src/session-store.js'), import('../src/agent-dag-state-edit-store.js'), import('../src/workspace-binding-store.js'),
  import('../src/conversation-coding-workspace.js'), import('../src/conversation-action-store.js'), import('../src/agent-dag-trace.js'),
]);
const { getProviderConnection } = await import('../src/provider-connection-store.js');
const connection = getProviderConnection(connectionId)!;
assert.equal(connection.status, 'active');
const model = process.env.MY_MATE_ACCEPTANCE_MODEL || connection.default_model!;
const tools = ['workspace_read_text', 'workspace_apply_operations'];
for (const role of ['orchestrator', 'worker'] as const) runtime.upsertAgentDefinition({ agentId: `coding-acceptance-${role}`, name: `Coding acceptance ${role}`, createdBy: 'acceptance', version: {
  role, system_prompt: 'Carry out the exact coding request using the authorized workspace tools. Finish with compact JSON containing summary and heading. Never claim a file was edited without a successful write tool receipt.',
  model_policy: { deployment_id: null, provider_connection_id: connectionId, model, allow_runtime_override: false },
  tool_policy: { allowed_tools: tools, denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: true, allowed_project_ids: [] }, autonomy_ceiling: 'autopilot',
} });
const { AgentDagRunner } = await import('../src/agent-dag-runner.js');
const app = createApp({ agentDagExecutionBoundary: 'control-plane-in-process' });
const report = { ok: false, route: { connection_id: connectionId, model, boundary: 'control-plane-in-process' },
  scope: 'Live model uses canonical workspace tools; real local HTTP server and Electron render checks; scripted operator state edit; external crash behavior is separately tested', cycles: [] as Record<string, unknown>[], failed_phase: null as Record<string, unknown> | null };
try {
  for (let cycle = 0; cycle < 2; cycle++) {
    const directory = path.join(output, `cycle-${cycle}`); fs.mkdirSync(directory);
    const project = path.join(directory, 'project'); fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'page.html'), '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Acceptance</title><h1>Before edit</h1>');
    const main = runtime.createAgentBindingSnapshot({ agentId: 'coding-acceptance-orchestrator' });
    const binding = runtime.createAgentBindingSnapshot({ agentId: 'coding-acceptance-worker' });
    const root = sessions.createSession({ title: 'Live coding acceptance', agent_id: main.agent_id, provider_connection_id: connectionId, model });
    workspace.registerWorkspaceBinding({ workspaceId: 'default', sessionId: root.session_id, desktopInstanceId: 'isolated-acceptance', capabilityId: `coding-${cycle}`, rootPath: project, access: 'sandbox-write', scope: 'session' });
    const initialHeading = `Ready ${cycle}`, revisedHeading = `Reviewed ${cycle}`;
    const dag = orchestration.createAgentDag({ workspaceId: 'default', sessionId: root.session_id, title: 'Code and review a web page', objective: 'Edit page.html, verify the output and revise only the affected branch.', orchestratorBinding: main, initialState: { input: { heading: initialHeading } }, policy: { max_total_agent_runs: 10, max_runtime_seconds: 600 }, idempotencyKey: `coding-${cycle}`, createdBy: 'acceptance' });
    const changed = orchestration.addAgentDagTask({ dag, binding, name: 'Edit page', objective: 'Read page.html then use workspace_apply_operations to replace the h1 text with the exact heading in state input. Keep a viewport meta tag and no external assets. Use a fresh idempotency key for each distinct heading. Finish with JSON summary and heading.', stateInput: { heading: 'input.heading' }, allowedTools: tools, maxToolRounds: 8,
      humanGate: { gate_type: 'input', prompt: 'Review heading', input_schema: {}, auto_resume: false, editable_paths: ['input.heading'] }, idempotencyKey: 'edit' });
    const stable = orchestration.addAgentDagTask({ dag, binding, name: 'Independent design check', objective: 'Return JSON {"summary":"Use a responsive viewport without external assets"}. Do not edit files.', allowedTools: [], idempotencyKey: 'stable' });
    const joined = orchestration.addAgentDagTask({ dag, binding, name: 'Verify generated code', objective: 'Use workspace_read_text to read page.html and confirm it contains the exact heading in state input, a viewport meta tag, and no external assets. Return JSON summary and heading.', stateInput: { heading: 'input.heading' }, dependsOn: [changed.node.node_id, stable.node.node_id], allowedTools: ['workspace_read_text'], idempotencyKey: 'verify' });
    const runner = new AgentDagRunner({ ownerId: `coding-acceptance-${process.pid}`, turnHandler: input => app.locals.streamConversationTurn({ ...input, providerConnectionId: connectionId, model, maxOutputTokens: 2048 }) });
    const phases: Record<string, unknown>[] = [];
    for (const revised of [false, true]) {
      console.log(JSON.stringify({ cycle, phase: revised ? 'revision' : 'initial' }));
      const before = runtime.listAgentRuns('default').filter(run => run.workflow_run_id === dag.dag_id);
      if (revised) {
        const edit = edits.createAgentDagStateEdit({ workspaceId: 'default', dagId: dag.dag_id, nodeId: changed.node.node_id, changes: { 'input.heading': revisedHeading }, reason: 'Operator rejects heading and requests a local revision', requestedBy: 'acceptance-operator', resumeStrategy: 'resume' });
        assert.deepEqual(new Set(edit.affected_nodes), new Set([changed.node.node_id, joined.node.node_id]));
        edits.applyAgentDagStateEdit({ workspaceId: 'default', editId: edit.edit_id, appliedBy: 'acceptance-operator' });
      }
      const outcome = await runner.run({ workspaceId: 'default', dagId: dag.dag_id });
      // Preserve a failed or waiting phase before assertions, not just the successful cycles.
      const phaseDir = path.join(directory, revised ? 'revised' : 'initial'); fs.mkdirSync(phaseDir);
      const runs = runtime.listAgentRuns('default').filter(run => run.workflow_run_id === dag.dag_id);
      const toolActions = runs.flatMap(run => run.session_id ? actions.listConversationActions(run.session_id) : []);
      const gates = orchestration.listAgentDagGates('default', dag.dag_id);
      fs.writeFileSync(path.join(phaseDir, 'outcome.json'), JSON.stringify({ outcome, gates }, null, 2));
      fs.writeFileSync(path.join(phaseDir, 'trace.json'), JSON.stringify(agentDagTraceProjection({ dag: orchestration.getAgentDag('default', dag.dag_id)!, runs, actions: toolActions, gates }), null, 2));
      if (outcome.status !== 'completed') report.failed_phase = { cycle, revised, status: outcome.status, evidence: path.relative(output, phaseDir) };
      assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
      const transaction = coding.getConversationCodingTransaction(root.session_id);
      assert.ok(transaction, 'The model must create a real sandbox transaction');
      const file = path.join(transaction.sandbox_root, 'page.html');
      assert.ok(fs.existsSync(file));
      assert.ok(toolActions.some(action => action.tool_name === 'workspace_apply_operations' && action.status === 'succeeded'));
      if (revised) assert.equal(runs.filter(run => run.node_run_id === stable.node.node_id).length, before.filter(run => run.node_run_id === stable.node.node_id).length);
      const server = http.createServer((_request, response) => { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(fs.readFileSync(file)); });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const env: NodeJS.ProcessEnv = { ...process.env, MY_MATE_CODING_PAGE_URL: url, MY_MATE_CODING_PAGE_HEADING: revised ? revisedHeading : initialHeading, MY_MATE_CODING_PAGE_OUTPUT: phaseDir }; delete env.ELECTRON_RUN_AS_NODE;
        const child = spawn(path.join(repo, 'apps/desktop/node_modules/electron/dist/electron.exe'), [path.join(repo, 'apps/desktop/scripts/coding-page-smoke.cjs')], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let log = ''; child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
        const timer = setTimeout(() => child.kill(), 30_000);
        const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }).finally(() => clearTimeout(timer));
        fs.writeFileSync(path.join(phaseDir, 'browser.log'), log);
        assert.equal(code, 0, log);
      } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
      const trace = agentDagTraceProjection({ dag: orchestration.getAgentDag('default', dag.dag_id)!, runs, actions: toolActions, gates: orchestration.listAgentDagGates('default', dag.dag_id) });
      fs.writeFileSync(path.join(phaseDir, 'trace.json'), JSON.stringify(trace, null, 2));
      fs.copyFileSync(file, path.join(phaseDir, 'page.html'));
      phases.push({ phase: revised ? 'operator_rejection_and_local_revision' : 'initial_code_and_browser_verification', ok: true, totals: trace.totals });
    }
    report.cycles.push({ cycle, dag_id: dag.dag_id, phases, ok: true });
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
  }
  report.ok = true;
} finally { fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2)); }
console.log(JSON.stringify({ ok: report.ok, output }));
process.exit(report.ok ? 0 : 1);
