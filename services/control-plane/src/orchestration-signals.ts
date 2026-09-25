const COUNTED_AGENT_ASSIGNMENT_PATTERN = /(?:\b(?:create|start|launch|open|run|use|delegate|assign)\b.{0,32}\b\d+\s+(?:agents?|workers?)\b.{0,72}\b(?:respectively|separately|each|per)\b|\b\d+\s+(?:agents?|workers?)\b.{0,72}\b(?:respectively|separately|each)\b|(?:\u521b\u5efa|\u5f00\u542f|\u542f\u52a8|\u62c9\u8d77|\u59d4\u6d3e|\u5b89\u6392|\u5206\u914d).{0,24}\d+\s*(?:\u4e2a|\u540d|\u8def)?\s*(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005).{0,80}(?:\u5206\u522b|\u5404\u81ea|\u5206\u5de5|\u8c03\u7814|\u7814\u7a76|\u5206\u6790|\u8bc4\u4f30|\u8d1f\u8d23)|\d+\s*(?:\u4e2a|\u540d|\u8def)?\s*(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005).{0,80}(?:\u5206\u522b|\u5404\u81ea|\u5206\u5de5))/iu;
const NEGATED_COUNTED_AGENT_ASSIGNMENT_PATTERN = /(?:\b(?:do not|don't|never|without|avoid)\b.{0,48}\b(?:create|start|launch|open|run|delegate|assign)\b.{0,32}\b\d+\s+(?:agents?|workers?)\b|(?:\u4e0d\u8981|\u65e0\u9700|\u4e0d\u9700\u8981|\u7981\u6b62|\u52ff|\u5148\u4e0d|\u6682\u4e0d).{0,32}(?:\u521b\u5efa|\u5f00\u542f|\u542f\u52a8|\u62c9\u8d77|\u59d4\u6d3e|\u5b89\u6392|\u5206\u914d)?\s*\d+\s*(?:\u4e2a|\u540d|\u8def)?\s*(?:agent|\u667a\u80fd\u4f53|\u5b50\s*agent|\u5de5\u4f5c\u8005))/iu;

/** Detect durable fan-out wording without importing policy or storage code. */
export function hasCountedAgentAssignmentRequest(value: string | null | undefined): boolean {
  const text = typeof value === "string" ? value : "";
  return COUNTED_AGENT_ASSIGNMENT_PATTERN.test(text) && !NEGATED_COUNTED_AGENT_ASSIGNMENT_PATTERN.test(text);
}
