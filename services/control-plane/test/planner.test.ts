import test from "node:test";
import assert from "node:assert/strict";
import {
  generateCandidatePlan,
  generateDagDraft,
  recommendTemplate,
  registerPlannerProvider,
  ruleBasedPlannerProvider,
  localSemanticPlannerProvider,
  type PlannerProvider,
} from "../src/planner/index.js";
import {
  buildPublishedTemplate,
  resetTestRoot,
  seedAgentProfile,
  seedSkill,
  seedTemplate,
} from "./helpers.js";
import {
  dagDefinitionFromPlannerDraft,
  normalizeDagDefinition,
} from "../src/orchestration-protocol.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getSkillHost } from "../src/skill-host.js";
import { narrowToolsToExplicitPermissionIntent, parseExplicitPermissionIntent } from "../src/permission-intent.js";
import { tokenize } from "../src/planner/rule-based.js";
import { detectDomains } from "../src/planner/local-semantic.js";

function clearProviderEnv(): void {
  delete process.env.MY_MATE_PLANNER_PROVIDER;
}

function setProviderEnv(value: string): void {
  process.env.MY_MATE_PLANNER_PROVIDER = value;
}

function seedCodingTemplate(): void {
  seedTemplate(
    buildPublishedTemplate({
      template_id: "coding-template",
      name: "Coding Repair",
      description: "Fix backend bug, refactor coding agent task",
      metadata: { domain: "coding" },
    }),
  );
}

function seedContentTemplate(): void {
  seedTemplate(
    buildPublishedTemplate({
      template_id: "content-template",
      name: "Content Studio",
      description: "Write 文案 海报 小红书 推文",
      metadata: { domain: "content" },
      nodes: [
        {
          id: "node_writer",
          name: "Writer Task",
          type: "agent_task",
          agent_profile: "content-writer",
          allowed_skills: ["copy-writing"],
          config: {},
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 600,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );
}

function seedRegistry(): void {
  seedAgentProfile({
    profile_id: "backend",
    name: "Backend Coding Agent",
    description: "Backend code refactor and bug fix",
    default_skills: ["coding-agent"],
    allowed_tools: ["read", "write", "shell"],
    policy_tags: ["coding"],
  });
  seedAgentProfile({
    profile_id: "content-writer",
    name: "Content Writer",
    description: "小红书 文案 海报 写作",
    default_skills: ["copy-writing"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });
  seedSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "代码 编码 refactor bug",
    category: "coding",
    allowed_tools: ["read", "write", "shell"],
    tags: ["coding"],
  });
  seedSkill({
    skill_id: "copy-writing",
    name: "Copy Writing",
    description: "文案 写作 海报",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content"],
  });
}

function hasDraftEdge(
  result: Awaited<ReturnType<typeof generateDagDraft>>,
  from: string | undefined,
  to: string | undefined,
): boolean {
  return !!from && !!to && result.draft_template.edges.some((edge) => edge.from === from && edge.to === to);
}

test("rule_based provider annotates planner_context with provider_id and no fallback", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedCodingTemplate();
  const result = await recommendTemplate("Fix backend bug");
  assert.ok(result, "recommendation expected");
  assert.equal(result?.planner_context.provider_id, "rule_based_v1");
  assert.equal(result?.planner_context.fallback_used, false);
});

test("unknown provider id silently falls back to rule_based without crashing", async () => {
  resetTestRoot();
  setProviderEnv("does_not_exist_v9");
  seedCodingTemplate();
  const result = await recommendTemplate("Fix backend bug");
  assert.ok(result, "recommendation expected");
  assert.equal(result?.planner_context.provider_id, "rule_based_v1");
  assert.equal(result?.planner_context.fallback_used, false);
  clearProviderEnv();
});

test("primary provider error triggers fallback annotation", async () => {
  resetTestRoot();
  seedCodingTemplate();

  const explodingProvider: PlannerProvider = {
    id: "exploding_v1",
    displayName: "Exploding test provider",
    async recommendTemplate() {
      throw new Error("boom");
    },
    async generateDagDraft() {
      throw new Error("boom");
    },
    async generateCandidatePlan() {
      throw new Error("boom");
    },
  };
  registerPlannerProvider(explodingProvider);
  setProviderEnv("exploding_v1");

  const result = await recommendTemplate("Fix backend bug");
  assert.ok(result, "recommendation expected after fallback");
  assert.equal(result?.planner_context.provider_id, "rule_based_v1");
  assert.equal(result?.planner_context.fallback_used, true);
  assert.equal(result?.planner_context.fallback_reason, "boom");

  clearProviderEnv();
});

test("local_semantic_v1 reranks template with coding domain match", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedRegistry();
  seedCodingTemplate();
  seedContentTemplate();

  const result = await recommendTemplate("帮我修一个后端 backend bug，refactor 代码");
  assert.ok(result, "recommendation expected");
  assert.equal(result?.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result?.selected_template.template_id, "coding-template");
  const codingCandidate = result?.candidates.find(
    (candidate) => candidate.template_id === "coding-template",
  );
  assert.ok(
    codingCandidate?.reason.includes("Domain match"),
    `expected coding candidate to mention domain match, got: ${codingCandidate?.reason}`,
  );
  assert.ok((codingCandidate?.evidence?.domain_overlap_score || 0) > 0);
  assert.ok(codingCandidate?.evidence?.matched_domains?.includes("coding"));

  clearProviderEnv();
});

test("local_semantic_v1 reranks toward content template for chinese content intent", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedRegistry();
  seedCodingTemplate();
  seedContentTemplate();

  const result = await recommendTemplate("帮我写一篇小红书文案，配一张海报");
  assert.ok(result, "recommendation expected");
  assert.equal(result?.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result?.selected_template.template_id, "content-template");

  clearProviderEnv();
});

test("local_semantic_v1 candidate plan still compiles via rule-based when template is published", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedRegistry();
  seedCodingTemplate();

  const result = await generateCandidatePlan({
    intent: "Fix backend bug",
    template_id: "coding-template",
    inputs: { goal: "Fix bug" },
  });
  assert.ok(result.candidate_plan);
  assert.equal(
    (result.candidate_plan.planner_context as Record<string, unknown>).provider_id,
    "local_semantic_v1",
  );

  clearProviderEnv();
});

