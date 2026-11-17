import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractWebDocument } from "../src/web-document-reader.js";
import { zipSync, strToU8 } from "fflate";
import { fetchWeb, searchWeb, setWebRequestForTests } from "../src/web-capabilities.js";

function pdfFixture(): Buffer {
  const stream = "BT /F1 12 Tf 30 100 Td (Age P3 P50 P97) Tj 0 -20 Td (48 94.9 103.3 111.7) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let body = "%PDF-1.4\n"; const offsets = [0];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(body)); body += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const start = Buffer.byteLength(body);
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(body);
}

test("document parser retries a process crash once without accepting its output or retrying malformed content", async () => {
  const launch = (source: string) => spawn(process.execPath, ["-e", source], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  let attempts = 0;
  const parsed = await extractWebDocument(pdfFixture(), "pdf", () => {
    attempts++;
    return attempts === 1
      ? launch('process.once("message",()=>{process.send({ok:true,content:"untrusted crashed output",truncated:false},()=>process.exit(42))})')
      : spawn(process.execPath, [fileURLToPath(new URL("../src/web-document-extractor.mjs", import.meta.url))], { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  });
  assert.equal(attempts, 2);
  assert.match(parsed.content, /103\.3/u);
  assert.doesNotMatch(parsed.content, /untrusted/u);
  attempts = 0;
  await assert.rejects(extractWebDocument(pdfFixture(), "pdf", () => { attempts++; return launch('process.once("message",()=>process.exit(42))'); }), { code: "web_document_unreadable" });
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(extractWebDocument(pdfFixture(), "pdf", () => { attempts++; return launch('process.once("message",()=>process.send({ok:false},()=>process.disconnect()))'); }), { code: "web_document_unreadable" });
  assert.equal(attempts, 1);
});

test("web fetch reads PDF table text and XLSX cells without Docker or document execution", async () => {
  const workbook = zipSync({
    "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Boys" r:id="rId1"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    "xl/sharedStrings.xml": strToU8('<sst><si><t>Age</t></si></sst>'),
    "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>P50</t></is></c></row><row><c r="A2"><v>48</v></c><c r="B2"><v>103.3</v></c><c r="D2"><f>WEBSERVICE("http://127.0.0.1/")</f><v>7</v></c></row></sheetData></worksheet>'),
  });
  setWebRequestForTests(async (input) => ({ url: String(input.url), status: 200, headers: { "content-type": String(input.url).endsWith("pdf") ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, body: String(input.url).endsWith("pdf") ? pdfFixture() : workbook }));
  try {
    for (const format of ["pdf", "xlsx"]) {
      const result = await fetchWeb({ url: `https://example.org/table.${format}`, format: "text", max_chars: 10000 });
      assert.equal(result.evidence_kind, "document");
      assert.equal(result.document_format, format);
      assert.match(String(result.content), /103\.3/u);
      assert.equal(result.truncated, false);
      if (format === "xlsx") {
        const focused = await fetchWeb({ url: `https://example.org/table.${format}`, format: "text", max_chars: 5, find: "103.3" });
        assert.equal(String(focused.content).includes("103.3"), false);
        assert.equal(focused.find_match, true);
        assert.match(String(focused.find_excerpt), /103\.3/u);
        assert.equal(focused.find_source_truncated, false);
        assert.equal(focused.find_representation, "text");
        assert.match(String(result.content), /D2: 7 \[cached formula value\]/u);
        assert.doesNotMatch(String(result.content), /127\.0\.0\.1|WEBSERVICE/u);
      }
    }
  } finally { setWebRequestForTests(null); }
});

test("document parser rejects malformed PDF and oversized expanded workbooks", async () => {
  const bomb = zipSync({ "xl/workbook.xml": strToU8("x".repeat(17 * 1024 * 1024)) });
  setWebRequestForTests(async (input) => ({ url: String(input.url), status: 200, headers: { "content-type": String(input.url).endsWith("pdf") ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, body: String(input.url).endsWith("pdf") ? Buffer.from("%PDF-invalid") : bomb }));
  try {
    for (const format of ["pdf", "xlsx"]) await assert.rejects(fetchWeb({ url: `https://example.org/bad.${format}`, format: "text", max_chars: 10000 }), (error: unknown) => (error as {code?: string}).code === "web_document_unreadable");
  } finally { setWebRequestForTests(null); }
});

test("repeated PDF parser startup and teardown does not crash its host", async () => {
  const { extractWebDocument } = await import("../src/web-document-reader.js");
  // Repeated native-module lifetimes reproduced a Windows access violation in
  // the former worker-thread parser, including without malformed input.
  for (let i = 0; i < 6; i++) {
    const [valid] = await Promise.all([
      extractWebDocument(pdfFixture(), "pdf"),
      assert.rejects(extractWebDocument(Buffer.from("%PDF-invalid"), "pdf"), { code: "web_document_unreadable" }),
    ]);
    assert.match(valid.content, /103\.3/u);
  }
});

test("web text retains real attachment URLs and distinguishes a link index from a table", async () => {
  setWebRequestForTests(async () => ({ url: "https://example.org/standards/", status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<html><body><main><p>Boys 48 months: <a href="../data/boys.pdf">PDF</a> | <a href="/data/boys.xlsx">Excel</a></p><a href="javascript:alert(1)">bad</a></main></body></html>') }));
  try {
    const result = await fetchWeb({ url: "https://example.org/standards/", format: "text", max_chars: 10000 });
    assert.match(String(result.content), /https:\/\/example.org\/data\/boys.pdf/u);
    assert.deepEqual(result.links, [{ text: "PDF", url: "https://example.org/data/boys.pdf" }, { text: "Excel", url: "https://example.org/data/boys.xlsx" }]);
    assert.equal(result.evidence_kind, "link_index");
    assert.doesNotMatch(JSON.stringify(result), /javascript:/u);
  } finally { setWebRequestForTests(null); }
});

test("automatic search falls back on an empty engine and unwraps Bing redirects", async () => {
  const prior = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  const brave = process.env.BRAVE_SEARCH_API_KEY, tavily = process.env.TAVILY_API_KEY;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "auto";
  delete process.env.BRAVE_SEARCH_API_KEY; delete process.env.TAVILY_API_KEY;
  const calls: string[] = [];
  setWebRequestForTests(async (input) => {
    const url = String(input.url); calls.push(url);
    return { url, status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(url.includes("bing.com") ? '<html><body>No results found</body></html>' : '<html><div class="result"><a class="result__a" href="https://example.org/table">Official table</a><div class="result__snippet">Source data</div></div></html>') };
  });
  try {
    const result = await searchWeb("official table", 3);
    assert.equal(result.provider, "duckduckgo");
    assert.equal(result.search_status, "results");
    assert.equal(calls.length, 2);
    process.env.MY_MATE_WEB_SEARCH_PROVIDER = "bing";
    setWebRequestForTests(async () => ({ url: "https://www.bing.com/search", status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(`<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${Buffer.from("https://example.org/table").toString("base64url")}">Official table</a></h2></li>`) }));
    const decoded = await searchWeb("official table", 3);
    assert.equal((decoded.results as Array<{url: string}>)[0].url, "https://example.org/table");
  } finally {
    setWebRequestForTests(null);
    for (const [key, value] of [["MY_MATE_WEB_SEARCH_PROVIDER", prior], ["BRAVE_SEARCH_API_KEY", brave], ["TAVILY_API_KEY", tavily]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
});

test("search challenge is an explicit unavailable result, not a successful empty search", async () => {
  const prior = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "bing";
  setWebRequestForTests(async () => ({ url: "https://www.bing.com/search", status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<html><title>Verify you are human</title><form id="captcha">Please complete the challenge</form></html>') }));
  try {
    const result = await searchWeb("official data", 3);
    assert.equal(result.search_status, "unavailable");
    assert.equal(result.ok, false);
    assert.equal(result.code, "web_search_unavailable");
  } finally { setWebRequestForTests(null); if (prior === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER; else process.env.MY_MATE_WEB_SEARCH_PROVIDER = prior; }
});

test("attachment links survive more than 100 navigation and generic links", async () => {
  const links = Array.from({ length: 120 }, (_, i) => `<a href="/topic/${i}">Topic ${i}</a>`).join("");
  setWebRequestForTests(async () => ({ url: "https://example.org/standards/", status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(`<html><body><header>${links}</header><main>${links}<p><a href="/boys.pdf">Simplified field table</a></p></main></body></html>`) }));
  try {
    const result = await fetchWeb({ url: "https://example.org/standards/", format: "text", max_chars: 10000 });
    assert.equal((result.links as unknown[]).length, 100);
    assert.deepEqual((result.links as unknown[])[0], { text: "Simplified field table", url: "https://example.org/boys.pdf" });
    assert.match(String(result.content), /https:\/\/example.org\/boys.pdf/u);
    assert.equal(result.evidence_kind, "link_index");
  } finally { setWebRequestForTests(null); }
});

test("numeric-only search overlap does not pass as source evidence", async () => {
  const prior = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "bing";
  setWebRequestForTests(async () => ({ url: "https://www.bing.com/search", status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<li class="b_algo"><h2><a href="https://example.org/4">4 - Wikipedia</a></h2><div class="b_caption"><p>4 is the natural number following 3.</p></div></li>') }));
  try {
    const result = await searchWeb("4岁男孩 官方身高百分位表", 3);
    assert.equal(result.search_status, "unavailable");
    assert.equal(result.ok, false);
    assert.equal(result.code, "web_search_unavailable");
    assert.deepEqual(result.results, []);
    assert.equal((result.attempts as Array<{ status: string }>)[0].status, "unrelated_results");
  } finally { setWebRequestForTests(null); if (prior === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER; else process.env.MY_MATE_WEB_SEARCH_PROVIDER = prior; }
});

test("Chinese research queries retain English source results", async () => {
  const prior = process.env.MY_MATE_WEB_SEARCH_PROVIDER;
  process.env.MY_MATE_WEB_SEARCH_PROVIDER = "bing";
  setWebRequestForTests(async () => ({ url: "https://www.bing.com/search", status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<li class="b_algo"><h2><a href="https://example.org/standards">Child growth standards</a></h2><div class="b_caption"><p>Height-for-age boys simplified field tables</p></div></li>') }));
  try {
    const result = await searchWeb("4岁男孩 官方身高百分位表", 3);
    assert.equal(result.search_status, "results");
    assert.equal(result.result_count, 1);
  } finally { setWebRequestForTests(null); if (prior === undefined) delete process.env.MY_MATE_WEB_SEARCH_PROVIDER; else process.env.MY_MATE_WEB_SEARCH_PROVIDER = prior; }
});

test("CSV sources retain rows and table evidence metadata", async () => {
  setWebRequestForTests(async () => ({ url: "https://example.org/table.csv", status: 200, headers: { "content-type": "text/csv; charset=utf-8" }, body: Buffer.from("Age,P50\n48,103.3\n") }));
  try {
    const result = await fetchWeb({ url: "https://example.org/table.csv", format: "text", max_chars: 1000 });
    assert.equal(result.evidence_kind, "table");
    assert.equal(result.content, "Age,P50\n48,103.3\n");
    assert.equal(result.truncated, false);
  } finally { setWebRequestForTests(null); }
});
