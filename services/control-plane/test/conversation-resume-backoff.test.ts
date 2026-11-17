import assert from "node:assert/strict";
import test from "node:test";
import { conversationResumeBackoffMs } from "../src/conversation-resume-backoff.js";

test("automatic retries after a model-service outage wait longer each time (docs/146 U-05)", () => {
  const previous = process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS;
  try {
    delete process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 8].map(conversationResumeBackoffMs), [500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
    process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS = "0";
    assert.equal(conversationResumeBackoffMs(3), 0);
    process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS = "250";
    assert.equal(conversationResumeBackoffMs(2), 500);
  } finally {
    if (previous === undefined) delete process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS;
    else process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS = previous;
  }
});
