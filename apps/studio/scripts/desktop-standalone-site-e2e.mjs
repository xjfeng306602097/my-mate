import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";

const cdpPort = process.env.MY_MATE_DESKTOP_CDP_PORT || "9223";
const studioBase = process.env.MY_MATE_DESKTOP_URL || "http://127.0.0.1:6374";
// The Desktop runtime signs and forwards Studio requests through its loopback
// API Gateway (6373), which injects the trusted Gateway HMAC identity.  The raw
// control-plane (6372) now requires that signed identity for every /api route,
// so REST polling here must target the Gateway, not the control-plane directly.
const gatewayBase = process.env.MY_MATE_DESKTOP_E2E_GATEWAY_URL || "http://127.0.0.1:6373";
const providerConnectionId = process.env.MY_MATE_DESKTOP_E2E_CONNECTION_ID || "opencode-go-chat";
const providerModel = process.env.MY_MATE_DESKTOP_E2E_MODEL || "deepseek-v4-flash";
const outputDir = path.resolve(
  process.env.MY_MATE_DESKTOP_LUNA_E2E_OUT || "docs/evidence/desktop-standalone-site-e2e-20260813",
);
const taskMarker = `desktop-standalone-site-${Date.now()}`;
const taskPrompt = [
  `Desktop E2E marker: ${taskMarker}.`,
  "Create a durable editable DAG Proposal to develop a small standalone 'link-in-bio' website inside the Task workspace sandbox, then wait for my confirmation before any execution.",
  "This request explicitly requires coordinated dependencies and a real Human Gate. Do not silently reduce it to a single Agent or temporary delegation.",
  "Only reuse a published Workflow if it has exactly the topology and Agent assignments below; otherwise create a dynamic Proposal.",
  "Use exactly seven nodes, with the End node included in that total. Use these compact node declarations (keep the IDs and kind fields exact):",
  "Writing is a first-class execution policy here. Every worker must produce real code, test, or spec files in the Task workspace sandbox using workspace_apply_operations, and may run workspace_run_command to execute tests (network is disabled; prefer Node's built-in node:http and node:test and avoid external dependencies).",
  "A scope or runtime limitation in the available evidence is a successful finding, not a blocked outcome. Each worker must return a completed structured result and cite the file paths it wrote in its evidence. Use blocked only for an actual tool, provider, or runtime failure.",
  "The Reviewer evaluates whether the upstream Agents produced the requested artifacts and satisfied this exercise's contracts. The Reviewer must return verdict=accepted when every exercise contract is satisfied.",
  "1. node_id=design kind=agent_task agent_id=r16-architect-sol; allowed_tools=[workspace_apply_operations,workspace_run_command,workspace_list,workspace_read_text,workspace_search]; objective=write a concise design spec to outputs/r16/DESIGN.md in the sandbox describing the site layout, API endpoints, and file layout; must write at least one file and cite its path; input_contract={}; output_contract={\"expected_artifacts\":[\"outputs/r16/DESIGN.md\"],\"spec_path\":\"string\",\"summary\":\"string\"}.",
  "2. node_id=backend kind=agent_task agent_id=e2e-medium-backend; allowed_tools=[workspace_apply_operations,workspace_run_command,workspace_list,workspace_read_text,workspace_search]; objective=implement a Node.js link-in-bio API in the sandbox using node:http with GET /api/health and GET /api/links plus a small node:test suite; run the tests with workspace_run_command (node --test) and cite the results; input_contract={} plus mapped design spec; output_contract=files, test_results, evidence.",
  "3. node_id=frontend kind=agent_task agent_id=e2e-medium-frontend; allowed_tools=[workspace_apply_operations,workspace_run_command,workspace_list,workspace_read_text,workspace_search]; objective=implement the single-page link-in-bio front-end in the sandbox (index.html, styles.css, app.js) that fetches /api/links and renders the profile links; cite the written paths; input_contract={} plus mapped design spec; output_contract={\"expected_artifacts\":[\"index.html\",\"styles.css\",\"app.js\"],\"files\":\"array\",\"evidence\":\"object\"}.",
  "4. node_id=tester kind=agent_task agent_id=e2e-medium-test; allowed_tools=[workspace_apply_operations,workspace_run_command,workspace_list,workspace_read_text,workspace_search]; objective=verify the combined implementation by running the backend test suite and a front-end smoke check with workspace_run_command, then record pass/fail findings; input_contract={} plus mapped backend and frontend evidence; output_contract=verification, evidence.",
  "5. node_id=approval_gate kind=human_gate; objective=explicit user approval before final review; human_gate gate_type=approval auto_resume=true.",
  "6. node_id=reviewer kind=reviewer agent_id=e2e-medium-reviewer; allowed_tools=[workspace_list,workspace_read_text,workspace_search]; objective=independent review of the written artifacts and test evidence using at least one allowed workspace tool and cited path; output_contract=outcome, rationale, evidence_consistent, with outcome values success or blocked.",
  "7. node_id=final_end kind=end; objective=record the final review outcome.",
  "The explicit edges are exactly these lines:",
  "design -> backend",
  "design -> frontend",
  "backend -> tester",
  "frontend -> tester",
  "tester -> approval_gate",
  "approval_gate -> reviewer",
  "reviewer -> final_end",
  "The tester node must use join_policy=all for backend and frontend. Every Agent must have a distinct objective and structured output contract. Every worker output_contract must include an expected_artifacts array naming the deliverable files in its objective (design declares outputs/r16/DESIGN.md; frontend declares index.html, styles.css, app.js). Do not merge nodes, invent role_* nodes, or count the End node as an Agent.",
  "Do not apply the workspace change set, publish anything, call external side-effect tools, or claim execution has started before I approve the Proposal.",
].join("\n");

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 800)}`);
  return response.json();
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out connecting to Desktop CDP.")), 10_000);
    socket.once("open", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || "CDP command failed"));
    else entry.resolve(message.result || {});
  });
  socket.on("close", () => {
    for (const entry of pending.values()) entry.reject(new Error("Desktop CDP connection closed."));
    pending.clear();
  });
  return {
    ready,
    close: () => socket.close(),
    send(method, params = {}, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: requestId, method, params }));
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
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Renderer evaluation failed");
  }
  return result.result?.value;
}

async function waitFor(client, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(client, expression)) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${expression}${lastError ? `: ${lastError.message}` : ""}`);
}

