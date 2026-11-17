import assert from "node:assert/strict";
import test from "node:test";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

test("memory suggestions remain behind one closed disclosure with a management entry", () => {
  const state = createStudioState({ memory: { recommendations: { recommendations: [{
    recommendation_id: "rec-1", application_state: "available", summary: "Use evidence in engineering reports.", reason: "Related project preference",
  }] } } });
  const { fns } = createAppRenderHarness({ state, functions: ["renderTaskMemoryRecommendationContent"] });
  const html = fns.renderTaskMemoryRecommendationContent();
  assert.match(html, /<details\b(?![^>]*\bopen\b)/u);
  assert.match(html, /<summary[^>]*>Memory<\/summary>/u);
  assert.match(html, /data-nav="memory"/u);
  assert.match(html, /Use evidence in engineering reports/u);
});

test("automatic low-risk create proposals do not inflate Inbox while explicit and consequential reviews remain", () => {
  const state = createStudioState({ inbox: { approvals: [], humanInputs: [], alerts: [], notifications: [], memoryCandidates: [
    { candidate_id: "auto", operation: "create", risk: "low", autonomy_mode: "assisted", proposed_by: "agent:background-review" },
    { candidate_id: "correction", operation: "update", risk: "medium", proposed_by: "agent:background-review" },
    { candidate_id: "explicit", operation: "create", risk: "low", autonomy_mode: "review_first", proposed_by: "agent:background-review" },
  ] } });
  const { fns } = createAppRenderHarness({ state, functions: ["getInboxOpenCount"], globals: {
    workspaceReviewController: { getOpenCount: () => 0 },
  } });
  assert.equal(fns.getInboxOpenCount(), 2);
});
