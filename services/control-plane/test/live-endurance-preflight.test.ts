import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLiveEndurancePreflight } from "../src/live-endurance-preflight.js";

function validInput() {
  return {
    synthetic: false,
    dockerDaemon: { available: true, detail: "Docker 28.0" },
    runtimeWorkerImage: { available: true, image: "my-mate-runtime-worker:test", detail: "Image present." },
    connection: { exists: true, active: true, verificationStatus: "verified", verificationModel: "gpt-5.6-luna" },
    requestedModel: "gpt-5.6-luna",
    declaredModels: ["gpt-5.6-luna"],
    modelSelectionError: null,
  };
}

test("live Provider requests require Docker, image, Connection, declaration, and matching model health", () => {
  const passed = evaluateLiveEndurancePreflight(validInput());
  assert.equal(passed.status, "passed");
  assert.equal(passed.provider_request_allowed, true);
  assert.match(passed.checks.find((check) => check.name === "requested_model_declaration")?.detail || "", /is declared/u);

  const noImage = evaluateLiveEndurancePreflight({ ...validInput(), runtimeWorkerImage: { available: false, image: "missing", detail: "not found" } });
  assert.equal(noImage.provider_request_allowed, false);
  assert.equal(noImage.checks.find((check) => check.name === "runtime_worker_image")?.status, "failed");

  const noDocker = evaluateLiveEndurancePreflight({ ...validInput(), dockerDaemon: { available: false, detail: "daemon unavailable" } });
  assert.equal(noDocker.provider_request_allowed, false);
  assert.equal(noDocker.checks.find((check) => check.name === "docker_daemon")?.status, "failed");

  const inactiveConnection = evaluateLiveEndurancePreflight({
    ...validInput(),
    connection: { exists: true, active: false, verificationStatus: "verified", verificationModel: "gpt-5.6-luna" },
  });
  assert.equal(inactiveConnection.provider_request_allowed, false);
  assert.equal(inactiveConnection.checks.find((check) => check.name === "provider_connection")?.status, "failed");

  const undeclared = evaluateLiveEndurancePreflight({ ...validInput(), declaredModels: ["gpt-5.6-sol"] });
  assert.equal(undeclared.provider_request_allowed, false);
  assert.equal(undeclared.checks.find((check) => check.name === "requested_model_declaration")?.status, "failed");

  const wrongModelVerification = evaluateLiveEndurancePreflight({
    ...validInput(),
    connection: { exists: true, active: true, verificationStatus: "verified", verificationModel: "gpt-5.6-sol" },
  });
  assert.equal(wrongModelVerification.provider_request_allowed, false);
  assert.equal(wrongModelVerification.checks.find((check) => check.name === "requested_model_health")?.status, "failed");
});

test("synthetic endurance deliberately skips external preflight rather than claiming live readiness", () => {
  const result = evaluateLiveEndurancePreflight({
    ...validInput(),
    synthetic: true,
    dockerDaemon: { available: false, detail: "not installed" },
  });
  assert.equal(result.status, "skipped");
  assert.equal(result.provider_request_allowed, true);
  assert.equal(result.checks.every((check) => check.status === "skipped"), true);
});
