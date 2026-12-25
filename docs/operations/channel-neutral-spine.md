# Channel-neutral spine operations

This branch adds additive channel-neutral schema, Telegram Bot as the first
non-linked-device provider, and fenced linked-device dual-write/cutover
primitives. It is **not** production-ready as a complete RFC implementation.
Do not deploy, enable workspace flags, or run backfill against customer data
without a separate explicit approval.

## What this branch may enable later

- Additive tenant tables and public ingress/fanout routes.
- Encrypted Telegram Bot credentials and verified webhook ingress.
- Idempotent normalized event application and leased outbound/media jobs.
- Independent workspace flags for dual-write, shadow, neutral reads, write
  authority, and per-provider enablement. Missing/malformed flags fail closed
  to legacy/off.

## Required gates before any workspace enablement

1. Apply migrations `090`–`100` with all flags off. Confirm legacy messaging.
2. Run `apps/api/src/scripts/reconcile-channel-spine-indexes.ts` for every
   tenant. Unique message/reaction/assignment/case/state indexes are **not**
   created by migration `092`; ingress, provisioning, and outbound dispatch
   fail closed until those indexes exist and are valid.
3. Set `CHANNEL_CREDENTIAL_ENCRYPTION_KEYS` and
   `CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION` before provisioning Telegram.
   Startup does not currently require them in every production process because
   linked-device-only hosts may not store provider secrets.
4. Deploy the same authority-aware API revision to every replica before
   dual-write or write-authority changes.
5. Enable flags in the RFC canary order: schema → dual-write/backfill →
   shadow → reads → linked-device write authority → one test Telegram account.

## Rollback

Flag-first only:

1. Disable new outbound admission and keep uncertain Telegram sends from
   retrying.
2. Keep ingress retryable if it cannot durably retain a verified event.
3. Return linked-device reads/writes to legacy only on an image that still
   understands accepted neutral rows.
4. Never drop additive tables, reuse idempotency keys, or delete provider IDs
   to force a resend.

Once a Telegram account has accepted traffic, turning flags off does not make
legacy WhatsApp code authoritative for that data.

## Legacy API deprecation window

Contact-id conversation routes remain supported as a compatibility façade.
New clients should prefer conversation UUIDs for assign, state, send, search
(`conversationId`), and merge. Do not remove contact-id routes in this
release. Retirement is a later maintenance change after a documented window.

## Contact merge (RFC phase 8)

Merge is implemented and gated. `POST /contacts/:id/merge` requires an admin or
owner role **and** a workspace whose channel-spine write authority is `neutral`
with a reconciled tenant schema; missing, invalid, or unreadable flags return
409 rather than merging against legacy contact-scoped workflow rows.

A merge moves `contact_endpoints` to the surviving contact, writes an immutable
`contact_merge_events` row plus per-endpoint reassignment audit rows, marks the
source `merged_into_contact_id`, refreshes the contacts search projection, and
leaves every conversation, message, assignment, case, state, note, and tag
exactly where it was.

Alias resolution is deliberately asymmetric:

- contact-profile reads follow `merged_into_contact_id` to the canonical row;
- conversation/workflow routes never follow merge aliases, so an old chat URL
  keeps resolving to its own conversation after its customer row was merged.

`GET /contacts/:id/merge-suggestions` (admin/owner) returns read-only candidate
evidence and is not behind the execution gate, so operators can review
candidates before a workspace is allowed to act on them. Candidates come only
from a shared normalized phone/email on person-like endpoints; names, avatars,
and usernames are never matched, and group/bot/shared endpoints are excluded on
both sides — a merge touching one is refused outright.

Unmerge is not implemented. Correct a wrong merge by creating a new contact and
reassigning the affected endpoints, which leaves the original audit trail
intact.

## Connecting a channel locally

Settings → Connections is channel-neutral. "Add connection" opens a provider
picker; WhatsApp continues into QR pairing, Telegram asks for a BotFather
token. A provider the workspace may not connect is shown disabled with the
server's own reason, from `GET /channel-accounts/providers`.

The Meta channels (WhatsApp Business Platform, Messenger and Instagram) are
configured per deployment with one Meta app and enabled per
workspace with the `meta_cloud` provider; see
[docs/channels/meta.md](../channels/meta.md).

To connect a Telegram bot in a local workspace:

1. Set `CHANNEL_CREDENTIAL_ENCRYPTION_KEYS` and
   `CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION` for the API process. The keyring is
   `<version>:<32 bytes base64>` (`openssl rand -base64 32`) and the active
   version must name an entry in it. Both are blank in the checked-in example,
   and a provider that stores a secret reports itself unavailable until they
   are set.