test("dag draft falls back to rule-based behavior when no domain match", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedRegistry();
  seedCodingTemplate();

  const result = await generateDagDraft({
    intent: "do something abstract without domain cues",
    inputs: { goal: "abstract" },
  });
  assert.ok(result.draft_template);
  assert.equal(typeof result.planner_context.provider_id, "string");
  assert.equal(result.validation.passed, false);
  assert.ok(result.validation.details.some((detail) => detail.code === "no_intent_signal"));

  clearProviderEnv();
});

test("rule-based tokenizer preserves overlap for reordered Chinese terms", () => {
  const first = new Set(tokenize("认证模块重构"));
  const second = tokenize("重构认证模块");
  assert.ok(second.some((token) => first.has(token)));
});

test("semantic domain cues require word boundaries for ASCII but preserve Chinese matching", () => {
  for (const intent of [
    "Please approve the budget for Q3",
    "Find the capital of Portugal",
    "What is the latest news on interest rates",
    "Plan a surprise birthday party",
  ]) {
    assert.equal(detectDomains(intent).has("coding"), false, intent);
  }
  assert.equal(detectDomains("请重构认证模块并补充测试").has("coding"), true);
  assert.equal(detectDomains("Review PR #42 and run tests").has("coding"), true);
});

test("dag draft keeps low-confidence templates as suggestions instead of hijacking the intent", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedRegistry();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "full-stack-template",
      name: "Production Full Stack Delivery",
      description: "Frontend backend testing reviewer approval and deployment",
    }),
  );

  const intent =
    "Create a production incident response workflow with alert triage, parallel service and infrastructure diagnosis, containment planning, independent review, human approval, remediation or rollback, verification, and a postmortem.";
  const recommendation = await recommendTemplate(intent);
  assert.equal(recommendation?.selected_template.template_id, "full-stack-template");
  assert.ok((recommendation?.selected_template.evidence?.coverage_score || 0) < 0.35);

  const result = await generateDagDraft({
    intent,
    inputs: {},
    max_agent_nodes: 8,
  });

  assert.equal(result.template_recommendation, null);
  assert.equal(result.planner_context.draft_strategy, "registry_synthesis");
  assert.equal(result.planner_context.source_template_id, null);
  assert.notEqual(result.draft_template.metadata?.planner_source_template_id, "full-stack-template");
});

test("registry synthesis excludes agents whose locked Skills are unavailable", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedRegistry();
  seedAgentProfile({
    profile_id: "broken-incident-agent",
    name: "Broken Incident Specialist",
    description: "Production incident triage remediation rollback verification",
    default_skills: ["missing-incident-skill"],
    allowed_tools: ["read", "write"],
    policy_tags: ["production", "incident", "rollback"],
  });

  const result = await generateDagDraft({
    intent: "Triage a production incident and prepare a rollback",
    inputs: { goal: "Restore service" },
    max_agent_nodes: 8,
  });

  assert.equal(result.planner_context.draft_strategy, "registry_synthesis");
  assert.equal(
    result.registry_recommendations.some((item) => item.agent_id === "broken-incident-agent"),
    false,
  );
  assert.equal(JSON.stringify(result.validation.warnings).includes("missing-incident-skill"), false);
});

test("explicit Researcher role stays unassigned when its locked Skill is unavailable", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Competitive Researcher",
    description: "Research competitors and gather source evidence",
    default_skills: ["missing-web-research"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research", "competitor"],
  });
  seedAgentProfile({
    profile_id: "healthy-backend",
    name: "Backend Engineer",
    description: "Build APIs and backend services",
    default_skills: [],
    allowed_tools: ["read", "write"],
    policy_tags: ["backend", "api"],
  });

  const result = await generateDagDraft({
    intent: "Assign a Researcher to conduct competitor research",
    inputs: { goal: "Compare competitors" },
  });

  assert.equal(result.registry_recommendations.length, 1);
  assert.equal(result.registry_recommendations[0]?.node_name, "Researcher");
  assert.equal(result.registry_recommendations[0]?.agent_id, null);
  assert.equal(result.registry_recommendations[0]?.evidence?.required_role, "research");
  assert.match(result.registry_recommendations[0]?.warnings.join(" ") || "", /missing-web-research/u);
  assert.equal(result.validation.passed, false);
  assert.ok(result.validation.details.some((detail) => detail.code === "missing_agent"));

  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: result as unknown as Record<string, unknown>,
    assignments: result.draft_template.nodes.map((node) => {
      const recommendation = result.registry_recommendations.find((item) => item.node_id === node.id);
      const requiredRole = recommendation?.evidence?.required_role || null;
      return {
        node_id: node.id,
        node_name: node.name,
        agent_id: recommendation?.agent_id || null,
        provider: null,
        model: null,
        allowed_tools: recommendation?.allowed_tools || [],
        allowed_skills: recommendation?.skill_ids || [],
        input_context: null,
        output_contract: null,
        metadata: {
          node_type: node.type,
          required_role: requiredRole,
          capability_tags: requiredRole ? [requiredRole] : [],
        },
      };
    }),
    missionSpec: null,
    sourceKind: "model",
    title: "Research proposal",
    objective: "Compare competitors",
  });
  const researchNode = definition.nodes.find((node) => node.node_id === "node_task_1");
  assert.equal(researchNode?.agent_selector?.agent_id, null);
  assert.deepEqual(researchNode?.agent_selector?.capability_tags, ["research"]);
  assert.throws(
    () => normalizeDagDefinition(definition),
    (error: unknown) => (error as { code?: string }).code === "dag_definition_agent_missing",
    "the same incomplete proposal must remain non-executable",
  );
});

test("proposal validation accepts an enabled ready Skill Host package without a Registry duplicate", async () => {
  resetTestRoot();
  clearProviderEnv();
  getCapabilityPluginHost().resetForTests();
  getCapabilityPluginHost().discover();
  getSkillHost().discover();
  seedAgentProfile({
    profile_id: "host-backed-researcher",
    name: "Researcher",
    description: "Research competitors and collect source evidence",
    default_skills: ["web-research"],
    allowed_tools: ["web_search", "web_fetch"],
    policy_tags: ["research"],
  });

  const result = await generateDagDraft({
    intent: "Assign a Researcher to compare n8n and Airflow",
    inputs: { goal: "Compare n8n and Airflow" },
  });

  assert.equal(result.registry_recommendations[0]?.agent_id, "host-backed-researcher");
  assert.equal(result.registry_recommendations[0]?.skill_ids.includes("web-research"), true);
  assert.equal(result.validation.details.some((detail) => detail.code === "unknown_skill"), false);
  assert.equal(result.validation.details.some((detail) => detail.code === "missing_required_input"), false);
});

