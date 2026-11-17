const SENSITIVE_ARGUMENT_KEY = /(?:password|secret|token|api.?key|credential|authorization|cookie)/iu;

function redactedCapabilityArguments(value, depth = 0) {
  if (depth > 3) return "[nested]";
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => redactedCapabilityArguments(item, depth + 1));
  if (!value || typeof value !== "object") {
    return typeof value === "string" && value.length > 240 ? `${value.slice(0, 240)}...` : value;
  }
  const output = {};
  for (const [key, child] of Object.entries(value).slice(0, 30)) {
    output[key] = SENSITIVE_ARGUMENT_KEY.test(key)
      ? "[redacted]"
      : redactedCapabilityArguments(child, depth + 1);
  }
  return output;
}

function text(value, fallback = "Not specified") {
  if (typeof value !== "string") return fallback;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (!normalized) return fallback;
  return normalized.length > 160 ? `${normalized.slice(0, 160)}…` : normalized;
}

function countPresentationCharts(slides) {
  if (!Array.isArray(slides)) return 0;
  return slides.filter((slide) => slide && typeof slide === "object" && (slide.layout === "chart" || slide.chart)).length;
}

function capabilityLabel(capabilityId) {
  return String(capabilityId || "action")
    .replace(/[_-]+/gu, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function createCapabilityApprovalPresentation({ capabilityId, riskLevel, arguments: rawArguments }) {
  const args = rawArguments && typeof rawArguments === "object" && !Array.isArray(rawArguments)
    ? rawArguments
    : {};
  const technicalDetails = JSON.stringify(redactedCapabilityArguments(args), null, 2).slice(0, 1800);
  const approval = {
    action: capabilityLabel(capabilityId),
    description: "Review the proposed action before My Mate continues this task.",
    fields: [],
    risk: riskLevel === "T3" ? "High risk — this action can make an irreversible change." : "Standard review — this action can create or change task output.",
    scope: "Your choice applies only to this one task action.",
    technicalDetails,
  };

  if (capabilityId === "presentation_create") {
    const presentation = args.presentation && typeof args.presentation === "object" && !Array.isArray(args.presentation)
      ? args.presentation
      : {};
    const slides = Array.isArray(presentation.slides) ? presentation.slides : [];
    const requestedCharts = Number.isInteger(presentation.minimum_chart_count) ? presentation.minimum_chart_count : 0;
    const detectedCharts = countPresentationCharts(slides);
    approval.action = "Create and verify a PowerPoint presentation";
    approval.description = "The Presentation Worker will create an editable PowerPoint file, render every slide, and save the validated result to this task.";
    approval.fields = [
      ["Output file", text(args.output_name, "A PowerPoint file")],
      ["Presentation", text(args.title || presentation.title, "Untitled presentation")],
      ["Slides", slides.length ? `${slides.length} slides` : "Slide count will be determined by the task"],
      ["Quality checks", requestedCharts > 0
        ? `Render every slide and verify at least ${requestedCharts} editable chart${requestedCharts === 1 ? "" : "s"}`
        : detectedCharts > 0
          ? `Render every slide and verify ${detectedCharts} editable chart${detectedCharts === 1 ? "" : "s"}`
          : "Render every slide and verify the presentation package"],
    ];
    return approval;
  }

  if (capabilityId === "document_create") {
    approval.action = "Create and verify a Word document";
    approval.description = "The Artifact Worker will create a Word document, render it for validation, and save the result to this task.";
    approval.fields = [
      ["Output file", text(args.output_name, "A Word document")],
      ["Document", text(args.title, "Untitled document")],
      ["Content", typeof args.content_markdown === "string" ? `${args.content_markdown.length.toLocaleString()} characters supplied` : "Task content"],
    ];
    return approval;
  }

  if (capabilityId === "spreadsheet_create") {
    const sheet = args.sheet && typeof args.sheet === "object" && !Array.isArray(args.sheet) ? args.sheet : {};
    const rows = Array.isArray(sheet.rows) ? sheet.rows.length : 0;
    approval.action = "Create a spreadsheet";
    approval.description = "The Artifact Worker will create an Excel workbook and save it to this task.";
    approval.fields = [
      ["Output file", text(args.output_name, "An Excel workbook")],
      ["Workbook", text(args.title, "Untitled workbook")],
      ["Sheet", text(sheet.name, "Sheet1")],
      ["Data", rows ? `${rows} row${rows === 1 ? "" : "s"}` : "Task data"],
    ];
    return approval;
  }

  if (capabilityId === "workspace_run_command") {
    const command = [text(args.command, "Command"), ...(Array.isArray(args.args) ? args.args.slice(0, 8).map((item) => text(String(item), "")) : [])]
      .filter(Boolean)
      .join(" ");
    approval.action = "Run a sandboxed command";
    approval.description = "My Mate will run the following command in this task's isolated workspace.";
    approval.fields = [
      ["Command", command],
      ["Network access", args.network === "public" ? "Public internet access for this command" : "No public network access requested"],
    ];
    return approval;
  }

  const genericFields = [
    ["Output file", args.output_name],
    ["Title", args.title],
    ["Operation", args.operation],
  ].filter(([, value]) => typeof value === "string" && value.trim()).map(([label, value]) => [label, text(value)]);
  approval.fields = genericFields.length ? genericFields : [["Action", capabilityLabel(capabilityId)]];
  return approval;
}

module.exports = {
  createCapabilityApprovalPresentation,
  redactedCapabilityArguments,
};
