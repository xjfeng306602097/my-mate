import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(serviceRoot, "..", "..");
const fixtureRoot = path.join(repoRoot, "tmp", "desktop-harness-acceptance");
const resilienceRoot = path.join(repoRoot, "tmp");
const dataDir = path.resolve(process.env.MY_MATE_DESKTOP_ACCEPTANCE_DATA_DIR || path.join(fixtureRoot, "default"));
const port = Number(process.env.MY_MATE_DESKTOP_ACCEPTANCE_PROVIDER_PORT || 4741);
const model = "desktop-acceptance-deterministic";
const resumeOnly = process.env.MY_MATE_DESKTOP_ACCEPTANCE_RESUME_ONLY === "1";
function isWithin(candidate, parent) {
    const relative = path.relative(parent, candidate);
    return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}
function isIsolatedDesktopRuntime(candidate) {
    const relative = path.relative(resilienceRoot, candidate);
    const segments = relative.split(path.sep);
    return !relative.startsWith("..") && !path.isAbsolute(relative) &&
        segments.length === 3 && /^desktop-resilience-\d{8}$/.test(segments[0]) &&
        /^profile-[a-z0-9-]+$/i.test(segments[1]) && segments[2] === "runtime";
}
if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("MY_MATE_DESKTOP_ACCEPTANCE_PROVIDER_PORT must be an unprivileged TCP port.");
if (!isWithin(dataDir, fixtureRoot) && !isIsolatedDesktopRuntime(dataDir))
    throw new Error(`Refusing non-isolated acceptance data directory: ${dataDir}`);
