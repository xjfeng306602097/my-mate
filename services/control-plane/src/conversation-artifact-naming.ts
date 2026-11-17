import path from "node:path";

import { conversationFileRequestLead, requestedOutputFileName, type ConversationFileDeliverableIntent } from "./conversation-file-deliverable-intent.js";

import { listSessionAttachments } from "./session-attachment-store.js";

import type { SessionRecord } from "./types.js";

import { isPlainObject } from "./utils.js";



export const FILE_DELIVERABLE_ACTION_PATTERN =
  /(?:\u751f\u6210|\u5bfc\u51fa|\u5bfc\u51fa\u6765|\u4e0b\u8f7d|\u4fdd\u5b58|\u521b\u5efa|\u5199\u6210|\u505a\u6210|create|generate|export|download|save|write)[\s\S]{0,160}(?:\u6587\u4ef6|\u6587\u6863|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\u4ee3\u7801|\u811a\u672c|\u914d\u7f6e|excel|spreadsheet|workbook|word|pdf|presentation|slides?|archive|source|code|script|config|file|\.[a-z0-9]{1,12}\b)|(?:\u6587\u4ef6|\u6587\u6863|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\u4ee3\u7801|\u811a\u672c|\u914d\u7f6e|excel|spreadsheet|workbook|word|pdf|presentation|slides?|archive|source|code|script|config|file|\.[a-z0-9]{1,12}\b)[\s\S]{0,160}(?:\u751f\u6210|\u5bfc\u51fa|\u4e0b\u8f7d|\u4fdd\u5b58|\u521b\u5efa|create|generate|export|download|save|write)/iu;

