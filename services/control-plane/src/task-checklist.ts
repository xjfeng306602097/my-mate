// The Main Agent's own checklist for a Task: the concrete steps it is taking,
// each pending, in progress or completed. It gives direct work (no Workflow,
// no delegation) the same trackable sub-steps a Workflow has, and the Task
// page shows it as the Task's progress. It runs nothing and needs no approval.
import { getSession, saveSession } from "./session-store.js";
import type { SessionRecord, TaskGuideStepProjection, TaskGuideStepStatus } from "./types.js";
import { nowIso } from "./utils.js";

export const TASK_CHECKLIST_TOOL_NAME = "task_checklist_update";
export const TASK_CHECKLIST_MAX_ITEMS = 20;

export type TaskChecklistItemStatus = "pending" | "in_progress" | "completed";

export interface TaskChecklistItem {
  id: string;
  title: string;
  status: TaskChecklistItemStatus;
}

export interface TaskChecklist {
  items: TaskChecklistItem[];
  updated_at: string;
}

export const TASK_CHECKLIST_TOOL_DEFINITION = {
  name: TASK_CHECKLIST_TOOL_NAME,
  description: "Write this Task's checklist: the concrete steps you are taking, in order. Send the whole list every time, each step pending, in_progress or completed. Use it when the work has three or more distinct steps: write it before you start, keep the step you are on in_progress, and mark a step completed as soon as it is done. The user sees the checklist as the Task's progress. It runs nothing, needs no approval, and is not a Workflow.",
  input_schema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        minItems: 1,
        maxItems: TASK_CHECKLIST_MAX_ITEMS,
        items: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1, maxLength: 160 },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["title", "status"],
          additionalProperties: false,
        },
      },
    },
    required: ["items"],
    additionalProperties: false,
  },
} as const;

const ITEM_STATUSES = new Set<TaskChecklistItemStatus>(["pending", "in_progress", "completed"]);

function itemsFrom(value: unknown): TaskChecklistItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title.replace(/\s+/gu, " ").trim().slice(0, 160) : "";
    const status = ITEM_STATUSES.has(record.status as TaskChecklistItemStatus)
      ? record.status as TaskChecklistItemStatus
      : "pending";
    return title ? [{ title, status }] : [];
  }).slice(0, TASK_CHECKLIST_MAX_ITEMS).map((item, index) => ({ id: `checklist-${index + 1}`, ...item }));
}

/** The checklist stored on a Session, or null when there is none. */
export function taskChecklistFromSession(session: SessionRecord | null | undefined): TaskChecklist | null {
  const stored = session?.metadata?.task_checklist;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const items = itemsFrom((stored as Record<string, unknown>).items);
  if (!items.length) return null;
  const updatedAt = (stored as Record<string, unknown>).updated_at;
  return { items, updated_at: typeof updatedAt === "string" ? updatedAt : "" };
}

/**
 * Replaces the Session's checklist. The running Turn holds its own Session
 * object and saves it later, so both that object and the stored record are
 * updated: the Task page sees the change now and the Turn does not undo it.
 */
export function updateTaskChecklist(session: SessionRecord, args: Record<string, unknown>): Record<string, unknown> {
  const items = itemsFrom(args.items);
  const checklist: TaskChecklist = { items, updated_at: nowIso() };
  session.metadata = { ...(session.metadata || {}), task_checklist: checklist };
  const stored = getSession(session.session_id);
  if (stored) {
    stored.metadata = { ...(stored.metadata || {}), task_checklist: checklist };
    saveSession(stored);
  }
  const completed = items.filter((item) => item.status === "completed").length;
  return {
    ok: true,
    checklist_saved: true,
    completed,
    total: items.length,
    items,
    message: `Checklist saved (${completed} of ${items.length} done). The user sees it as the Task's progress; update it as steps finish.`,
  };
}

/**
 * A Turn that finished leaves no step running. Models often write the final
 * answer right after marking the last step in_progress and never send the
 * closing update, so the stored checklist kept that step in_progress and any
 * reader holding a snapshot from before the checkpoint completed showed it
 * spinning for good (session i1ztlp). Only the given Session object is
 * changed; the caller saves it. Pending steps stay pending: they were not done.
 */
export function settleTaskChecklist(session: SessionRecord): boolean {
  const checklist = taskChecklistFromSession(session);
  if (!checklist?.items.some((item) => item.status === "in_progress")) return false;
  session.metadata = {
    ...(session.metadata || {}),
    task_checklist: {
      items: checklist.items.map((item) => item.status === "in_progress" ? { ...item, status: "completed" as const } : item),
      updated_at: nowIso(),
    },
  };
  return true;
}

const GUIDE_STATUS: Record<TaskChecklistItemStatus, TaskGuideStepStatus> = {
  pending: "queued",
  in_progress: "working",
  completed: "completed",
};

/** The checklist as Task guide steps for the Task page. */
export function taskChecklistGuideSteps(session: SessionRecord | null | undefined): TaskGuideStepProjection[] {
  return (taskChecklistFromSession(session)?.items || []).map((item) => ({
    step_id: item.id,
    title: item.title,
    status: GUIDE_STATUS[item.status],
    summary: "",
    output_count: 0,
  }));
}