test("registry synthesis treats max_agent_nodes as a ceiling instead of filling it with unrelated agents", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedSkill({
    skill_id: "incident-response",
    name: "Incident Response",
    description: "Production incident triage rollback and recovery",
    category: "ops",
    allowed_tools: ["read", "write"],
    tags: ["incident", "rollback", "recovery"],
  });
  seedAgentProfile({
    profile_id: "incident-responder",
    name: "Incident Responder",
    description: "Production incident triage and rollback specialist",
    default_skills: ["incident-response"],
    allowed_tools: ["read", "write"],
    policy_tags: ["incident", "rollback"],
  });
  seedAgentProfile({
    profile_id: "default-agent",
    name: "Default Agent",
    description: "General purpose assistant",
    default_skills: [],
    allowed_tools: ["read"],
    policy_tags: ["general"],
  });

  const result = await generateDagDraft({
    intent: "Triage a production incident and prepare a rollback",
    inputs: { goal: "Restore service" },
    max_agent_nodes: 8,
  });

  assert.deepEqual(
    result.registry_recommendations.map((item) => item.agent_id),
    ["incident-responder"],
  );
});

test("registry synthesis fills an explicit minimum after preserving requested roles", async () => {
  resetTestRoot();
  clearProviderEnv();
  for (const profile of [
    { profile_id: "backend-minimum", name: "Backend Engineer", policy_tags: ["backend"] },
    { profile_id: "test-minimum", name: "Test Engineer", policy_tags: ["test"] },
    { profile_id: "review-minimum", name: "Reviewer", policy_tags: ["review"] },
    { profile_id: "docs-minimum", name: "Documentation Writer", policy_tags: ["docs"] },
    { profile_id: "ops-minimum", name: "Operations Engineer", policy_tags: ["ops"] },
  ]) {
    seedAgentProfile({
      ...profile,
      description: `${profile.name} for verified delivery`,
      default_skills: [],
      allowed_tools: ["read", "write"],
    });
  }

  const result = await generateDagDraft({
    intent: "Build with Backend, Tester, and Reviewer roles using exactly 5 agent nodes.",
    inputs: { goal: "Ship a verified feature" },
    max_agent_nodes: 5,
  }, { minimumAgentNodes: 5 });

  assert.equal(result.registry_recommendations.length, 5);
  assert.deepEqual(
    result.registry_recommendations.slice(0, 3).map((item) => item.evidence?.required_role),
    ["backend", "test", "review"],
  );
});

test("R12 permission constraints narrow rule-based and semantic Proposal tools", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedAgentProfile({
    profile_id: "permission-constrained-researcher",
    name: "Permission Constrained Researcher",
    description: "Research and analyze local evidence",
    default_skills: [],
    allowed_tools: [
      "workspace_read_text",
      "workspace_search",
      "web_search",
      "web_fetch",
      "browser_navigate",
      "workspace_apply_operations",
      "workspace_run_command",
    ],
    policy_tags: ["research", "analysis"],
  });
  const intent = [
    "Assign a Researcher to analyze the supplied local evidence.",
    "No web access, no Workspace writes, and no command tools.",
  ].join("\n");

  for (const providerId of ["rule_based_v1", "local_semantic_v1"]) {
    const result = await generateDagDraft({
      intent,
      inputs: { goal: "Analyze local evidence only" },
      max_agent_nodes: 1,
    }, { providerId });
    assert.deepEqual(
      result.registry_recommendations[0]?.allowed_tools,
      ["workspace_read_text", "workspace_search"],
      `${providerId} must preserve only the allowed read surface`,
    );
    const taskNode = result.draft_template.nodes.find((node) => node.type !== "end");
    assert.deepEqual(taskNode?.config?.allowed_tools, ["workspace_read_text", "workspace_search"]);
  }
});

test("Chinese negative permission intent matches the R12 restrictions without broad prose inference", () => {
  const r12Intent = "只分析已提供的材料；不访问外网、不修改 Workspace、不请求命令工具。";
  assert.deepEqual(parseExplicitPermissionIntent(r12Intent), {
    required: true,
    restrictions: ["web_access", "workspace_write", "command_tools"],
    deny_web_access: true,
    deny_workspace_write: true,
    deny_command_tools: true,
  });
  assert.deepEqual(
    narrowToolsToExplicitPermissionIntent(r12Intent, [
      "workspace_read_text",
      "web_search",
      "browser_snapshot",
      "workspace_apply_operations",
      "workspace_run_command",
    ]),
    ["workspace_read_text"],
  );
  assert.equal(parseExplicitPermissionIntent("Summarize network errors and command results.").required, false);
  assert.equal(parseExplicitPermissionIntent("总结网络错误和命令执行结果。").required, false);
});

test("registry synthesis normalizes simple English plurals when matching agent roles", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedSkill({
    skill_id: "test-automation",
    name: "Test Automation",
    description: "Test services and verify releases",
    category: "testing",
    allowed_tools: ["read", "shell"],
    tags: ["test", "verification"],
  });
  seedAgentProfile({
    profile_id: "test-engineer",
    name: "Test Engineer",
    description: "Test service changes and verify recovery",
    default_skills: ["test-automation"],
    allowed_tools: ["read", "shell"],
    policy_tags: ["test"],
  });
  seedAgentProfile({
    profile_id: "default-agent",
    name: "Default Agent",
    description: "General purpose assistant",
    default_skills: [],
    allowed_tools: ["read"],
    policy_tags: ["general"],
  });

  const result = await generateDagDraft({
    intent: "Run tests across services and verify the release",
    inputs: { goal: "Verify the release" },
    max_agent_nodes: 8,
  });

  assert.deepEqual(
    result.registry_recommendations.map((item) => item.agent_id),
    ["test-engineer"],
  );
});