2. Point `APP_URL` at a publicly reachable HTTPS origin. Telegram registers a
   webhook against it, so `localhost` cannot work — use a tunnel.
3. Enable the workspace flags:

   ```sh
   bun run apps/api/src/scripts/set-channel-spine-flags.ts \
     --company <workspace uuid> --dual-write --shadow --reads \
     --authority neutral --providers telegram_bot
   ```

4. Build the concurrent indexes, which provisioning fails closed without:

   ```sh
   bun run apps/api/src/scripts/reconcile-channel-spine-indexes.ts --apply
   ```

The flag script is an operator tool, not an API. Rollout order and approval
for anything beyond a local workspace are unchanged.

## Rolling a channel out to workspaces

Flags are per workspace and fail closed when absent, so a workspace with no
row stays on the legacy path. Nothing enables itself.

Set them with the shipped script rather than by hand; it advances the revision
the table's own trigger audits:

```sh
# One workspace, then watch it.
bun run apps/api/src/scripts/set-channel-spine-flags.ts \
  --company <uuid> --dual-write --shadow --reads \
  --authority neutral --providers telegram_bot

# Widen once it looks right. --dry-run prints what would change.
bun run apps/api/src/scripts/set-channel-spine-flags.ts \
  --all --dry-run --dual-write --shadow --reads \
  --authority neutral --providers telegram_bot
```

In a deployed image the script is at
`/app/apps/api/dist/scripts/set-channel-spine-flags.js` and must be run
through the secret entrypoint so it inherits `DATABASE_URL`:

```sh
docker exec <api-container> /usr/local/bin/secret-entrypoint \
  bun run /app/apps/api/dist/scripts/set-channel-spine-flags.js --all --dry-run ...
```

`--all` skips a workspace with no owner rather than aborting the run, because
the flag row records who made the change.

### New workspaces

`CHANNEL_SPINE_DEFAULT_PROVIDERS` names the providers a newly created
workspace starts with; `CHANNEL_SPINE_DEFAULT_REVISION` is recorded on the row
it writes. Empty means new workspaces begin on legacy, which is the default
and the right one for self-hosted deployments.

Seeding writes a real per-workspace row rather than making absence mean
"enabled", so the fail-closed rule still holds, every workspace remains
individually revocable, and the audit trail shows when each was enabled. A
seeding failure is logged and never blocks the signup that triggered it; that
workspace simply starts on legacy.

## Capability-driven UI

Neutral channel threads render inside `ChannelComposerGate`, which resolves the
account's adapter contract into composer switches and publishes them through
`ComposerFeaturesContext`. Text composition, attachments (and which attachment
kinds), scheduling, typing indicators, group mentions, and the text length
limit all come from that descriptor. Message actions are filtered the same way
through `MessageActionsProvider`: an action the adapter does not report is not
passed to the thread at all, so no menu entry can invoke it. Legacy
linked-device threads pass no descriptor and keep their existing behaviour.

## Continuous reconciliation

Dual write is best-effort: a shadow write that fails records a row in
`channel_spine_reconciliation_journal` and returns, so it can never abort the
legacy mutation that is still authoritative.

`channel-spine-reconciler.service.ts` runs in the API every five minutes and
converges the gap two ways:

- it drains the journal with exponential backoff, quarantining a row after
  eight failed attempts so a genuinely broken row cannot hide behind a
  permanently non-empty backlog;
- it sweeps legacy WhatsApp messages that still have no `conversation_id` and
  were never journaled at all - rows predating dual write, written by an old
  replica, or left by a writer that died between the two writes.

Rows are claimed with `FOR UPDATE SKIP LOCKED`, so running it on every API
replica divides the backlog rather than duplicating it.

An empty pending backlog is the signal that a workspace's legacy and neutral
data agree. Check it before widening any provider enablement:

```sql
SELECT count(*) FROM <tenant>.channel_spine_reconciliation_journal
WHERE status = 'pending';
```

Quarantined rows need explicit repair; they are not retried.

## Reviewing duplicates in the inbox

The contact profile shows a "Possible duplicates" section to owners and
admins, listing customers that share a normalized phone number or email with
the one on screen. Names and avatars are never matched, so a display-name
collision cannot produce a candidate.

Merging from there names the surviving customer explicitly and reports the
merge event id in the confirmation toast. That id is what the correction
endpoint below needs, and it is the only place it is shown.

## Correcting a merge

`POST /contacts/merges/:mergeEventId/unmerge` reverses one merge, behind the
same admin/owner and neutral-authority gate as merging. It restores the
endpoints that merge moved, revives the source customer, and leaves every
conversation, message, assignment, case, note, and tag exactly where it is -
none of them ever moved.

