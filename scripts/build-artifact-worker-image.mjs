import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dockerBin = process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker";
const releaseVersion = process.env.MY_MATE_ARTIFACT_WORKER_RELEASE_VERSION || "0.2.0";
const image = process.env.MY_MATE_ARTIFACT_WORKER_IMAGE || `my-mate-artifact-worker:${releaseVersion}`;
const baseImage = process.env.MY_MATE_ARTIFACT_WORKER_BASE_IMAGE || "python:3.12.11-slim-bookworm";
const debianMirror = process.env.MY_MATE_ARTIFACT_WORKER_DEBIAN_MIRROR?.trim() || "";
const debianSecurityMirror = process.env.MY_MATE_ARTIFACT_WORKER_DEBIAN_SECURITY_MIRROR?.trim() || "";
const pipIndexUrl = process.env.MY_MATE_ARTIFACT_WORKER_PIP_INDEX_URL?.trim() || "";
const pipTrustedHost = process.env.MY_MATE_ARTIFACT_WORKER_PIP_TRUSTED_HOST?.trim() || "";
const extraCaCert = process.env.MY_MATE_ARTIFACT_WORKER_EXTRA_CA_CERT?.trim() || "";

const args = [
  "build",
  "--file",
  "services/artifact-worker/Dockerfile",
  "--tag",
  image,
  "--build-arg",
  `MY_MATE_ARTIFACT_WORKER_VERSION=${releaseVersion}`,
  "--build-arg",
  `MY_MATE_ARTIFACT_WORKER_BASE_IMAGE=${baseImage}`,
];
if (debianMirror) {
  args.push("--build-arg", `MY_MATE_ARTIFACT_WORKER_DEBIAN_MIRROR=${debianMirror}`);
}
if (debianSecurityMirror) {
  args.push("--build-arg", `MY_MATE_ARTIFACT_WORKER_DEBIAN_SECURITY_MIRROR=${debianSecurityMirror}`);
}
if (pipIndexUrl) {
  args.push("--build-arg", `MY_MATE_ARTIFACT_WORKER_PIP_INDEX_URL=${pipIndexUrl}`);
}
if (pipTrustedHost) {
  args.push("--build-arg", `MY_MATE_ARTIFACT_WORKER_PIP_TRUSTED_HOST=${pipTrustedHost}`);
}
if (extraCaCert) {
  const resolvedCaCert = path.resolve(extraCaCert);
  if (!fs.statSync(resolvedCaCert, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`MY_MATE_ARTIFACT_WORKER_EXTRA_CA_CERT is not a file: ${resolvedCaCert}`);
  }
  args.push("--secret", `id=artifact_worker_extra_ca,src=${resolvedCaCert}`);
}
args.push(".");

const result = spawnSync(dockerBin, args, {
  cwd: repoRoot,
  stdio: "inherit",
  windowsHide: true,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
process.stdout.write(`${JSON.stringify({ image, base_image: baseImage })}\n`);
