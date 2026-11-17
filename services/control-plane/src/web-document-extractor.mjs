// Parse downloaded bytes only, off the Control Plane event loop. No document
// scripts, macros, external links, fonts or workbook formulas are executed.
import { unzipSync } from "fflate";
import { DOMParser } from "linkedom";

const limit = 100_000;
function spreadsheet(bytes) {
  let expanded = 0;
  const files = unzipSync(bytes, { filter(entry) {
    expanded += entry.originalSize;
    if (expanded > 16 * 1024 * 1024) throw new Error("Workbook expanded data exceeds 16 MiB.");
    return /^xl\/(?:workbook.xml|_rels\/workbook.xml.rels|sharedStrings.xml|worksheets\/[^/]+.xml)$/u.test(entry.name);
  } });
  const xml = (name) => {
    const text = files[name] ? new TextDecoder().decode(files[name]) : "";
    if (/<!DOCTYPE|<!ENTITY/iu.test(text)) throw new Error("XML document types and entities are not supported.");
    return new DOMParser().parseFromString(text || "<empty/>", "text/xml");
  };
  if (!files["xl/workbook.xml"]) throw new Error("Workbook metadata is missing.");
  const strings = [...xml("xl/sharedStrings.xml").querySelectorAll("si")].map((si) => [...si.querySelectorAll("t")].map((t) => t.textContent).join(""));
  const relations = new Map([...xml("xl/_rels/workbook.xml.rels").querySelectorAll("Relationship")].filter((r) => r.getAttribute("TargetMode") !== "External").map((r) => [r.getAttribute("Id"), r.getAttribute("Target")]));
  let content = "", truncated = false, rows = 0;
  outer: for (const sheet of [...xml("xl/workbook.xml").querySelectorAll("sheet")]) {
    const target = relations.get(sheet.getAttribute("r:id")) || "";
    const name = target.startsWith("/xl/") ? target.slice(1) : `xl/${target}`;
    if (!/^xl\/worksheets\/[^/]+\.xml$/u.test(name) || !files[name]) throw new Error("Worksheet is missing or has an unsupported relationship.");
    content += `\n## Sheet: ${sheet.getAttribute("name") || "Sheet"}\n`;
    for (const row of [...xml(name).querySelectorAll("row")]) {
      const cells = [...row.querySelectorAll("c")].map((cell) => {
        const type = cell.getAttribute("t"), raw = cell.querySelector("v")?.textContent || "";
        const value = type === "s" ? strings[Number(raw)] || "" : type === "inlineStr" ? [...cell.querySelectorAll("t")].map((t) => t.textContent).join("") : raw;
        return `${cell.getAttribute("r") || "cell"}: ${value}${cell.querySelector("f") ? " [cached formula value]" : ""}`;
      });
      if (content.length + cells.join(" | ").length > limit || rows >= 10_000) { truncated = true; break outer; }
      content += `${cells.join(" | ")}\n`; rows++;
    }
  }
  if (!rows) throw new Error("Workbook has no readable rows.");
  return { content: content.slice(0, limit), truncated, rows };
}

async function pdf(bytes) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: bytes, isEvalSupported: false, useWorkerFetch: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
  try {
    const document = await task.promise;
    let content = "", truncated = document.numPages > 50;
    for (let index = 1; index <= Math.min(document.numPages, 50); index++) {
      const page = await document.getPage(index);
      const text = await page.getTextContent();
      const lines = text.items.map((item) => "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "").join("");
      content += `\n## Page ${index}\n${lines}\n`;
      page.cleanup();
      if (content.length > limit) { truncated = true; content = content.slice(0, limit); break; }
    }
    if (!content.replace(/## Page \d+/gu, "").trim()) throw new Error("PDF has no extractable text; scanned documents require OCR.");
    return { content, truncated, pages: document.numPages };
  } finally { await task.destroy(); }
}

process.once("message", async ({ bytes: input, format }) => {
  try {
    const bytes = new Uint8Array(input);
    const result = format === "pdf" ? await pdf(bytes) : spreadsheet(bytes);
    process.send({ ok: true, ...result });
  } catch (error) {
    const parserError = ["InvalidPDFException", "PasswordException", "UnknownErrorException", "ReferenceError", "TypeError", "RangeError", "Error"].includes(error?.name) ? error.name : "Error";
    process.send({ ok: false, parser_error: parserError });
  // Let Node finish dispatching the first IPC message before closing its channel.
  } finally { setImmediate(() => process.disconnect()); }
});
