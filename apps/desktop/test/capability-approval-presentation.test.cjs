const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createCapabilityApprovalPresentation,
  redactedCapabilityArguments,
} = require("../src/capability-approval-presentation.cjs");

test("presentation approval describes the output and validation instead of exposing slides as JSON", () => {
  const approval = createCapabilityApprovalPresentation({
    capabilityId: "presentation_create",
    riskLevel: "T2",
    arguments: {
      output_name: "china-saas-research.pptx",
      title: "2025 China SaaS research",
      presentation: {
        minimum_chart_count: 4,
        slides: [
          { layout: "title", title: "Opening" },
          { layout: "chart", title: "Market size" },
          { layout: "chart", title: "Segments" },
        ],
      },
    },
  });

  assert.equal(approval.action, "Create and verify a PowerPoint presentation");
  assert.match(approval.description, /editable PowerPoint/u);
  assert.deepEqual(approval.fields, [
    ["Output file", "china-saas-research.pptx"],
    ["Presentation", "2025 China SaaS research"],
    ["Slides", "3 slides"],
    ["Quality checks", "Render every slide and verify at least 4 editable charts"],
  ]);
  assert.match(approval.technicalDetails, /"slides"/u);
});

test("technical details redact secrets before the user can expand them", () => {
  const redacted = redactedCapabilityArguments({ api_key: "secret-value", nested: { accessToken: "also-secret" } });
  assert.deepEqual(redacted, { api_key: "[redacted]", nested: { accessToken: "[redacted]" } });
});