test("registry synthesis preserves explicitly requested Chinese Agent roles and exposes missing bindings", async () => {
  resetTestRoot();
  clearProviderEnv();
  for (const profile of [
    { profile_id: "frontend-agent", name: "Frontend Engineer", policy_tags: ["frontend", "ui"] },
    { profile_id: "backend-agent", name: "Backend Engineer", policy_tags: ["backend", "api"] },
    { profile_id: "test-agent", name: "Test Engineer", policy_tags: ["test", "qa"] },
    { profile_id: "review-agent", name: "Independent Reviewer", policy_tags: ["review", "audit"] },
  ]) {
    seedAgentProfile({
      ...profile,
      description: `${profile.name} for production delivery`,
      default_skills: [],
      allowed_tools: ["read", "write"],
    });
  }

  const result = await generateDagDraft({
    intent: "\u8bf7\u751f\u6210\u5305\u542b\u4ea7\u54c1\u62c6\u5206\u3001\u524d\u7aef\u3001\u540e\u7aef\u3001\u6d4b\u8bd5\u548c Reviewer \u7684 DAG Proposal",
    inputs: { goal: "Ship the feature" },
  });

  assert.deepEqual(
    result.registry_recommendations.map((item) => item.agent_id),
    [null, "frontend-agent", "backend-agent", "test-agent", "review-agent"],
  );
  assert.equal(result.registry_recommendations[0]?.node_name, "Product Manager");
  assert.equal(result.registry_recommendations[0]?.evidence?.required_role, "product");
  assert.match(result.registry_recommendations[0]?.warnings.join(" ") || "", /No active Agent matches the requested Product Manager role/u);
  assert.equal(result.validation.passed, false);
});

test("registry synthesis assigns research, analysis, and review as an ordered Agent workflow", async () => {
  resetTestRoot();
  clearProviderEnv();
  for (const profile of [
    { profile_id: "research-worker", name: "Research Worker", policy_tags: ["research", "competitor"] },
    { profile_id: "research-analyst", name: "Research Analyst", policy_tags: ["analysis", "insight"] },
    { profile_id: "independent-reviewer", name: "Independent Reviewer", policy_tags: ["review", "audit"] },
  ]) {
    seedAgentProfile({
      ...profile,
      description: `${profile.name} for evidence-backed competitive analysis`,
      default_skills: [],
      allowed_tools: ["read", "search"],
    });
  }

  const result = await generateDagDraft({
    intent: "Assign a Researcher, Analyst, and Reviewer to complete competitor research",
    inputs: { goal: "Compare competitors and verify the findings" },
  });

  assert.deepEqual(
    result.registry_recommendations.map((item) => [item.agent_id, item.evidence?.required_role]),
    [
      ["research-worker", "research"],
      ["research-analyst", "analyst"],
      ["independent-reviewer", "review"],
    ],
  );
  assert.ok(hasDraftEdge(result, "node_task_1", "node_task_2"));
  assert.ok(hasDraftEdge(result, "node_task_2", "node_task_3"));
  assert.ok(hasDraftEdge(result, "node_task_3", "node_end"));
  assert.equal(result.draft_template.metadata?.planner_dag_shape, "role_ordered");
  const [researchNode, analystNode, reviewNode] = result.draft_template.nodes;
  const objectives = [researchNode, analystNode, reviewNode].map((node) => String(node?.config?.objective || ""));
  assert.equal(new Set(objectives).size, 3);
  assert.match(objectives[0] || "", /Research the relevant facts/u);
  assert.match(objectives[1] || "", /Synthesize upstream results/u);
  assert.match(objectives[2] || "", /Independently review/u);
  assert.deepEqual(researchNode?.config?.acceptance_criteria, [
    "Every material conclusion is traceable to evidence or clearly marked as an assumption.",
    "Trade-offs, constraints, and unresolved uncertainty are recorded for downstream decisions.",
  ]);
  assert.equal(researchNode?.type, "agent_task");
  assert.equal(reviewNode?.type, "reviewer");
  assert.deepEqual((researchNode?.config?.input_contract as { required?: unknown[] })?.required, []);
  assert.equal("expected_artifacts" in (researchNode?.config?.output_contract as Record<string, unknown>), false);
  assert.ok(Array.isArray((researchNode?.config?.output_contract as { deliverable_labels?: unknown[] })?.deliverable_labels));
  assert.notDeepEqual(
    (researchNode?.config?.output_contract as { deliverable_labels?: unknown[] })?.deliverable_labels,
    (reviewNode?.config?.output_contract as { deliverable_labels?: unknown[] })?.deliverable_labels,
  );
});

test("auto DAG draft builds the software delivery dependency graph instead of a serial role chain", async () => {
  resetTestRoot();
  clearProviderEnv();
  for (const profile of [
    { profile_id: "architecture-agent", name: "System Architect", policy_tags: ["architecture", "system design"] },
    { profile_id: "frontend-agent", name: "Frontend Engineer", policy_tags: ["frontend", "ui"] },
    { profile_id: "implementation-agent", name: "Core Implementer", policy_tags: ["implementation", "core logic"] },
    { profile_id: "test-agent", name: "QA Tester", policy_tags: ["test", "qa"] },
    { profile_id: "documentation-agent", name: "Technical Writer", policy_tags: ["documentation", "docs"] },
    { profile_id: "review-agent", name: "Independent Reviewer", policy_tags: ["review", "audit"] },
  ]) {
    seedAgentProfile({
      ...profile,
      description: `${profile.name} for a staged software delivery workflow`,
      default_skills: [],
      allowed_tools: ["read", "write", "shell"],
    });
  }

  const result = await generateDagDraft({
    intent: "Use an Architect, Frontend, Core Implementer, Tester, Technical Writer, and Reviewer to deliver the long task.",
    inputs: { goal: "Deliver a verified application" },
    max_agent_nodes: 6,
  });
  assert.deepEqual(result.registry_recommendations.map((item) => item.evidence?.required_role), [
    "architecture",
    "frontend",
    "implementation",
    "test",
    "review",
    "documentation",
  ]);
  assert.deepEqual(result.draft_template.nodes.slice(0, 6).map((node) => node.config.planner_node_role), [
    "architecture",
    "frontend",
    "implementation",
    "test",
    "review",
    "documentation",
  ]);
  const nodeForRole = (role: string) => result.draft_template.nodes.find((node) => node.config.planner_node_role === role)!;
  const architect = nodeForRole("architecture");
  const frontend = nodeForRole("frontend");
  const implementation = nodeForRole("implementation");
  const tester = nodeForRole("test");
  const writer = nodeForRole("documentation");
  const reviewer = nodeForRole("review");
  assert.ok(hasDraftEdge(result, architect.id, frontend.id));
  assert.ok(hasDraftEdge(result, architect.id, implementation.id));
  assert.equal(hasDraftEdge(result, frontend.id, implementation.id), false);
  assert.equal(hasDraftEdge(result, implementation.id, frontend.id), false);
  assert.ok(hasDraftEdge(result, frontend.id, tester.id));
  assert.ok(hasDraftEdge(result, implementation.id, tester.id));
  assert.ok(hasDraftEdge(result, implementation.id, writer.id));
  assert.ok(hasDraftEdge(result, tester.id, reviewer.id));
  assert.ok(hasDraftEdge(result, writer.id, reviewer.id));
  assert.ok(hasDraftEdge(result, reviewer.id, "node_end"));
  assert.equal(result.draft_template.metadata?.planner_dag_shape, "role_dependency_graph");
  assert.equal("files" in ((tester.config.output_contract as { properties?: Record<string, unknown> }).properties || {}), false);
});

