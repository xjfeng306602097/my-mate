// Isolated Electron acceptance entrypoint. The implementation remains in the
// final acceptance harness so its CDP-only UI mutations and GET-only API
// assertions stay shared with the recorded scenario.
if (!process.env.MY_MATE_FINAL_DAG_FIXTURE_URL) {
  throw new Error("MY_MATE_FINAL_DAG_FIXTURE_URL must point to the deterministic DAG fixture.");
}

process.env.MY_MATE_FINAL_DAG_STUDIO_URL ||= "http://127.0.0.1:19464";
process.env.MY_MATE_FINAL_DAG_GATEWAY_URL ||= "http://127.0.0.1:19463";
process.env.MY_MATE_FINAL_DAG_CDP_URL ||= "http://127.0.0.1:19465";
process.env.MY_MATE_FINAL_DAG_OUT ||= "tmp/desktop-harness-acceptance/final-0917/evidence";

await import("./desktop-natural-language-dag-e2e.mjs");
