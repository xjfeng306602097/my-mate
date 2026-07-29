# Conversation Event Hot/Cold Retention

## Intent

Conversation events are the durable replay and audit stream behind a Session.
They remain the source for WebSocket catch-up, while the Session snapshot and
checkpoint records remain the source for reconstructing an active task.  This
policy bounds the directory scanned by a live conversation without changing
event sequence numbers or making recovery depend on a browser cache.

## Storage Contract

Fresh events are individual JSON records in `conversation-events/<session>/`.
The hot tail is moved atomically into immutable cold segment records in
`_cold/<from>-<through>.json`.  `_tier-state.json` indexes cold segments and
records any explicitly purged ranges.  The cursor and idempotency records stay
in place, so a retry of an archived event returns its original event identity
and sequence.

Replay merges cold segments with the hot tail in sequence order.  It preserves
the existing `after_sequence`, `next_after_sequence`, `has_more`, and durable
gap semantics.  A retention expiry is reported separately as `retention_gap`;
it is never disguised as corruption.  When a page contains only an expired
range, `next_after_sequence` advances across it so reconnect clients cannot
loop forever.

## Policy

The following environment variables are read at compaction time:

| Variable | Default | Meaning |
| --- | --- | --- |
| `MY_MATE_CONVERSATION_EVENT_HOT_MAX_EVENTS` | `2000` | Maximum individual event files retained in the hot tier. |
| `MY_MATE_CONVERSATION_EVENT_HOT_MAX_AGE_HOURS` | unset | Optional age at which hot records may be archived. `0` disables age cooling. |
| `MY_MATE_CONVERSATION_EVENT_ARCHIVE_BATCH_EVENTS` | `500` | Maximum records moved in one atomic compaction. |
| `MY_MATE_CONVERSATION_EVENT_COLD_RETENTION_HOURS` | unset | Optional age for cold segments. `0` means retain cold history indefinitely. |
| `MY_MATE_CONVERSATION_EVENT_ALLOW_DESTRUCTIVE_PURGE` | `false` | Required in addition to a cold retention window before deletion occurs. |

The default is non-destructive.  This is deliberate: conversation evidence can
be needed for incident investigation long after a task completes.  Operators
must explicitly opt in to deletion and should export a storage snapshot before
enabling it.

## Operations and Compatibility

Existing one-file-per-event sessions have no migration step.  The first
compaction creates the tier state and moves a contiguous prefix.  If the
cursor is missing after an older deployment or a crash, it rebuilds from both
cold and hot records.  Cold segments contain complete original event records,
therefore active-turn recovery, fencing, and idempotent tool recovery continue
to use the same identifiers.

`GET /api/sessions/:sessionId/conversation-events/retention` exposes session
tier counts, replay floor, policy, and process-level compaction metrics.  The
WebSocket `conversation.replay` acknowledgement now includes `retention_gap`.

## Guardrails

- Segment writes, hot-record deletion, and tier-index updates share one storage
  transaction when the backend supports it.
- A corrupt or missing cold segment is exposed through `sequence_gap`, never
  silently skipped.
- The idempotency index is retained independently of cold expiry so a resumed
  turn cannot repeat a side effect merely because its display/audit event aged
  out.
- Automatic maintenance is best-effort and never blocks a user turn.  Failed
  maintenance increments a metric; the original hot events remain intact.