async function waitForValue(read, accept, timeoutMs, label, reject = null) {
  const deadline = Date.now() + timeoutMs;
  let value = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      value = await read();
      const rejection = reject?.(value);
      if (rejection) {
        throw Object.assign(new Error(String(rejection)), { waitForValueTerminal: true });
      }
      if (accept(value)) return value;
    } catch (error) {
      if (error?.waitForValueTerminal) throw error;
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

let navigationSequence = 0;
async function navigate(client, url) {
  const marker = `luna-e2e-${Date.now()}-${++navigationSequence}`;
  await evaluate(client, `globalThis.__lunaE2EMarker = ${JSON.stringify(marker)}`);
  await client.send("Page.navigate", { url });
  await waitFor(client, `globalThis.__lunaE2EMarker !== ${JSON.stringify(marker)}`, 30_000);
  await waitFor(client, "document.readyState === 'complete'", 30_000);
}

async function reload(client) {
  const marker = `luna-e2e-reload-${Date.now()}-${++navigationSequence}`;
  await evaluate(client, `globalThis.__lunaE2EMarker = ${JSON.stringify(marker)}`);
  await client.send("Page.reload", { ignoreCache: false });
  await waitFor(client, `globalThis.__lunaE2EMarker !== ${JSON.stringify(marker)}`, 30_000);
  await waitFor(client, "document.readyState === 'complete'", 30_000);
}

async function visiblePoint(client, selector) {
  return evaluate(client, `(() => {
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const style = getComputedStyle(candidate);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    });
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = element.getBoundingClientRect();
    const insetX = Math.min(10, rect.width / 4);
    const insetY = Math.min(8, rect.height / 4);
    const points = [
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + insetX, rect.top + rect.height / 2],
      [rect.right - insetX, rect.top + rect.height / 2],
      [rect.left + rect.width / 2, rect.top + insetY],
      [rect.left + rect.width / 2, rect.bottom - insetY],
    ];
    const hitPoint = points.find(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit && element.contains(hit);
    });
    const [x, y] = hitPoint || points[0];
    const hit = document.elementFromPoint(x, y);
    return { x, y, disabled: !!element.disabled, hitTarget: !!hit && element.contains(hit) };
  })()`);
}

async function click(client, selector) {
  await client.send("Page.bringToFront");
  let point = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    point = await visiblePoint(client, selector);
    if (point?.disabled) throw new Error(`Selector is disabled: ${selector}`);
    if (point?.hitTarget) break;
    // Runtime updates can briefly move the activity section over the workflow
    // map while the task rail is reflowing. Wait for a physically clickable
    // hit target instead of treating that transient layout as a product error.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!point) throw new Error(`Missing visible selector: ${selector}`);
  if (!point.hitTarget) {
    // A workflow card can remain visible while an Electron repaint layer wins
    // every mouse hit-test. Use the same visible control through keyboard
    // focus, which preserves the renderer's normal delegated event path.
    const focused = await evaluate(client, `(() => {
      const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        const style = getComputedStyle(candidate);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      });
      if (!element) return false;
      element.focus({ preventScroll: false });
      return document.activeElement === element;
    })()`);
    if (!focused) throw new Error(`Selector is obstructed: ${selector}`);
    await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter" });
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 180));
    return;
  }
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: point.x, y: point.y });
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: point.x, y: point.y });
  await new Promise((resolve) => setTimeout(resolve, 180));
}

async function clickAndWait(client, selector, expression, timeoutMs = 60_000) {
  await click(client, selector);
  await waitFor(client, expression, timeoutMs);
}

async function ensureDetailsOpen(client, selector, detailsSelector) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await evaluate(client, `document.querySelector(${JSON.stringify(detailsSelector)})?.open === true`)) return;
    await click(client, selector);
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (await evaluate(client, `document.querySelector(${JSON.stringify(detailsSelector)})?.open === true`)) return;
  }
  throw new Error(`Could not open ${detailsSelector} through the visible UI.`);
}

async function openDetailsLikeUser(client, selector, expression) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await evaluate(client, expression)) return;
    try {
      await waitFor(client, `!!document.querySelector(${JSON.stringify(selector)})`, 15_000);
      await click(client, selector);
      await waitFor(client, expression, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (await evaluate(client, expression)) return;
    } catch (error) {
      lastError = error;
    }
    const focused = await evaluate(client, `(() => {
      const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        const style = getComputedStyle(candidate);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      });
      if (!element) return false;
      element.focus({ preventScroll: false });
      return document.activeElement === element;
    })()`);
    if (focused) {
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space" });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space" });
      try {
        await waitFor(client, expression, 5_000);
        return;
      } catch (error) {
        lastError = error;
      }
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter" });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
      try {
        await waitFor(client, expression, 5_000);
        return;
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw lastError || new Error(`Could not keep ${selector} open after Studio redraws.`);
}

async function typeLikeUser(client, selector, value) {
  await waitFor(client, `!!document.querySelector(${JSON.stringify(selector)})`, 15_000);
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // Set the value through the native setter and dispatch input/change so the
      // framework commits it. Input.insertText is unreliable here: a mouse click
      // does not reliably focus the composer, so the synthetic key/insert path
      // can silently leave the textarea empty.
      await evaluate(client, `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.focus();
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.value.length;
      })()`);
      await waitFor(client, `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`, 5_000);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(`Could not enter text into ${selector}.`);
}

async function screenshot(client, name) {
  await new Promise((resolve) => setTimeout(resolve, 600));
  await writeFile(path.join(outputDir, `${name}.txt`), String(await evaluate(client, "document.body.innerText")), "utf8");
  let result;
  try {
    result = await client.send(
      "Page.captureScreenshot",
      { format: "png", fromSurface: true, captureBeyondViewport: false },
      30_000,
    );
  } catch {
    // Rendering the DAG editor can wedge the renderer compositor so
    // Page.captureScreenshot hangs even though Runtime.evaluate stays live.
    // A reload recovers the compositor; wait for Studio to rehydrate, then retry.
    await reload(client);
    await new Promise((resolve) => setTimeout(resolve, 9000));
    result = await client.send(
      "Page.captureScreenshot",
      { format: "png", fromSurface: true, captureBeyondViewport: false },
      30_000,
    );
  }
  await writeFile(path.join(outputDir, `${name}.png`), Buffer.from(result.data, "base64"));
}

function proposalProjection(proposal) {
  if (!proposal) return null;
  const assignments = new Map((proposal.assignments || []).map((assignment) => [assignment.node_id, assignment]));
  return {
    proposal_id: proposal.proposal_id,
    session_id: proposal.session_id,
    status: proposal.status,
    title: proposal.title,
    capability_plan_status: proposal.capability_plan?.status || null,
    intent_conformance: proposal.metadata?.intent_conformance || null,
    nodes: (proposal.dag_definition?.nodes || []).map((node) => ({
      node_id: node.node_id,
      name: node.name,
      kind: node.kind,
      agent_id: node.agent_id || node.agent_selector?.agent_id || assignments.get(node.node_id)?.agent_id || null,
      depends_on: node.depends_on || [],
      join_policy: node.join_policy || null,
      requires_upstream_evidence: node.requires_upstream_evidence === true,
      human_gate: node.human_gate || null,
      outcome_path: node.outcome_path || null,
      output_contract: node.output_contract || null,
    })),
    edges: (proposal.dag_definition?.edges || []).map((edge) => ({
      edge_id: edge.edge_id,
      from: edge.from,
      to: edge.to,
      from_port: edge.from_port || null,
      to_port: edge.to_port || null,
      condition: edge.condition || null,
    })),
  };
}

