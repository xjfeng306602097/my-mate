// Final Electron acceptance driver. It is intentionally inert until the
// release owner exposes the final Desktop profile described in the runbook.
// All writes below are CDP interactions with rendered Studio controls. HTTP
// calls are GET-only assertions and evidence collection.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";
import { assertDesktopLaunchRecord } from "./desktop-e2e-endpoints.mjs";

const endpoints = {
  fixture: process.env.MY_MATE_FINAL_DAG_FIXTURE_URL || "",
  // GET assertions use the authenticated Studio/Gateway API surface. The
  // Control Plane listener is intentionally not queried directly by this UI driver.
  studio: process.env.MY_MATE_FINAL_DAG_STUDIO_URL || "http://127.0.0.1:19464",
  studioApi: process.env.MY_MATE_FINAL_DAG_GATEWAY_URL || "http://127.0.0.1:19463",
  cdp: process.env.MY_MATE_FINAL_DAG_CDP_URL || "http://127.0.0.1:19465",
};
const launchRecordPath = process.env.MY_MATE_DESKTOP_LAUNCH_RECORD?.trim();
if (launchRecordPath) {
  let launchRecord;
  try {
    launchRecord = JSON.parse(await readFile(path.resolve(launchRecordPath), "utf8"));
  } catch (error) {
    throw new Error(`Could not read MY_MATE_DESKTOP_LAUNCH_RECORD: ${error instanceof Error ? error.message : String(error)}`);
  }
  assertDesktopLaunchRecord(launchRecord, process.env);
}
function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || "" : "";
}

const existingSessionId = optionValue("--existing-session") || process.env.MY_MATE_FINAL_DAG_EXISTING_SESSION || "";
const existingProposalId = optionValue("--proposal-id") || process.env.MY_MATE_FINAL_DAG_PROPOSAL_ID || "";
const resumeOnly = Boolean(existingSessionId || existingProposalId);
const retryExisting = process.argv.includes("--retry-existing") || process.env.MY_MATE_FINAL_DAG_RETRY_EXISTING === "1";
const resumeExisting = process.argv.includes("--resume-existing") || process.env.MY_MATE_FINAL_DAG_RESUME_EXISTING === "1";
if (resumeOnly && (!existingSessionId || !existingProposalId)) {
  throw new Error("Resume-only acceptance requires both --existing-session and --proposal-id.");
}
if (retryExisting && !resumeOnly) {
  throw new Error("--retry-existing requires an existing session and proposal.");
}
if (resumeExisting && !resumeOnly) {
  throw new Error("--resume-existing requires an existing session and proposal.");
}
if (retryExisting && resumeExisting) {
  throw new Error("Choose either --retry-existing or --resume-existing.");
}
const outputRoot = path.resolve(
  process.env.MY_MATE_FINAL_DAG_OUT || "tmp/desktop-harness-acceptance/final-0917/evidence",
);
const marker = process.env.MY_MATE_FINAL_DAG_MARKER || `ACCEPTANCE_PLAN_${Date.now().toString(36).toUpperCase()}`;
const outputDir = resumeOnly
  ? path.join(outputRoot, marker.toLowerCase(), `resume-${new Date().toISOString().replace(/[:.]/g, "-")}`)
  : path.join(outputRoot, marker.toLowerCase());
const projectName = process.env.MY_MATE_FINAL_DAG_PROJECT_NAME || "project-a";
const fixtureTarget = {
  connectionId: "desktop-acceptance-default-provider",
  connectionName: "Desktop Acceptance deterministic local provider",
  model: "desktop-acceptance-deterministic",
};
const prompt = [
  marker,
  "Research this task with two independent branches, then synthesize both results.",
  "Create a reviewable execution proposal and wait for my confirmation before running it.",
  "The reviewer must reject the first deterministic draft, rework it once, then accept the revised result.",
].join("\n");

const terminalTypes = new Set(["run.completed", "run.failed", "run.cancelled"]);
const selectors = {
  composer: '[aria-label="Task description"]',
  send: '[data-action="orchestrator-send-message"]',
  modelPicker: ".task-chat-model-picker > summary",
  fixtureModel: '[data-action="select-conversation-model"][data-connection-id="desktop-acceptance-default-provider"][data-model="desktop-acceptance-deterministic"]',
  proposalReview: '.task-execution-center-trigger[data-action="review-task-plan"]',
  confirmProposal: '[data-action="confirm-dag-proposal"]',
  taskActivity: '[data-action="open-task-rail-tab"][data-tab="task"]',
  taskActivityRail: 'aside[aria-label="Task activity"]',
  retryExisting: '[data-action="retry-task-agent-dag"]',
  runExisting: '[data-action="run-agent-dag"]',
  agentRunsTab: '[data-action="switch-agent-tab"][data-tab="runs"]',
};