Only the merge currently in effect can be reversed. An endpoint that has since
been moved on by a later merge or a manual reassignment is skipped and counted
in `skippedEndpoints` rather than dragged back, so a newer decision is never
silently clobbered.

## Moving linked-device WhatsApp onto the spine

The order matters. Each step is verifiable and the last one is a flag flip
that reverses instantly.

### 1. Backfill

Neutral rows are created for new traffic by dual write, but history is not.
Run the checkpointed backfill; it is idempotent and resumable, so an
interrupted run is re-run rather than repaired.

```sh
docker exec <api-container> /usr/local/bin/secret-entrypoint \
  bun run /app/apps/api/dist/scripts/backfill-channel-spine.js --all --apply
```

`--all` skips workspaces that are not dual-writing rather than aborting.
Naming a workspace explicitly that is not enabled is still an error.

#### Batch size is a production safety setting, not a throughput knob

Run the backfill with `--batch-size=25` against a workspace that is taking
live traffic.

At the default of 250 the batch holds its locks long enough to deadlock
against the *live* inbound message handler, not merely against the
reconciler. PostgreSQL then picks a victim, and when the victim is the live
handler a real customer message fails to process. Observed on 2026-09-09:
eighteen deadlocks in four minutes on the busiest workspace, all resolving to
`MessageHandler` and `NatsLifecycle`.

Nothing was lost - the handler's transaction rolls back whole and NATS
redelivers, which is exactly what that design is for, and afterwards the
consumers showed zero pending, zero ack-pending and zero redelivered. But the
inbox was briefly failing to ingest messages, and neither load average nor
request latency moved while it happened. **Only the error count showed it.**
Watch `grep -c deadlock` on both API replicas, not the host metrics.

At 25 the same workspace ran with no live deadlocks at roughly half the
throughput. That trade is worth it: the backfill is never urgent, and the
inbox always is.

### 2. Prove parity before trusting it

Both must hold for every workspace before enabling the provider:

```sql
-- nothing left unmirrored
SELECT count(*) FROM <tenant>.messages
WHERE conversation_id IS NULL AND contact_id IS NOT NULL
  AND whatsapp_connection_id IS NOT NULL;

-- nothing stuck
SELECT status, count(*) FROM <tenant>.channel_spine_reconciliation_journal
GROUP BY status;
```

Then watch the API logs for `Linked-device normalization shadow mismatch`.
A non-zero rate means legacy and neutral disagree about live traffic, and the
provider must not be enabled until it is explained. This is RFC phase 4's exit
criterion and it is the whole point of the shadow.

### 3. Enable the provider

```sh
... set-channel-spine-flags.js --all --dual-write --shadow --reads \
  --authority neutral --providers telegram_bot,whatsapp_linked_device
```

Outbound WhatsApp sends now go through the linked-device adapter: the route
writes a message plus an outbound intent atomically, and the dispatcher claims
the intent and emits the same NATS command the legacy path always sent.
Inbound events deliberately stay on the legacy handler with dual write, which
produces the same neutral rows without moving the ingest path.

### 4. Rollback

Drop the provider from the list. Sends return to the legacy path on the next
request; nothing needs to be undone, because the neutral rows dual write
created are still correct and still maintained.

```sh
... set-channel-spine-flags.js --all --dual-write --shadow --reads \
  --authority neutral --providers telegram_bot
```

Intents already claimed finish on the adapter. Anything still pending is
retried by the dispatcher only while its provider is enabled, so pending
intents stop being claimed rather than failing.

## Current production state

As of 2026-09-09 every active workspace runs linked-device WhatsApp through
the spine: `write_authority = neutral` with both `telegram_bot` and
`whatsapp_linked_device` enabled, history backfilled to zero unmirrored rows,
and an empty reconciliation journal.

The two workspaces that still show unmirrored messages are `deleted` and carry
no flags, so the backfill skips them by design. That is not a gap.

Sending diverges by client and it is worth knowing which is which. The inbox
posts to `/messages`, which honours the flags and therefore takes the neutral
path. The MCP `send_message` tool routes a WhatsApp contact down the legacy
path unconditionally and never consults them. Both end in the same NATS
command, so both work; only the route differs.

## Restoring, and the index that has to come with it

A restore drill on 2026-09-10 restored the 02:25 dump into a scratch database
and compared it against production. Every table matched except `messages`,
which was short by exactly the number that arrived after the snapshot: the
backup is complete and consistent as of its own time.