test("explicit Agent IDs bind each requested role and survive local semantic reranking", async () => {
  resetTestRoot();
  clearProviderEnv();
  for (const profile of [
    { profile_id: "r16-architect-sol", name: "R16 System Architect", policy_tags: ["architecture", "system-design"] },
    { profile_id: "r16-frontend-ui-sol", name: "R16 Frontend UI", policy_tags: ["frontend", "ui"] },
    { profile_id: "r16-core-implementation-sol", name: "R16 Core Implementer", policy_tags: ["implementation", "software-engineering"] },
    { profile_id: "r16-tester-qa-terra", name: "R16 QA Tester", policy_tags: ["test", "qa"] },
    { profile_id: "aaa-reviewer-audit-terra", name: "Legacy Reviewer Audit", policy_tags: ["review", "audit"] },
    { profile_id: "r16-reviewer-audit-terra", name: "R16 Reviewer Audit", policy_tags: ["review", "audit"] },
    { profile_id: "r16-technical-writer-sol", name: "R16 Technical Writer", policy_tags: ["documentation", "docs"] },
  ]) {
    seedAgentProfile({
      ...profile,
      description: `${profile.name} for a staged software delivery workflow`,
      default_skills: [],
      allowed_tools: ["read", "write", "shell"],
    });
  }
  const intent = [
    "Use exactly six Agent roles for this long task:",
    "Architect Agent ID=r16-architect-sol.",
    "Frontend Agent ID=r16-frontend-ui-sol.",
    "Core Implementer Agent ID=r16-core-implementation-sol.",
    "Tester Agent ID=r16-tester-qa-terra.",
    "Technical Writer Agent ID=r16-technical-writer-sol.",
    "Reviewer Agent ID=r16-reviewer-audit-terra.",
  ].join("\n");
  const expectedByRole = new Map([
    ["architecture", "r16-architect-sol"],
    ["frontend", "r16-frontend-ui-sol"],
    ["implementation", "r16-core-implementation-sol"],
    ["test", "r16-tester-qa-terra"],
    ["documentation", "r16-technical-writer-sol"],
    ["review", "r16-reviewer-audit-terra"],
  ]);
  const assertExactBindings = (result: Awaited<ReturnType<typeof generateDagDraft>>) => {
    assert.equal(result.registry_recommendations.length, 6);
    for (const recommendation of result.registry_recommendations) {
      const role = recommendation.evidence?.required_role || "";
      assert.equal(recommendation.agent_id, expectedByRole.get(role), `unexpected binding for ${role}`);
      assert.equal(recommendation.evidence?.requested_agent_id, recommendation.agent_id);
      assert.match(recommendation.reason, /exact Agent ID named in the task brief/u);
    }
    assert.equal(result.registry_recommendations.some((item) => item.agent_id === "aaa-reviewer-audit-terra"), false);
  };

  const ruleResult = await generateDagDraft({
    intent,
    inputs: { goal: "Deliver a verified application" },
    max_agent_nodes: 6,
  });
  assertExactBindings(ruleResult);

  const semanticResult = await generateDagDraft({
    intent,
    inputs: { goal: "Deliver a verified application" },
    max_agent_nodes: 6,
  }, { providerId: "local_semantic_v1" });
  assert.equal(semanticResult.planner_context.provider_id, "local_semantic_v1");
  assertExactBindings(semanticResult);
});

test("exact Agent binding requires an Agent ID marker and fails closed for an invalid assignment", async () => {
  resetTestRoot();
  clearProviderEnv();
  for (const profile of [
    { profile_id: "safe-architect-sol", name: "Safe Architect", policy_tags: ["architecture"] },
    { profile_id: "safe-reviewer-terra", name: "Safe Reviewer", policy_tags: ["review"] },
  ]) {
    seedAgentProfile({
      ...profile,
      description: `${profile.name} for verified delivery`,
      default_skills: [],
      allowed_tools: ["read"],
    });
  }

  const ordinaryMention = await generateDagDraft({
    intent: "Use an Architect to compare notes mentioning safe-architect-sol before delivery.",
    inputs: { goal: "Deliver an architecture note" },
  });
  assert.equal(ordinaryMention.registry_recommendations[0]?.agent_id, "safe-architect-sol");
  assert.equal(ordinaryMention.registry_recommendations[0]?.evidence?.requested_agent_id, undefined);
  assert.doesNotMatch(ordinaryMention.registry_recommendations[0]?.reason || "", /exact Agent ID/u);

  const missingExact = await generateDagDraft({
    intent: "Use an Architect Agent ID=missing-architect-sol for delivery.",
    inputs: { goal: "Deliver an architecture note" },
  });
  assert.equal(missingExact.registry_recommendations[0]?.agent_id, null);
  assert.equal(missingExact.registry_recommendations[0]?.evidence?.requested_agent_id, "missing-architect-sol");
  assert.match(missingExact.registry_recommendations[0]?.warnings.join(" ") || "", /not an active published Agent/u);
  assert.equal(missingExact.validation.passed, false);

  const wrongRole = await generateDagDraft({
    intent: "Use an Architect Agent ID=safe-reviewer-terra for delivery.",
    inputs: { goal: "Deliver an architecture note" },
  });
  assert.equal(wrongRole.registry_recommendations[0]?.agent_id, null);
  assert.equal(wrongRole.registry_recommendations[0]?.evidence?.requested_agent_id, "safe-reviewer-terra");
  assert.match(wrongRole.registry_recommendations[0]?.warnings.join(" ") || "", /does not match the Architect role/u);
  assert.equal(wrongRole.validation.passed, false);
});

