import path from "node:path";
import { isAdviceOnlyRequest } from "./conversation-advice-intent.js";

export type ConversationFileDeliverableIntent = {
  operation: "translate" | "modify" | "transform";
  outputFormat: "text" | "xlsx" | "worker";
  requestedExtension: string | null;
  requestedOutputName: string | null;
  targetLanguage: (typeof CONVERSATION_TARGET_LANGUAGES)[number] | null;
  userInstruction: string;
};

const FILE_MUTATION_ACTION_PATTERN =
  /(?:\u4fee\u6539|\u66f4\u65b0|\u7f16\u8f91|\u8c03\u6574|\u6539\u5199|\u91cd\u5199|\u8ffd\u52a0|\u65b0\u589e|\u589e\u52a0|\u589e\u8865|\u6269\u5145|\u6dfb\u52a0|\u52a0\u5165|\u52a0\u4e0a|\u52a0(?=\s*(?:[一二两三四五六七八九十\d]+|个|些|点|目录|索引|摘要|标题|表格|内容|说明|注释))|\u8865\u4e0a|\u8865\u5165|\u63d2\u5165|\u5220\u9664|\u79fb\u9664|\u8865\u5145|\b(?:modify|update|edit|revise|rewrite|append|add|insert|delete|remove)\b)[\s\S]{0,120}(?:\u6587\u4ef6|\u6587\u6863|\u7248\u672c|\u5185\u5bb9|\u76ee\u5f55|\u7d22\u5f15|\u4ea7\u51fa\u7269|file|document|artifact|content|table of contents|index|\.md\b|\.txt\b|\.json\b|\.csv\b|\.html?\b)|(?:\u6587\u4ef6|\u6587\u6863|\u7248\u672c|\u5185\u5bb9|\u76ee\u5f55|\u7d22\u5f15|\u4ea7\u51fa\u7269|file|document|artifact|content|table of contents|index|\.md\b|\.txt\b|\.json\b|\.csv\b|\.html?\b)[\s\S]{0,120}(?:\u4fee\u6539|\u66f4\u65b0|\u7f16\u8f91|\u8c03\u6574|\u6539\u5199|\u91cd\u5199|\u8ffd\u52a0|\u65b0\u589e|\u589e\u52a0|\u589e\u8865|\u6269\u5145|\u6dfb\u52a0|\u52a0\u5165|\u52a0\u4e0a|\u52a0(?=\s*(?:[一二两三四五六七八九十\d]+|个|些|点|目录|索引|摘要|标题|表格|内容|说明|注释))|\u8865\u4e0a|\u8865\u5165|\u63d2\u5165|\u5220\u9664|\u79fb\u9664|\u8865\u5145|\b(?:modify|update|edit|revise|rewrite|append|add|insert|delete|remove)\b)/iu;