It also found the thing worth knowing. The restored copy had no
`msg_conv_recent_idx`, because the backup predates it, and the chat list is
now anchored on conversations - so the inbox query that runs in 54ms against
production **timed out after sixty seconds** against the restore. A restore
from any backup taken before that index existed produces a database that
technically holds every row and cannot serve an inbox.

So the index reconcile is part of the restore, not a follow-up:

```sh
docker exec <api-container> /usr/local/bin/secret-entrypoint \
  bun run /app/apps/api/dist/scripts/reconcile-channel-spine-indexes.js --apply
```

Two smaller things the drill turned up:

- `pg_restore` is not installed on the host. Restores go through the postgres
  container: `gunzip -c <dump>.gz | docker exec -i <postgres> pg_restore ...`.
- The restic repository lives under `/opt/wateaminbox/secrets`, not under the
  control-plane directory. Pointing at the wrong one makes `restic snapshots`
  report almost nothing, which reads as a backup failure and is not one - the
  repository held 53 snapshots at the time of the drill.

## Known remaining work

Still incomplete before claiming the RFC finished:

- Assignment/cases/state `contact_id` is nullable (migration `098`) but most
  WhatsApp paths still dual-write a bridge contact. That dual-write is the
  intended transitional state; RFC phase 9 retires it.
- Database integration tests use `RUN_DB_INTEGRATION=1` against local Postgres
  (`localhost:4447` in docker-compose) and run with a 30s timeout, because
  building a tenant schema does not fit Bun's 5s default.
- Go lint/vet uses `vendor/whatsmeow` in this worktree.
- Phase 9 must not drop legacy WhatsApp columns in this branch.
- `repairNoGapRows` is not scoped to linked-device rows the way the backfill
  phases are, so a contact with no WhatsApp connection or no JID would be
  treated as an unrepairable blocked row and stop the sweep. No production
  workspace has such a contact today, which is why the fleet run is unaffected,
  but an imported contact could create one.

## Recovery notes

- Telegram webhook configure/disconnect is split across provider calls and
  database transactions. A failed activation or disconnect can leave a pending
  or disabled account; reconnect/retry the same bot instead of creating a
  second live account.
- Ambiguous Telegram send outcomes are `uncertain`, not retried.
- Provider redelivery with a new `receivedAt` is a duplicate, not a collision.

## Queue limits that apply to every provider

- **Events about a message that is not stored.** A delivery status, reaction,
  edit or deletion that names a message the workspace does not hold stays
  `pending` in `channel_event_inbox` with `message_dependency_missing` and is
  retried, because such an event can arrive seconds before its message. It
  is retried until 60 minutes after it was **first received** and is then
  `quarantined` with `message_dependency_expired`. The number of attempts
  does not shorten the wait: a provider that delivers the same event again
  while it waits (a gateway resends within seconds) adds attempts only. A
  quarantined row keeps its reason when the provider delivers the event yet
  again. Before this limit such a row was retried every 15 minutes without
  end.
- **Events PostgreSQL rejects.** An event whose application fails with a
  data exception (SQLSTATE class 22) is quarantined at once: the same data
  fails the same way on every attempt.
- **Fairness.** The event retry poller applies one event per pass and starts
  each pass after the workspace it served last, so a workspace with many due
  events does not delay the others. Within one API process; each replica
  keeps its own position.
- **Transient send failures.** An outbound intent that keeps failing for a
  reason that may pass (rate limit, provider or storage unavailable) is
  retried with backoff. It is given up on when it is more than 24 hours old
  (from when it was created, or from when a person last pressed Retry)
  **and** has been attempted at least 5 times. Both conditions are needed
  because an intent is not attempted at all while its account is offline: a
  message queued for a phone or gateway that was down for a day is a day
  old on its first attempt, and still gets its attempts. It is then marked
  `failed`; its `last_error_code` is `retry_window_expired:<last reason>`
  and the message shows the last reason.
- **Concurrent sends.** The outbound poller keeps up to 4 sends in flight,
  never two for the same channel account, so one slow provider call delays
  only that account. A send in flight renews its 30-second lease every 10
  seconds (for at most 5 minutes), so lease recovery on this or another API
  replica does not mark a running send as uncertain. On shutdown the API
  waits for sends in flight, within its shutdown deadline, before it closes
  the database pools. A send still running at the deadline is recorded as
  uncertain by lease recovery after the restart, as before.
- **Order of an account's messages.** One API process sends an account's
  messages one at a time, oldest due first. Order is not guaranteed in two
  cases, both unchanged by the concurrency above: a message that gets a
  passing failure is retried later, after messages queued behind it; and
  two API replicas can each hold a send for the same account.

To list what was given up on in one workspace:

