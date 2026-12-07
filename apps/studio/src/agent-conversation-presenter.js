import { markdownPreviewText } from "./task-panel-view.js";
const INTERNAL_CONTEXT_MARKERS = [
  "Mission inputs (authoritative user-supplied workflow inputs):",
  "DAG state input:",
  "Node-local execution contract (authoritative assignment):",
  "Direct dependency manifest (durable Control Plane pins):",
  "Direct dependency results (durable Control Plane records):",
  "Return a JSON object matching this output contract:",
  "Return a JSON object matching this output schema:",
  "Acceptance criteria:",
  "Verification steps:",
  "Reviewer feedback from the previous attempt:",
  "Upstream execution evidence (durable Control Plane records, not model claims):",
];

const HIDDEN_RESULT_FIELDS = new Set([
  "agent_run_id",
  "agent_binding_snapshot",
  "dag_id",
  "dag_state",
  "dependency_results",
  "evidence_snapshot_revision",
  "expected_artifacts",
  "input_contract",
  "mission_inputs",
  "node_id",
  "output_contract",
  "result_id",
  "session_id",
  "state_revision",
  "task_id",
]);

function messageText(message) {
  const content = message?.content && typeof message.content === "object" ? message.content : {};
  for (const key of ["text", "narrative_reply", "summary", "message"]) {
    if (typeof content[key] === "string" && content[key].trim()) return content[key].trim();
  }
  return "";
}

export function stripAgentProtocolContext(text) {
  const value = String(text || "").trim();
  let end = value.length;
  for (const marker of INTERNAL_CONTEXT_MARKERS) {
    const index = value.indexOf(marker);
    if (index >= 0) end = Math.min(end, index);
  }
  return value.slice(0, end).trim();
}

