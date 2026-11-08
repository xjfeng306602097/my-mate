import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveRuntimeWorkerImage } from "./runtime-worker-release.mjs";

const image = resolveRuntimeWorkerImage();
const docker = process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker";
const container = `my-mate-landlock-check-${randomUUID()}`;
// Deliberately use a writable container root: the same-UID baseline must be
// writable so a Docker read-only mount cannot masquerade as Landlock protection.
const program = String.raw`
import errno, json, os, pathlib, struct, subprocess, sys, tempfile
helper = '/usr/local/bin/my-mate-sandbox'
probe = json.loads(subprocess.check_output([helper, '--probe'], text=True))
assert probe['available'] and probe['abi'] >= 3, probe
binary = pathlib.Path(helper).read_bytes()
assert binary[:4] == b'\x7fELF' and binary[4] == 2, 'expected a 64-bit ELF helper'
endian = '<' if binary[5] == 1 else '>'
offset = struct.unpack_from(endian + 'Q', binary, 32)[0]
size, count = struct.unpack_from(endian + 'HH', binary, 54)
assert all(struct.unpack_from(endian + 'I', binary, offset + size*i)[0] != 3 for i in range(count)), 'helper must have no ELF interpreter (LD_PRELOAD bypass)'
outside = pathlib.Path(tempfile.mkdtemp(prefix='outside-sandbox-'))
victim = outside / 'victim.txt'
victim.write_text('unchanged')
# Confirm permissions allow these operations before entering the policy.
assert victim.read_text() == 'unchanged'
victim.write_text('baseline-writable')
with victim.open('r+') as f: f.truncate(2)
victim.write_text('unchanged')
workspace = pathlib.Path('/workspace')
workspace.mkdir(exist_ok=True)
(workspace / 'escape').symlink_to(victim)
child = r'''
import errno, json, os, pathlib, subprocess, sys, tempfile
victim = pathlib.Path(sys.argv[1])
def denied(operation):
    try: operation()
    except OSError as e:
        assert e.errno in (errno.EACCES, errno.EPERM), repr(e)
        return True
    raise AssertionError('outside operation was allowed')
checks = {}
checks['read_denied'] = denied(victim.read_text)
checks['write_denied'] = denied(lambda: victim.write_text('escaped'))
checks['truncate_denied'] = denied(lambda: os.truncate(victim, 0))
checks['readonly_truncate_denied'] = denied(lambda: os.close(os.open(victim, os.O_RDONLY | os.O_TRUNC)))
checks['symlink_escape_denied'] = denied(lambda: pathlib.Path('/workspace/escape').read_text())
checks['sibling_tmp_denied'] = denied(lambda: pathlib.Path('/tmp/shared-escape.txt').write_text('escaped'))
p = pathlib.Path('/workspace/allowed.txt')
p.write_text('workspace-write')
p.rename('/workspace/renamed.txt')
checks['workspace_write_rename'] = pathlib.Path('/workspace/renamed.txt').read_text() == 'workspace-write'
with tempfile.TemporaryFile() as f:
    f.write(b'private temporary output'); f.seek(0)
    checks['private_tmp_write'] = f.read() == b'private temporary output'
descendant = subprocess.run([sys.executable, '-c', "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('escaped')", str(victim)], capture_output=True, text=True)
checks['descendant_denied'] = descendant.returncode != 0 and 'PermissionError' in descendant.stderr
assert all(checks.values()), checks
print(json.dumps(checks))
'''
result = subprocess.run([helper, '--workspace', '/workspace', '--', sys.executable, '-c', child, str(victim)], cwd=workspace, capture_output=True, text=True, timeout=30)
assert result.returncode == 0, {'code': result.returncode, 'stderr': result.stderr, 'stdout': result.stdout}
assert victim.read_text() == 'unchanged', 'outside file was altered'
print(json.dumps({'implementation': 'landlock', 'probe': probe, 'same_uid_unconfined_baseline': 'writable', 'static_helper': True, 'checks': json.loads(result.stdout), 'outside_unchanged': True}))
`;
let report;
try {
  const result = spawnSync(docker, [
    "run", "--rm", "--name", container, "--network", "none", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--entrypoint", "python3", image, "-c", program,
  ], { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  report = { status: "passed", image, ...JSON.parse(result.stdout) };
} finally {
  const cleanup = spawnSync(docker, ["rm", "--force", container], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  if (cleanup.error || (cleanup.status !== 0 && !/no such container/iu.test(cleanup.stderr + cleanup.stdout))) {
    throw new Error(`Native sandbox smoke cleanup failed: ${cleanup.error || cleanup.stderr || cleanup.stdout}`);
  }
}
if (process.env.MY_MATE_SANDBOX_SMOKE_OUTPUT) {
  const output = path.resolve(process.env.MY_MATE_SANDBOX_SMOKE_OUTPUT);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report)}\n`);
