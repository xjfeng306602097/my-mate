import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, "../../..");
const output = process.env.MY_MATE_MEMORY_ENDURANCE_OUTPUT || path.join(repo, 'output/memory-lifecycle', new Date().toISOString().replace(/[:.]/g, '-'));
const action = process.argv[2];
if (!action) {
  fs.mkdirSync(output, { recursive: true });
  const attempts: unknown[] = [];
  for (let cycle = 0; cycle < 3; cycle += 1) {
    for (const step of ['seed', 'read', 'update', 'read-updated', 'delete', 'read-deleted']) {
      const run = spawnSync(process.execPath, ['--experimental-sqlite', '--import', pathToFileURL(path.join(repo, 'services/control-plane/node_modules/tsx/dist/loader.mjs')).href, import.meta.filename, step, String(cycle)], {
        cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60_000,
        env: { ...process.env, MY_MATE_MEMORY_ENDURANCE_OUTPUT: output, MY_MATE_DATA_DIR: path.join(output, 'data'), MY_MATE_SQLITE_PATH: path.join(output, 'data/_storage/control-plane.sqlite3'), MY_MATE_STORAGE_BACKEND: 'sqlite', MY_MATE_MEMORY_EMBEDDING_PROVIDER: 'disabled' },
      });
      fs.writeFileSync(path.join(output, `${cycle}-${step}.log`), run.stdout + run.stderr);
      const lines = run.stdout.trim().split('\n');
      let result: unknown = null;
      try { result = JSON.parse(lines.at(-1) || 'null'); } catch {}
      attempts.push({ cycle, step, exit_code: run.status, error: run.error?.message || null, result });
      fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: attempts.every((item: any) => item.exit_code === 0), evaluation: 'independent_local_corpus_real_process_restart_no_model', attempts }, null, 2));
      assert.equal(run.status, 0, `Memory lifecycle ${cycle}/${step}: ${run.stderr}\n${run.stdout}`);
    }
  }
  console.log(JSON.stringify({ ok: true, cycles: 3, independent_processes: attempts.length, output }));
} else {
  const cycle = Number(process.argv[3]);
  const token = `auroracycle${cycle}`;
  const workspaceId = `lifecycle-${cycle}`;
  const manifestPath = path.join(output, `manifest-${cycle}.json`);
  const load = (name: string) => import(pathToFileURL(path.join(repo, `services/control-plane/src/${name}.ts`)).href);
  const [store, retrieval, security] = await Promise.all([load('memory-store'), load('memory-retrieval-index'), load('request-security')]);
  const workspace = { workspace_id: workspaceId, workspace_name: workspaceId, role: 'owner' };
  const context = { schema_version: 1, principal: { principal_id: 'lifecycle-owner', display_name: 'Lifecycle owner', principal_type: 'user' }, memberships: [workspace], selected_workspace: workspace, permissions: ['memory.read', 'memory.write', 'memory.manage'], auth_method: 'bearer', issued_at: new Date().toISOString(), request_id: `lifecycle-${cycle}-${action}` };
  await security.runWithRequestContext(context, async () => {
    if (action === 'seed') {
      const relevant = [
        store.createMemory({ kind: 'fact', content: `${token} release checklist originalrevision`, scope_kind: 'workspace' }),
        store.createMemory({ kind: 'preference', content: `${token} release handbook user convention`, scope_kind: 'user' }),
        store.createMemory({ kind: 'convention', content: `${token} release agent convention`, scope_kind: 'agent', scope_id: 'lifecycle-agent' }),
      ];
      const forbidden = [
        store.createMemory({ kind: 'fact', content: `${token} release expired`, expires_at: '2020-01-01T00:00:00.000Z' }),
        store.createMemory({ kind: 'fact', content: `${token} release foreign user`, scope_kind: 'user', scope_id: 'foreign-user' }),
        store.createMemory({ kind: 'fact', content: `${token} release foreign agent`, scope_kind: 'agent', scope_id: 'foreign-agent' }),
        security.runWithSystemWorkspaceContext('foreign-workspace', () => store.createMemory({ kind: 'fact', content: `${token} release foreign workspace` })),
      ];
      fs.writeFileSync(manifestPath, JSON.stringify({ relevant, forbidden }));
      console.log(JSON.stringify({ ok: true, seeded: relevant.length + forbidden.length }));
      return;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (action === 'update' || action === 'delete') {
      for (const memory of manifest.relevant) {
        if (action === 'delete') assert.equal(store.deleteMemory(memory.memory_id)?.status, 'deleted');
        else {
          const record = store.updateMemory(memory.memory_id, { content: memory.content.replace('originalrevision', 'currentrevision') + ' updatedrevision' });
          assert.equal(record.version, memory.version + 1);
        }
      }
      console.log(JSON.stringify({ ok: true, operation: action, records: manifest.relevant.length }));
      return;
    }
    const found = await retrieval.searchMemoryRetrievalCached({ query: token, agentId: 'lifecycle-agent', limit: 50 });
    const ids = found.result.hits.map((hit: any) => hit.memory.memory_id);
    const expected = action === 'read-deleted' ? [] : manifest.relevant.map((memory: any) => memory.memory_id);
    const tp = ids.filter((id: string) => expected.includes(id)).length;
    const precision = ids.length ? tp / ids.length : 1;
    const recall = expected.length ? tp / expected.length : 1;
    const forbiddenLeaks = ids.filter((id: string) => manifest.forbidden.some((memory: any) => memory.memory_id === id));
    assert.equal(precision, 1);
    assert.equal(recall, 1);
    assert.deepEqual(forbiddenLeaks, []);
    if (action === 'read-updated') {
      assert.ok(found.result.hits.every((hit: any) => hit.memory.version === 2 && hit.memory.content.includes('updatedrevision')));
      const stale = await retrieval.searchMemoryRetrieval({ query: 'originalrevision', agentId: 'lifecycle-agent' });
      assert.ok(stale.hits.every((hit: any) => !hit.memory.content.includes('originalrevision')), 'Approximate lexical matches must still contain only the current canonical content.');
    }
    const foreignContext = { ...context, principal: { ...context.principal, principal_id: 'another-reader' } };
    const otherReader = await security.runWithRequestContext(foreignContext, () => retrieval.searchMemoryRetrieval({ query: token }));
    assert.ok(otherReader.hits.every((hit: any) => hit.memory.scope_kind === 'workspace'));
    console.log(JSON.stringify({ ok: true, precision, recall, retrieved: ids.length, forbidden_leaks: forbiddenLeaks.length, deleted_leaks: action === 'read-deleted' ? ids.length : 0, updated_versions_checked: action === 'read-updated' }));
  });
}