const FILE_MUTATION_NEGATION_PATTERN =
  /(?:\u4e0d\u8981|\u522b|\u7981\u6b62|\u4e0d\u5f97|\u65e0\u9700|\u4e0d\u9700\u8981|do\s+not|don't|never|avoid|without)\s*(?:\u4fee\u6539|\u66f4\u65b0|\u7f16\u8f91|\u8c03\u6574|\u6539\u5199|\u91cd\u5199|\u8ffd\u52a0|\u65b0\u589e|\u589e\u52a0|\u589e\u8865|\u6269\u5145|\u6dfb\u52a0|\u52a0\u5165|\u52a0\u4e0a|\u52a0(?=\s*(?:[一二两三四五六七八九十\d]+|个|些|点|目录|索引|摘要|标题|表格|内容|说明|注释))|\u8865\u4e0a|\u8865\u5165|\u63d2\u5165|\u5220\u9664|\u79fb\u9664|\u8865\u5145|modify(?:ing)?|update|edit|revise|rewrite|append|add|insert|delete|remove)/iu;
const FILE_CREATION_NEGATION_PATTERN = /(?:不要|别|禁止|不得|无需|不需要|不)\s*(?:(?:联网|操作浏览器|读写文件|运行命令|执行命令)\s*(?:、|及|和|或|与)\s*)*(?:创建|生成|导出|保存|写入|写成|输出|产生|要求|增加|读写)\s*(?:任何|一个|一份|成|额外|新的)?\s*(?:可下载的?\s*)?(?:报告|下载文件|文件|文档|附件|\.md\b)|(?:do\s+not|don't|never|without|no)\s+(?:create|generate|export|save|write|download)(?:\s+(?:a|any))?\s+(?:downloadable\s+)?(?:reports?|files?|documents?|artifacts?)/iu;
const FILE_CONVERSION_ACTION_PATTERN = /(?:\u8f6c\u6210|\u8f6c\u6362(?:\u6210|\u4e3a)?|\u8f6c\u4e3a|\u53e6\u5b58\u4e3a|convert(?:ed|ing)?[\s\S]{0,120}\b(?:to|into)\b)/iu;
const FILE_TRANSLATION_ACTION_PATTERN = /(?:\u7ffb\u8bd1|\u8bd1\u6210|\u7ffb\u6210|translate|translation)/iu;
const FILE_TRANSLATION_REQUEST_PATTERN = /(?:\u7ffb\u8bd1|\u4e2d\u6587|\u82f1\u6587|\u82f1\u8bed|\u6cd5\u6587|\u6cd5\u8bed|\u5fb7\u6587|\u5fb7\u8bed|\u65e5\u6587|\u65e5\u8bed|\u97e9\u6587|\u97e9\u8bed|\u897f\u73ed\u7259\u6587|\u8461\u8404\u7259\u6587|\u4fc4\u6587|\u610f\u5927\u5229\u6587|translate|translation|chinese|english|french|german|japanese|korean|spanish|portuguese|russian|italian)/iu;
const REPORT_FILE_EXPORT_PATTERN = /(?:\u5bfc\u51fa|\u4e0b\u8f7d|\u4fdd\u5b58|export|download|save)[\s\S]{0,80}(?:\u62a5\u544a|\u62a5\u8868|\u603b\u7ed3|report|summary)|(?:\u62a5\u544a|\u62a5\u8868|\u603b\u7ed3|report|summary)[\s\S]{0,80}(?:\u5bfc\u51fa|\u4e0b\u8f7d|\u4fdd\u5b58|export|download|save)/iu;
const FILE_DELIVERABLE_ACTION_PATTERN = /(?:\u751f\u6210|\u5bfc\u51fa|\u5bfc\u51fa\u6765|\u4e0b\u8f7d|\u4fdd\u5b58|\u521b\u5efa|\u8f93\u51fa|\u5199\u6210|\u505a\u6210|create|generate|export|download|save|write)[\s\S]{0,160}(?:\u6587\u4ef6|\u6587\u6863|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\u4ee3\u7801|\u811a\u672c|\u914d\u7f6e|excel|spreadsheet|workbook|word|pdf|docx?|pptx?|epub|presentation|slides?|archive|source|code|script|config|file|\.[a-z0-9]{1,12}\b)|(?:\u6587\u4ef6|\u6587\u6863|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\u4ee3\u7801|\u811a\u672c|\u914d\u7f6e|excel|spreadsheet|workbook|word|pdf|docx?|pptx?|epub|presentation|slides?|archive|source|code|script|config|file|\.[a-z0-9]{1,12}\b)[\s\S]{0,160}(?:\u751f\u6210|\u5bfc\u51fa|\u4e0b\u8f7d|\u4fdd\u5b58|\u521b\u5efa|\u8f93\u51fa|create|generate|export|download|save|write)/iu;
const WORKSPACE_CODING_PROJECT_PATTERN = /(?:\u4ece\u96f6|\u65b0\u5efa|\u5f00\u53d1|\u5b9e\u73b0|\u642d\u5efa|\u6784\u5efa|\u7f16\u5199|\u5236\u4f5c|build|develop|implement|scaffold|code|create)[\s\S]{0,180}(?:\u9879\u76ee|\u5de5\u7a0b|\u5e94\u7528|\u7f51\u7ad9|\u6e38\u620f|\u670d\u52a1|\u7cfb\u7edf|\u4ee3\u7801\u5e93|workspace|project|app|application|website|game|service|system|repository|codebase)/iu;
const WORKSPACE_CODING_MULTI_FILE_PATTERN = /(?:\u591a\u4e2a[\s\S]{0,40}(?:\u6587\u4ef6|\u6a21\u5757)|multiple\s+(?:files?|modules?)|index\.html[\s\S]{0,260}(?:styles?\.css|readme\.md|javascript|\.js\b)|(?:src|tests?)[\\/])/iu;
const WORKSPACE_OPERATION_INTENT_PATTERN = /(?:\bworkspace(?:\s+(?:operations?|tools?|sandbox|files?|directory))?\b|workspace_(?:list|read_text|search|apply_operations|run_command|status)\b|\u5de5\u4f5c\u533a(?:\u64cd\u4f5c|\u5de5\u5177|\u6587\u4ef6|\u76ee\u5f55|\u6c99\u7bb1)?)/iu;
const REQUESTED_OUTPUT_FILE_PATTERN = /([a-z0-9][a-z0-9._-]{0,160}\.[a-z0-9]{1,12})/iu;
const SPREADSHEET_OUTPUT_PATTERN = /(?:\bexcel\b|\bspreadsheet\b|\bworkbook\b|\u8868\u683c|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c|\.xlsx?\b)/iu;
const WORKER_ARTIFACT_OUTPUT_PATTERN = /(?:\bpdf\b|\bword\b|\bdocx?\b|\bpptx?\b|\bpresentation\b|\bslides?\b|\bepub\b|\bimage\b|\baudio\b|\bvideo\b|\barchive\b|\bzip\b|\u6f14\u793a\u6587\u7a3f|\u5e7b\u706f\u7247|\u56fe\u7247|\u97f3\u9891|\u89c6\u9891|\u538b\u7f29\u5305|\.(?:pdf|docx?|pptx?|epub|png|jpe?g|gif|webp|mp3|wav|mp4|mov|zip|tar|gz|7z|rar)\b)/iu;
const DIRECT_TEXT_OUTPUT_EXTENSIONS = new Set(["md", "markdown", "txt", "log", "json", "jsonl", "xml", "yaml", "yml", "toml", "csv", "tsv", "html", "htm", "css", "scss", "less", "properties", "ini", "cfg", "conf", "env", "py", "pyi", "java", "kt", "kts", "js", "mjs", "cjs", "ts", "tsx", "jsx", "c", "h", "cpp", "cc", "hpp", "cs", "go", "rs", "rb", "php", "sh", "bash", "zsh", "ps1", "bat", "sql", "graphql", "proto", "gradle", "dockerfile", "makefile", "cmake", "tf", "hcl", "tex", "rst", "diff", "patch"]);
const SUPPORTED_OUTPUT_EXTENSIONS = new Set([...DIRECT_TEXT_OUTPUT_EXTENSIONS, "pdf", "doc", "docx", "ppt", "pptx", "epub", "png", "jpg", "jpeg", "gif", "webp", "mp3", "wav", "mp4", "mov", "zip", "tar", "gz", "7z", "rar", "xls", "xlsx"]);
const EXPLICIT_OUTPUT_FILE_CONTEXT_PATTERN = /(?:\b(?:file|document|artifact|archive|package|binary)\b|\u6587\u4ef6|\u6587\u6863|\u4ea7\u51fa\u7269|\u538b\u7f29\u5305|\u4e8c\u8fdb\u5236)/iu;
const CONVERSATION_TARGET_LANGUAGES = [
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

export function requestedOutputFileName(value: string, context = value): string | null {
  const matches = [...value.matchAll(new RegExp(REQUESTED_OUTPUT_FILE_PATTERN, "giu"))];
  const outputMatches = matches.filter((match) => /(?:生成|创建|输出|导出|另存为|保存为|写入|写成|命名为|\b(?:create|generate|export|save|write|output|named?)\b)[^。！？;；\n,，.]{0,48}$/iu.test(value.slice(0, match.index)));
  const candidate = (outputMatches.at(-1) || matches[0])?.[1]?.trim() || "";
  if (!candidate) return null;
  const extension = path.extname(candidate).slice(1).toLocaleLowerCase();
  if (SUPPORTED_OUTPUT_EXTENSIONS.has(extension)) return candidate;
  return extension && !/^\d+$/u.test(extension) && EXPLICIT_OUTPUT_FILE_CONTEXT_PATTERN.test(context) ? candidate : null;
}

function requestedArtifactExtension(userText: string, requestedOutputName: string | null): string | null {
  const explicit = requestedOutputName?.split(".").pop()?.toLocaleLowerCase();
  if (explicit && SUPPORTED_OUTPUT_EXTENSIONS.has(explicit)) return explicit;
  if (explicit) return null;
  const aliases: Array<[RegExp, string]> = [[/(?:\bpdf\b)/iu, "pdf"], [/(?:\bword\b|\bdocx?\b|word\s*\u6587\u6863|docx?\s*\u6587\u6863)/iu, "docx"], [/(?:\bpptx?\b|\bpresentation\b|\bslides?\b|\u6f14\u793a\u6587\u7a3f|\u5e7b\u706f\u7247)/iu, "pptx"], [/(?:\bexcel\b|\bspreadsheet\b|\bworkbook\b|\u8868\u683c|\u5de5\u4f5c\u7c3f)/iu, "xlsx"], [/(?:\bpython\b|python\s*\u6587\u4ef6|\u811a\u672c)/iu, "py"], [/(?:\bjava\b|java\s*\u6587\u4ef6)/iu, "java"], [/(?:\bproperties\b)/iu, "properties"], [/(?:\bxml\b)/iu, "xml"], [/(?:\bjson\b)/iu, "json"], [/(?:\byaml\b|\byml\b)/iu, "yaml"], [/(?:\bhtml\b)/iu, "html"], [/(?:\bmarkdown\b|\bmd\b)/iu, "md"]];
  return aliases.find(([pattern]) => pattern.test(userText))?.[1] || null;
}

export function mentionsConversationArtifactFormat(userText: string): boolean {
  return WORKER_ARTIFACT_OUTPUT_PATTERN.test(userText) || SPREADSHEET_OUTPUT_PATTERN.test(userText) ||
    /\b(?:markdown|md)\b/iu.test(userText) || requestedOutputFileName(userText) !== null;
}

export function explicitlyForbidsFileCreation(userText: string): boolean {
  return FILE_CREATION_NEGATION_PATTERN.test(userText) && detectConversationFileDeliverableIntent(userText) === null;
}

export function requiresConversationOnlyDelivery(userText: string): boolean {
  return /(?:仅|只|直接)(?:需|要|用|以|在|在本|在当前|在主|作为|是|给出|返回|输出|提供|用中文){0,5}\s*(?:会话|对话|聊天)(?:中|里|内)?\s*(?:正文|回复|答复|返回|给出|交付)|\b(?:reply|respond|deliver)\s+(?:directly\s+)?(?:only\s+)?in\s+(?:this\s+|the\s+)?(?:chat|conversation)\s+only\b|\b(?:chat|conversation)[ -]only\s+(?:response|delivery|output)\b/iu.test(userText)
    || explicitlyForbidsFileCreation(userText);
}

export function hasConversationHostCleanupIntent(userText: string): boolean {
  return /(?:\bdesktop_cleanup_(?:scan|execute)\b|\bcleanup_[a-f0-9-]{36}\b|(?:本机|电脑|系统盘|[A-Za-z]盘|[A-Za-z]:[\\/])[\s\S]{0,100}(?:垃圾|临时|清理|删除|缓存)|(?:清理|删除)[\s\S]{0,100}(?:本机|电脑|系统盘|[A-Za-z]盘|[A-Za-z]:[\\/])|\b(?:host|windows|local)\s+(?:disk\s+)?(?:cleanup|temporary)\b)/iu.test(userText);
}

export function conversationFileRequestLead(userText: string): string {
  // Pasted Markdown is source content, not another set of file operations.
  const lead = userText.split(/\n\s*\n(?=#{1,6}\s|```)/u, 1)[0] || userText;
  return lead.length > 2_000 ? lead.slice(0, 320) : lead;
}

export function verbatimMarkdownContent(userText: string): string | null {
  const boundary = /\n\s*\n(?=#{1,6}\s)/u.exec(userText);
  if (!boundary) return null;
  const lead = userText.slice(0, boundary.index);
  if (!/(?:原样|逐字|\bverbatim\b|\bunchanged\b)/iu.test(lead) ||
      !/\bmarkdown\b/iu.test(lead) || FILE_TRANSLATION_ACTION_PATTERN.test(lead)) return null;
  return userText.slice(boundary.index + boundary[0].length).trim();
}

export function detectConversationFileDeliverableIntent(userText: string): ConversationFileDeliverableIntent | null {
  if (isAdviceOnlyRequest(userText)) return null;
  const intentText = conversationFileRequestLead(userText)
    .split(/(?<=[。！？;；\n,，])|(?<=[.!?])\s+/u)
    .filter(clause => !FILE_CREATION_NEGATION_PATTERN.test(clause)).join(" ");
  if (hasConversationHostCleanupIntent(intentText)) return null;
  if ((WORKSPACE_OPERATION_INTENT_PATTERN.test(intentText) || WORKSPACE_CODING_PROJECT_PATTERN.test(intentText) || WORKSPACE_CODING_MULTI_FILE_PATTERN.test(intentText)) && !FILE_CONVERSION_ACTION_PATTERN.test(intentText) && !FILE_TRANSLATION_ACTION_PATTERN.test(intentText)) return null;
  const requestedOutputName = requestedOutputFileName(intentText);
  const requestedExtension = requestedArtifactExtension(intentText, requestedOutputName);
  const spreadsheetRequested = requestedExtension
    ? requestedExtension === "xlsx" || requestedExtension === "xls"
    : SPREADSHEET_OUTPUT_PATTERN.test(intentText);
  const requestedExtensionFromName = requestedOutputName ? path.extname(requestedOutputName).slice(1).toLocaleLowerCase() : "";
  const workerArtifactRequested = !spreadsheetRequested && ((!!requestedExtension && !DIRECT_TEXT_OUTPUT_EXTENSIONS.has(requestedExtension)) || (WORKER_ARTIFACT_OUTPUT_PATTERN.test(intentText) && !!requestedExtension) || (!!requestedExtensionFromName && !SUPPORTED_OUTPUT_EXTENSIONS.has(requestedExtensionFromName) && EXPLICIT_OUTPUT_FILE_CONTEXT_PATTERN.test(intentText)));
  const mentionedLanguage = CONVERSATION_TARGET_LANGUAGES.find((language) => language.pattern.test(intentText)) || null;
  const mutationRequested = FILE_MUTATION_ACTION_PATTERN.test(intentText) && !FILE_MUTATION_NEGATION_PATTERN.test(intentText);
  const translationRequested = FILE_TRANSLATION_ACTION_PATTERN.test(intentText);
  const conversionRequested = FILE_CONVERSION_ACTION_PATTERN.test(intentText);
  const deliverableRequested = intentText.split(/[。！？;；\n]|(?<=[.!?])\s+/u).some((clause) =>
    !FILE_CREATION_NEGATION_PATTERN.test(clause) && (FILE_DELIVERABLE_ACTION_PATTERN.test(clause) || REPORT_FILE_EXPORT_PATTERN.test(clause))
  ) || conversionRequested;
  const defaultMarkdownRequested = deliverableRequested && !requestedExtension && !spreadsheetRequested && !workerArtifactRequested && (
    EXPLICIT_OUTPUT_FILE_CONTEXT_PATTERN.test(intentText) || REPORT_FILE_EXPORT_PATTERN.test(intentText)
  );
  const effectiveRequestedExtension = requestedExtension || (defaultMarkdownRequested ? "md" : null);
  if (!mutationRequested && !deliverableRequested) return null;
  if (!mutationRequested && !translationRequested && !FILE_TRANSLATION_REQUEST_PATTERN.test(intentText) && !effectiveRequestedExtension && !requestedOutputName && !spreadsheetRequested && !workerArtifactRequested) return null;
  // An output language ("create a Chinese PDF") does not imply translating a source.
  const localizedVersionRequested = !mutationRequested && !spreadsheetRequested && mentionedLanguage &&
    new RegExp(`(?:${mentionedLanguage.pattern.source})\\s*(?:版(?:本)?|\\bversion\\b)`, "iu").test(intentText);
  const operation = translationRequested || localizedVersionRequested ? "translate" : conversionRequested ? "transform" : mutationRequested ? "modify" : "transform";
  return { operation, outputFormat: workerArtifactRequested ? "worker" : spreadsheetRequested ? "xlsx" : "text", requestedExtension: effectiveRequestedExtension, requestedOutputName, targetLanguage: operation === "translate" ? mentionedLanguage : null, userInstruction: userText };
}
