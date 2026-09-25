import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const image = process.env.MY_MATE_RUNTIME_WORKER_IMAGE || "my-mate-runtime-worker:0.1.0";
const busybox = process.env.MY_MATE_BUSYBOX_IMAGE || "busybox:1.36";
const suffix = `${process.pid}-${Date.now()}`;
const network = `my-mate-firewall-smoke-${suffix}`;
const target = `my-mate-firewall-target-${suffix}`;
const keeper = `my-mate-firewall-keeper-${suffix}`;
const worker = `my-mate-firewall-worker-${suffix}`;
const failedKeeper = `my-mate-firewall-failed-${suffix}`;
const network6 = `my-mate-firewall-ipv6-${suffix}`;
const target6 = `my-mate-firewall-ipv6-target-${suffix}`;
const keeper6 = `my-mate-firewall-ipv6-keeper-${suffix}`;
const worker6 = `my-mate-firewall-ipv6-worker-${suffix}`;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-firewall-smoke-"));
const hostsFile = path.join(tempDir, "hosts");
const evidence = [];

/** @param {string[]} args @param {boolean | null} [expectSuccess] */
function docker(args, expectSuccess = true) {
  const result = spawnSync("docker", args, { encoding: "utf8", windowsHide: true });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  if (expectSuccess && result.status !== 0) throw new Error(`docker ${args.join(" ")} failed: ${output}`);
  if (expectSuccess === false && result.status === 0) throw new Error(`docker ${args.join(" ")} unexpectedly succeeded: ${output}`);
  return { status: result.status ?? 1, output };
}

function workerNode(code, name) {
  docker(["exec", worker, "node", "-e", code]);
  evidence.push(name);
}

