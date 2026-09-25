# Conversation relational slice — integration notes

This directory is intentionally not wired into `app.ts`, `storage-backend.ts`,
or any current conversation/session store.  It is a Phase-2 preparation slice:
applying its DDL and using its repository must not alter production read/write
behaviour until an explicit domain cutover is approved.

## What it guarantees

- Existing IDs, explicit message/event sequence values, and ISO timestamps are
  caller-owned and persisted unchanged.
- `session_messages` and `conversation_events` enforce one sequence per
  session; their repository API only inserts, never updates or deletes them.
- Event/action/message idempotency is scoped to a session. A replay with the
  same non-null key returns the original row.
- Turn-lease generation and fencing token are monotonic caller-owned values.
  Only one active lease per session is allowed. The lease aggregate changes
  state on release, while `conversation_turn_lease_events` retains immutable
  acquire/release evidence.
- FK enforcement is enabled before DDL is applied. Session deletion is
  deliberately restricted: compaction/archive must be an explicit future
  operation, never a cascading accident.

## Future integration sequence

1. Register this exact DDL in a checksummed migration, after confirming no
   existing relation table uses these names.
2. Backfill a fixed session range from `json_records`, preserving IDs and
   validating counts, content digests, event sequences, and idempotency keys.
3. Run this repository in shadow mode only; compare it with the current JSON
   stores without fallback reads from JSON when relational reads fail.
4. Move one transaction boundary at a time (message + lease + checkpoint +
   event), then declare the relational source authoritative for that domain.
5. Retain `json_records` as a transactional mirror for one release observation
   window. Remove the mirror only after parity and recovery exercises pass.

The repository intentionally does not encode current application status
transitions, Provider calls, checkpoint logic, or a generic ORM. Those stay in
the existing domain layer until their dedicated cutover work.