function sessionProjection(detail) {
  const messages = Array.isArray(detail?.messages) ? detail.messages : [];
  const providerMessages = messages.filter((message) =>
    ["assistant", "orchestrator"].includes(message.role) && message.content?.response_source === "provider"
  );
  const persistedRuntimeFacts = [...messages].reverse().find((message) =>
    message?.content?.orchestration_summary === true &&
    message.content?.runtime_facts && typeof message.content.runtime_facts === "object"
  )?.content?.runtime_facts || null;
  const dagNodes = Array.isArray(detail?.agent_dag?.nodes) ? detail.agent_dag.nodes : [];
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const delegationByNode = new Map(delegations.map((item) => [item.node_id, item]));
  const rawRuntimeNodes = detail?.runtime_facts?.nodes || detail?.runtime_projection?.nodes || persistedRuntimeFacts?.nodes || [];
  const projectedRuntimeNodes = rawRuntimeNodes.length
    ? rawRuntimeNodes
    : dagNodes.map((node) => {
        const delegation = delegationByNode.get(node.node_id) || null;
        return {
          node_id: node.metadata?.definition_node_id || node.node_id,
          runtime_node_id: node.node_id,
          kind: node.kind,
          status: node.status,
          model: delegation?.model || node.binding_snapshot?.model || null,
          provider_connection_id: delegation?.provider_connection_id || node.binding_snapshot?.provider_connection_id || null,
          error_code: delegation?.error_code || null,
          error_message: delegation?.error_message || node.blocked_reason || null,
        };
      });
  return {
    session: detail?.session ? {
      session_id: detail.session.session_id,
      status: detail.session.status,
      title: detail.session.title,
      created_at: detail.session.created_at,
      updated_at: detail.session.updated_at,
      execution_route: detail.session.metadata?.execution_route || null,
      conversation_provider_connection_id: detail.session.metadata?.conversation_provider_connection_id || null,
      conversation_model: detail.session.metadata?.conversation_model || null,
    } : null,
    main_agent_provider_messages: providerMessages.map((message) => ({
      message_id: message.message_id,
      provider_connection_id: message.content?.provider_connection_id || null,
      model: message.content?.model || null,
      action_ids: message.content?.action_ids || [],
      created_at: message.created_at,
    })),
    agent_dag: detail?.agent_dag ? {
      dag_id: detail.agent_dag.dag_id,
      status: detail.agent_dag.status,
      created_at: detail.agent_dag.created_at,
      updated_at: detail.agent_dag.updated_at,
      nodes: (detail.agent_dag.nodes || []).map((node) => ({
        node_id: node.node_id,
        definition_node_id: node.metadata?.definition_node_id || null,
        name: node.name,
        kind: node.kind,
        status: node.status,
        depends_on: node.depends_on || [],
        blocked_reason: node.blocked_reason || null,
        agent_id: node.binding_snapshot?.agent_id || null,
        agent_name: node.binding_snapshot?.agent_name || null,
        agent_version: node.binding_snapshot?.agent_version || null,
      })),
    } : null,
    gates: (detail?.agent_dag_gates || []).map((gate) => ({
      gate_id: gate.gate_id,
      node_id: gate.node_id,
      gate_type: gate.gate_type,
      status: gate.status,
      created_at: gate.created_at,
      resolved_at: gate.resolved_at || null,
    })),
    runtime_facts: {
      status: detail?.runtime_facts?.status || detail?.runtime_projection?.status || persistedRuntimeFacts?.dag?.status || detail?.agent_dag?.status || null,
      budget_usage: detail?.agent_dag?.budget_usage || persistedRuntimeFacts?.dag?.budget_usage || null,
      nodes: projectedRuntimeNodes.map((node) => ({
        node_id: node.node_id,
        runtime_node_id: node.runtime_node_id || null,
        kind: node.kind,
        status: node.status,
        model: node.model || null,
        provider_connection_id: node.provider_connection_id || null,
        input_tokens: node.input_tokens ?? null,
        output_tokens: node.output_tokens ?? null,
        total_tokens: node.total_tokens ?? null,
        error_code: node.error_code || null,
        error_message: node.error_message || null,
      })),
    },
    delegations: delegations.map((item) => ({
      node_id: item.node_id,
      node_name: item.node_name,
      agent_id: item.agent_id,
      agent_name: item.agent_name,
      model: item.model || null,
      provider_connection_id: item.provider_connection_id || null,
      status: item.status,
      child_session_id: item.child_session_id || null,
      message_count: Array.isArray(item.messages) ? item.messages.length : 0,
      action_count: Array.isArray(item.actions) ? item.actions.length : 0,
      artifact_count: Array.isArray(item.artifacts) ? item.artifacts.length : 0,
      latest_summary: item.latest_summary || null,
      error_code: item.error_code || null,
      error_message: item.error_message || null,
    })),
    change_set: detail?.workspace_change_set ? {
      change_set_id: detail.workspace_change_set.change_set_id,
      status: detail.workspace_change_set.status,
      validation_status: detail.workspace_change_set.validation_status || null,
    } : null,
    workspace_change_sets: (detail?.workspace_change_sets || []).map((changeSet) => ({
      change_set_id: changeSet.change_set_id,
      status: changeSet.status,
      origin: changeSet.origin || null,
      change_count: Array.isArray(changeSet.changes) ? changeSet.changes.length : 0,
      paths: Array.isArray(changeSet.changes) ? changeSet.changes.map((change) => change.relative_path) : [],
    })),
    workspace_files: (detail?.workspace_files || []).map((file) => ({
      relative_path: file.relative_path,
      kind: file.kind,
      status: file.status,
      origin: file.origin || null,
      change_set_id: file.change_set_id || null,
      after_size_bytes: file.after_size_bytes ?? null,
    })),
    next_action: detail?.task_workspace?.next_action || detail?.workspace_state?.next_action || null,
  };
}

function assertProposal(proposal) {
  const nodes = proposal?.dag_definition?.nodes || [];
  const byId = new Map(nodes.map((node) => [node.node_id, node]));
  const assignments = new Map((proposal?.assignments || []).map((assignment) => [assignment.node_id, assignment]));
  const expected = ["design", "backend", "frontend", "tester", "approval_gate", "reviewer", "final_end"];
  if (proposal?.status !== "review_ready") throw new Error(`Proposal is not review_ready: ${proposal?.status || "missing"}`);
  if (nodes.length !== expected.length || expected.some((id) => !byId.has(id))) {
    throw new Error(`Proposal topology mismatch: ${JSON.stringify(nodes.map((node) => node.node_id))}`);
  }
  const expectedAgents = {
    design: "r16-architect-sol",
    backend: "e2e-medium-backend",
    frontend: "e2e-medium-frontend",
    tester: "e2e-medium-test",
    reviewer: "e2e-medium-reviewer",
  };
  for (const [nodeId, agentId] of Object.entries(expectedAgents)) {
    const actualAgentId = byId.get(nodeId)?.agent_id || byId.get(nodeId)?.agent_selector?.agent_id || assignments.get(nodeId)?.agent_id || null;
    if (actualAgentId !== agentId) {
      throw new Error(`Proposal node ${nodeId} expected ${agentId}, received ${actualAgentId || "none"}`);
    }
  }
  const dependencies = {
    design: [],
    backend: ["design"],
    frontend: ["design"],
    tester: ["backend", "frontend"],
    approval_gate: ["tester"],
    reviewer: ["approval_gate"],
    final_end: ["reviewer"],
  };
  for (const [nodeId, expectedDependencies] of Object.entries(dependencies)) {
    const actual = [...(byId.get(nodeId)?.depends_on || [])].sort();
    if (JSON.stringify(actual) !== JSON.stringify([...expectedDependencies].sort())) {
      throw new Error(`Proposal node ${nodeId} dependencies mismatch: ${JSON.stringify(actual)}`);
    }
  }
  if (byId.get("approval_gate")?.kind !== "human_gate") throw new Error("Proposal is missing the required Human Gate.");
  if (byId.get("final_end")?.kind !== "end") throw new Error("Proposal is missing the explicit End node.");
  const conformance = proposal.metadata?.intent_conformance;
  if (conformance?.status === "failed") throw new Error(`Proposal intent conformance failed: ${JSON.stringify(conformance)}`);
  if (proposal.capability_plan?.status && proposal.capability_plan.status !== "resolved") {
    throw new Error(`Proposal capability plan is unresolved: ${proposal.capability_plan.status}`);
  }
}

