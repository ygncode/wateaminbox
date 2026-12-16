# Idle channel pollers

## Before

Production profile (2026-12-16): 53 active workspaces, all `write_authority =
'neutral'`. Three API loops walked every one of them about every 1.6 s and made
up about 270 of the 313 transactions per second:

| loop | per workspace, per pass |
| --- | --- |
| outbound (`channel-outbound.service.ts`) | flags lookup, `isChannelSpineTenantReady` catalog query, `BEGIN` / claim / `COMMIT` |
| event retry (`channel-event-retry.service.ts`) | flags lookup, readiness, inbox select |
| attachment fetch (`channel-attachment-fetch.service.ts`) | flags lookup, `BEGIN` / claim / `COMMIT` |

Two more 1 s lanes (`channel-message-delivery.service.ts`, realtime and push)
each opened a transaction for a locking claim on an empty global table. The
readiness query seq-scanned `pg_namespace` and fanned out over the same bare
index name in every tenant schema. It accounted for more than half of all
tuples PostgreSQL returned.

## Change

- **Readiness** (`channel-spine-readiness.service.ts`). The namespace is
  resolved with `to_regnamespace()` and matched by OID, so lookups use
  `pg_class_relname_nsp_index` on both keys. A missing schema is "not ready".
  The answer is not cached: idle passes no longer reach this check (the due
  probe below skips idle workspaces), so a cache would save no idle work and
  could go stale after an out-of-band index drop or on another replica.
- **Candidates with authority** (`channel-polling-companies.ts`).
  `listChannelPollingCompanies` returns each neutral workspace's flag row,
  validated by the same `parseChannelSpineWorkspaceAuthority` that
  `getChannelSpineWorkspaceAuthority` uses. This row is only used to choose
  which providers to probe. Each dispatcher still reads authority fresh
  (`getChannelSpineWorkspaceAuthority`) right before claiming, and still checks
  readiness where it did before.
- **One due probe per tick** (`probeTenantQueueDue`). The probe is a single
  `UNION ALL` of one scalar `min(due)` subquery per workspace (batches of 50,
  sized for PostgreSQL's default lock table),
  answered from each queue's due index. It returns empty, due now, or due in N
  ms. Only workspaces with something due run their normal per-workspace path,
  which is unchanged: authority, readiness, the locking claim, then dispatch.
  If a batch fails, its workspaces are re-probed one by one (warned at most
  once a minute); a workspace whose own probe fails (for example a missing
  table) is reported due, so it runs and logs exactly as before. Each probe is
  a superset of its claim: outbound applies the provider filter but not the
  archived-account, account-online or lease conditions; event retry applies
  the provider filter; attachment fetch applies the provider and
  archived-account filters and counts a held lease as due when it expires. A
  due row that cannot be claimed therefore costs the old per-workspace path
  only for that workspace. Outbound lease recovery is also
  probed: it touches only workspaces whose dispatching leases have expired.
- **Backoff and wake.** All five loops run on the shared `DispatchPoller`
  (`dispatch-poller.ts`, from the outbox-dispatch piece):
  - Busy: 25 ms between passes, as before.
  - Idle: 1 s → 2 s → 4 s, up to `OUTBOX_IDLE_POLL_MAX_MS` (default 5 s).
  - The probe's next-due hint means a row due later is never slept past.
  - Wakes are registered in `channel-poller.ts` and exported as
    `wakeChannelOutbound`, `wakeChannelEventRetry`,
    `wakeChannelAttachmentFetch` and `wakeChannelMessageDelivery(kind?)`.
  - Wakes come from every outbound-intent insert or requeue path:
    `insertNeutralOutboundSend`, the conversation send, the MCP send, the
    reaction and action routes, and the failed-send retry.
  - Wakes also come from every insert into `channel_message_delivery_outbox`:
    `enqueueOutboundRealtimeFanout`, the event processor's `enqueueFanout`, and
    the attachment-fetch completion.
  - After an applied event commits, the event processor wakes only the queues
    that received a row: a delivery lane for each delivery-outbox row it
    inserted, attachment fetch for a pending attachment with a provider id.
    A failed event is already rescheduled at least 5 s ahead, so it does not
    wake event retry.
  - A wake can fire before its row commits, so empty ticks right after one
    retry quickly. A tick that sees committed work that is not yet due ends
    that burst at once.

  Correctness never depends on a wake. Other replicas and processes are found by
  polling, at most 5 s late by default. Set `OUTBOX_IDLE_POLL_MAX_MS=1000` to
  restore the old cadence.
- **Channel message delivery.** Each lane first runs one autocommit
  `min(next_attempt_at)` read on the `(kind, next_attempt_at, created_at)`
  index. The claim transaction runs only when a row is due.

Ready tables (a trigger-maintained `public.*_ready` per queue) were not adopted.
The probe already gives a constant number of statements per tick with no
migration, no triggers on hot tenant tables, and no second source of truth to
reconcile.

## Measurements (local, 2026-12-16)

Setup:

- macOS arm64, Bun 1.2.18, PostgreSQL 18 (docker `postgres:18-alpine`,
  `max_locks_per_transaction=1024`).
- 53 active neutral workspaces, all providers enabled, spine indexes valid,
  empty queues.
- Statements counted by wrapping `pg.Client.prototype.query`. Each per-pass
  figure is the mean of 10 passes after one warm-up pass.
- The 60 s run starts the five loops exactly as `index.ts` does.
- Baseline is `69ff986e` (origin/main, PR #544 included). The script is
  identical for both runs.

| per idle pass | before: statements | before: ms | after: statements | after: ms |
| --- | ---: | ---: | ---: | ---: |
| outbound | 281 | 226 | 2 | 12 |
| event retry | 169 | 119 | 2 | 10 |
| attachment fetch | 225 | 138 | 2 | 24 |
| delivery, realtime lane | 3 | 1.5 | 1 | 0.6 |
| delivery, push lane | 3 | 1.5 | 1 | 0.5 |

| 60 s idle run, five loops | before | after |
| --- | ---: | ---: |
| statements per minute | 34,275 | 116 |
| API process CPU (% of one core) | 15.5 % | 1.8 % |

That is about 295 times fewer statements. The API CPU figure covers the Bun
process only; PostgreSQL CPU was not measured here, but every statement removed
was a planned and executed query, most of them catalog lookups.

**Send latency.** With the loops idle at their 5 s ceiling,
`wakeChannelOutbound()` produced the outbound poller's first statement after
37, 26, 26, 30 and 26 ms (25 ms is the poller's wake delay). Without a wake, a
send from another replica waits at most the idle ceiling.

These are synthetic local numbers, not production measurements.
