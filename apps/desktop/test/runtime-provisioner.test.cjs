const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const test = require("node:test");
const { RuntimeProvisioner } = require("../src/runtime-provisioner.cjs");

test("runtime provisioner reports Docker daemon failures without claiming image readiness", async () => {
  const provisioner = new RuntimeProvisioner({
    runtimeRoot: path.join(__dirname, ".."),
    execFileImpl: async () => { throw new Error("daemon unavailable"); },
  });
  const status = await provisioner.inspect();
  assert.equal(status.docker.status, "unavailable");
  assert.equal(status.images.every((image) => image.status === "unknown"), true);
});

test("runtime provisioner verifies both pinned images", async () => {
  const calls = [];
  const provisioner = new RuntimeProvisioner({
    runtimeRoot: path.join(__dirname, ".."),
    execFileImpl: async (_command, args) => {
      calls.push(args);
      if (args[0] === "version") return { stdout: "28.0.1\n", stderr: "" };
      return { stdout: `sha256:${args[2]}\n`, stderr: "" };
    },
  });
  const status = await provisioner.inspect();
  assert.equal(status.docker.status, "ready");
  assert.deepEqual(status.images.map((image) => image.status), ["ready", "ready"]);
  assert.equal(calls.filter((args) => args[0] === "image").length, 2);
});

test("runtime provisioner builds the Artifact Worker version required by the control plane", async () => {
  const calls = [];
  let built = false;
  const provisioner = new RuntimeProvisioner({
    runtimeRoot: path.resolve(__dirname, "../../.."),
    execFileImpl: async (_command, args) => {
      calls.push(args);
      if (args[0] === "version") return { stdout: "28.0.1\n", stderr: "" };
      if (args[0] === "build") built = true;
      if (args[0] === "image" && args[2].includes("artifact-worker") && !built) {
        throw new Error("No such image");
      }
      return { stdout: "sha256:ready\n", stderr: "" };
    },
  });
  const status = await provisioner.provision();
  const build = calls.find((args) => args[0] === "build");
  assert.ok(build);
  const config = fs.readFileSync(path.resolve(__dirname, "../../../services/control-plane/src/config.ts"), "utf8");
  const requiredVersion = config.match(/MY_MATE_ARTIFACT_WORKER_RELEASE_VERSION \|\| "([^"]+)"/)?.[1];
  assert.ok(requiredVersion);
  assert.equal(build[build.indexOf("--tag") + 1], `my-mate-artifact-worker:${requiredVersion}`);
  assert.ok(build.includes(`MY_MATE_ARTIFACT_WORKER_VERSION=${requiredVersion}`));
  assert.equal(status.images.find((image) => image.id === "artifact-worker").status, "ready");
});
