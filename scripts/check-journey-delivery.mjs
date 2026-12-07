import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { contract: { type: "string" }, case: { type: "string" } } });
if (positionals.length !== 1 || (!values.contract && !values.case)) throw new Error("Pass --case <sample> or --contract <acceptance.json>, followed by <evidence.json>.");
const contract = values.contract ? JSON.parse(readFileSync(values.contract, "utf8"))
  : JSON.parse(readFileSync(new URL("./fixtures/journey-delivery-contracts.json", import.meta.url), "utf8"))[values.case];
if (!contract) throw new Error("Unknown delivery contract.");
const evidenceFile = path.resolve(positionals[0]);
const evidence = JSON.parse(readFileSync(evidenceFile, "utf8"));
const readOnlyReport = evidence.final_message?.text ?? evidence.last_ui_text ?? "";
const makeCheck = (id, passed) => ({ id, passed: passed === true });
const textChecks = Object.entries(contract.require_text || {}).map(([id, pattern]) =>
  makeCheck(id, new RegExp(pattern, "isu").test(readOnlyReport)));
const sourceChecks = Object.entries(contract.require_sources || {}).map(([id, domains]) =>
  makeCheck(id, (readOnlyReport.match(/https:\/\/[^\s<>)\]]+/gu) || []).some(value => {
    try { return domains.includes(new URL(value).hostname); } catch { return false; }
  })));

const fileChecks = Object.entries(contract.require_files || {}).map(([id, file]) => {
  try {
    if (path.basename(file) !== file) throw new Error("Expected a local evidence file name");
    const bytes = readFileSync(path.join(path.dirname(evidenceFile), file));
    const receipt = evidence[id];
    return makeCheck(id, receipt?.http_status === 200 && bytes.length === receipt.bytes &&
      createHash("sha256").update(bytes).digest("hex") === receipt.sha256 &&
      (!file.endsWith(".pdf") || bytes.subarray(0, 5).toString() === "%PDF-"));
  } catch { return makeCheck(id, false); }
});

const content = [...textChecks, ...sourceChecks];
if (!content.length) throw new Error("The contract needs at least one content check.");
const completed = evidence.last_state?.session === "completed" && evidence.last_state?.dag === "completed" ||
  evidence.last_state?.session_status === "completed" || evidence.last_state?.status === "completed" || evidence.delivery?.status === "full";
const downloadable = fileChecks.length ? fileChecks.every(item => item.passed) : null;
const contentPassed = content.every(item => item.passed);
const result = { task: contract.id, completion_observed: Boolean(completed), files_verified: downloadable,
  content_verified: contentPassed, checks: [...content, ...fileChecks],
  delivery_verified: Boolean(completed && contentPassed && downloadable !== false) };
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.delivery_verified ? 0 : 1;
