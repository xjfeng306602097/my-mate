import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const packageRoot = process.env.MY_MATE_PACKAGED_DESKTOP_DIR?.trim();
if (!packageRoot) throw new Error("MY_MATE_PACKAGED_DESKTOP_DIR must name an isolated win-unpacked directory.");
const resources = path.join(path.resolve(packageRoot), "resources");
const targetAsar = path.join(resources, "app.asar");
const targetRuntime = path.join(resources, "runtime");
const sourceRuntime = path.join(root, "apps", "desktop", "runtime");
if (!existsSync(targetAsar) || !existsSync(targetRuntime)) {
  throw new Error("MY_MATE_PACKAGED_DESKTOP_DIR must contain resources/app.asar and resources/runtime.");
}
for (const required of ["runtime-manifest.json", path.join("apps", "studio", "index.html")]) {
  if (!existsSync(path.join(sourceRuntime, required))) throw new Error(`Prepared Desktop runtime is incomplete: ${required}`);
}

const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const stage = path.join(root, "tmp", "desktop-harness-acceptance", "resource-stage", stamp);
const asarCli = path.join(root, "apps", "desktop", "node_modules", "@electron", "asar", "bin", "asar.js");
const runAsar = (args) => {
  const result = spawnSync(process.execPath, [asarCli, ...args], { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`asar ${args[0]} failed: ${result.stderr || result.stdout}`);
};
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
runAsar(["extract", targetAsar, stage]);
for (const name of ["electron", "src"]) {
  rmSync(path.join(stage, name), { recursive: true, force: true });
  cpSync(path.join(root, "apps", "desktop", name), path.join(stage, name), { recursive: true });
}
cpSync(path.join(root, "apps", "desktop", "package.json"), path.join(stage, "package.json"));
const rebuiltAsar = `${stage}.asar`;
runAsar(["pack", stage, rebuiltAsar]);
cpSync(rebuiltAsar, targetAsar, { force: true });
renameSync(targetRuntime, `${targetRuntime}.previous-${stamp}`);
cpSync(sourceRuntime, targetRuntime, { recursive: true, dereference: true });
for (const required of ["runtime-manifest.json", path.join("apps", "studio", "index.html")]) {
  if (!existsSync(path.join(targetRuntime, required))) throw new Error(`Packaged Desktop runtime is incomplete after sync: ${required}`);
}

const metadata = {
  scope: "isolated packaged Desktop resource sync",
  generated_at: new Date().toISOString(),
  package_root: path.resolve(packageRoot),
  source: {
    studio_app_sha256: digest(path.join(root, "apps", "studio", "src", "app.js")),
    desktop_main_sha256: digest(path.join(root, "apps", "desktop", "electron", "main.cjs")),
    runtime_manifest_sha256: digest(path.join(sourceRuntime, "runtime-manifest.json")),
  },
  packaged: {
    app_asar_sha256: digest(targetAsar),
    studio_app_sha256: digest(path.join(targetRuntime, "apps", "studio", "src", "app.js")),
    runtime_manifest_sha256: digest(path.join(targetRuntime, "runtime-manifest.json")),
  },
};
writeFileSync(path.join(resources, "current-source-resource-sync.json"), `${JSON.stringify(metadata, null, 2)}\n`);
console.log(path.join(resources, "current-source-resource-sync.json"));