```sql
SELECT external_event_scope, kind, last_error_code, count(*)
FROM <tenant>.channel_event_inbox
WHERE status = 'quarantined'
GROUP BY 1, 2, 3;
```

Rows whose `external_event_scope` ends in `:follow-up:v1` are follow-up jobs
of the Meta channels, not provider events.

## What changes for existing providers

The Meta channels are off until an operator sets `META_*`: no Meta adapter
is registered, the Meta follow-up pollers find no workspace to visit, and
the webhook answers `404`. Migration 120 adds one empty public table and
changes no tenant schema. The following changes to shared code take effect
for Telegram, the gateways and linked-device WhatsApp as soon as this
version is deployed, whether or not Meta is configured.

**Sending**

1. Up to 4 channel accounts send at the same time (one message at a time
   per account), and a send in flight renews its lease. Before, one send ran
   at a time for the whole deployment.
2. A send that keeps getting a passing failure is given up on once it is
   more than 24 hours old and has been attempted at least 5 times. Before,
   it was retried without end. A message that waited a day for an offline
   account is not failed on its first attempts.
3. **Retry** also works for a message the provider accepted and later
   reported as failed. The same intent is queued again with a new
   `attemptKey`; no second message is written. Before, Retry answered `404`
   for such a message on a channel account.
4. A permanently failed send stores the adapter's error code in
   `messages.metadata.error`, and Retry clears it.
5. `POST /api/messages` (for a contact on a channel account) and Retry ask
   the adapter for its capabilities and refuse a message the channel cannot
   send: a closed messaging window (`409 MESSAGING_WINDOW_CLOSED`), a
   message type the adapter does not list as enabled
   (`400 MESSAGE_TYPE_UNSUPPORTED`), or a file outside the content types or
   size the adapter lists (`400`). Linked-device WhatsApp is exempt from the
   message-type rule. Telegram and linked-device WhatsApp report no
   messaging window and no content-type list, so for Telegram only the
   message-type rule can newly refuse anything; a gateway is held to
   whatever its own capabilities say. When
   capabilities cannot be read, nothing is refused here and the dispatcher
   decides, as before. For a gateway that does not answer, the capability
   call can add up to 20 seconds to these two routes.

**Receiving**

6. An event about a message that is not stored is quarantined 60 minutes
   after it was first received. Before, it was retried every 15 minutes
   without end. On the first passes after the upgrade, every such row that
   is already older than 60 minutes is quarantined when its next retry
   comes due (within 15 minutes of the deploy), one row per poller pass and
   in turn between workspaces. The poller logs these as a count per minute
   (`Channel events about messages that are not stored`), not one line per
   row. To see how many rows this will be before deploying:

   ```sql
   SELECT count(*) FROM <tenant>.channel_event_inbox
   WHERE status = 'pending'
     AND last_error_code = 'message_dependency_missing'
     AND received_at < now() - interval '60 minutes';
   ```

7. An event whose application fails with a PostgreSQL data exception
   (SQLSTATE class 22) is quarantined at once instead of being retried.
8. The event retry poller takes turns between workspaces instead of always
   starting from the lowest workspace ID.
9. A `failed` delivery status now overrides a message that was `sent` (it
   already overrode `pending`), and stores the provider's error code and
   detail in `messages.metadata`.
10. More of an event is stored for display: `endpoint.upsert` provider
    metadata is merged into the endpoint, and a shared location or contact
    card in a message's provider metadata is copied into `messages.metadata`.

**Small extra queries**

11. Opening a conversation runs one query to decide whether to queue a
    provider read receipt (queued only for Meta accounts).
12. Pairing a linked-device WhatsApp number runs one query to refuse a
    number that is already connected as WhatsApp Business in the workspace.
13. Deleting a workspace runs one query for Meta bindings to release.
14. Permanently deleting a channel account also deletes its Meta binding
    rows.

## Known CI flakes

Two failures show up on unrelated pull requests and are not regressions:

- `static` fails when the runner image's Google Chrome apt source serves a bad
  index. `apt-get update` fails as a whole when any source does, which took the
  ripgrep install and the entire job with it. The step now skips apt when
  ripgrep is already present and otherwise drops third-party sources by what
  they point at.
- `go-race` fails intermittently on
  `TestStop_CollectsEveryWorkerFailure`, where a healthy worker is reported as
  neither stopped nor removed. The stop refuses to signal a PID whose
  `/proc/<pid>/environ` does not identify the expected worker, which is real
  protection against signalling a reused PID; under `-race` on a loaded runner
  that check does not always resolve in time. Re-run it. Do not relax the
  check to make the test pass - it guards a process signal.
