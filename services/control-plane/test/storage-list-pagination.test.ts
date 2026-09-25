import assert from "node:assert/strict";
import test from "node:test";

import { paginateDescendingRecords } from "../src/storage-list-pagination.js";

test("descending record cursor is stable when sort values collide", () => {
  const records = [
    { id: "a", at: "2026-08-17T00:00:00.000Z" },
    { id: "c", at: "2026-08-17T00:00:00.000Z" },
    { id: "b", at: "2026-08-17T00:00:00.000Z" },
    { id: "old", at: "2026-08-16T00:00:00.000Z" },
  ];
  const first = paginateDescendingRecords({ records, sortValue: (item) => item.at, recordId: (item) => item.id, limit: 2 });
  const second = paginateDescendingRecords({ records, sortValue: (item) => item.at, recordId: (item) => item.id, limit: 2, before: first.next_before! });

  assert.deepEqual(first.items.map((item) => item.id), ["c", "b"]);
  assert.equal(first.has_more, true);
  assert.deepEqual(second.items.map((item) => item.id), ["a", "old"]);
  assert.equal(second.has_more, false);
  assert.equal(second.next_before, null);
});

test("malformed descending record cursor fails closed", () => {
  assert.throws(
    () => paginateDescendingRecords({ records: [{ id: "a", at: "now" }], sortValue: (item) => item.at, recordId: (item) => item.id, before: "invalid" }),
    (error: unknown) => (error as { code?: string }).code === "list_cursor_invalid",
  );
});