function absent(kind, name) {
  const result = docker([kind, "inspect", name], false);
  if (result.status === 0) throw new Error(`${kind} ${name} still exists after cleanup.`);
  if (!/\b(?:no such|not found)\b/iu.test(result.output)) {
    throw new Error(`docker ${kind} inspect ${name} failed for a reason other than absence: ${result.output}`);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyIpv6Firewall() {
  docker(["network", "create", "--ipv6", "--subnet", "fd12:3456:789a::/64", network6]);
  docker([
    "run", "-d", "--rm", "--name", target6, "--network", network6, "--entrypoint", "node", image,
    "-e", "require('node:net').createServer().listen(9090,'::');setInterval(()=>{},1e6)",
  ]);
  await wait(500);
  const inspected = JSON.parse(docker(["inspect", target6]).output);
  const targetIp = inspected[0]?.NetworkSettings?.Networks?.[network6]?.GlobalIPv6Address;
  if (!targetIp) throw new Error("IPv6 Docker network did not assign a target address.");
  const connect = (allowed) => `const s=require('node:net').connect({host:${JSON.stringify(targetIp)},port:9090});s.once('connect',()=>process.exit(${allowed ? 0 : 2}));s.once('error',()=>process.exit(${allowed ? 1 : 0}));setTimeout(()=>process.exit(${allowed ? 1 : 0}),2000)`;
  docker(["run", "--rm", "--network", network6, "--entrypoint", "node", image, "-e", connect(true)]);
  evidence.push("IPv6 baseline listener reachable");
  docker([
    "run", "-d", "--rm", "--name", keeper6, "--network", network6,
    "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges:true",
    "--user", "root", "--read-only", "-e", "MY_MATE_EGRESS_TCP_TARGETS=4|192.0.2.1|443",
    "--entrypoint", "/usr/local/bin/runtime-worker-egress-enforcer", image,
  ]);
  docker(["exec", keeper6, "/usr/local/bin/runtime-worker-egress-enforcer-check"]);
  docker([
    "run", "-d", "--rm", "--name", worker6, "--network", `container:${keeper6}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--user", "node", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m", "--entrypoint", "node", image, "-e", "setInterval(()=>{},1e6)",
  ]);
  docker(["exec", worker6, "node", "-e", connect(false)]);
  evidence.push("IPv6 egress rejected after reachable baseline");
}

try {
  docker(["image", "inspect", image]);
  docker(["network", "create", network]);
  docker([
    "run", "-d", "--rm", "--name", target, "--network", network, "--entrypoint", "node", image,
    "-e",
    "const http=require('node:http');const start=p=>http.createServer((_,res)=>res.end('ok')).listen(p);start(8080);start(8081);setInterval(()=>{},1e6)",
  ]);
  await wait(500);
  docker(["run", "--rm", "--network", network, "--entrypoint", "node", image, "-e", `require('node:dns').resolve4(${JSON.stringify(target)},error=>process.exit(error?1:0))`]);
  evidence.push("Docker DNS baseline resolves target");
  const targetIp = docker(["inspect", "--format", "{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}", target]).output;
  if (!/^\d+\.\d+\.\d+\.\d+$/u.test(targetIp)) throw new Error(`Target did not receive an IPv4 address: ${targetIp}`);
  fs.writeFileSync(hostsFile, `127.0.0.1 localhost\n${targetIp} target.smoke.test\n`, "utf8");

  docker([
    "run", "-d", "--rm", "--name", keeper, "--network", network,
    "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges:true",
    "--user", "root", "--read-only", "-e", `MY_MATE_EGRESS_TCP_TARGETS=4|${targetIp}|8080`,
    "--entrypoint", "/usr/local/bin/runtime-worker-egress-enforcer", image,
  ]);
  docker(["exec", keeper, "/usr/local/bin/runtime-worker-egress-enforcer-check"]);
  evidence.push("keeper rules verified");

  docker([
    "run", "-d", "--rm", "--name", worker, "--network", `container:${keeper}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--user", "node", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
    "--mount", `type=bind,source=${hostsFile},target=/etc/hosts,readonly`,
    "--entrypoint", "node", image, "-e", "setInterval(()=>{},1e6)",
  ]);
  workerNode("fetch('http://target.smoke.test:8080').then(r=>process.exit(r.ok?0:2)).catch(()=>process.exit(1))", "allowlisted Node fetch");
  workerNode("const{spawn}=require('node:child_process');const p=spawn(process.execPath,['-e',\"fetch('http://target.smoke.test:8080').then(r=>process.exit(r.ok?0:2)).catch(()=>process.exit(1))\"],{stdio:'inherit'});p.on('exit',c=>process.exit(c??1))", "allowlisted child process fetch");
  workerNode("fetch('http://target.smoke.test:8081',{signal:AbortSignal.timeout(1500)}).then(()=>process.exit(2)).catch(()=>process.exit(0))", "blocked Node TCP port");
  workerNode("const{spawn}=require('node:child_process');const p=spawn(process.execPath,['-e',\"fetch('http://target.smoke.test:8081',{signal:AbortSignal.timeout(1500)}).then(()=>process.exit(2)).catch(()=>process.exit(0))\"],{stdio:'inherit'});p.on('exit',c=>process.exit(c??1))", "blocked child process TCP port");
  workerNode(`require('node:dns').resolve4(${JSON.stringify(target)},error=>process.exit(error?0:2))`, "Docker DNS rejected after reachable baseline");
  docker(["run", "--rm", "--network", `container:${keeper}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", busybox, "wget", "-q", "-T", "2", "-O", "-", "--header=Host: target.smoke.test", `http://${targetIp}:8080`]);
  docker(["run", "--rm", "--network", `container:${keeper}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", busybox, "wget", "-q", "-T", "2", "-O", "-", "--header=Host: target.smoke.test", `http://${targetIp}:8081`], false);
  evidence.push("BusyBox wget allows exact port and rejects another port");
  docker(["exec", worker, "iptables", "-F", "OUTPUT"], false);
  evidence.push("worker cannot modify iptables");
  docker(["exec", keeper, "iptables", "-C", "OUTPUT", "-d", "127.0.0.11", "-j", "REJECT"]);
  await verifyIpv6Firewall();

  docker([
    "run", "--rm", "--name", failedKeeper, "--network", network,
    "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges:true",
    "--user", "root", "--read-only", "--entrypoint", "/usr/local/bin/runtime-worker-egress-enforcer", image,
  ], false);
  absent("container", failedKeeper);
  evidence.push("failed keeper initialization cleaned up");
} finally {
  for (const name of [worker6, keeper6, target6, worker, keeper, target]) docker(["rm", "-f", name], null);
  docker(["network", "rm", network6], null);
  docker(["network", "rm", network], null);
  for (const name of [worker6, keeper6, target6, worker, keeper, target]) absent("container", name);
  absent("network", network6);
  absent("network", network);
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log(JSON.stringify({ status: "passed", image, evidence, cleaned_up: true }, null, 2));