function replyPresentation(text, suppliedResult = null, canonicalText = text) {
  const structured = parseAgentStructuredResult(text);
  if (structured) return { narrative: "", structured };
  const suffixes = [...String(text).matchAll(/(?:^|\n)(```json\s*|\{)/giu)];
  for (const suffix of suffixes) {
    const index = suffix.index + suffix[0].length - suffix[1].length;
    const parsed = parseAgentStructuredResult(text.slice(index));
    if (parsed) return { narrative: text.slice(0, index).trim(), structured: parsed };
  }
  const resultEntries = suppliedResult ? Object.entries(suppliedResult).filter(([, value]) =>
    !text || typeof value !== "string" || (value.trim() !== text.trim() && value.trim() !== canonicalText.trim()),
  ) : [];
  return { narrative: text, structured: resultEntries.length ? Object.fromEntries(resultEntries) : null };
}

export function isAgentProtocolPrompt(text) {
  const value = String(text || "");
  return INTERNAL_CONTEXT_MARKERS.some((marker) => value.includes(marker));
}

export function parseAgentStructuredResult(text, { allowEmbeddedJson = false } = {}) {
  const source = String(text || "").trim();
  if (!source) return null;
  const fenced = source.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
  const blocks = allowEmbeddedJson && !fenced && (source.match(/^\s*```/gmu) || []).length === 2
    ? [...source.matchAll(/^\s*```json[ \t]*\r?\n([\s\S]*?)^\s*```[ \t]*$/gimu)] : [];
  const candidate = fenced ? fenced[1].trim() : blocks.length === 1 ? blocks[0][1].trim() : source;
  try {
    const value = JSON.parse(candidate);
    if (!value || typeof value !== "object") return null;
    const block = blocks[0];
    if (block) {
      const narrative = text => {
        const prose = text.trim();
        return /^(?:I have read|已(?:完整)?读取)[\s\S]{0,300}typed_output|^(?:\*\*)?(?:执行说明|供主\s*Agent\s*复核)/iu.test(prose) ? "" : prose;
      };
      const intro = narrative(source.slice(0, block.index));
      const notes = narrative(source.slice(block.index + block[0].length));
      if (intro || notes) return {
        ...(intro ? { narrative_reply: intro } : {}), report: value,
        ...(notes ? { data_caveats: notes } : {}),
      };
    }
    return value;
  } catch {
    return null;
  }
}

export function agentFieldLabel(key) {
  const value = String(key || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return "Result";
  return value.replace(/\b\w/g, (character) => character.toUpperCase());
}

export function visibleAgentResultEntries(value, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).filter(([key, item]) => {
    if (HIDDEN_RESULT_FIELDS.has(key)) return false;
    if (Array.isArray(item)) {
      return !item.length || item.some((entry) =>
        !entry || typeof entry !== "object" || Array.isArray(entry) || visibleAgentResultEntries(entry, depth + 1).length,
      );
    }
    if (item && typeof item === "object") {
      return visibleAgentResultEntries(item, depth + 1).length > 0;
    }
    return true;
  });
}

export function buildAgentEventConversation(events = []) {
  const orderedEvents = Array.isArray(events)
    ? [...events].sort((left, right) => Number(left?.sequence || 0) - Number(right?.sequence || 0))
    : [];
  const completedTexts = orderedEvents
    .filter((event) => event?.type === "agent.message.completed" && typeof event.payload?.text === "string")
    .map((event) => event.payload.text.trim())
    .filter(Boolean);
  const conversation = [];
  let current = null;
  let responseStart = 0;
  let streamedText = "";
  const flush = () => {
    if (current?.text?.trim()) {
      let text = current.text.trim();
      for (const completedText of completedTexts) {
        if (text.length <= completedText.length || text.length % completedText.length !== 0) continue;
        const copies = text.length / completedText.length;
        if (completedText.repeat(copies) === text) {
          text = completedText;
          break;
        }
      }
      conversation.push({ ...current, text });
    }
    current = null;
  };

  for (const event of orderedEvents) {
    if (event?.type === "agent.message.delta" && typeof event.payload?.text === "string") {
      streamedText += event.payload.text;
      if (!current) {
        current = {
          role: "agent",
          source: "event",
          text: "",
          created_at: event.created_at || null,
          sequence: Number(event.sequence || 0),
        };
      }
      current.text += event.payload.text;
      continue;
    }
    if (event?.type === "agent.message.completed" && typeof event.payload?.text === "string") {
      const text = event.payload.text.trim();
      if (current) {
        flush();
      }
      const responseEntries = conversation.slice(responseStart).filter((entry) => entry.source === "event");
      if (text && streamedText.trim() === text && responseEntries.length) {
        responseEntries.at(-1).completion_text = text;
        responseStart = conversation.length;
        streamedText = "";
        continue;
      }
      if (text && !conversation.some((entry) => entry.role === "agent" && entry.text === text)) {
        const last = responseEntries.at(-1);
        if (last && text.endsWith(last.text)) conversation.splice(conversation.indexOf(last), 1);
        conversation.push({
          role: "agent",
          source: "event",
          text,
          created_at: event.created_at || null,
          sequence: Number(event.sequence || 0),
        });
      }
      responseStart = conversation.length;
      streamedText = "";
      continue;
    }
    flush();
    if (event?.type === "agent.progress" && typeof event.summary === "string" && event.summary.trim()) {
      conversation.push({
        role: "agent",
        source: "progress",
        text: event.summary.trim(),
        created_at: event.created_at || null,
        sequence: Number(event.sequence || 0),
      });
    }
  }
  flush();
  return conversation;
}

export function buildSubAgentConversationPresentation(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const textMessages = messages.filter((message) =>
    (message?.role === "user" || message?.role === "orchestrator") && message?.kind === "text",
  );
  const assignmentMessage = textMessages.find(
    (message) => message.role === "user" && isAgentProtocolPrompt(messageText(message)),
  );
  const assignment = String(input.objective || "").trim() ||
    (assignmentMessage ? stripAgentProtocolContext(messageText(assignmentMessage)) : "");
  const agentReplies = textMessages.filter((message) => message.role === "orchestrator" && messageText(message));
  const latestReply = agentReplies.at(-1) || null;
  const latestReplyText = latestReply ? messageText(latestReply) : "";
  const suppliedSummary = String(input.latestSummary || "").trim();
  const resultText = suppliedSummary || latestReplyText;
  const suppliedResult = input.latestResult && typeof input.latestResult === "object" && !Array.isArray(input.latestResult)
    ? input.latestResult
    : null;
  const resultPresentation = replyPresentation(resultText, suppliedResult);
  const eventConversation = buildAgentEventConversation(input.events);
  if (resultText && resultPresentation.structured) {
    const completedResult = JSON.stringify(resultPresentation.structured);
    const streamedResult = eventConversation.findLast((entry) => entry.source === "event" &&
      JSON.stringify(replyPresentation(entry.text).structured) === completedResult);
    if (streamedResult) streamedResult.completion_text = resultText;
  }

  const messageConversation = textMessages.flatMap((message) => {
    const text = messageText(message);
    if (!text) return [];
    if (message === assignmentMessage) return [];
    if (message.role === "user" && isAgentProtocolPrompt(text)) return [];
    if (message.role === "orchestrator" && eventConversation.some((entry) => entry.completion_text === text)) return [];
    return [{ role: message.role === "user" ? "user" : "agent", text, message,
      created_at: message.created_at || null,
      final: message === latestReply,
      ...(message.role === "orchestrator" ? replyPresentation(text, message === latestReply ? suppliedResult : null) : {}),
    }];
  });
  const seenAgentText = new Set(messageConversation
    .filter((entry) => entry.role === "agent")
    .map((entry) => entry.text));
  const eventEntries = eventConversation.filter((entry) => !seenAgentText.has(entry.text))
    .map((entry) => {
      const final = entry.text === resultText || entry.completion_text === resultText;
      return { ...entry, ...replyPresentation(entry.text, final ? suppliedResult : null, resultText), final };
    });
  const finalIndex = messageConversation.findIndex((entry) => entry.final);
  const conversation = finalIndex < 0 ? [...messageConversation, ...eventEntries] : [
    ...messageConversation.slice(0, finalIndex), ...eventEntries, ...messageConversation.slice(finalIndex),
  ];
  if ((resultText || resultPresentation.structured) && !conversation.some((entry) => entry.role === "agent" &&
    (entry.text === resultText || entry.completion_text === resultText))) {
    conversation.push({ role: "agent", text: resultText, final: true, ...resultPresentation });
  }
  conversation.sort((left, right) => left.created_at && right.created_at
    ? Date.parse(left.created_at) - Date.parse(right.created_at) : 0);

  return {
    assignment,
    conversation,
    result: resultText || resultPresentation.structured ? {
      text: resultText,
      ...resultPresentation,
      message: latestReply,
    } : null,
  };
}

export function subAgentResultPreview(presentation) {
  const result = presentation.result;
  if (!result) return "Waiting for this Agent to start.";
  const compact = (value) => {
    const raw = String(value || "").trim();
    let text = markdownPreviewText(raw);
    if (text.length <= 360) return text;
    const heading = [...raw.matchAll(/^\s*(?:#{1,6}[ \t]+)?(?:[\d一二三四五六七八九十]+[.、][ \t]*)?(?:\*\*)?(?:最终判断|最终结论|一句话交付结论|核心交付结论|结论与下一步建议|结论|综合判断|(?:final )?(?:findings|conclusion|summary))(?=[ \t]*[:：\n]|\*\*|$)/gimu)].at(-1);
    const tagged = text.match(/(?:一句话交付结论|核心交付结论|结论与下一步建议)\s*[:：]/u);
    if (heading) text = markdownPreviewText(raw.slice(heading.index));
    else if (tagged) text = text.slice(tagged.index);
    return text.length > 360 ? `${text.slice(0, 357).trimEnd()}...` : text;
  };
  const data = result.structured;
  if (!data) return compact(result.text);
  const review = data.review?.verdict ? data.review : data;
  if (typeof review.verdict === "string" && review.verdict.trim()) {
    const criteria = Array.isArray(review.criteria) ? review.criteria : [];
    const failed = criteria.find(item => item?.passed === false && typeof item.detail === "string");
    const reason = [failed?.detail, ...(Array.isArray(review.required_revisions) ? review.required_revisions : []),
      ...(Array.isArray(review.issues) ? review.issues : []), review.summary, data.summary,
      ...criteria.map(item => item?.detail)].find(item => typeof item === "string" && item.trim());
    return compact([agentFieldLabel(review.verdict), reason && markdownPreviewText(reason)].filter(Boolean).join(" · "));
  }
  for (const key of ["summary", "conclusion", "text", "result", "message", "content", "answer", "output", "narrative_reply"]) {
    if (typeof data[key] === "string" && data[key].trim()) return compact(data[key]);
  }
  if (result.narrative?.trim()) return compact(result.narrative);
  const facts = visibleAgentResultEntries(data).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value));
  return facts.length ? compact(facts.slice(0, 3).map(([key, value]) => `${agentFieldLabel(key)}: ${value}`).join(" · ")) : "Open the Agent result for details.";
}
