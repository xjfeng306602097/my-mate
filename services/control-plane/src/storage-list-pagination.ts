interface DescendingRecordCursor {
  sort_value: string;
  record_id: string;
}

function decodeCursor(value: string): DescendingRecordCursor {
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<DescendingRecordCursor>;
    if (typeof decoded.sort_value !== "string" || typeof decoded.record_id !== "string") throw new Error();
    return decoded as DescendingRecordCursor;
  } catch {
    throw Object.assign(new Error("List cursor is invalid."), { code: "list_cursor_invalid" });
  }
}

function encodeCursor(cursor: DescendingRecordCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function paginateDescendingRecords<T>(input: {
  records: T[];
  sortValue: (record: T) => string;
  recordId: (record: T) => string;
  before?: string;
  limit?: number;
  maxLimit?: number;
}): { items: T[]; has_more: boolean; next_before: string | null } {
  const sorted = [...input.records].sort((left, right) =>
    input.sortValue(right).localeCompare(input.sortValue(left)) ||
    input.recordId(right).localeCompare(input.recordId(left))
  );
  const cursor = input.before ? decodeCursor(input.before) : null;
  const remaining = cursor ? sorted.filter((record) => {
    const sortValue = input.sortValue(record);
    const recordId = input.recordId(record);
    return sortValue < cursor.sort_value ||
      (sortValue === cursor.sort_value && recordId < cursor.record_id);
  }) : sorted;
  const maxLimit = Math.max(1, Math.min(1_000, Math.floor(input.maxLimit || 500)));
  const limit = Math.max(1, Math.min(maxLimit, Math.floor(input.limit || 100)));
  const items = remaining.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    has_more: remaining.length > limit,
    next_before: remaining.length > limit && last
      ? encodeCursor({ sort_value: input.sortValue(last), record_id: input.recordId(last) })
      : null,
  };
}
