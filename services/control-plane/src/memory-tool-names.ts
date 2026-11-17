export const MEMORY_MANAGEMENT_TOOL_NAMES = [
  "memory_search", "memory_get", "memory_remember", "memory_update",
  "memory_forget", "memory_restore", "memory_cleanup", "memory_consolidate",
] as const;

export const MEMORY_CONVERSATION_TOOL_NAMES = [...MEMORY_MANAGEMENT_TOOL_NAMES, "session_recall"] as const;