async function createManifest() {
  const files = await readdir(outputDir);
  const entries = [];
  for (const name of files.sort()) {
    if (name === "manifest.json") continue;
    const filePath = path.join(outputDir, name);
    const metadata = await stat(filePath);
    if (!metadata.isFile()) continue;
    const bytes = await readFile(filePath);
    entries.push({ name, size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  await writeFile(path.join(outputDir, "manifest.json"), JSON.stringify({ files: entries }, null, 2), "utf8");
  return entries;
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const evidence = {
    scenario: "desktop-standalone-site-auto-dag-human-gate",
    started_at: new Date().toISOString(),
    task_marker: taskMarker,
    provider_connection_id: providerConnectionId,
    model: providerModel,
    ui_mutations_only: true,
    steps: [],
    screenshots: [],
  };
  const targets = await json(`http://127.0.0.1:${cdpPort}/json/list`);
  const pages = targets.filter((item) => item.type === "page" && item.webSocketDebuggerUrl && item.title === "My Mate Studio");
  if (pages.length !== 1) throw new Error(`Expected exactly one My Mate Studio Desktop page, found ${pages.length}.`);
  const client = connect(pages[0].webSocketDebuggerUrl);
  await client.ready;
  try {
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");
    await client.send("Network.setCacheDisabled", { cacheDisabled: true });
    await client.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
    await navigate(client, `${studioBase}/?nav=orchestrator`);
    await waitFor(client, `!!document.querySelector('[aria-label="Task description"]')`, 45_000);
    // The first paint is intentionally usable before the registry aggregate
    // finishes. Wait for verified model options before attempting the human
    // model selection; otherwise this test would measure a repaint race.
    await waitFor(
      client,
      `document.querySelectorAll('[data-action="select-conversation-model"]').length > 0`,
      90_000,
    );

    // The registry aggregate can repaint the model picker and task composer a
    // beat after the model options first render. Give it a moment to settle so
    // the subsequent model selection and task-prompt entry do not race a
    // re-render (which silently resets the textarea value).
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    // The provider-binding repair can repoint the default conversation model
    // (e.g. quya-deepseek -> opencode-go-chat). If the desired model is already
    // the selected default, skip the picker-open/repaint race entirely.
    const alreadySelected = await evaluate(
      client,
      `[...document.querySelectorAll('.task-chat-model-picker > summary strong')].some((label) => label.textContent?.trim() === ${JSON.stringify(providerModel)})`,
    );
    if (!alreadySelected) {
      await openDetailsLikeUser(
        client,
        ".task-chat-model-picker > summary",
        `[...document.querySelectorAll('.task-chat-model-picker')].some((picker) => picker.open && picker.getBoundingClientRect().width > 0)`,
      );
      const modelSelector = `[data-action="select-conversation-model"][data-connection-id="${providerConnectionId}"][data-model="${providerModel}"]`;
      await clickAndWait(
        client,
        modelSelector,
        `[...document.querySelectorAll('.task-chat-model-picker > summary strong')].some((label) => label.textContent?.trim() === ${JSON.stringify(providerModel)} && label.getBoundingClientRect().width > 0)`,
      );
    }
    const routeLabel = await evaluate(client, "[...document.querySelectorAll('.task-execution-options > summary strong')].find((label) => label.getBoundingClientRect().width > 0)?.textContent?.trim() || ''");
    if (!/^(auto|automatic)$/i.test(routeLabel)) throw new Error(`Expected automatic execution mode, received ${routeLabel}`);
    await typeLikeUser(client, '[aria-label="Task description"]', taskPrompt);
    await screenshot(client, "01-new-task-luna-auto");
    evidence.screenshots.push("01-new-task-luna-auto.png");
    evidence.steps.push({ name: "select_luna_and_enter_task", ok: true, route: routeLabel });

    await evaluate(client, `(() => {
      globalThis.__waterfallEvidence = { seen: false, maxSteps: 0, titles: [], mergedSeen: false };
      globalThis.__waterfallObserver?.disconnect?.();
      const capture = () => {
        const timelines = [...document.querySelectorAll('.orchestrator-chat-feed .conversation-turn-timeline')];
        if (!timelines.length) return;
        for (const timeline of timelines) {
          const steps = [...timeline.querySelectorAll('.conversation-turn-step')];
          globalThis.__waterfallEvidence.seen = true;
          globalThis.__waterfallEvidence.maxSteps = Math.max(globalThis.__waterfallEvidence.maxSteps, steps.length);
          globalThis.__waterfallEvidence.titles = steps.map((step) => step.querySelector('strong')?.textContent?.trim() || '').filter(Boolean);
          globalThis.__waterfallEvidence.mergedSeen ||= !!timeline.querySelector('.conversation-turn-step.merged');
        }
      };
      globalThis.__waterfallObserver = new MutationObserver(capture);
      globalThis.__waterfallObserver.observe(document.body, { childList: true, subtree: true });
      capture();
    })()`);
    await click(client, '[data-action="orchestrator-send-message"]');
    await waitFor(client, "new URL(location.href).searchParams.get('session')", 45_000);
    const sessionId = await evaluate(client, "new URL(location.href).searchParams.get('session')");
    if (!sessionId) throw new Error("Desktop did not navigate to a newly created Session.");
    evidence.session_id = sessionId;
    await screenshot(client, "02-task-created-planning");
    evidence.screenshots.push("02-task-created-planning.png");
    evidence.steps.push({ name: "create_session_from_desktop", ok: true, session_id: sessionId });

    const proposalResponse = await waitForValue(
      async () => {
        const [proposals, detail] = await Promise.all([
          json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`),
          json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
        ]);
        return { ...proposals, task_checkpoint: detail.task_checkpoint || null };
      },
      (value) => (value.items || []).some((proposal) => ["review_ready", "draft", "rejected", "superseded"].includes(proposal.status)),
      1_200_000,
      "a durable DAG Proposal",
      (value) => value.task_checkpoint?.status === "failed"
        ? `Task failed before creating a DAG Proposal: ${value.task_checkpoint.last_error_message || value.task_checkpoint.reason || "unknown error"}`
        : null,
    );
    const proposalSummary = (proposalResponse.items || [])[0] || null;
    const proposalDetailResponse = proposalSummary?.proposal_id
      ? await json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals/${encodeURIComponent(proposalSummary.proposal_id)}`)
      : { proposal: null };
    const proposal = proposalDetailResponse.proposal || proposalSummary;
    const waterfallEvidence = await evaluate(client, `(() => {
      const evidence = globalThis.__waterfallEvidence || { seen: false, maxSteps: 0, titles: [], mergedSeen: false };
      for (const timeline of document.querySelectorAll('.orchestrator-chat-feed .conversation-turn-timeline')) {
        const steps = [...timeline.querySelectorAll('.conversation-turn-step')];
        evidence.seen = true;
        evidence.maxSteps = Math.max(evidence.maxSteps, steps.length);
        evidence.titles = steps.map((step) => step.querySelector('strong')?.textContent?.trim() || '').filter(Boolean);
        evidence.mergedSeen ||= !!timeline.querySelector('.conversation-turn-step.merged');
      }
      return evidence;
    })()`);
    if (!waterfallEvidence?.seen || waterfallEvidence.maxSteps < 1 || waterfallEvidence.mergedSeen) {
      throw new Error(`Main Agent command waterfall was not observed correctly: ${JSON.stringify(waterfallEvidence)}`);
    }
    evidence.steps.push({
      name: "main_agent_commands_render_as_waterfall",
      ok: true,
      max_visible_steps: waterfallEvidence.maxSteps,
      merged_steps_seen: waterfallEvidence.mergedSeen,
      titles: waterfallEvidence.titles,
    });
    await writeFile(path.join(outputDir, "proposal.json"), JSON.stringify(proposalProjection(proposal), null, 2), "utf8");
    assertProposal(proposal);
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    // The Review plan affordance is now emitted from several controls (the
    // execution-center trigger, the decision band, and the checkpoint notice).
    // All of them open the same Proposal approval surface via
    // openTaskPlanRail(). Target the execution-center trigger, which renders as
    // soon as the Proposal is review_ready and does not additionally depend on
    // checkpoint.status === "waiting_human" like the checkpoint card does.
    const proposalReviewSelector = '.task-execution-center-trigger[data-action="review-task-plan"]';
    await waitFor(
      client,
      `!!document.querySelector(${JSON.stringify(proposalReviewSelector)}) && [...document.querySelectorAll(${JSON.stringify(proposalReviewSelector)})].some((button) => button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0)`,
      90_000,
    );
    const confirmProposalVisible = `[...document.querySelectorAll('[data-action="confirm-dag-proposal"]')].some((button) => button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0)`;
    if (!(await evaluate(client, confirmProposalVisible))) {
      // The proposal approval rail can be slow to render on a cold Studio launch
      // (large session history + DAG editor compile), and a single click can be
      // swallowed by a renderer redraw. Retry the trigger click with a generous
      // per-attempt wait instead of a single 30s shot.
      const orchestratorUrl = `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`;
      let confirmError = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          if (attempt > 0) {
            // The orchestrator view can leave the renderer main thread wedged
            // (Page.captureScreenshot times out, the confirm button never measures),
            // so a plain re-click retries against a frozen page. Reload and
            // re-navigate to get a fresh renderer before retrying.
            await reload(client);
            await navigate(client, orchestratorUrl);
          }
          // A fresh reload re-hydrates the orchestrator and re-fetches the
          // durable proposal asynchronously (list + detail, then the DAG editor
          // compiles). On a software-rendered/software-recovered renderer that
          // can exceed the 15s a warm in-app re-render needs, so allow a full
          // re-hydration budget before deciding the trigger is absent.
          await waitFor(client, `!!document.querySelector(${JSON.stringify(proposalReviewSelector)})`, 60_000);
          await click(client, proposalReviewSelector);
          await waitFor(client, confirmProposalVisible, 90_000);
          confirmError = null;
          break;
        } catch (error) {
          confirmError = error;
        }
      }
      if (confirmError) throw confirmError;
    }
    await screenshot(client, "03-proposal-review-ready");
    evidence.screenshots.push("03-proposal-review-ready.png");
    evidence.steps.push({ name: "proposal_preserves_explicit_topology", ok: true, proposal_id: proposal.proposal_id, node_count: proposal.dag_definition.nodes.length });

    // A screenshot recovery reload can re-collapse the proposal rail; re-open it
    // so the confirm button is clickable regardless of renderer state. Give the
    // post-reload re-hydration the same budget as the retry loop above.
    await waitFor(client, `!!document.querySelector(${JSON.stringify(proposalReviewSelector)})`, 60_000);
    await click(client, proposalReviewSelector);
    await waitFor(client, confirmProposalVisible, 90_000);
    const confirmProposalSelector = '[data-action="confirm-dag-proposal"]';
    const proposalIsConfirmed = (value) => value.confirmed_proposal_id === proposal.proposal_id ||
      (value.items || []).some((item) => item.proposal_id === proposal.proposal_id && item.status === "confirmed");
    // A single confirm click can be swallowed by a renderer redraw, leaving the
    // proposal in review_ready. Retry the click (re-opening the proposal rail on
    // a freshly re-rendered surface) until the confirmation actually persists.
    let confirmedProposalResponse = null;
    let confirmError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await click(client, confirmProposalSelector);
        confirmedProposalResponse = await waitForValue(
          () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`),
          proposalIsConfirmed,
          30_000,
          "the Proposal confirmation",
        );
        confirmError = null;
        break;
      } catch (error) {
        confirmError = error;
        if (attempt < 3) {
          try {
            await waitFor(client, `!!document.querySelector(${JSON.stringify(proposalReviewSelector)})`, 60_000);
            await click(client, proposalReviewSelector);
            await waitFor(client, confirmProposalVisible, 90_000);
          } catch {
            // Re-open errors surface on the next confirm attempt.
          }
        }
      }
    }
    if (confirmError) throw confirmError;
    if (!proposalIsConfirmed(confirmedProposalResponse)) {
      throw new Error(`Proposal confirmation did not persist: ${JSON.stringify(confirmedProposalResponse)}`);
    }
    const runningDetail = await waitForValue(
      () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
      (value) => !!value.agent_dag?.dag_id,
      90_000,
      "a compiled Agent DAG",
    );
    evidence.dag_id = runningDetail.agent_dag.dag_id;
    await screenshot(client, "04-dag-started");
    evidence.screenshots.push("04-dag-started.png");
    evidence.steps.push({ name: "approve_proposal_starts_dag", ok: true, dag_id: evidence.dag_id });

    const delegatedDetail = await waitForValue(
      () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
      (value) => (value.agent_delegations || []).some((item) =>
        Array.isArray(item.messages) && item.messages.length > 0
        && Array.isArray(item.actions) && item.actions.length > 0),
      1_200_000,
      "a Sub Agent conversation with command/tool activity",
      (value) => ["completed", "failed", "cancelled"].includes(value.agent_dag?.status)
        ? `Agent DAG reached terminal state ${value.agent_dag.status} before any Sub Agent exposed command/tool activity.`
        : null,
    );
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    const postNavigationDetail = await json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`);
    if (["completed", "failed", "cancelled"].includes(postNavigationDetail.agent_dag?.status)) {
      throw new Error(
        `Agent DAG reached terminal state ${postNavigationDetail.agent_dag.status} before the Human Gate: ${JSON.stringify(sessionProjection(postNavigationDetail).runtime_facts)}`,
      );
    }
    const embeddedRunbookCount = await evaluate(client, "document.querySelectorAll('.orchestrator-chat-feed .task-progress-disclosure').length");
    if (embeddedRunbookCount !== 0) {
      throw new Error(`Main Conversation still embeds ${embeddedRunbookCount} expandable run book(s).`);
    }
    const openTaskActivitySelector = '.task-activity-header-entry[data-action="open-task-rail-tab"][data-tab="task"]';
    const taskRailSelector = '.desktop-rail.task-workspace-rail';
    if (!(await evaluate(client, `!!document.querySelector(${JSON.stringify(taskRailSelector)})`))) {
      await waitFor(
        client,
        `!!document.querySelector(${JSON.stringify(openTaskActivitySelector)})`,
        45_000,
      );
      let railError = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          if (attempt > 0) {
            // The orchestrator surface can leave the renderer main thread wedged
            // (the task rail never re-renders after a click), so a plain re-click
            // retries against a frozen page. Reload and re-navigate to get a fresh
            // renderer before retrying, mirroring the proposal-confirm retry.
            await reload(client);
            await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
            await waitFor(client, `!!document.querySelector(${JSON.stringify(openTaskActivitySelector)})`, 60_000);
          }
          await clickAndWait(
            client,
            openTaskActivitySelector,
            `!!document.querySelector(${JSON.stringify(taskRailSelector)})`,
            45_000,
          );
          railError = null;
          break;
        } catch (error) {
          railError = error;
        }
      }
      if (railError) throw railError;
    }
    const taskGuideTabSelector = '.desktop-rail [data-action="select-task-rail-tab"][data-tab="task"]';
    if (await evaluate(client, `!!document.querySelector(${JSON.stringify(taskGuideTabSelector)})`)) {
      const guideSelected = await evaluate(client, `document.querySelector(${JSON.stringify(taskGuideTabSelector)})?.getAttribute('aria-selected') === 'true'`);
      if (!guideSelected) {
        await clickAndWait(
          client,
          taskGuideTabSelector,
          `document.querySelector(${JSON.stringify(taskGuideTabSelector)})?.getAttribute('aria-selected') === 'true'`,
          15_000,
        );
      }
    }
    const workflowDetailsSummary = '.task-workflow-rail .task-workflow-details > summary';
    await waitFor(client, `!!document.querySelector(${JSON.stringify(workflowDetailsSummary)})`, 15_000);
    await ensureDetailsOpen(
      client,
      workflowDetailsSummary,
      '.task-workflow-rail .task-workflow-details',
    );
    await waitFor(client, `!!document.querySelector('.task-guide-rail .task-workflow-map')`, 180_000);
    const workflowProjection = await evaluate(client, `(() => ({
      nodes: document.querySelectorAll('.task-workflow-map .task-workflow-node').length,
      inspectableAgents: document.querySelectorAll('.task-workflow-map .task-workflow-node[data-action="open-agent-delegation-conversation"]:not([disabled])').length,
      parallelLevels: document.querySelectorAll('.task-workflow-map .task-workflow-level.is-parallel').length,
    }))()`);
    if (workflowProjection.nodes !== 7 || workflowProjection.inspectableAgents !== 5 || workflowProjection.parallelLevels < 1) {
      throw new Error(`Workflow graph projection is incomplete: ${JSON.stringify(workflowProjection)}`);
    }
    const inspectableDelegationIds = new Set((delegatedDetail.agent_delegations || [])
      .filter((item) => Array.isArray(item.messages) && item.messages.length > 0 && Array.isArray(item.actions) && item.actions.length > 0)
      .map((item) => item.node_id));
    if (!inspectableDelegationIds.size) throw new Error("No Agent produced both a real Conversation and tool action.");
    const visibleInspectableNodeId = await evaluate(client, `(() => {
      const candidates = [...document.querySelectorAll('.task-workflow-map [data-action="open-agent-delegation-conversation"][data-node-id]:not([disabled])')];
      return candidates.map((item) => item.dataset.nodeId).find(Boolean) || '';
    })()`);
    if (!visibleInspectableNodeId) throw new Error("The current Workflow has no visible inspectable Agent card.");
    const subAgentConversationSelector = `.task-workflow-map [data-action="open-agent-delegation-conversation"][data-node-id="${visibleInspectableNodeId}"]`;
    await clickAndWait(
      client,
      subAgentConversationSelector,
      `!!document.querySelector('[data-agent-delegation-drawer]')`,
    );
    await clickAndWait(
      client,
      '[data-action="select-agent-delegation-tab"][data-tab="conversation"]',
      `document.querySelector('[data-action="select-agent-delegation-tab"][data-tab="conversation"]')?.getAttribute('aria-selected') === 'true'`,
    );
    const drawerText = await evaluate(client, "document.querySelector('[data-agent-delegation-drawer]')?.innerText || ''");
    if (!drawerText.trim() || /preparing conversation/i.test(drawerText) && !/assistant|tool|result|output/i.test(drawerText)) {
      throw new Error("Sub Agent drawer did not expose a real conversation or execution result.");
    }
    const agentConversationProjection = await evaluate(client, `(() => ({
      processVisible: !!document.querySelector('[data-agent-delegation-drawer] .agent-conversation-process'),
      processEvents: document.querySelectorAll('[data-agent-delegation-drawer] .agent-activity-event').length,
      commandTurns: document.querySelectorAll('[data-agent-delegation-drawer] .conversation-turn-timeline').length,
      commandSteps: document.querySelectorAll('[data-agent-delegation-drawer] .conversation-turn-step').length,
      selectedTab: document.querySelector('[data-action="select-agent-delegation-tab"][aria-selected="true"]')?.dataset.tab || '',
    }))()`);
    if (!agentConversationProjection.processVisible || agentConversationProjection.processEvents < 1 || agentConversationProjection.commandSteps < 1 || agentConversationProjection.selectedTab !== "conversation") {
      throw new Error(`Agent Conversation did not expose Process and command/tool activity: ${JSON.stringify(agentConversationProjection)}`);
    }
    await screenshot(client, "05-sub-agent-conversation");
    evidence.screenshots.push("05-sub-agent-conversation.png");
    evidence.steps.push({
      name: "sub_agent_conversation_is_observable",
      ok: true,
      delegation_count: delegatedDetail.agent_delegations.length,
      executable_agent_count: 5,
      workflow_projection: workflowProjection,
      conversation_projection: agentConversationProjection,
    });
    await clickAndWait(
      client,
      '[data-action="close-agent-delegation-conversation"]',
      `!document.querySelector('[data-agent-delegation-drawer]')`,
    );

    const gateDetail = await waitForValue(
      () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
      (value) => (value.agent_dag_gates || []).some((gate) => gate.status === "pending"),
      5_400_000,
      "the Human Gate",
      (value) => ["failed", "cancelled"].includes(value.agent_dag?.status)
        ? `Agent DAG reached terminal state ${value.agent_dag.status} before the Human Gate: ${JSON.stringify(sessionProjection(value).runtime_facts)}`
        : null,
    );
    const pendingGate = gateDetail.agent_dag_gates.find((gate) => gate.status === "pending");
    const gateNode = gateDetail.agent_dag.nodes.find((node) => node.node_id === pendingGate.node_id);
    const postGateNodes = gateDetail.agent_dag.nodes.filter((node) =>
      ["reviewer", "final_end"].includes(node.metadata?.definition_node_id || node.node_id)
    );
    if (postGateNodes.length !== 2) {
      throw new Error(`Post-Gate runtime nodes could not be mapped to the Proposal: ${JSON.stringify(gateDetail.agent_dag.nodes.map((node) => ({ id: node.node_id, definition: node.metadata?.definition_node_id || null })))}`);
    }
    if (!(["waiting_human", "blocked"].includes(gateNode?.status))) {
      throw new Error(`Gate node is not waiting_human/blocked: ${gateNode?.status}`);
    }
    if (postGateNodes.some((node) => node.status !== "queued")) {
      throw new Error(`Post-Gate nodes advanced before approval: ${JSON.stringify(postGateNodes.map((node) => ({ id: node.node_id, status: node.status })))}`);
    }
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    const guideTabSelector = '.desktop-rail [data-action="select-task-rail-tab"][data-tab="task"]';
    if (await evaluate(client, `!!document.querySelector(${JSON.stringify(guideTabSelector)})`)) {
      await clickAndWait(client, guideTabSelector, `document.querySelector(${JSON.stringify(guideTabSelector)})?.getAttribute('aria-selected') === 'true'`, 15_000);
    }
    const gateApproveSelector = '.task-guide-gate-actions [data-action="resolve-task-agent-dag-gate"][data-decision="continue"]';
    await waitFor(client, `!!document.querySelector(${JSON.stringify(gateApproveSelector)})`, 45_000);
    await screenshot(client, "06-human-gate-waiting");
    evidence.screenshots.push("06-human-gate-waiting.png");
    evidence.steps.push({ name: "human_gate_blocks_successors", ok: true, gate_id: pendingGate.gate_id });

    // A single approve click can be swallowed by a renderer redraw, leaving the
    // gate pending. Re-click until the gate actually resolves.
    let approveError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await click(client, gateApproveSelector);
        await waitForValue(
          () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
          (value) => !(value.agent_dag_gates || []).some((gate) => gate.status === "pending"),
          30_000,
          "the Human Gate resolution",
        );
        approveError = null;
        break;
      } catch (error) {
        approveError = error;
        if (attempt < 3) {
          try {
            await waitFor(client, `!!document.querySelector(${JSON.stringify(gateApproveSelector)})`, 45_000);
          } catch {
            // Surface on the next approve attempt.
          }
        }
      }
    }
    if (approveError) throw approveError;
    let terminalDetail = await waitForValue(
      () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
      (value) => ["completed", "failed", "cancelled"].includes(value.agent_dag?.status),
      1_800_000,
      "the terminal Agent DAG state",
    );
    const terminalDagDetail = await waitForValue(
      () => json(`${gatewayBase}/api/agent-dags/${encodeURIComponent(evidence.dag_id)}`),
      (value) => value.dag?.status !== "completed" || value.aggregation?.status === "completed",
      900_000,
      "the terminal Main Agent aggregation",
      (value) => value.dag?.status === "completed" && value.aggregation?.status === "failed"
        ? `Main Agent aggregation failed: ${value.aggregation?.error_message || value.aggregation?.error_code || "unknown error"}`
        : null,
    );
    if (terminalDagDetail.dag?.status !== "completed") {
      throw new Error(`Agent DAG ended in ${terminalDagDetail.dag?.status || "unknown"} before final aggregation.`);
    }
    terminalDetail = await waitForValue(
      () => json(`${gatewayBase}/api/sessions/${encodeURIComponent(sessionId)}`),
      (value) => (value.messages || []).some((message) =>
        message.content?.orchestration_summary === true &&
        message.content?.agent_dag_id === evidence.dag_id &&
        message.content?.completion_contract?.status === "satisfied" &&
        message.content?.runtime_facts?.dag?.status === "completed"
      ),
      900_000,
      "the completed Main Agent summary",
    );
    await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
    const terminalTaskActivitySelector = '.task-activity-header-entry[data-action="open-task-rail-tab"][data-tab="task"]';
    if (!(await evaluate(client, `!!document.querySelector(${JSON.stringify(taskRailSelector)})`))) {
      await waitFor(client, `!!document.querySelector(${JSON.stringify(terminalTaskActivitySelector)})`, 45_000);
      let terminalRailError = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          if (attempt > 0) {
            // Same obstruction flake as the mid-run rail open: a redraw or
            // overlay can leave the header entry covered, and a plain re-click
            // retries against the stale page. Reload + re-navigate for a fresh
            // renderer before retrying.
            await reload(client);
            await navigate(client, `${studioBase}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}`);
            await waitFor(client, `!!document.querySelector(${JSON.stringify(terminalTaskActivitySelector)})`, 60_000);
          }
          await clickAndWait(
            client,
            terminalTaskActivitySelector,
            `!!document.querySelector(${JSON.stringify(taskRailSelector)})`,
            30_000,
          );
          terminalRailError = null;
          break;
        } catch (error) {
          terminalRailError = error;
        }
      }
      if (terminalRailError) throw terminalRailError;
    }
    if (await evaluate(client, `!!document.querySelector(${JSON.stringify(taskGuideTabSelector)})`)) {
      const workflowSelected = await evaluate(
        client,
        `document.querySelector(${JSON.stringify(taskGuideTabSelector)})?.getAttribute('aria-selected') === 'true'`,
      );
      if (!workflowSelected) {
        await clickAndWait(
          client,
          taskGuideTabSelector,
          `document.querySelector(${JSON.stringify(taskGuideTabSelector)})?.getAttribute('aria-selected') === 'true'`,
          15_000,
        );
      }
    }
    await waitFor(client, `(() => {
      const badges = [...document.querySelectorAll('.task-workflow-node .badge')].map((item) => item.textContent.trim());
      return document.querySelector('.task-execution-center-trigger')?.textContent.includes('Succeeded') &&
        document.querySelector('.task-workflow-rail header small')?.textContent.includes('7 of 7 succeeded') &&
        badges.length === 7 && badges.every((label) => label === 'Completed');
    })()`, 60_000);
    const terminalUi = await evaluate(client, `(() => ({
      streamingReplies: document.querySelectorAll('.orchestrator-message.streaming, .conversation-stream-caret').length,
      assistantReplies: document.querySelectorAll('.orchestrator-message.orchestrator:not(.streaming)').length,
      embeddedRunbooks: document.querySelectorAll('.orchestrator-chat-feed .task-progress-disclosure').length,
      taskActivityEntries: document.querySelectorAll('.task-activity-header-entry').length,
      resultStatus: document.querySelector('.task-execution-center-trigger')?.textContent.trim() || '',
      workflowSummary: document.querySelector('.task-workflow-rail header small')?.textContent.trim() || '',
      workflowNodeStatuses: [...document.querySelectorAll('.task-workflow-node .badge')].map((item) => item.textContent.trim()),
      revisionActions: document.querySelectorAll('[data-action="retry-task-agent-dag"]').length,
    }))()`);
    if (
      terminalUi.streamingReplies !== 0 ||
      terminalUi.assistantReplies < 2 ||
      terminalUi.embeddedRunbooks !== 0 ||
      terminalUi.taskActivityEntries !== 1 ||
      !terminalUi.resultStatus.includes("Succeeded") ||
      !terminalUi.workflowSummary.includes("7 of 7 succeeded") ||
      terminalUi.workflowNodeStatuses.length !== 7 ||
      terminalUi.workflowNodeStatuses.some((status) => status !== "Completed") ||
      terminalUi.revisionActions !== 0
    ) {
      throw new Error(`Terminal Conversation did not settle cleanly: ${JSON.stringify(terminalUi)}`);
    }
    await screenshot(client, "07-terminal-task-state");
    evidence.screenshots.push("07-terminal-task-state.png");
    if (terminalDetail.agent_dag.status !== "completed") {
      throw new Error(`Agent DAG ended in ${terminalDetail.agent_dag.status}: ${JSON.stringify(sessionProjection(terminalDetail).runtime_facts)}`);
    }
    const endNode = terminalDetail.agent_dag.nodes.find((node) =>
      (node.metadata?.definition_node_id || node.node_id) === "final_end" || node.kind === "end"
    );
    if (endNode?.status !== "completed") throw new Error(`End node did not complete: ${endNode?.status || "missing"}`);
    const mainAgentMessages = (terminalDetail.messages || []).filter(
      (message) => ["assistant", "orchestrator"].includes(message.role) && message.content?.response_source === "provider",
    );
    if (!mainAgentMessages.some((message) =>
      message.content?.provider_connection_id === providerConnectionId && message.content?.model === providerModel)) {
      throw new Error(`Main Agent evidence does not identify ${providerModel}.`);
    }
    const dagNodesByDefinitionId = new Map(terminalDetail.agent_dag.nodes.map((node) => [node.metadata?.definition_node_id || node.node_id, node]));
    const delegationsByDefinitionId = new Map((terminalDetail.agent_delegations || []).map((item) => {
      const node = terminalDetail.agent_dag.nodes.find((candidate) => candidate.node_id === item.node_id);
      return [node?.metadata?.definition_node_id || item.node_id, item];
    }));
    const designRuntime = delegationsByDefinitionId.get("design");
    const backendRuntime = delegationsByDefinitionId.get("backend");
    if (!designRuntime?.model) {
      throw new Error("Design Agent model provenance is missing.");
    }
    if (!backendRuntime?.model) {
      throw new Error("Pinned backend Agent model provenance is missing.");
    }
    if (dagNodesByDefinitionId.get("backend")?.binding_snapshot?.model !== backendRuntime.model) {
      throw new Error(`Pinned backend Agent model changed between binding and execution: ${dagNodesByDefinitionId.get("backend")?.binding_snapshot?.model || "unknown"} -> ${backendRuntime.model}`);
    }
    const dagTokenUsage = Number(terminalDetail.agent_dag?.budget_usage?.tokens || 0);
    if (!(dagTokenUsage > 0)) throw new Error("Completed Luna DAG did not expose non-zero token usage.");
    const nodeUsageCount = (terminalDetail.agent_delegations || []).filter((item) => Number(item.usage?.total_tokens || 0) > 0).length;
    if (nodeUsageCount < 1) throw new Error("Completed Luna DAG did not expose per-Agent token usage.");
    const writtenFiles = (terminalDetail.workspace_files || []).filter((file) => file.status !== "deleted");
    const changeSets = terminalDetail.workspace_change_sets || [];
    const producedChangeSet = changeSets.find((changeSet) => Array.isArray(changeSet.changes) && changeSet.changes.length > 0) || null;
    if (writtenFiles.length === 0 && !producedChangeSet) {
      throw new Error("Write E2E produced no workspace artifacts: neither written files nor a staged Change Set.");
    }
    await writeFile(path.join(outputDir, "session-final.json"), JSON.stringify(sessionProjection(terminalDetail), null, 2), "utf8");
    evidence.steps.push({
      name: "dag_completes_with_truthful_model_provenance",
      ok: true,
      status: terminalDetail.agent_dag.status,
      main_agent_model: providerModel,
      design_agent_model: designRuntime.model,
      pinned_agent_model: backendRuntime.model,
      dag_total_tokens: dagTokenUsage,
      per_agent_usage_nodes: nodeUsageCount,
      end_nodes_counted_as_agents: false,
      terminal_ui: terminalUi,
    });
    evidence.steps.push({
      name: "dag_produces_real_workspace_artifacts",
      ok: true,
      written_file_count: writtenFiles.length,
      written_files: writtenFiles.map((file) => file.relative_path),
      change_set_count: changeSets.length,
      change_set_status: producedChangeSet?.status || null,
      change_set_origin: producedChangeSet?.origin || null,
      change_set_file_count: producedChangeSet?.changes?.length || 0,
      change_set_paths: producedChangeSet?.changes?.map((change) => change.relative_path) || [],
    });

    const failedNodes = terminalDetail.agent_dag.nodes.filter((node) => node.status === "failed");
    if (failedNodes.length) throw new Error(`Completed DAG contains failed runtime nodes: ${JSON.stringify(failedNodes)}`);
    evidence.ok = true;
    evidence.completed_at = new Date().toISOString();
    await writeFile(path.join(outputDir, "evidence.json"), JSON.stringify(evidence, null, 2), "utf8");
  } catch (error) {
    evidence.ok = false;
    evidence.error = error instanceof Error ? error.stack || error.message : String(error);
    evidence.completed_at = new Date().toISOString();
    try {
      await screenshot(client, "99-failure-state");
      evidence.screenshots.push("99-failure-state.png");
    } catch (screenshotError) {
      evidence.screenshot_error = String(screenshotError?.message || screenshotError);
    }
    if (evidence.session_id) {
      try {
        const detail = await json(`${gatewayBase}/api/sessions/${encodeURIComponent(evidence.session_id)}`);
        await writeFile(path.join(outputDir, "session-failure.json"), JSON.stringify(sessionProjection(detail), null, 2), "utf8");
      } catch (detailError) {
        evidence.detail_error = String(detailError?.message || detailError);
      }
    }
    await writeFile(path.join(outputDir, "evidence.json"), JSON.stringify(evidence, null, 2), "utf8");
    throw error;
  } finally {
    client.close();
    await createManifest();
  }
  console.log(JSON.stringify(evidence, null, 2));
}

await main();