function projectSelectorExpression() {
  return `(() => [...document.querySelectorAll('[data-action="select-sidebar-project"]')].find((button) => {
    const name = button.querySelector('strong')?.textContent?.trim() || button.textContent?.trim() || '';
    const rect = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    return name === ${JSON.stringify(projectName)} && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  })?.dataset.projectId || '')()`;
}

export function onlyEndAdvancedAfterResume({ dagDetail, events, baseline, dagId }) {
  const resumedEvents = (events.items || []).filter((event) => !baseline.event_ids.has(event.event_id));
  const currentAgentRunIds = new Set((dagDetail.agent_runs || []).map((run) => run.agent_run_id));
  return resumedEvents.filter((event) => event.type === "node.completed" && event.node_id === baseline.end_node_id).length === 1 &&
    resumedEvents.every((event) => !event.node_id || event.node_id === baseline.end_node_id || event.node_id === dagId) &&
    (dagDetail.dag.nodes || []).every((node) => definitionId(node) === baseline.end_definition_id
      ? node.status === "completed"
      : node.status === baseline.node_statuses[definitionId(node)] && Number(node.metadata?.execution_generation || 0) === baseline.generation_by_node[definitionId(node)]) &&
    currentAgentRunIds.size === baseline.agent_run_ids.size &&
    [...currentAgentRunIds].every((agentRunId) => baseline.agent_run_ids.has(agentRunId)) &&
    Number(dagDetail.dag?.budget_usage?.agent_runs || 0) === baseline.agent_run_budget;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 1_000)}`);
  }
  return response.json();
}

async function readOptionalJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 1_000)}`);
  return response.json();
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to Desktop CDP.")), 10_000);
    socket.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || "CDP command failed."));
    else entry.resolve(message.result || {});
  });
  socket.on("close", () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Desktop CDP connection closed."));
    }
    pending.clear();
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Renderer evaluation failed.");
  }
  return result.result?.value;
}

async function waitFor(read, label, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function navigate(client, url) {
  const navigationMarker = `acceptance-navigation-${Date.now()}-${Math.random()}`;
  await evaluate(client, `globalThis.__acceptanceNavigationMarker = ${JSON.stringify(navigationMarker)}`);
  await client.send("Page.navigate", { url });
  await waitFor(
    () => evaluate(client, `globalThis.__acceptanceNavigationMarker !== ${JSON.stringify(navigationMarker)} && document.readyState === "complete"`),
    "Studio navigation",
    30_000,
  );
}

async function visiblePoint(client, selector) {
  return evaluate(client, `(() => {
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const style = getComputedStyle(candidate);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    });
    if (!element) return null;
    element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    const insetX = Math.min(10, rect.width / 4);
    const insetY = Math.min(8, rect.height / 4);
    const candidates = [
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + insetX, rect.top + rect.height / 2],
      [rect.right - insetX, rect.top + rect.height / 2],
      [rect.left + rect.width / 2, rect.top + insetY],
      [rect.left + rect.width / 2, rect.bottom - insetY],
    ];
    const point = candidates.find(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return hit && element.contains(hit);
    }) || candidates[0];
    const hit = document.elementFromPoint(point[0], point[1]);
    return {
      x: point[0],
      y: point[1],
      disabled: Boolean(element.disabled),
      hitTarget: Boolean(hit && element.contains(hit)),
      tagName: element.tagName,
      text: element.textContent?.trim().slice(0, 200) || "",
    };
  })()`);
}

async function click(client, selector) {
  await client.send("Page.bringToFront");
  const point = await visiblePoint(client, selector);
  if (!point) throw new Error(`Missing visible selector: ${selector}`);
  if (point.disabled) throw new Error(`Selector is disabled: ${selector}`);
  if (!point.hitTarget) {
    await sleep(350);
    const retry = await visiblePoint(client, selector);
    if (retry?.hitTarget) {
      point.x = retry.x;
      point.y = retry.y;
    } else {
      const focused = await evaluate(client, `(() => {
        const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
          const rect = candidate.getBoundingClientRect();
          const style = getComputedStyle(candidate);
          return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
        });
        if (!element) return false;
        element.focus({ preventScroll: false });
        return document.activeElement === element;
      })()`);
      if (!focused) throw new Error(`Selector is obstructed: ${selector}`);
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter" });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
      await sleep(180);
      return;
    }
  }
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: point.x, y: point.y });
  await sleep(180);
}