if (!fs.existsSync(path.join(serviceRoot, "dist", "src", "config.js"))) {
    throw new Error("Compiled Control Plane modules are required. Run npm --prefix services/control-plane run build first.");
}
fs.mkdirSync(dataDir, { recursive: true });
process.env.MY_MATE_DATA_DIR = dataDir;
process.env.MY_MATE_SQLITE_PATH = path.join(dataDir, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
// A resumed Desktop owns this value through Electron safeStorage. Supplying a
// fixture key here would make its managed Provider credential unreadable.
if (!resumeOnly)
    process.env.MY_MATE_PROVIDER_SECRET_KEY ||= "desktop-acceptance-fixture-secret-key-at-least-32";
const [config, storage, workspaces, requestSecurity, providers, agents, proposals, protocol, sessions,] = await Promise.all([
    import("../dist/src/config.js"),
    import("../dist/src/storage-backend.js"),
    import("../dist/src/workspace-store.js"),
    import("../dist/src/request-security.js"),
    import("../dist/src/provider-connection-store.js"),
    import("../dist/src/agent-runtime-store.js"),
    import("../dist/src/dag-proposal-store.js"),
    import("../dist/src/orchestration-protocol.js"),
    import("../dist/src/session-store.js"),
]);
config.overrideDataDir(dataDir);
storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
const seeded = new Map();
function seedWorkspace(workspaceId, name, agentIds) {
    return requestSecurity.runWithSystemWorkspaceContext(workspaceId, () => {
        workspaces.ensureWorkspace({ workspaceId, name, createdBy: "desktop-acceptance-fixture" });
        const connection = providers.upsertProviderConnection({
            connection_id: `desktop-acceptance-${workspaceId}-provider`,
            name: `${name} deterministic local provider`,
            agent_runtime: "glm",
            provider: "fixture",
            protocol: "openai-compatible",
            base_url: `http://127.0.0.1:${port}/v1`,
            models: [model],
            default_model: model,
            credential_source: "managed",
            credential_env: "GLM_API_KEY",
            api_key: "fixture-only-not-a-user-secret",
            status: "active",
            metadata: { acceptance_fixture: true, network_scope: "loopback" },
        });
        providers.recordProviderConnectionVerification(connection.connection_id, {
            status: "verified",
            tested_at: new Date().toISOString(),
            detail: "Loopback deterministic acceptance fixture.",
            duration_ms: 1,
            model,
        });
        for (const [agentId, role] of Object.entries({ [agentIds.main]: "orchestrator", [agentIds.worker]: "worker", [agentIds.reviewer]: "reviewer" })) {
            agents.upsertAgentDefinition({
                workspaceId,
                agentId,
                name: `${name} ${role}`,
                createdBy: "desktop-acceptance-fixture",
                version: {
                    role,
                    model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model, allow_runtime_override: false },
                    capability_policy: { capability_tags: role === "reviewer" ? ["review"] : [], allow_delegation: role === "orchestrator", input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
                    tool_policy: { allowed_tools: role === "orchestrator" ? ["dag_propose"] : [], denied_tools: [], max_tool_rounds: 2 },
                    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
                },
            });
            agents.createAgentBindingSnapshot({ workspaceId, agentId });
        }
        return { workspace_id: workspaceId, provider_connection_id: connection.connection_id, agents: agentIds };
    });
}
function seedPrerequisites() {
    const entries = [
        seedWorkspace("default", "Desktop Acceptance", { main: "default-agent", worker: "desktop-acceptance-worker", reviewer: "desktop-acceptance-reviewer" }),
        seedWorkspace("acceptance-lab", "Acceptance Lab", { main: "acceptance-lab-main", worker: "acceptance-lab-worker", reviewer: "acceptance-lab-reviewer" }),
    ];
    for (const entry of entries)
        seeded.set(entry.workspace_id, entry);
    return entries;
}
function resumePrerequisites() {
    const entries = [
        { workspace_id: "default", provider_connection_id: "desktop-acceptance-default-provider", agents: { main: "default-agent", worker: "desktop-acceptance-worker", reviewer: "desktop-acceptance-reviewer" } },
    ];
    for (const entry of entries) {
        requestSecurity.runWithSystemWorkspaceContext(entry.workspace_id, () => {
            const connection = providers.getProviderConnection(entry.provider_connection_id);
            if (!connection)
                throw new Error(`Resume-only acceptance fixture requires Provider Connection ${entry.provider_connection_id}.`);
            const missingAgents = Object.values(entry.agents).filter((agentId) => !agents.getPublishedAgentVersion(agentId, entry.workspace_id));
            if (missingAgents.length)
                throw new Error(`Resume-only acceptance fixture requires published Agent versions: ${missingAgents.join(", ")}.`);
        });
        seeded.set(entry.workspace_id, entry);
    }
    return entries;
}
const seededWorkspaces = resumeOnly ? resumePrerequisites() : seedPrerequisites();
const relationalAcceptance = !resumeOnly && process.env.MY_MATE_DESKTOP_ACCEPTANCE_RELATIONAL_PRIMARY === "1"
    ? await (async () => {
        const [{ runRelationalCutover }, { getDefaultRelationalRuntimeCapabilities }] = await Promise.all([
            import("../dist/src/relational-cutover.js"),
            import("../dist/src/relational-runtime-capabilities.js"),
        ]);
        const result = runRelationalCutover({
            databasePath: process.env.MY_MATE_SQLITE_PATH,
            dataDir,
            targetPhase: "relational_primary",
            updatedBy: "desktop-acceptance-fixture",
            runtimeCapabilities: getDefaultRelationalRuntimeCapabilities(),
        });
        if (result.domains.some((domain) => domain.phase !== "relational_primary" || !domain.parity.ok || domain.parity.quarantined !== 0)) {
            throw new Error("Acceptance fixture could not establish relational-primary storage for all domains.");
        }
        return result.domains.map(({ domain, phase }) => ({ domain, phase }));
    })()
    : null;
function readJson(request) {
    return new Promise((resolve, reject) => {
        let raw = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => { raw += chunk; });
        request.on("end", () => {
            try {
                resolve(raw ? JSON.parse(raw) : {});
            }
            catch {
                reject(new Error("Request body must be JSON."));
            }
        });
        request.on("error", reject);
    });
}
function sendJson(response, status, body) {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
}
const reviewAttempts = new Map();
function persistedReviewerRejections(marker) {
    if (!resumeOnly)
        return 0;
    const planMarker = `ACCEPTANCE_PLAN_${marker.toUpperCase()}`;
    try {
        const database = new DatabaseSync(process.env.MY_MATE_SQLITE_PATH, { readOnly: true });
        try {
            const proposals = database.prepare("SELECT compiled_agent_dag_id FROM relational_dag_proposals WHERE record_json LIKE ?")
                .all(`%${planMarker}%`);
            return proposals.reduce((total, proposal) => total + (proposal.compiled_agent_dag_id
                ? Number(database.prepare("SELECT count(*) AS count FROM relational_agent_dag_events WHERE dag_id = ? AND type = ? AND payload_json LIKE ?")
                    .get(proposal.compiled_agent_dag_id, "node.waiting_human", '%"accepted":false%')?.count || 0)
                : 0), 0);
        }
        finally {
            database.close();
        }
    }
    catch (error) {
        throw new Error(`Resume-only acceptance fixture could not read persisted Reviewer rejection evidence: ${error instanceof Error ? error.message : String(error)}`);
    }
}
const planTelemetry = [];
function messageText(value) {
    if (typeof value === "string")
        return value;
    if (!Array.isArray(value))
        return "";
    return value.map((part) => part && typeof part === "object" && typeof part.text === "string"
        ? String(part.text)
        : "").join("\n");
}
function requestMessages(request) {
    const messages = Array.isArray(request.messages) ? request.messages : Array.isArray(request.input) ? request.input : [];
    return messages.filter((message) => Boolean(message) && typeof message === "object" && !Array.isArray(message));
}
function latestUserText(request) {
    const latestUser = [...requestMessages(request)].reverse().find((message) => message.role === "user");
    return latestUser ? messageText(latestUser.content) : "";
}
function advertisedToolNames(request) {
    const tools = Array.isArray(request.tools) ? request.tools : [];
    return tools.map((tool) => {
        const record = tool && typeof tool === "object" && !Array.isArray(tool) ? tool : {};
        const functionRecord = record.function && typeof record.function === "object" && !Array.isArray(record.function)
            ? record.function
            : {};
        return typeof record.name === "string" ? record.name : typeof functionRecord.name === "string" ? functionRecord.name : "";
    }).filter((name) => /^[a-z][a-z0-9_]{0,79}$/u.test(name));
}
function acceptancePlanMarker(request) {
    for (const message of [...requestMessages(request)].reverse()) {
        if (message.role !== "user")
            continue;
        const marker = messageText(message.content).match(/\b(ACCEPTANCE_PLAN_[A-Za-z0-9]{1,96})\b/u)?.[1];
        if (marker)
            return marker;
    }
    return null;
}
function selectedPlanAgents(request) {
    const systemText = requestMessages(request).filter((message) => message.role === "system").map((message) => messageText(message.content)).join("\n");
    return systemText.includes("acceptance-lab-worker")
        ? seeded.get("acceptance-lab").agents
        : seeded.get("default").agents;
}
function planToolCallId(marker) {
    return `call_${marker.toLowerCase()}`;
}
function hasToolResult(request, toolCallId) {
    return requestMessages(request).some((message) => (message.role === "tool" && message.tool_call_id === toolCallId) ||
        (message.role === "user" && Array.isArray(message.content) && message.content.some((part) => part && typeof part === "object" && !Array.isArray(part) &&
            part.type === "tool_result" &&
            part.tool_use_id === toolCallId)));
}
function acceptancePlanArguments(marker, agentsForWorkspace) {
    const suffix = marker.slice("ACCEPTANCE_PLAN_".length).toLowerCase();
    const reviewerMarker = `acceptance_review_${suffix}`;
    const worker = (node_id, name) => ({
        node_id,
        name,
        kind: "agent_task",
        objective: `Return ACCEPTANCE_DAG_RESULT JSON for ${node_id}; evidence_mode=simulated.`,
        agent_id: agentsForWorkspace.worker,
        role: "worker",
        depends_on: [],
        allowed_tools: [],
        autonomy_mode: "autopilot",
        max_tool_rounds: 2,
        max_runtime_seconds: 300,
        reviewer_node_id: "reviewer",
        evidence_mode: "simulated",
    });
    return {
        title: `Acceptance plan ${suffix}`,
        objective: `Execute ${marker}: two parallel simulated worker branches, synthesis, one rejecting-then-accepting Reviewer, and an explicit End node.`,
        idempotency_key: `acceptance-plan-${suffix}`,
        initial_state: { acceptance_marker: marker },
        nodes: [
            worker("worker_a", "Acceptance worker A"),
            worker("worker_b", "Acceptance worker B"),
            {
                node_id: "synthesis",
                name: "Acceptance synthesis",
                kind: "agent_task",
                objective: "Combine the two deterministic worker results into revised evidence.",
                agent_id: agentsForWorkspace.main,
                role: "orchestrator",
                depends_on: ["worker_a", "worker_b"],
                allowed_tools: [],
                autonomy_mode: "autopilot",
                max_tool_rounds: 2,
                max_runtime_seconds: 300,
                reviewer_node_id: "reviewer",
                evidence_mode: "simulated",
            },
            {
                node_id: "reviewer",
                name: "Acceptance Reviewer",
                kind: "reviewer",
                objective: `Return the Reviewer JSON verdict for ${reviewerMarker}. Reject once, then accept revised deterministic evidence.`,
                agent_id: agentsForWorkspace.reviewer,
                role: "reviewer",
                depends_on: ["synthesis"],
                allowed_tools: [],
                autonomy_mode: "autopilot",
                max_tool_rounds: 2,
                max_runtime_seconds: 300,
                evidence_mode: "simulated",
            },
            {
                node_id: "end",
                name: "Acceptance End",
                kind: "end",
                objective: "Close the accepted acceptance workflow.",
                depends_on: ["reviewer"],
            },
        ],
        edges: [
            { edge_id: "worker_a_synthesis", from_node_id: "worker_a", from_port: "success", to_node_id: "synthesis", to_port: "input" },
            { edge_id: "worker_b_synthesis", from_node_id: "worker_b", from_port: "success", to_node_id: "synthesis", to_port: "input" },
            { edge_id: "synthesis_reviewer", from_node_id: "synthesis", from_port: "success", to_node_id: "reviewer", to_port: "input" },
            { edge_id: "reviewer_end", from_node_id: "reviewer", from_port: "success", to_node_id: "end", to_port: "input" },
        ],
        policy: { max_parallel_nodes: 2, max_total_agent_runs: 10, require_reviewer: true },
    };
}
function recordPlanTelemetry(input) {
    const telemetry = { ...input, ordinal: planTelemetry.length + 1, created_at: new Date().toISOString() };
    planTelemetry.push(telemetry);
    const telemetryPath = path.join(dataDir, "_acceptance", "provider-plan-telemetry.jsonl");
    fs.mkdirSync(path.dirname(telemetryPath), { recursive: true });
    fs.appendFileSync(telemetryPath, `${JSON.stringify(telemetry)}\n`, "utf8");
}
function fixtureProviderReply(request) {
    const marker = acceptancePlanMarker(request);
    const tools = advertisedToolNames(request);
    if (tools.includes("my_mate_connection_probe")) {
        const toolCallId = "fixture_connection_probe";
        if (!hasToolResult(request, toolCallId)) {
            return { kind: "tool_call", tool_name: "my_mate_connection_probe", tool_call_id: toolCallId, arguments: {} };
        }
        return { kind: "text", content: "Loopback deterministic Provider tool-result continuation completed." };
    }
    if (marker && tools.includes("dag_propose")) {
        const toolCallId = planToolCallId(marker);
        if (!hasToolResult(request, toolCallId)) {
            recordPlanTelemetry({ marker, tool_names: tools, phase: "dag_propose" });
            return { kind: "tool_call", tool_name: "dag_propose", tool_call_id: toolCallId, arguments: acceptancePlanArguments(marker, selectedPlanAgents(request)) };
        }
        recordPlanTelemetry({ marker, tool_names: tools, phase: "proposal_ready" });
        return { kind: "text", content: `Acceptance DAG Proposal for ${marker} is ready for review.` };
    }
    return { kind: "text", content: completionFor(request) };
}
function completionFor(request) {
    const latestUser = latestUserText(request).toLowerCase();
    const requestText = JSON.stringify(request).toLowerCase();
    if (requestText.includes("memory_extraction_v1:")) {
        return JSON.stringify({
            memories: [
                { operation: "create", scope_kind: "user", content: "Acme prefers weekly status updates.", kind: "preference", confidence: 0.96 },
                { operation: "create", scope_kind: "workspace", content: "Project Mercury launches on Friday.", kind: "fact", confidence: 0.94 },
                { operation: "create", scope_kind: "user", content: "Acme prefers weekly status updates.", kind: "preference", confidence: 0.96 },
                { operation: "ignore", content: "The background tab emitted an unrelated notification.", kind: "fact", confidence: 0.05 },
            ],
        });
    }
    if (latestUser.includes("return exactly one raw json object with: verdict")) {
        const marker = latestUser.match(/acceptance_review_([a-z0-9]+)/u)?.[1];
        if (marker) {
            const attempt = (reviewAttempts.get(marker) ?? persistedReviewerRejections(marker)) + 1;
            reviewAttempts.set(marker, attempt);
            if (attempt === 1)
                return JSON.stringify({ verdict: "rejected", criteria: [{ name: "revision evidence", passed: false, detail: "Fixture requires one revision." }], issues: ["Add revised evidence."], required_revisions: ["Return revised deterministic worker evidence."] });
        }
        return JSON.stringify({ verdict: "accepted", summary: "Deterministic Reviewer accepted the fixture evidence.", criteria: [{ name: "fixture evidence", passed: true, detail: "Deterministic local Provider response." }], issues: [], required_revisions: [] });
    }
    if (latestUser.includes("acceptance_dag_result")) {
        return JSON.stringify({ status: "completed", summary: "Deterministic DAG worker result.", evidence: { fixture: "desktop-acceptance", deterministic: true } });
    }
    return "Desktop acceptance fixture completed the requested conversation turn.";
}
function isSlowRequest(request) {
    return /acceptance_slow_task|slow.{0,40}(?:background|restart|parallel)/iu.test(JSON.stringify(request));
}
function writeSse(response, content, slow) {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const chunks = slow ? ["Desktop acceptance task is running. ", "Checkpoint one persisted. ", "Parallel work remains active. ", "Restart-safe evidence is available. ", content] : [content];
    let index = 0;
    const emit = () => {
        if (index < chunks.length) {
            response.write(`data: ${JSON.stringify({ id: `fixture_${randomUUID()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: chunks[index++] }, finish_reason: null }] })}\n\n`);
            setTimeout(emit, slow ? 12_000 : 0);
            return;
        }
        response.end(`data: ${JSON.stringify({ id: `fixture_${randomUUID()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    };
    emit();
}
function writeToolCallSse(response, reply) {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.end([
        `data: ${JSON.stringify({ id: `fixture_${randomUUID()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: reply.tool_call_id, type: "function", function: { name: reply.tool_name, arguments: JSON.stringify(reply.arguments) } }] }, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
    ].join(""));
}
function anthropicResponse(reply) {
    if (reply.kind === "tool_call") {
        return {
            id: `fixture_${randomUUID()}`,
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "tool_use", id: reply.tool_call_id, name: reply.tool_name, input: reply.arguments }],
            stop_reason: "tool_use",
        };
    }
    return {
        id: `fixture_${randomUUID()}`,
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: reply.content }],
        stop_reason: "end_turn",
    };
}
function writeAnthropicSse(response, reply) {
    const messageId = `fixture_${randomUUID()}`;
    const event = (body) => response.write(`data: ${JSON.stringify(body)}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    event({ type: "message_start", message: { id: messageId, type: "message", role: "assistant", model, usage: { input_tokens: 1 } } });
    if (reply.kind === "tool_call") {
        event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: reply.tool_call_id, name: reply.tool_name, input: reply.arguments } });
        event({ type: "content_block_stop", index: 0 });
        event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
    }
    else {
        event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.content } });
        event({ type: "content_block_stop", index: 0 });
        event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
    }
    response.end(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
}
function seedDag(body) {
    const workspaceId = typeof body.workspace_id === "string" ? body.workspace_id : "default";
    const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
    const setup = seeded.get(workspaceId);
    if (!setup)
        throw new Error("Unknown fixture workspace.");
    const session = sessionId ? sessions.getSession(sessionId) : null;
    if (!session || session.workspace_id !== workspaceId)
        throw new Error("An existing UI-created session_id is required.");
    return requestSecurity.runWithSystemWorkspaceContext(workspaceId, () => {
        const marker = `acceptance_review_${randomUUID().replaceAll("-", "")}`;
        const definition = protocol.normalizeDagDefinition({
            schema_version: 1,
            definition_id: `desktop_acceptance_${randomUUID()}`,
            revision: 1,
            source: { kind: "manual", template_id: null, message_id: null },
            title: "Desktop acceptance review workflow",
            objective: "Run two parallel deterministic worker branches, then have a Reviewer join and review both results.",
            nodes: [
                {
                    node_id: "worker_a",
                    name: "Fixture worker A",
                    kind: "agent_task",
                    objective: "Return ACCEPTANCE_DAG_RESULT JSON for deterministic branch A.",
                    agent_selector: { agent_id: setup.agents.worker, agent_version: null, role: "worker", capability_tags: [] },
                    depends_on: [], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null,
                    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {},
                    acceptance_criteria: [], verification_steps: [], autonomy_mode: "full", max_tool_rounds: 2, max_runtime_seconds: 300, reviewer_node_id: "reviewer",
                    metadata: { evidence_mode: "simulated" },
                },
                {
                    node_id: "worker_b",
                    name: "Fixture worker B",
                    kind: "agent_task",
                    objective: "Return ACCEPTANCE_DAG_RESULT JSON for deterministic branch B.",
                    agent_selector: { agent_id: setup.agents.worker, agent_version: null, role: "worker", capability_tags: [] },
                    depends_on: [], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null,
                    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {},
                    acceptance_criteria: [], verification_steps: [], autonomy_mode: "full", max_tool_rounds: 2, max_runtime_seconds: 300, reviewer_node_id: "reviewer",
                    metadata: { evidence_mode: "simulated" },
                },
                {
                    node_id: "reviewer",
                    name: "Fixture Reviewer",
                    kind: "reviewer",
                    objective: `Return the Reviewer JSON verdict for ${marker}. Reject once, then accept the revised deterministic evidence.`,
                    agent_selector: { agent_id: setup.agents.reviewer, agent_version: null, role: "reviewer", capability_tags: ["review"] },
                    depends_on: ["worker_a", "worker_b"], join_policy: "all", join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null, loop: null,
                    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {},
                    acceptance_criteria: [], verification_steps: [], autonomy_mode: "full", max_tool_rounds: 2, max_runtime_seconds: 300, reviewer_node_id: null,
                    metadata: { evidence_mode: "simulated", max_auto_rework_rounds: 1 },
                },
            ],
            edges: [
                { edge_id: "worker_a_to_reviewer", from_node_id: "worker_a", from_port: "success", to_node_id: "reviewer", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
                { edge_id: "worker_b_to_reviewer", from_node_id: "worker_b", from_port: "success", to_node_id: "reviewer", to_port: "input", condition: null, label: null, priority: 1, metadata: {} },
            ],
            state_schema: { type: "object", additionalProperties: true },
            initial_state: {},
            policy: { max_parallel_nodes: 2, max_total_agent_runs: 8, require_reviewer: true },
            metadata: { acceptance_fixture: true, reviewer_marker: marker },
            created_at: new Date().toISOString(),
        });
        const proposal = proposals.createDagProposal({
            missionId: session.mission_spec_contract?.missionId || sessionId,
            sessionId,
            orchestratorAgentId: typeof session.agent_id === "string" && session.agent_id ? session.agent_id : setup.agents.main,
            sourceMessageId: null,
            sourceRevision: null,
            sourceOption: null,
            status: "draft",
            title: definition.title,
            summary: definition.objective,
            missionSpecContract: session.mission_spec_contract || null,
            plannerContext: { provider_id: session.provider_connection_id || null, model: session.model || null, orchestrator_agent_id: session.agent_id || setup.agents.main, system_prompt_summary: "Deterministic local Desktop acceptance fixture.", fallback_used: false, fallback_reason: null },
            dagDraft: { protocol_version: 1, definition_id: definition.definition_id, acceptance_fixture: true },
            routeCompare: null,
            assignments: definition.nodes.filter((node) => node.agent_selector).map((node) => ({ node_id: node.node_id, node_name: node.name, agent_id: node.agent_selector.agent_id, provider: null, model: null, allowed_tools: node.allowed_tools, allowed_skills: node.allowed_skills, input_context: null, output_contract: null, metadata: { role: node.agent_selector.role, node_kind: node.kind } })),
            orchestrationDecision: protocol.createOrchestrationDecision({ missionSpec: session.mission_spec_contract || null, mode: "dynamic", requiresDag: true, approvalRequired: true, requiredCapabilities: ["review"], reason: "The Desktop acceptance fixture requires two coordinated worker branches and an explicit Reviewer approval." }),
            dagDefinition: definition,
            warnings: [],
            checklist: ["Review the two parallel worker branches and Reviewer join.", "Confirm the proposal in Desktop before it compiles or starts."],
            metadata: { acceptance_fixture: true, workspace_id: workspaceId, reviewer_marker: marker, inputs: { goal: definition.objective } },
        });
        return {
            proposal_id: proposal.proposal_id,
            dag_id: null,
            status: proposal.status,
            node_ids: { worker: "worker_a", parallel: "worker_b", reviewer: "reviewer" },
            ui_next: `Open the session's Workflow/Proposal review, confirm ${proposal.proposal_id}, then start and retry through Desktop if the first review rejects.`,
        };
    });
}
const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || "/", `http://127.0.0.1:${port}`);
    try {
        if (request.method === "GET" && url.pathname === "/__fixture/health") {
            return sendJson(response, 200, { ok: true, fixture: "desktop-harness-acceptance", mode: resumeOnly ? "resume-only" : "seed", pid: process.pid, data_dir: dataDir, model, workspaces: seededWorkspaces, relational_domains: relationalAcceptance, slow_stream_ms: 60_000 });
        }
        if (request.method === "GET" && url.pathname === "/__fixture/actions") {
            return sendJson(response, 200, { actions: ["Send a natural-language ACCEPTANCE_PLAN_<alnum> request through the UI", "POST /__fixture/seed-dag with an existing UI-created session_id (preseed only)", "POST /__fixture/crash-marker with an optional label"], ui_owned: ["session creation", "send", "proposal confirmation", "start", "retry"] });
        }
        if (request.method === "GET" && url.pathname === "/__fixture/telemetry")
            return sendJson(response, 200, { plans: planTelemetry });
        if (request.method === "GET" && url.pathname === "/v1/models")
            return sendJson(response, 200, { object: "list", data: [{ id: model, object: "model" }] });
        if (request.method === "POST" && url.pathname === "/__fixture/seed-dag") {
            if (resumeOnly)
                return sendJson(response, 409, { error: { message: "Resume-only fixture does not create DAG proposals." } });
            return sendJson(response, 201, seedDag(await readJson(request)));
        }
        if (request.method === "POST" && url.pathname === "/__fixture/crash-marker") {
            const body = await readJson(request);
            const marker = { fixture: "desktop-harness-acceptance", label: typeof body.label === "string" ? body.label.slice(0, 240) : "manual", created_at: new Date().toISOString(), pid: process.pid };
            const markerPath = path.join(dataDir, "_acceptance", "crash-marker.json");
            fs.mkdirSync(path.dirname(markerPath), { recursive: true });
            fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
            return sendJson(response, 201, { marker_path: markerPath, marker });
        }
        if (request.method !== "POST" || !["/v1/chat/completions", "/v1/messages"].includes(url.pathname))
            return sendJson(response, 404, { error: { message: "Fixture endpoint not found." } });
        const body = await readJson(request);
        const reply = fixtureProviderReply(body);
        if (url.pathname === "/v1/messages") {
            if (body.stream === true)
                return writeAnthropicSse(response, reply);
            return sendJson(response, 200, anthropicResponse(reply));
        }
        if (body.stream === true) {
            if (reply.kind === "tool_call")
                return writeToolCallSse(response, reply);
            return writeSse(response, reply.content, isSlowRequest(body));
        }
        if (reply.kind === "tool_call") {
            return sendJson(response, 200, {
                id: `fixture_${randomUUID()}`,
                object: "chat.completion",
                model,
                choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: reply.tool_call_id, type: "function", function: { name: reply.tool_name, arguments: JSON.stringify(reply.arguments) } }] }, finish_reason: "tool_calls" }],
            });
        }
        return sendJson(response, 200, { id: `fixture_${randomUUID()}`, object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: reply.content }, finish_reason: "stop" }] });
    }
    catch (error) {
        return sendJson(response, 400, { error: { message: error instanceof Error ? error.message : String(error) } });
    }
});
server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`${JSON.stringify({ status: "ready", port, provider_base_url: `http://127.0.0.1:${port}/v1`, data_dir: dataDir, workspaces: seededWorkspaces })}\n`);
});
for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => server.close(() => process.exit(0)));