export const FILE_MUTATION_NEGATION_PATTERN =
  /(?:\u4e0d\u8981|\u522b|\u7981\u6b62|\u4e0d\u5f97|\u65e0\u9700|\u4e0d\u9700\u8981|do\s+not|don't|never|avoid|without)\s*(?:\u4fee\u6539|\u66f4\u65b0|\u7f16\u8f91|\u8c03\u6574|\u6539\u5199|\u91cd\u5199|\u8ffd\u52a0|\u65b0\u589e|\u589e\u52a0|\u589e\u8865|\u6269\u5145|\u6dfb\u52a0|\u52a0\u5165|\u52a0\u4e0a|\u52a0|\u8865\u4e0a|\u8865\u5165|\u63d2\u5165|\u5220\u9664|\u79fb\u9664|\u8865\u5145|modify(?:ing)?|update|edit|revise|rewrite|append|add|insert|delete|remove)/iu;

export const FILE_CONVERSION_ACTION_PATTERN =
  /(?:\u8f6c\u6210|\u8f6c\u6362(?:\u6210|\u4e3a)?|\u8f6c\u4e3a|\u53e6\u5b58\u4e3a|convert(?:ed|ing)?[\s\S]{0,120}\b(?:to|into)\b)/iu;

export const FILE_REGENERATION_ACTION_PATTERN =
  /(?:\u91cd\u65b0\u751f\u6210|\u518d\u751f\u6210|\u91cd\u751f\u6210|\u91cd\u65b0\u5bfc\u51fa|\u518d\u5bfc\u51fa|\u91cd\u505a|regenerate|re-generate|generate\s+again|recreate|re-render|rerender)/iu;

export const FILE_ARTIFACT_QUALITY_REPAIR_PATTERN =
  /(?:\u4e71\u7801|\u65b9\u5757|\u663e\u793a\u5f02\u5e38|\u5b57\u4f53\u4e0d\u652f\u6301|\u6253\u4e0d\u5f00|\u65e0\u6cd5\u6253\u5f00|\u6587\u4ef6\u635f\u574f|garbled|mojibake|tofu\s+boxes|broken\s+font|cannot\s+open|corrupt(?:ed)?)/iu;

export const FILE_TRANSLATION_ACTION_PATTERN =
  /(?:\u7ffb\u8bd1|\u8bd1\u6210|\u7ffb\u6210|translate|translation)/iu;

export const FILE_SEMANTIC_REFERENCE_PATTERN =
  /(?:\u6587\u4ef6|\u6587\u6863|\u7248\u672c|\u76ee\u5f55|\u7d22\u5f15|\u4ea7\u51fa\u7269|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\u4ee3\u7801|\u811a\u672c|\u914d\u7f6e|\b(?:excel|spreadsheet|workbook|word|pdf|presentation|slides?|archive|source|code|script|config|file|document|artifact|table of contents|index)\b|\.(?:md|markdown|txt|json|jsonl|xml|ya?ml|toml|csv|tsv|html?|css|properties|ini|cfg|conf|py|java|kt|js|mjs|cjs|ts|tsx|jsx|c|h|cpp|cc|hpp|cs|go|rs|rb|php|sh|ps1|bat|sql|graphql|proto|gradle|dockerfile|pdf|docx?|pptx?|epub|png|jpe?g|gif|webp|mp3|wav|mp4|mov|zip|tar|gz|7z|rar)\b)/iu;

export const FILE_EXISTING_SOURCE_REFERENCE_PATTERN =
  /(?:\u6839\u636e|\u57fa\u4e8e|\u4ece|\u628a|\u5c06|\u9488\u5bf9|\u9644\u4ef6|\u4e0a\u4f20|(?:\u8fd9\u4e2a|\u90a3\u4e2a|\u8be5|\u4e2d\u6587\u7684|\u82f1\u6587\u7684|\u6cd5\u6587\u7684|\u6cd5\u8bed\u7684)(?:\u6587\u4ef6|\u6587\u6863)|\u6587\u6863\u5185\u5bb9|based\s+on|from\s+(?:the\s+)?(?:file|document|attachment)|using\s+(?:the\s+)?(?:file|document|attachment)|attached|uploaded|source\s+(?:file|document))/iu;

export const WORKSPACE_CODING_PROJECT_PATTERN =
  /(?:\u4ece\u96f6|\u65b0\u5efa|\u5f00\u53d1|\u5b9e\u73b0|\u642d\u5efa|\u6784\u5efa|\u7f16\u5199|\u5236\u4f5c|build|develop|implement|scaffold|code|create)[\s\S]{0,180}(?:\u9879\u76ee|\u5de5\u7a0b|\u5e94\u7528|\u7f51\u7ad9|\u6e38\u620f|\u670d\u52a1|\u7cfb\u7edf|\u4ee3\u7801\u5e93|workspace|project|app|application|website|game|service|system|repository|codebase)/iu;

export const WORKSPACE_CODING_MULTI_FILE_PATTERN =
  /(?:\u591a\u4e2a[\s\S]{0,40}(?:\u6587\u4ef6|\u6a21\u5757)|multiple\s+(?:files?|modules?)|index\.html[\s\S]{0,260}(?:styles?\.css|readme\.md|javascript|\.js\b)|(?:src|tests?)[\\/])/iu;

export const WORKSPACE_OPERATION_INTENT_PATTERN =
  /(?:\bworkspace(?:\s+(?:operations?|tools?|sandbox|files?|directory))?\b|workspace_(?:list|read_text|search|apply_operations|run_command|status)\b|\u5de5\u4f5c\u533a(?:\u64cd\u4f5c|\u5de5\u5177|\u6587\u4ef6|\u76ee\u5f55|\u6c99\u7bb1)?)/iu;

export const FILE_ENVELOPE_PATTERN =
  /<my-mate-file(?:\s+name=(?:"([^"]+)"|'([^']+)'))?\s*>([\s\S]*?)<\/my-mate-file>/iu;

export const SPREADSHEET_OUTPUT_PATTERN = /(?:\bexcel\b|\bspreadsheet\b|\bworkbook\b|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\.xlsx?\b)/iu;

export const WORKER_ARTIFACT_OUTPUT_PATTERN = /(?:\bpdf\b|\bword\b|\bdocx?\b|\bpptx?\b|\bpresentation\b|\bslides?\b|\bepub\b|\bimage\b|\baudio\b|\bvideo\b|\barchive\b|\bzip\b|\u6f14\u793a\u6587\u7a3f|\u5e7b\u706f\u7247|\u56fe\u7247|\u97f3\u9891|\u89c6\u9891|\u538b\u7f29\u5305|\.(?:pdf|docx?|pptx?|epub|png|jpe?g|gif|webp|mp3|wav|mp4|mov|zip|tar|gz|7z|rar)\b)/iu;

export const DIRECT_TEXT_OUTPUT_EXTENSIONS = new Set([
  "md", "markdown", "txt", "log", "json", "jsonl", "xml", "yaml", "yml", "toml", "csv", "tsv",
  "html", "htm", "css", "scss", "less", "properties", "ini", "cfg", "conf", "env",
  "py", "pyi", "java", "kt", "kts", "js", "mjs", "cjs", "ts", "tsx", "jsx", "c", "h", "cpp", "cc",
  "hpp", "cs", "go", "rs", "rb", "php", "sh", "bash", "zsh", "ps1", "bat", "sql", "graphql", "proto",
  "gradle", "dockerfile", "makefile", "cmake", "tf", "hcl", "tex", "rst", "diff", "patch",
]);

export const WORKER_OUTPUT_EXTENSIONS = new Set([
  "pdf", "doc", "docx", "ppt", "pptx", "epub", "png", "jpg", "jpeg", "gif", "webp",
  "mp3", "wav", "mp4", "mov", "zip", "tar", "gz", "7z", "rar",
]);

export const SUPPORTED_OUTPUT_EXTENSIONS = new Set([
  ...DIRECT_TEXT_OUTPUT_EXTENSIONS,
  ...WORKER_OUTPUT_EXTENSIONS,
  "xls",
  "xlsx",
]);

export const CONVERSATION_TARGET_LANGUAGES = [
  { pattern: /(?:\u6cd5\u6587|\u6cd5\u8bed|french|fran[c\u00e7]ais)/iu, label: "French", code: "fr" },
  { pattern: /(?:\u4e2d\u6587|\u6c49\u8bed|chinese)/iu, label: "Simplified Chinese", code: "zh" },
  { pattern: /(?:\u82f1\u6587|\u82f1\u8bed|english)/iu, label: "English", code: "en" },
  { pattern: /(?:\u5fb7\u6587|\u5fb7\u8bed|german|deutsch)/iu, label: "German", code: "de" },
  { pattern: /(?:\u65e5\u6587|\u65e5\u8bed|japanese)/iu, label: "Japanese", code: "ja" },
  { pattern: /(?:\u97e9\u6587|\u97e9\u8bed|korean)/iu, label: "Korean", code: "ko" },
  { pattern: /(?:\u897f\u73ed\u7259\u6587|spanish|espa[n\u00f1]ol)/iu, label: "Spanish", code: "es" },
  { pattern: /(?:\u8461\u8404\u7259\u6587|portuguese|portugu[e\u00ea]s)/iu, label: "Portuguese", code: "pt" },
  { pattern: /(?:\u4fc4\u6587|\u4fc4\u8bed|russian)/iu, label: "Russian", code: "ru" },
  { pattern: /(?:\u610f\u5927\u5229\u6587|italian|italiano)/iu, label: "Italian", code: "it" },
] as const;

export function sanitizeGeneratedFileName(value: string, fallback: string): string {
  const leaf = value.replace(/\\/gu, "/").split("/").filter(Boolean).pop() || "";
  const safe = leaf
    .replace(/[<>:"|?*\u0000-\u001f]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+/gu, "");
  return (safe || fallback).slice(0, 180);
}

export function generatedBusinessArtifactName(userText: string, extension: string, fallbackTopic = ""): string {
  const explicit = requestedOutputFileName(userText);
  if (explicit) return sanitizeGeneratedFileName(explicit, `task-output.${extension}`);
  let subject = userText.normalize("NFKC")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/[“”"'`《》<>]/gu, " ")
    .replace(/(?:pdf|word|docx?|excel|xlsx?|powerpoint|pptx?|markdown|md|csv|json|xml|html|python|java|properties)(?:\s*(?:文档|文件|表格|工作簿|演示文稿))?/giu, " ")
    .replace(/(?:两个|两份|多个|多份)?(?:文档|文件|表格|工作簿)/gu, " ")
    .replace(/(?:另一个|一个|一份)\s*是|(?:两个|两份|多个|多份)\s*都|分别|各自/gu, " ")
    .replace(/(?:能帮我|可以帮我|帮我|请|麻烦|能否|可以|我想|我需要|需要|给我|生成|创建|制作|新建|导出|输出|转换|转成|转为|整理|记录|写一份|写一个|做一份|做一个|一个|一份|文档|文件|表格|工作簿|内容)/gu, " ")
    .replace(/\b(?:please|could you|can you|i need|i want|generate|create|make|build|export|convert|write|prepare|produce|a|an|the|file|document|spreadsheet|workbook|presentation)\b/giu, " ")
    .replace(/\b(?:about|on|for|of)\b/giu, " ")
    .replace(/(?:的|和|与|及|以及)(?=\s|$)/gu, " ")
    .replace(/[，。,:：;；!?！？、/&+]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:关于|主题(?:是|为)?|包含|涵盖|用于)/gu, "")
    .replace(/(?:的|相关|谢谢|感谢)$/gu, "")
    .trim();
  subject = subject
    .replace(/^(?:(?:吗|呢|吧)\s*)+/u, "")
    .replace(/(?:我\s*)?(?:可以|能|能够)?\s*(?:保留|保存|留着|留下来)\s*$/u, "")
    .replace(/^我\s*保$/u, "")
    .replace(/^(?:我\s*)?(?:可以|能|能够)\s*/u, "")
    .trim();
  const subjectWithoutConnective = subject
    .replace(/^(?:(?:或者|或|晚点|稍后|之后|再|也|另外|then|also|later)\s*)+/iu, "")
    .trim();
  subject = subjectWithoutConnective || fallbackTopic.trim();
  if (subject.length > 72) subject = subject.slice(0, 72).trim();
  const base = subject
    ? /[\u3400-\u9fff]/u.test(subject)
      ? subject.replace(/\s+/gu, "-")
      : subject.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "")
    : "task-output";
  return sanitizeGeneratedFileName(`${base || "task-output"}.${extension}`, `task-output.${extension}`);
}

export function sessionBusinessArtifactTopic(session: SessionRecord): string {
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  const missionSpec = isPlainObject(metadata.mission_spec) ? metadata.mission_spec : {};
  return [
    metadata.output_topic,
    metadata.topic,
    missionSpec.objective,
    session.current_goal,
    session.title,
  ].find((value): value is string => typeof value === "string" && Boolean(value.trim()))?.trim() || "";
}

export function generatedTranslationName(sourceName: string, languageCode = "translated"): string {
  const safeSource = sanitizeGeneratedFileName(sourceName, "translated-output.md");
  const dot = safeSource.lastIndexOf(".");
  const base = dot > 0 ? safeSource.slice(0, dot) : safeSource;
  const extension = dot > 0 ? safeSource.slice(dot) : ".md";
  const translatedBase = /(?:[-_.](?:zh|cn|en|eng|english|fr|de|ja|ko|es|pt|ru|it))$/iu.test(base)
    ? base.replace(/(?:[-_.](?:zh|cn|en|eng|english|fr|de|ja|ko|es|pt|ru|it))$/iu, `-${languageCode}`)
    : `${base}-${languageCode}`;
  return `${translatedBase}${extension}`;
}

export function generatedSpreadsheetName(sourceName: string): string {
  const safeSource = sanitizeGeneratedFileName(sourceName, "generated-output.xlsx");
  const dot = safeSource.lastIndexOf(".");
  const base = dot > 0 ? safeSource.slice(0, dot) : safeSource;
  return `${base}-summary.xlsx`;
}

export function requestedArtifactExtension(userText: string, requestedOutputName: string | null): string | null {
  const explicit = requestedOutputName?.split(".").pop()?.toLocaleLowerCase();
  if (explicit && SUPPORTED_OUTPUT_EXTENSIONS.has(explicit)) return explicit;
  if (explicit) return null;
  const aliases: Array<[RegExp, string]> = [
    [/(?:\bpdf\b)/iu, "pdf"],
    [/(?:\bword\b|\bdocx?\b|word\s*\u6587\u6863|docx?\s*\u6587\u6863)/iu, "docx"],
    [/(?:\bpptx?\b|\bpresentation\b|\bslides?\b|\u6f14\u793a\u6587\u7a3f|\u5e7b\u706f\u7247)/iu, "pptx"],
    [/(?:\bexcel\b|\bspreadsheet\b|\bworkbook\b|\u8868\u683c|\u5de5\u4f5c\u7c3f)/iu, "xlsx"],
    [/(?:\bpython\b|python\s*\u6587\u4ef6|\u811a\u672c)/iu, "py"],
    [/(?:\bjava\b|java\s*\u6587\u4ef6)/iu, "java"],
    [/(?:\bproperties\b)/iu, "properties"],
    [/(?:\bxml\b)/iu, "xml"],
    [/(?:\bjson\b)/iu, "json"],
    [/(?:\byaml\b|\byml\b)/iu, "yaml"],
    [/(?:\bhtml\b)/iu, "html"],
    [/(?:\bmarkdown\b|\bmd\b)/iu, "md"],
  ];
  return aliases.find(([pattern]) => pattern.test(userText))?.[1] || null;
}

export const MULTI_ARTIFACT_OUTPUT_HINT_PATTERN =
  /(?:\u4e24\u4e2a|\u4e24\u4efd|\u591a\u4e2a|\u591a\u4efd|\u5206\u522b|\u5404\u81ea|\u4e00\u4e2a\s*\u662f|\u4e00\u4efd[\s\S]{0,80}\u4e00\u4efd|both|multiple|separate(?:ly)?|respectively)/iu;

export const MULTI_ARTIFACT_OUTPUT_SEPARATOR_PATTERN =
  /(?:\u3001|\uff0c|,|\u548c|\u4e0e|\u53ca|\u4ee5\u53ca|and|&|\+|\u53e6\u4e00\u4e2a\s*\u662f|\u4e00\u4e2a\s*\u662f|\u4e00\u4efd)/iu;

export function requestedArtifactExtensions(userText: string): string[] {
  userText = conversationFileRequestLead(userText);
  if (FILE_CONVERSION_ACTION_PATTERN.test(userText)) return [];
  const aliases: Array<[RegExp, string]> = [
    [/(?:\bpdf\b)/iu, "pdf"],
    [/(?:\bword\b|\bdocx?\b|word\s*\u6587\u6863|docx?\s*\u6587\u6863)/iu, "docx"],
    [/(?:\bpptx?\b|\bpowerpoint\b|\bpresentation\b|\bslides?\b|\u6f14\u793a\u6587\u7a3f|\u5e7b\u706f\u7247)/iu, "pptx"],
    [/(?:\bexcel\b|\bxlsx?\b|\bspreadsheet\b|\bworkbook\b|\u8868\u683c|\u5de5\u4f5c\u7c3f)/iu, "xlsx"],
    [/(?:\bmarkdown\b|\bmd\b)/iu, "md"],
  ];
  // Earlier format mentions can describe an existing workbook or Markdown
  // source. Start from the creation request when it names an output format.
  const outputs = userText.split(/[。！？;；\n]|(?<=[.!?])\s+/u).flatMap(clause => {
    const creation = /(?:生成|创建|输出|导出|保存|写成|\b(?:create|generate|export|save|write|produce)\b)/iu.exec(clause);
    const output = creation ? clause.slice(creation.index) : "";
    return output && aliases.some(([pattern]) => pattern.test(output)) ? [output] : [];
  }).join("; ");
  if (outputs) userText = outputs;
  const mentions = aliases
    .map(([pattern, extension]) => {
      const match = pattern.exec(userText);
      return { extension, index: match?.index ?? -1, length: match?.[0]?.length || 0 };
    })
    .filter((item) => item.index >= 0)
    .sort((left, right) => left.index - right.index)
    .filter((item, index, items) => items.findIndex((candidate) => candidate.extension === item.extension) === index);
  if (mentions.length < 2) return [];
  const first = mentions[0];
  const last = mentions.at(-1)!;
  const bridge = userText.slice(first.index + first.length, last.index);
  if (!MULTI_ARTIFACT_OUTPUT_HINT_PATTERN.test(userText) && !MULTI_ARTIFACT_OUTPUT_SEPARATOR_PATTERN.test(bridge)) {
    return [];
  }
  return mentions.map((item) => item.extension);
}

export const MISSING_ARTIFACT_CONTINUATION_PATTERN =
  /(?:\u4e3a\u4ec0\u4e48\u4e0d\u662f|\u4e3a\u4ec0\u4e48\u6ca1\u6709|\u600e\u4e48\u5c11\u4e86|\u8fd8\u7f3a|\u7f3a\u5c11|\u6f0f\u4e86|\u8865\u9f50|\u8865\u4e0a|\u7ee7\u7eed\u751f\u6210|missing|left\s+out|where(?:'s|\s+is)|complete\s+the\s+remaining)/iu;

export function metadataStringList(session: SessionRecord, key: string): string[] {
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  return Array.isArray(metadata[key])
    ? [...new Set(metadata[key]
        .filter((value): value is string => typeof value === "string" && !!value.trim())
        .map((value) => value.trim()))]
    : [];
}

export function artifactNameWithoutVersion(value: string): string {
  const extension = path.extname(value);
  const base = path.basename(value, extension).replace(/_v\d+$/iu, "");
  return `${base}${extension}`.toLocaleLowerCase();
}

export function completedRequestedArtifactNames(
  sessionId: string,
  session: SessionRecord,
  requestedNames: string[],
): string[] {
  const completed = new Set(metadataStringList(session, "completed_artifact_names"));
  const actualNames = listSessionAttachments(sessionId)
    .filter((attachment) => attachment.kind === "generated_output")
    .map((attachment) => artifactNameWithoutVersion(attachment.name));
  for (const requestedName of requestedNames) {
    if (actualNames.includes(artifactNameWithoutVersion(requestedName))) completed.add(requestedName);
  }
  return requestedNames.filter((name) => completed.has(name));
}

export function generatedDerivedArtifactName(sourceName: string, extension: string): string {
  const safeSource = sanitizeGeneratedFileName(sourceName, `generated-output.${extension}`);
  const dot = safeSource.lastIndexOf(".");
  const base = dot > 0 ? safeSource.slice(0, dot) : safeSource;
  return `${base}-output.${extension}`;
}

export function generatedConvertedArtifactName(sourceName: string, extension: string): string {
  const safeSource = sanitizeGeneratedFileName(sourceName, `generated-output.${extension}`);
  const dot = safeSource.lastIndexOf(".");
  const base = dot > 0 ? safeSource.slice(0, dot) : safeSource;
  return `${base}.${extension}`;
}

export function canPreferArtifactSourceConversion(sourceName: string, outputName: string): boolean {
  const sourceExtension = path.extname(sourceName).slice(1).toLowerCase();
  const outputExtension = path.extname(outputName).slice(1).toLowerCase();
  if (!sourceExtension || !outputExtension) return false;
  if (sourceExtension === outputExtension) return true;
  return outputExtension === "pdf" && ["docx", "pptx", "xlsx"].includes(sourceExtension);
}

export function generatedFileMimeType(fileName: string): string {
  const extension = fileName.toLowerCase().split(".").pop() || "";
  if (extension === "md" || extension === "markdown") return "text/markdown; charset=utf-8";
  if (["txt", "log", "properties", "ini", "cfg", "conf", "env"].includes(extension)) return "text/plain; charset=utf-8";
  if (["py", "pyi", "java", "kt", "kts", "js", "mjs", "cjs", "ts", "tsx", "jsx", "c", "h", "cpp", "cc", "hpp", "cs", "go", "rs", "rb", "php", "sh", "bash", "zsh", "ps1", "bat", "sql", "graphql", "proto", "gradle"].includes(extension)) return "text/plain; charset=utf-8";
  if (extension === "json") return "application/json; charset=utf-8";
  if (extension === "xml") return "application/xml; charset=utf-8";
  if (extension === "yaml" || extension === "yml") return "application/yaml; charset=utf-8";
  if (extension === "csv") return "text/csv; charset=utf-8";
  if (extension === "xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (extension === "xls") return "application/vnd.ms-excel";
  if (extension === "docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (extension === "doc") return "application/msword";
  if (extension === "pptx") return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (extension === "ppt") return "application/vnd.ms-powerpoint";
  if (extension === "pdf") return "application/pdf";
  if (extension === "epub") return "application/epub+zip";
  if (extension === "zip") return "application/zip";
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "gif") return "image/gif";
  if (extension === "webp") return "image/webp";
  if (extension === "mp3") return "audio/mpeg";
  if (extension === "wav") return "audio/wav";
  if (extension === "mp4") return "video/mp4";
  if (extension === "html" || extension === "htm") return "text/html; charset=utf-8";
  return "application/octet-stream";
}

export function artifactOutputFormatFromName(fileName: string): ConversationFileDeliverableIntent["outputFormat"] {
  const extension = path.extname(fileName).slice(1).toLowerCase();
  if (extension === "xlsx" || extension === "xls") return "xlsx";
  return DIRECT_TEXT_OUTPUT_EXTENSIONS.has(extension) ? "text" : "worker";
}

export function parseConversationFileTargetSelection(value: string): {
  sourceAttachmentId: string;
  confidence: number;
  reason: string;
} | null {
  const match = /\{[\s\S]*\}/u.exec(value);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    if (!isPlainObject(parsed) || typeof parsed.source_attachment_id !== "string") return null;
    const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
    return {
      sourceAttachmentId: parsed.source_attachment_id.trim(),
      confidence: Math.max(0, Math.min(1, confidence)),
      reason: typeof parsed.reason === "string" ? parsed.reason.trim() : "Selected by the conversation model.",
    };
  } catch {
    return null;
  }
}

export function parseConversationFileOperationIntent(
  value: string,
  userText: string,
): ConversationFileDeliverableIntent | null {
  const match = /\{[\s\S]*\}/u.exec(value);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    if (!isPlainObject(parsed)) return null;
    const operation = parsed.operation;
    const confidence = typeof parsed.confidence === "number"
      ? Math.max(0, Math.min(1, parsed.confidence))
      : 0;
    if ((operation !== "modify" && operation !== "translate" && operation !== "transform") || confidence < 0.7) return null;
    const targetLanguageCode = typeof parsed.target_language_code === "string"
      ? parsed.target_language_code.trim().toLocaleLowerCase()
      : "";
    const targetLanguage = operation === "translate"
      ? CONVERSATION_TARGET_LANGUAGES.find((language) => language.code === targetLanguageCode) ||
        CONVERSATION_TARGET_LANGUAGES.find((language) => language.pattern.test(userText)) ||
        null
      : null;
    const requestedOutputNameValue = typeof parsed.requested_output_name === "string"
      ? parsed.requested_output_name.trim()
      : "";
    const requestedOutputName = requestedOutputNameValue
      ? requestedOutputFileName(requestedOutputNameValue, userText)
      : requestedOutputFileName(userText);
    // The model classifier is advisory. Never let an unknown extension turn
    // into an Artifact Worker request or a pending approval action.
    if (requestedOutputName && !SUPPORTED_OUTPUT_EXTENSIONS.has(path.extname(requestedOutputName).slice(1).toLowerCase())) {
      return null;
    }
    const requestedExtension = requestedArtifactExtension(userText, requestedOutputName);
    const outputFormat = parsed.output_format === "worker" || (
        parsed.output_format !== "text" &&
        parsed.output_format !== "xlsx" &&
        (
          (!!requestedExtension && !DIRECT_TEXT_OUTPUT_EXTENSIONS.has(requestedExtension)) ||
          WORKER_ARTIFACT_OUTPUT_PATTERN.test(userText)
        )
      )
      ? "worker"
      : parsed.output_format === "xlsx" ||
          SPREADSHEET_OUTPUT_PATTERN.test(userText) ||
          /\.xlsx?$/iu.test(requestedOutputName || "")
        ? "xlsx"
        : "text";
    return {
      operation,
      outputFormat,
      requestedExtension,
      requestedOutputName,
      targetLanguage,
      userInstruction: userText,
    };
  } catch {
    return null;
  }
}

export const SESSION_ARTIFACT_DOWNLOAD_CLAIM_PATTERN =
  /(?:https?:\/\/[^\s)]+)?\/api\/sessions\/([^/\s)]+)\/artifacts\/([^/\s)]+)\/download/giu;

export const UNFINISHED_ARTIFACT_PROMISE_PATTERN =
  /(?:\u8bf7\u7a0d\u7b49|\u7a0d\u7b49|\u6b63\u5728(?:\u8c03\u7528|\u751f\u6210|\u5bfc\u51fa|\u5904\u7406)|\u6211\u73b0\u5728(?:\u5f00\u59cb|\u9a6c\u4e0a)|please\s+wait|working\s+on\s+it|(?:now\s+)?(?:starting|generating|exporting|creating)[\s\S]{0,80}(?:file|pdf|docx|pptx|xlsx))/iu;