async function typeLikeUser(client, selector, value) {
  await waitFor(() => visiblePoint(client, selector), `visible ${selector}`, 30_000);
  const before = await evaluate(client, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    return element ? { tagName: element.tagName, contentEditable: element.isContentEditable, value: element.value || "", text: element.textContent || "" } : null;
  })()`);
  if (!before) throw new Error(`Input element disappeared before typing: ${selector}`);
  await click(client, selector);
  await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
  await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
  await client.send("Input.insertText", { text: value });
  await waitFor(
    () => evaluate(client, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return e?.value === ${JSON.stringify(value)} || (e?.isContentEditable && e.textContent === ${JSON.stringify(value)}); })()`),
    `CDP input in ${selector}`,
    2_000,
  );
  return { method: "cdp-input-insert-text", before };
}

async function screenshot(client, name) {
  await sleep(500);
  const [image, text] = await Promise.all([
    client.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }),
    evaluate(client, "document.body.innerText"),
  ]);
  await Promise.all([
    writeFile(path.join(outputDir, `${name}.png`), Buffer.from(image.data, "base64")),
    writeFile(path.join(outputDir, `${name}.txt`), String(text || ""), "utf8"),
  ]);
}

function proposalContainsMarker(proposal) {
  return JSON.stringify(proposal || {}).includes(marker);
}

function definitionId(node) {
  return node?.metadata?.definition_node_id || node?.node_id || "";
}

function assertCompiledTopology(dag) {
  const nodes = Array.isArray(dag?.nodes) ? dag.nodes : [];
  const byDefinitionId = new Map(nodes.map((node) => [definitionId(node), node]));
  const workerA = byDefinitionId.get("worker_a");
  const workerB = byDefinitionId.get("worker_b");
  const synthesis = byDefinitionId.get("synthesis");
  const reviewer = byDefinitionId.get("reviewer");
  const end = byDefinitionId.get("end");
  if (!workerA || !workerB || !synthesis || !reviewer || !end) {
    throw new Error(`Compiled DAG is missing the acceptance topology: ${JSON.stringify(nodes.map((node) => ({ id: definitionId(node), kind: node.kind, depends_on: node.depends_on || [] })))}`);
  }
  for (const worker of [workerA, workerB]) {
    if (worker.kind !== "agent_task" || (worker.depends_on || []).length !== 0) {
      throw new Error(`Branch ${definitionId(worker)} is not independently executable: ${JSON.stringify(worker)}`);
    }
  }
  const dependencies = (node) => new Set((node.depends_on || []).map((id) => String(id)));
  if (synthesis.kind !== "agent_task" || !dependencies(synthesis).has(workerA.node_id) || !dependencies(synthesis).has(workerB.node_id)) {
    throw new Error(`Synthesis does not depend on both branch runtime nodes: ${JSON.stringify(synthesis.depends_on || [])}`);
  }
  if (!dependencies(reviewer).has(synthesis.node_id) || reviewer.kind !== "reviewer") {
    throw new Error(`Reviewer does not depend on synthesis: ${JSON.stringify(reviewer)}`);
  }
  if (!dependencies(end).has(reviewer.node_id) || end.kind !== "end") {
    throw new Error(`End does not depend on the Reviewer: ${JSON.stringify(end)}`);
  }
}

function completedTopology(dag) {
  const required = new Map([["worker_a", "agent_task"], ["worker_b", "agent_task"], ["synthesis", "agent_task"], ["reviewer", "reviewer"], ["end", "end"]]);
  return [...required].every(([definitionNodeId, kind]) => {
    const node = (dag?.nodes || []).find((candidate) => definitionId(candidate) === definitionNodeId);
    return node?.kind === kind && node.status === "completed";
  });
}

function reviewerReworkEvidence(dagDetail, events) {
  const eventItems = Array.isArray(events?.items) ? events.items : [];
  const reviewerNode = (dagDetail?.dag?.nodes || []).find((node) => definitionId(node) === "reviewer");
  if (!reviewerNode) return { rejected: [], reviewerAttempts: [], reworkAttempts: [] };
  const timestamp = (item) => Date.parse(item?.started_at || item?.created_at || "") || 0;
  const reviewerAttempts = (dagDetail.agent_runs || []).filter((run) => run.node_run_id === reviewerNode.node_id).sort((left, right) => timestamp(left) - timestamp(right));
  const rejected = eventItems.filter((event) =>
    event.node_id === reviewerNode.node_id &&
    event.type === "node.waiting_human" &&
    event.payload?.accepted === false,
  ).sort((left, right) => timestamp(left) - timestamp(right));
  const reworkNodeIds = new Set((dagDetail?.dag?.nodes || []).filter((node) => ["worker_a", "worker_b", "synthesis"].includes(definitionId(node))).map((node) => node.node_id));
  const reworkAttempts = (dagDetail.agent_runs || []).filter((run) =>
    reworkNodeIds.has(run.node_run_id) && run.execution_origin === "revision",
  ).sort((left, right) => timestamp(left) - timestamp(right));
  const rejectedAt = timestamp(rejected[0]);
  const revisedAt = timestamp(reworkAttempts[0]);
  const acceptedReviewAt = timestamp(reviewerAttempts[1]);
  const ordered = rejected.length === 1 && reviewerAttempts.length === 2 && reviewerAttempts[1]?.status === "completed" && revisedAt > rejectedAt && acceptedReviewAt > revisedAt;
  return { rejected, reviewerAttempts, reworkAttempts, ordered };
}