test("local_semantic_v1 dag draft keeps template recommendation and draft source aligned after rerank", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedRegistry();
  seedTemplate(
    buildPublishedTemplate({
      template_id: "generic-template",
      name: "General Follow Up",
      description: "Need followup note for customer outreach",
      metadata: { domain: "customer" },
    }),
  );
  seedTemplate(
    buildPublishedTemplate({
      template_id: "content-template",
      name: "Content Studio",
      description: "Write article and social post content",
      metadata: { domain: "content" },
      nodes: [
        {
          id: "node_writer",
          name: "Writer Task",
          type: "agent_task",
          agent_profile: "content-writer",
          allowed_skills: ["copy-writing"],
          config: {},
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 600,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );

  const result = await generateDagDraft({
    intent: "Write a social post content draft",
    inputs: { goal: "Write a social post content draft" },
  });
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result.planner_context.draft_strategy, "template_variant");
  assert.equal(result.template_recommendation?.selected_template.template_id, "content-template");
  assert.equal(result.planner_context.source_template_id, "content-template");
  assert.equal(result.draft_template.metadata?.planner_source_template_id, "content-template");
  assert.equal(result.draft_template.metadata?.planner_source_template_selected_by, "template_selection");
  assert.equal(result.registry_recommendations[0]?.agent_id, "content-writer");

  clearProviderEnv();
});

test("rule_based dag draft respects preferred subagent profile order for registry synthesis", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    description: "Research investigation analysis",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research"],
  });
  seedSkill({
    skill_id: "writing-skill",
    name: "Writing Skill",
    description: "Draft write article content",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Investigate and analyze",
    default_skills: ["research-skill"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Draft content and summaries",
    default_skills: ["writing-skill"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft(
    {
      intent: "Do something abstract without published templates",
      inputs: { goal: "Abstract goal" },
      max_agent_nodes: 1,
    },
    {
      preferredAgentIds: ["writer-agent"],
    },
  );
  assert.equal(result.planner_context.provider_id, "rule_based_v1");
  assert.deepEqual(result.planner_context.preferred_agent_ids, ["writer-agent"]);
  assert.equal(result.registry_recommendations[0]?.agent_id, "writer-agent");
  assert.deepEqual(result.registry_recommendations[0]?.allowed_tools, ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob", "workspace_apply_operations"]);
  assert.deepEqual(result.draft_template.nodes[0]?.config?.allowed_tools, ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob", "workspace_apply_operations"]);
  assert.equal(result.registry_recommendations[0]?.evidence?.preferred_rank, 0);
  assert.ok((result.registry_recommendations[0]?.evidence?.profile_token_score || 0) >= 0);
});

test("local_semantic_v1 preferred subagent does not hide a stronger single-node domain fit", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    description: "Research investigation analysis report",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research"],
  });
  seedSkill({
    skill_id: "writing-skill",
    name: "Writing Skill",
    description: "Write article copy content",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Research investigator",
    default_skills: ["research-skill"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Content writer",
    default_skills: ["writing-skill"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft(
    {
      intent: "帮我做调研分析报告",
      inputs: { goal: "做调研分析报告" },
      max_agent_nodes: 1,
    },
    {
      providerId: "local_semantic_v1",
      preferredAgentIds: ["writer-agent"],
    },
  );
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.deepEqual(result.planner_context.preferred_agent_ids, ["writer-agent"]);
  assert.equal(result.registry_recommendations[0]?.agent_id, "research-agent");
  assert.deepEqual(result.registry_recommendations[0]?.allowed_tools, ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob", "search"]);
  assert.deepEqual(result.draft_template.nodes[0]?.config?.allowed_tools, ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob", "search"]);
  assert.ok(result.registry_recommendations[0]?.evidence?.matched_domains?.includes("research"));
  assert.equal(result.registry_recommendations[0]?.evidence?.preferred_rank, null);

  clearProviderEnv();
});

test("local_semantic_v1 still uses a preferred subagent when it matches the intent domain", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    description: "Research investigation analysis report",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research"],
  });
  seedSkill({
    skill_id: "writing-skill",
    name: "Writing Skill",
    description: "Write article copy content",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Research investigator",
    default_skills: ["research-skill"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Content writer",
    default_skills: ["writing-skill"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft(
    {
      intent: "Write article copy content for a newsletter",
      inputs: { goal: "Write article copy content for a newsletter" },
      max_agent_nodes: 1,
    },
    {
      providerId: "local_semantic_v1",
      preferredAgentIds: ["writer-agent"],
    },
  );
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.deepEqual(result.planner_context.preferred_agent_ids, ["writer-agent"]);
  assert.equal(result.registry_recommendations[0]?.agent_id, "writer-agent");
  assert.deepEqual(result.registry_recommendations[0]?.allowed_tools, ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob", "workspace_apply_operations"]);
  assert.deepEqual(result.draft_template.nodes[0]?.config?.allowed_tools, ["workspace_list", "workspace_read_text", "workspace_search", "workspace_glob", "workspace_apply_operations"]);
  assert.equal(result.registry_recommendations[0]?.evidence?.preferred_rank, 0);

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis breaks same-domain ties with token fit and readiness", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    description: "Research analysis reporting",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research", "analysis"],
  });
  seedAgentProfile({
    profile_id: "research-generic",
    name: "Research Generic",
    description: "General research support",
    default_skills: ["research-skill"],
    allowed_tools: ["read"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "research-analyst",
    name: "Research Analyst",
    description: "Competitive analysis and reporting specialist",
    default_skills: ["research-skill"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });

  const result = await generateDagDraft({
    intent: "Need competitive analysis research report",
    inputs: { goal: "Competitive analysis research report" },
    max_agent_nodes: 1,
  });
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result.registry_recommendations[0]?.agent_id, "research-analyst");
  assert.match(result.registry_recommendations[0]?.reason || "", /Token fit/);
  assert.ok((result.registry_recommendations[0]?.evidence?.domain_overlap_score || 0) > 0);
  assert.ok(result.registry_recommendations[0]?.evidence?.matched_domains?.includes("research"));

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis uses token-ranked skills within a matched domain", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "generic-research",
    name: "Generic Research",
    description: "Research summary work",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research"],
  });
  seedSkill({
    skill_id: "competitor-analysis",
    name: "Competitor Analysis",
    description: "Competitive analysis competitor benchmarking report",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research", "competitor", "analysis"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Research investigations and reporting",
    default_skills: ["generic-research"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });

  const result = await generateDagDraft({
    intent: "Need a competitor analysis report",
    inputs: { goal: "Competitor analysis report" },
    max_agent_nodes: 1,
  });
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result.registry_recommendations[0]?.agent_id, "research-agent");
  assert.ok(
    result.registry_recommendations[0]?.skill_ids.includes("competitor-analysis"),
    `expected competitor-analysis in ${JSON.stringify(result.registry_recommendations[0]?.skill_ids)}`,
  );
  assert.ok(
    result.draft_template.nodes[0]?.allowed_skills.includes("competitor-analysis"),
    `expected competitor-analysis in node skills ${JSON.stringify(result.draft_template.nodes[0]?.allowed_skills)}`,
  );

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis excludes agents with denied or unavailable locked skills", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "backend-fix",
    name: "Backend Fix",
    description: "Backend bug fix repair",
    category: "coding",
    allowed_tools: ["read", "write"],
    tags: ["coding", "bug", "fix"],
  });
  seedSkill({
    skill_id: "code-review",
    name: "Code Review",
    description: "Backend bug review audit signoff",
    category: "coding",
    allowed_tools: ["read"],
    tags: ["coding", "review", "audit"],
  });
  seedAgentProfile({
    profile_id: "restricted-reviewer",
    name: "Restricted Reviewer",
    description: "Backend bug review specialist",
    default_skills: ["backend-fix", "code-review", "missing-review-default"],
    disallowed_skills: ["code-review"],
    allowed_tools: ["read", "write"],
    policy_tags: ["coding"],
  });
  seedAgentProfile({
    profile_id: "backend-fixer",
    name: "Backend Fixer",
    description: "Backend bug fix specialist",
    default_skills: ["backend-fix"],
    allowed_tools: ["read", "write"],
    policy_tags: ["coding"],
  });

  const result = await generateDagDraft({
    intent: "Need backend bug review",
    inputs: { goal: "Need backend bug review" },
    max_agent_nodes: 2,
  });
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result.registry_recommendations[0]?.agent_id, "backend-fixer");
  const restricted = result.registry_recommendations.find(
    (recommendation) => recommendation.agent_id === "restricted-reviewer",
  );
  assert.equal(restricted, undefined);

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis spreads multi-domain intents across distinct domain coverage", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "research-analysis",
    name: "Research Analysis",
    description: "Competitive research analysis reporting",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research", "analysis", "competitor"],
  });
  seedSkill({
    skill_id: "research-summary",
    name: "Research Summary",
    description: "Research summary report synthesis",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research", "summary"],
  });
  seedSkill({
    skill_id: "approval-review",
    name: "Approval Review",
    description: "Approval review audit signoff gate",
    category: "review",
    allowed_tools: ["read"],
    tags: ["review", "approval", "audit"],
  });
  seedAgentProfile({
    profile_id: "research-lead",
    name: "Research Lead",
    description: "Competitive analysis and research reporting specialist",
    default_skills: ["research-analysis"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "research-support",
    name: "Research Support",
    description: "Research summary support specialist",
    default_skills: ["research-summary"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "review-approver",
    name: "Review Approver",
    description: "Approval review and audit signoff specialist",
    default_skills: ["approval-review"],
    allowed_tools: ["read"],
    policy_tags: ["review"],
  });

  const result = await generateDagDraft({
    intent: "Need competitive research plus approval review signoff",
    inputs: { goal: "Need competitive research plus approval review signoff" },
    max_agent_nodes: 2,
  });
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result.registry_recommendations.length, 2);
  assert.equal(result.registry_recommendations[0]?.agent_id, "review-approver");
  assert.equal(result.registry_recommendations[1]?.agent_id, "research-lead");
  assert.ok(hasDraftEdge(result, result.registry_recommendations[1]?.node_id, result.registry_recommendations[0]?.node_id));
  assert.ok(hasDraftEdge(result, result.registry_recommendations[0]?.node_id, "node_end"));
  assert.deepEqual(result.registry_recommendations[0]?.skill_ids, ["approval-review"]);
  assert.ok(
    !result.registry_recommendations[0]?.skill_ids.includes("research-analysis"),
    `review recommendation should not borrow research skills: ${JSON.stringify(result.registry_recommendations[0]?.skill_ids)}`,
  );
  assert.deepEqual(result.registry_recommendations[1]?.skill_ids, ["research-analysis", "research-summary"]);
  assert.ok(
    !result.registry_recommendations[1]?.skill_ids.includes("approval-review"),
    `research recommendation should not borrow review skills: ${JSON.stringify(result.registry_recommendations[1]?.skill_ids)}`,
  );
  assert.deepEqual(result.registry_recommendations[1]?.evidence?.coverage_domains, ["research"]);
  assert.match(
    result.registry_recommendations[1]?.reason || "",
    /Selected to cover remaining domain\(s\): Research and analysis/i,
  );

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis orders research before content in the DAG", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "research-analysis",
    name: "Research Analysis",
    description: "Research analysis report",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research", "analysis"],
  });
  seedSkill({
    skill_id: "article-writing",
    name: "Article Writing",
    description: "Write article content copy",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content", "write"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Research analysis specialist",
    default_skills: ["research-analysis"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Article content writer",
    default_skills: ["article-writing"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft({
    intent: "Need research analysis and write article content",
    inputs: { goal: "Need research analysis and write article content" },
    max_agent_nodes: 2,
  });
  const research = result.registry_recommendations.find((item) => item.agent_id === "research-agent");
  const writer = result.registry_recommendations.find((item) => item.agent_id === "writer-agent");
  assert.equal(result.planner_context.provider_id, "local_semantic_v1");
  assert.ok(research, "research recommendation expected");
  assert.ok(writer, "writer recommendation expected");
  assert.ok(hasDraftEdge(result, research?.node_id, writer?.node_id));
  assert.ok(hasDraftEdge(result, writer?.node_id, "node_end"));
  assert.equal(result.draft_template.metadata?.planner_dag_shape, "domain_ordered");

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis keeps peer execution domains parallel", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "backend-fix",
    name: "Backend Fix",
    description: "Backend bug fix coding",
    category: "coding",
    allowed_tools: ["read", "write"],
    tags: ["coding", "bug", "fix"],
  });
  seedSkill({
    skill_id: "article-writing",
    name: "Article Writing",
    description: "Write article content copy",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content", "write"],
  });
  seedAgentProfile({
    profile_id: "backend-agent",
    name: "Backend Agent",
    description: "Backend bug fix specialist",
    default_skills: ["backend-fix"],
    allowed_tools: ["read", "write"],
    policy_tags: ["coding"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Article content writer",
    default_skills: ["article-writing"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft({
    intent: "Need backend bug fix and article content draft",
    inputs: { goal: "Need backend bug fix and article content draft" },
    max_agent_nodes: 2,
  });
  const backend = result.registry_recommendations.find((item) => item.agent_id === "backend-agent");
  const writer = result.registry_recommendations.find((item) => item.agent_id === "writer-agent");
  assert.ok(backend, "backend recommendation expected");
  assert.ok(writer, "writer recommendation expected");
  assert.ok(hasDraftEdge(result, backend?.node_id, "node_end"));
  assert.ok(hasDraftEdge(result, writer?.node_id, "node_end"));
  assert.ok(!hasDraftEdge(result, backend?.node_id, writer?.node_id));
  assert.ok(!hasDraftEdge(result, writer?.node_id, backend?.node_id));

  clearProviderEnv();
});

test("local_semantic_v1 registry synthesis adds an explicit review gate when policy requires review", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedSkill({
    skill_id: "article-writing",
    name: "Article Writing",
    description: "Write article content copy",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content", "write"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Article content writer",
    default_skills: ["article-writing"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft(
    {
      intent: "Write article content",
      inputs: { goal: "Write article content" },
      max_agent_nodes: 1,
    },
    {
      providerId: "local_semantic_v1",
      requireReview: true,
    },
  );
  const task = result.registry_recommendations[0];
  const reviewGate = result.draft_template.nodes.find((node) => node.id === "node_review_gate");
  assert.equal(result.planner_context.require_review, true);
  assert.equal(result.draft_template.metadata?.planner_require_review, true);
  assert.equal(result.draft_template.metadata?.planner_dag_shape, "domain_ordered_with_review_gate");
  assert.equal(reviewGate?.type, "approval");
  assert.equal(reviewGate?.approval_kind, "human_review");
  assert.ok(hasDraftEdge(result, task?.node_id, "node_review_gate"));
  assert.ok(hasDraftEdge(result, "node_review_gate", "node_end"));
  assert.equal(result.validation.passed, true);

  clearProviderEnv();
});

test("rule_based dag draft uses policy max_agent_nodes as a ceiling and require_review", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedSkill({
    skill_id: "research-skill",
    name: "Research Skill",
    description: "Research investigation analysis",
    category: "research",
    allowed_tools: ["read", "search"],
    tags: ["research"],
  });
  seedSkill({
    skill_id: "writing-skill",
    name: "Writing Skill",
    description: "Draft write content",
    category: "content",
    allowed_tools: ["read", "write"],
    tags: ["content"],
  });
  seedAgentProfile({
    profile_id: "research-agent",
    name: "Research Agent",
    description: "Investigate and analyze",
    default_skills: ["research-skill"],
    allowed_tools: ["read", "search"],
    policy_tags: ["research"],
  });
  seedAgentProfile({
    profile_id: "writer-agent",
    name: "Writer Agent",
    description: "Draft content and summaries",
    default_skills: ["writing-skill"],
    allowed_tools: ["read", "write"],
    policy_tags: ["content"],
  });

  const result = await generateDagDraft(
    {
      intent: "Do something abstract without published templates",
      inputs: { goal: "Abstract goal" },
    },
    {
      defaultMaxAgentNodes: 2,
      requireReview: true,
    },
  );
  assert.equal(result.planner_context.provider_id, "rule_based_v1");
  assert.equal(result.planner_context.default_max_agent_nodes, 2);
  assert.equal(result.planner_context.require_review, true);
  assert.equal(result.registry_recommendations.length, 2);
  assert.equal(result.draft_template.nodes.length, 3);
  assert.equal(result.draft_template.metadata?.planner_require_review, true);
});

test("local_semantic_v1 can disable domain rerank via preferDomainMatch false", async () => {
  resetTestRoot();
  clearProviderEnv();
  seedRegistry();
  seedCodingTemplate();
  seedContentTemplate();
  const ruleResult = await recommendTemplate("鍐欎竴绡囧皬绾功鏂囨");

  const result = await recommendTemplate(
    "甯垜鍐欎竴绡囧皬绾功鏂囨锛岄厤涓€寮犳捣鎶?",
    {
      providerId: "local_semantic_v1",
      preferDomainMatch: false,
    },
  );
  assert.ok(result, "recommendation expected");
  assert.ok(ruleResult, "rule-based recommendation expected");
  assert.equal(result?.planner_context.provider_id, "local_semantic_v1");
  assert.equal(result?.planner_context.prefer_domain_match, false);
  assert.equal(result?.selected_template.template_id, ruleResult?.selected_template.template_id);
});

test("local_semantic_v1 prefers metadata-claimed domain over textual cue match", async () => {
  resetTestRoot();
  setProviderEnv("local_semantic_v1");
  seedRegistry();
  // Tight, metadata-self-declared research template.
  seedTemplate(
    buildPublishedTemplate({
      template_id: "research-tight",
      name: "Research Tight",
      description: "Research and analysis report",
      metadata: { domain: "research" },
    }),
  );
  // Loose template that does not self-declare a known domain but happens to
  // surface research cues through node profile / skill text.
  seedTemplate(
    buildPublishedTemplate({
      template_id: "research-loose",
      name: "Research Loose",
      description: "Generic chain backed by research workers",
      metadata: { domain: "demo" },
      nodes: [
        {
          id: "node_research",
          name: "Research Step",
          type: "agent_task",
          agent_profile: "research-analyst",
          allowed_skills: ["competitive-research"],
          config: {},
          retry_policy: { max_attempts: 1, backoff_seconds: 5 },
          timeout_seconds: 600,
          parallelism: 1,
          approval_kind: null,
          human_input_schema: null,
        },
      ],
    }),
  );

  const result = await recommendTemplate("帮我做一个竞品调研报告");
  assert.ok(result, "recommendation expected");
  assert.equal(result?.planner_context.provider_id, "local_semantic_v1");
  // The metadata-claimed template must beat the textual-cue template even
  // though both end up matching the research domain.
  assert.equal(
    result?.selected_template.template_id,
    "research-tight",
    "metadata.domain claim should outrank textual cue match on tie",
  );

  clearProviderEnv();
});

test("provider registry contains rule_based and local_semantic", () => {
  assert.equal(ruleBasedPlannerProvider.id, "rule_based_v1");
  assert.equal(localSemanticPlannerProvider.id, "local_semantic_v1");
});