function fixturePlanTelemetry(payload) {
  const plans = Array.isArray(payload?.plans) ? payload.plans : [];
  const matching = plans.filter((plan) => plan?.marker === marker);
  const phases = new Set(matching.map((plan) => plan?.phase));
  return { matching, complete: phases.has("dag_propose") && phases.has("proposal_ready") };
}

async function selectorDiagnostics(client) {
  return evaluate(client, `(() => {
    const selectors = ${JSON.stringify(selectors)};
    return Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
      const nodes = [...document.querySelectorAll(selector)].map((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          visible: rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden",
          disabled: Boolean(node.disabled),
          text: node.textContent?.trim().slice(0, 240) || "",
          action: node.dataset?.action || null,
        };
      });
      return [name, { selector, count: nodes.length, nodes }];
    }));
  })()`);
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const evidence = {
    scenario: resumeExisting ? "resume-existing-terminal-end" : resumeOnly ? "resume-natural-language-parallel-dag" : "final-natural-language-parallel-dag",
    started_at: new Date().toISOString(),
    marker,
    requested_project_name: projectName,
    provider: { kind: "simulated_fixture", endpoint: endpoints.fixture },
    api_assertions: "GET-only",
    ui_mutations_only: true,
    evidence_directory: outputDir,
    screenshots: [],
    steps: [],
  };
  const ids = { sessionId: existingSessionId || null, proposalId: existingProposalId || null, dagId: null };
  let retryBaseline = null;
  let resumeBaseline = null;
  let client = null;
  try {
    if (!endpoints.fixture) {
      throw new Error("MY_MATE_FINAL_DAG_FIXTURE_URL is required for deterministic reviewer-rework acceptance.");
    }
    const fixtureHealth = await readJson(`${endpoints.fixture}/__fixture/health`);
    if (fixtureHealth.fixture !== "desktop-harness-acceptance") {
      throw new Error("The required simulated acceptance fixture is not active.");
    }
    if (resumeOnly && fixtureHealth.mode !== "resume-only") {
      throw new Error("Resume-only acceptance requires the fixture's resume-only mode to preserve Desktop Provider credentials.");
    }
    const targets = await readJson(`${endpoints.cdp}/json/list`);
    const pages = targets.filter((target) =>
      target.type === "page" && target.webSocketDebuggerUrl && target.title === "My Mate Studio",
    );
    if (pages.length !== 1) {
      throw new Error(`Expected exactly one My Mate Studio Desktop page, found ${pages.length}.`);
    }
    client = connect(pages[0].webSocketDebuggerUrl);
    await client.ready;
    await client.send("Page.enable");
    await client.send("Runtime.enable");

    if (resumeOnly) {
      await navigate(client, `${endpoints.studio}/?nav=orchestrator&session=${encodeURIComponent(ids.sessionId)}`);
      const [sessionDetail, proposalDetail] = await Promise.all([
        readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}`),
        readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/dag-proposals/${encodeURIComponent(ids.proposalId)}`),
      ]);
      const proposal = proposalDetail.proposal;
      if (proposal?.proposal_id !== ids.proposalId || proposal.status !== "confirmed") {
        throw new Error(`Resume-only acceptance requires the existing confirmed proposal ${ids.proposalId}, found ${proposal?.status || "missing"}.`);
      }
      if (!proposal?.compiled_agent_dag_id || proposal.compiled_agent_dag_id !== sessionDetail?.agent_dag?.dag_id) {
        throw new Error(`Resume-only acceptance requires proposal ${ids.proposalId} to resolve to the session's compiled DAG.`);
      }
      ids.dagId = proposal.compiled_agent_dag_id;
      await waitFor(() => visiblePoint(client, selectors.taskActivity), "rendered Task activity control", 90_000);
      const taskActivityOpen = await evaluate(client, `document.querySelector(${JSON.stringify(selectors.taskActivity)})?.getAttribute("aria-expanded") === "true"`);
      if (!taskActivityOpen) await click(client, selectors.taskActivity);
      await waitFor(() => visiblePoint(client, selectors.taskActivityRail), "visible Task activity rail", 30_000);
      await screenshot(client, "03-resumed-task-activity");
      evidence.screenshots.push("03-resumed-task-activity.png");
      evidence.steps.push({
        name: "existing_confirmed_proposal_bound_to_compiled_dag_and_task_activity_observed",
        ok: true,
        session_id: ids.sessionId,
        proposal_id: ids.proposalId,
        dag_id: ids.dagId,
        proposal_status: proposal.status,
      });
    } else {
    await navigate(client, `${endpoints.studio}/?nav=orchestrator`);

    const resolvedProjectId = await waitFor(
      () => evaluate(client, projectSelectorExpression()),
      `visible project named ${projectName}`,
      90_000,
    );
    const projectButtonSelector = `[data-action="select-sidebar-project"][data-project-id="${resolvedProjectId}"]`;
    const selectedProject = await evaluate(client, `(() => {
      const project = document.querySelector(${JSON.stringify(projectButtonSelector)});
      return { desktop_project_id: project?.dataset.projectId || "", registered_project_id: project?.dataset.registeredProjectId || "" };
    })()`);
    if (selectedProject.desktop_project_id !== resolvedProjectId) {
      throw new Error(`Rendered project selector did not identify ${projectName}: ${JSON.stringify(selectedProject)}`);
    }
    await click(client, projectButtonSelector);
    const selectedWorkspaceSelector = `[data-action="select-task-workspace"][data-project-id="${resolvedProjectId}"][aria-current="true"]`;
    await waitFor(
      () => evaluate(client, `!!document.querySelector(${JSON.stringify(selectors.composer)}) && !!document.querySelector(${JSON.stringify(selectedWorkspaceSelector)})`),
      `${projectName} selected for the new Task`,
      60_000,
    );
    await waitFor(() => visiblePoint(client, selectors.modelPicker), "visible conversation model picker", 30_000);
    await click(client, selectors.modelPicker);
    await waitFor(() => visiblePoint(client, selectors.fixtureModel), "deterministic fixture model option", 30_000);
    await click(client, selectors.fixtureModel);
    const selectedFixtureTarget = await waitFor(
      () => evaluate(client, `document.querySelector(${JSON.stringify(selectors.modelPicker)})?.getAttribute("aria-label") === ${JSON.stringify(`Conversation model: ${fixtureTarget.connectionName} / ${fixtureTarget.model}`)}`),
      "rendered deterministic fixture model selection",
      30_000,
    );
    if (!selectedFixtureTarget) throw new Error("The deterministic fixture model was not selected through the rendered picker.");
    evidence.steps.push({ name: "fixture_provider_and_model_selected_through_ui", ok: true, connection_id: fixtureTarget.connectionId, model: fixtureTarget.model });
    const inputEvidence = await typeLikeUser(client, selectors.composer, prompt);
    await screenshot(client, "01-project-bound-task-composer");
    evidence.screenshots.push("01-project-bound-task-composer.png");
    evidence.steps.push({ name: "natural_language_prompt_entered", ok: true, input_method: inputEvidence.method, input_tag: inputEvidence.before.tagName, input_contenteditable: inputEvidence.before.contentEditable });

    await click(client, selectors.send);
    ids.sessionId = await waitFor(
      () => evaluate(client, "new URL(location.href).searchParams.get('session') || ''"),
      "a UI-created session URL",
      45_000,
    );
    const sessionDetail = await waitFor(async () => {
      const detail = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}`);
      const expectedProjectId = selectedProject.registered_project_id || resolvedProjectId;
      return detail?.task_workspace?.project?.project_id === expectedProjectId &&
        detail?.session?.metadata?.local_project_id === expectedProjectId &&
        detail?.session?.metadata?.conversation_provider_connection_id === fixtureTarget.connectionId &&
        detail?.session?.metadata?.conversation_model === fixtureTarget.model ? detail : null;
    }, "session DTO workspace binding", 90_000);
    evidence.steps.push({
      name: "ui_created_session_bound_to_project",
      ok: true,
      session_id: ids.sessionId,
      desktop_project_id: selectedProject.desktop_project_id,
      registered_project_id: selectedProject.registered_project_id || resolvedProjectId,
      api_task_workspace_project_id: sessionDetail.task_workspace.project.project_id,
      provider_connection_id: sessionDetail.session.metadata.conversation_provider_connection_id,
      model: sessionDetail.session.metadata.conversation_model,
    });
    await screenshot(client, "02-ui-session-created");
    evidence.screenshots.push("02-ui-session-created.png");

    const proposal = await waitFor(async () => {
      const listed = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/dag-proposals`);
      const summary = (listed.items || []).find(proposalContainsMarker);
      if (!summary?.proposal_id) return null;
      const detail = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/dag-proposals/${encodeURIComponent(summary.proposal_id)}`);
      const resolved = detail.proposal || summary;
      return resolved.status === "review_ready" && proposalContainsMarker(resolved) ? resolved : null;
    }, "marker-bearing durable DAG Proposal", 240_000);
    ids.proposalId = proposal.proposal_id;
    evidence.steps.push({ name: "durable_proposal_created", ok: true, proposal_id: ids.proposalId, status: proposal.status });
    const fixturePlan = await waitFor(async () => {
      const telemetry = fixturePlanTelemetry(await readJson(`${endpoints.fixture}/__fixture/telemetry`));
      return telemetry.complete ? telemetry : null;
    }, "fixture received the selected model's proposal tool exchange", 90_000);
    evidence.steps.push({ name: "fixture_received_marker_bearing_dag_proposal_exchange", ok: true, phases: fixturePlan.matching.map((plan) => plan.phase) });

    await navigate(client, `${endpoints.studio}/?nav=orchestrator&session=${encodeURIComponent(ids.sessionId)}`);
    await waitFor(() => visiblePoint(client, selectors.proposalReview), "Proposal review trigger", 90_000);
    if (!(await visiblePoint(client, selectors.confirmProposal))) {
      await click(client, selectors.proposalReview);
      await waitFor(() => visiblePoint(client, selectors.confirmProposal), "visible Proposal confirmation", 30_000);
    }
    await screenshot(client, "03-proposal-review");
    evidence.screenshots.push("03-proposal-review.png");
    await click(client, selectors.confirmProposal);
    const confirmed = await waitFor(async () => {
      const listed = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/dag-proposals`);
      const selected = (listed.items || []).find((item) => item.proposal_id === ids.proposalId);
      return listed.confirmed_proposal_id === ids.proposalId && selected?.status === "confirmed" ? listed : null;
    }, "UI Proposal confirmation persisted", 90_000);
    evidence.steps.push({ name: "proposal_confirmed_through_ui", ok: true, proposal_id: ids.proposalId, confirmed_proposal_id: confirmed.confirmed_proposal_id });
    }

    if (!ids.dagId) {
      const compiled = await waitFor(async () => {
        const detail = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}`);
        return detail?.agent_dag?.dag_id ? detail : null;
      }, "compiled Agent DAG", 90_000);
      ids.dagId = compiled.agent_dag.dag_id;
    }
    const dagDetail = await readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}`);
    assertCompiledTopology(dagDetail.dag);
    evidence.steps.push({ name: "compiled_dag_has_parallel_branches_synthesis_and_reviewer_dependency", ok: true, dag_id: ids.dagId });
    await screenshot(client, "04-dag-started");
    evidence.screenshots.push("04-dag-started.png");

    if (resumeExisting) {
      const [events, latestCheckpoint] = await Promise.all([
        readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}/events?limit=500`),
        readOptionalJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/checkpoints/latest`),
      ]);
      const endNode = (dagDetail.dag.nodes || []).find((node) => definitionId(node) === "end");
      const nonEndNodes = (dagDetail.dag.nodes || []).filter((node) => definitionId(node) !== "end");
      const review = reviewerReworkEvidence(dagDetail, events);
      if (dagDetail.dag?.status !== "ready" || endNode?.status !== "queued" || !nonEndNodes.every((node) => node.status === "completed") || endNode?.depends_on?.length !== 1 || !review.ordered || review.reworkAttempts.length < 1) {
        throw new Error("--resume-existing requires the recovered ready DAG with only its accepted-review End node queued.");
      }
      if ((dagDetail.gates || []).some((gate) => gate.status === "pending")) {
        throw new Error("--resume-existing refuses a DAG with a pending gate.");
      }
      resumeBaseline = {
        event_ids: new Set((events.items || []).map((event) => event.event_id)),
        node_statuses: Object.fromEntries((dagDetail.dag.nodes || []).map((node) => [definitionId(node), node.status])),
        generation_by_node: Object.fromEntries((dagDetail.dag.nodes || []).map((node) => [definitionId(node), Number(node.metadata?.execution_generation || 0)])),
        end_node_id: endNode.node_id,
        end_definition_id: definitionId(endNode),
        agent_run_ids: new Set((dagDetail.agent_runs || []).map((run) => run.agent_run_id)),
        agent_run_budget: Number(dagDetail.dag?.budget_usage?.agent_runs || 0),
      };
      await writeFile(path.join(outputDir, "05-pre-resume-state.json"), JSON.stringify({
        captured_at: new Date().toISOString(), dag: dagDetail, events, latest_checkpoint: latestCheckpoint,
      }, null, 2), "utf8");
      await navigate(client, `${endpoints.studio}/?nav=agents&session=${encodeURIComponent(ids.sessionId)}`);
      await waitFor(() => visiblePoint(client, selectors.agentRunsTab), "rendered Agents runs tab", 90_000);
      await click(client, selectors.agentRunsTab);
      const existingDagSelector = `[data-action="select-agent-dag"][data-dag-id="${ids.dagId}"]`;
      await waitFor(() => visiblePoint(client, existingDagSelector), "recovered DAG in the rendered Agents view", 90_000);
      await click(client, existingDagSelector);
      const runExistingSelector = `[data-action="run-agent-dag"][data-dag-id="${ids.dagId}"]`;
      await waitFor(() => visiblePoint(client, runExistingSelector), "rendered Run control for the recovered DAG", 30_000);
      await screenshot(client, "05-resume-ready");
      evidence.screenshots.push("05-resume-ready.png");
      await click(client, runExistingSelector);
      evidence.steps.push({
        name: "recovered_ready_dag_resumed_through_rendered_run_control",
        ok: true,
        dag_id: ids.dagId,
        queued_node_id: resumeBaseline.end_node_id,
        pre_resume_evidence: "05-pre-resume-state.json",
      });
    }

    if (retryExisting) {
      const [sessionDetail, proposalDetail, events, latestCheckpoint] = await Promise.all([
        readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}`),
        readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/dag-proposals/${encodeURIComponent(ids.proposalId)}`),
        readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}/events?limit=500`),
        readOptionalJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/checkpoints/latest`),
      ]);
      if (proposalDetail?.proposal?.status !== "confirmed" || proposalDetail.proposal.compiled_agent_dag_id !== ids.dagId || sessionDetail?.agent_dag?.dag_id !== ids.dagId) {
        throw new Error("Existing session and confirmed proposal no longer resolve to the same compiled DAG.");
      }
      const pendingReceiptGates = (dagDetail.gates || []).filter((gate) =>
        gate.status === "pending" && gate.category === "dispatch_receipt",
      );
      if (pendingReceiptGates.length) {
        throw new Error(`Cannot retry while a dispatch receipt gate is pending; complete its explicit abandon decision first: ${pendingReceiptGates.map((gate) => gate.gate_id).join(", ")}`);
      }
      const priorTerminalEvents = (events.items || []).filter((event) => terminalTypes.has(event.type));
      retryBaseline = {
        event_ids: new Set((events.items || []).map((event) => event.event_id)),
        generation_by_node: Object.fromEntries((dagDetail.dag.nodes || []).map((node) => [node.node_id, Number(node.metadata?.execution_generation || 0)])),
      };
      await writeFile(path.join(outputDir, "05-pre-retry-state.json"), JSON.stringify({
        captured_at: new Date().toISOString(), session: sessionDetail, proposal: proposalDetail, dag: dagDetail, events, latest_checkpoint: latestCheckpoint,
      }, null, 2), "utf8");
      const retryPoint = await waitFor(() => visiblePoint(client, selectors.retryExisting), "rendered Revise and retry action", 90_000);
      if (!/^(?:Revise and retry|Retry workflow)$/u.test(retryPoint.text)) {
        throw new Error(`Unexpected existing-DAG recovery action: ${retryPoint.text || "empty"}.`);
      }
      await screenshot(client, "05-retry-ready");
      evidence.screenshots.push("05-retry-ready.png");
      await click(client, selectors.retryExisting);
      evidence.steps.push({
        name: "existing_dag_retried_once_through_rendered_ui",
        ok: true,
        prior_terminal_events: priorTerminalEvents.map((event) => ({ event_id: event.event_id, type: event.type })),
        pre_retry_evidence: "05-pre-retry-state.json",
      });
      await waitFor(async () => {
        const latest = await readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}`);
        return (latest.dag?.nodes || []).some((node) => Number(node.metadata?.execution_generation || 0) > Number(retryBaseline.generation_by_node[node.node_id] || 0)) ? latest : null;
      }, "a single new retry generation", 120_000);
    }

    const rejection = await waitFor(async () => {
      const [latestDag, events] = await Promise.all([
        readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}`),
        readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}/events?limit=500`),
      ]);
      const review = reviewerReworkEvidence(latestDag, events);
      return review.ordered && review.reworkAttempts.length >= 1 ? { latestDag, events, review } : null;
    }, "fixture reviewer rejection followed by rework", 360_000);
    evidence.steps.push({
      name: "reviewer_rejects_once_then_rework_runs",
      ok: true,
      rejected_review_events: rejection.review.rejected.length,
      reviewer_attempts: rejection.review.reviewerAttempts.length,
      rework_attempts: rejection.review.reworkAttempts.length,
    });
    await screenshot(client, "05-reviewer-rework");
    evidence.screenshots.push("05-reviewer-rework.png");

    const terminal = await waitFor(async () => {
      const [latestDag, events] = await Promise.all([
        readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}`),
        readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}/events?limit=500`),
      ]);
      const terminalEvents = (events.items || []).filter((event) => terminalTypes.has(event.type));
      const retryTerminalEvents = retryBaseline
        ? terminalEvents.filter((event) => !retryBaseline.event_ids.has(event.event_id))
        : resumeBaseline
          ? terminalEvents.filter((event) => !resumeBaseline.event_ids.has(event.event_id))
          : terminalEvents;
      const resumeOnlyCompletedEnd = !resumeBaseline || onlyEndAdvancedAfterResume({
        dagDetail: latestDag,
        events,
        baseline: resumeBaseline,
        dagId: ids.dagId,
      });
      return latestDag?.dag?.status === "completed" && completedTopology(latestDag.dag) && resumeOnlyCompletedEnd && retryTerminalEvents.length === 1 && retryTerminalEvents[0].type === "run.completed"
        ? { latestDag, events, terminalEvents: retryTerminalEvents } : null;
    }, "one completed DAG lifecycle event", 480_000);
    const finalReview = reviewerReworkEvidence(terminal.latestDag, terminal.events);
    if (!finalReview.ordered || finalReview.reworkAttempts.length < 1) {
      throw new Error(`Terminal DAG no longer proves the required reviewer lifecycle: ${JSON.stringify(finalReview)}`);
    }
    evidence.steps.push({
      name: "exactly_one_terminal_dag_outcome",
      ok: true,
      dag_id: ids.dagId,
      status: terminal.latestDag.dag.status,
      terminal_event: terminal.terminalEvents[0].type,
      terminal_event_id: terminal.terminalEvents[0].event_id,
      completed_definition_nodes: terminal.latestDag.dag.nodes.filter((node) => node.status === "completed").map(definitionId),
    });
    await screenshot(client, "06-terminal-dag");
    evidence.screenshots.push("06-terminal-dag.png");

    evidence.ok = true;
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "result.json"), JSON.stringify(evidence, null, 2), "utf8");
    console.log(JSON.stringify(evidence, null, 2));
  } catch (error) {
    const failure = {
      ...evidence,
      ok: false,
      error: error instanceof Error ? error.stack || error.message : String(error),
      session_id: ids.sessionId,
      proposal_id: ids.proposalId,
      dag_id: ids.dagId,
      captured_at: new Date().toISOString(),
      session_detail: null,
      proposal_detail: null,
      dag_detail: null,
      dag_events: null,
      selector_diagnostics: null,
      screenshot: null,
    };
    if (client) {
      try {
        await screenshot(client, "99-failure");
        failure.screenshot = "99-failure.png";
      } catch (screenshotError) {
        failure.screenshot_error = String(screenshotError?.message || screenshotError);
      }
      try {
        failure.selector_diagnostics = await selectorDiagnostics(client);
      } catch (diagnosticError) {
        failure.selector_diagnostics_error = String(diagnosticError?.message || diagnosticError);
      }
    }
    if (ids.sessionId) {
      try {
        failure.session_detail = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}`);
      } catch (readError) {
        failure.session_detail_error = String(readError?.message || readError);
      }
    }
    if (ids.sessionId && ids.proposalId) {
      try {
        failure.proposal_detail = await readJson(`${endpoints.studioApi}/api/sessions/${encodeURIComponent(ids.sessionId)}/dag-proposals/${encodeURIComponent(ids.proposalId)}`);
      } catch (readError) {
        failure.proposal_detail_error = String(readError?.message || readError);
      }
    }
    if (ids.dagId) {
      try {
        const [dag, events] = await Promise.all([
          readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}`),
          readJson(`${endpoints.studioApi}/api/agent-dags/${encodeURIComponent(ids.dagId)}/events?limit=500`),
        ]);
        failure.dag_detail = dag;
        failure.dag_events = events;
      } catch (readError) {
        failure.dag_read_error = String(readError?.message || readError);
      }
    }
    await writeFile(path.join(outputDir, "failure.json"), JSON.stringify(failure, null, 2), "utf8");
    throw error;
  } finally {
    client?.close();
  }
}

if (process.env.MY_MATE_FINAL_DAG_DRIVER_TEST !== "1") await main();
