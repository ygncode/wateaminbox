# Idle outbox dispatch polling

## Loops before this change

All three run in every API process (`index.ts` starts them).

| loop | idle tick | per idle tick |
| --- | --- | --- |
| command outbox (`command-outbox.service.ts`) | 1 s | recovery transaction (`BEGIN`, `SELECT … outbox_dispatch_recovery FOR UPDATE SKIP LOCKED`, `COMMIT`) + ready-list claim (`WITH candidate … UPDATE outbox_dispatch_ready`, a `companies` join) = 4 statements, 1 transaction |
| message delivery, realtime lane | 1 s | `BEGIN`, `SELECT … message_delivery_outbox FOR UPDATE SKIP LOCKED`, `COMMIT` = 3 statements, 1 transaction |
| message delivery, push lane | 1 s | same = 3 statements, 1 transaction |

So 10 statements and 3 transactions per second per API process while idle. The
recovery page itself runs at most once a minute (its row's `next_run_at`), but
every tick opened a transaction to discover that.

`channel-message-fanout.service.ts` only enqueues; its consumer
`channel-message-delivery.service.ts` (two more 1 s lanes, same shape as
message delivery) belongs to the channel-pollers piece; see "Left open".

## Change

- `DispatchPoller` (`apps/api/src/services/dispatch-poller.ts`) replaces the
  three hand-written loops. A tick that found work polls again after 25 ms, as
  before. Empty ticks back off 1 s → 2 s → 4 s → ceiling. The ceiling is
  `OUTBOX_IDLE_POLL_MAX_MS` (default 5000, clamped to 1000–60000; an invalid
  value uses the default). It never polls faster than the old 1 s when idle.
- Due-time hints: a tick may report when its next known work is due, and the
  loop never sleeps past that (floored at 1 s). Retry back-off rows and claimed
  workspaces are therefore picked up on time, as before.
- In-process wake: `enqueueCommand` calls `wakeCommandOutbox()`, and
  `enqueueMessageDelivery` wakes the lanes it filled. The enqueue usually runs
  inside the caller's transaction, so after a wake the poller retries at 50,
  100, 200 and 400 ms before resuming the normal back-off. A wake is only an
  optimisation: other replicas, the Go worker and legacy writers are still
  found by polling within the ceiling.
- Command outbox, one round trip: `claimReadyWorkspaceOrNextDue` claims as
  before. When nothing is claimable, the same statement returns the earliest
  active marker's due time (respecting live claims), so an idle tick is one
  autocommit statement.
- Recovery: `recoverOutboxDispatch` now returns the wait until `next_run_at`.
  The dispatcher caches it and skips the recovery transaction until then, so
  it runs about once a minute. Another replica can only push `next_run_at`
  later, so a stale cache costs one extra probe. On error or an unknown wait it
  probes on the next tick, as before.
- Message delivery lanes: a cheap autocommit probe
  (`min(next_attempt_at)` per kind, served by `message_delivery_outbox_due_idx`)
  runs first. The claim transaction opens only when a job is due; an empty
  lane opens no transaction.

Unchanged: claim SQL, `FOR UPDATE SKIP LOCKED`, leases, fencing, retry delays,
ordering, the four-workspace turn bound, the `companies.status = 'active'`
gate, and the delivery/rollback semantics. No schema change: migration 120 was
not needed.

## Measurements (2026-12-16, local)

macOS arm64, Bun 1.2.18, PostgreSQL 18 (Docker, loopback). 53 active
synthetic workspaces with empty `nats_outbox` and a settled ready marker each.
The real loops ran for 60 s; every `pg.Client.query` was counted,
`BEGIN`/`COMMIT` included. Recovery was due at start and ran once in both runs.
Script: `apps/api/src/scripts/benchmark-outbox-idle.ts`.

| | before | after |
| --- | ---: | ---: |
| statements / idle minute | 613 | 58 |
| transactions / idle minute | 180 | 1 (the recovery page) |
| message delivery lanes | 360 (BEGIN/SELECT/COMMIT × 2 × 60) | 28 probes |
| command outbox claim | 60 | 14 |
| recovery | 60 transactions + 1 page | 1 page |
| API process CPU (% of a core) | 1.59 | 0.81 |

The steady-state rate after the back-off settles is 3 statements per 5 s
(≈36/min); the 60 s window includes the 1/2/4 s warm-up and the recovery page.
That is about 10.6× fewer statements and 180× fewer transactions per minute.

Wake latency (`apps/api/src/scripts/benchmark-outbox-wake.ts`): the dispatcher
idles at the 5 s ceiling, then a command is enqueued inside a transaction that
commits 30 ms later. The time from COMMIT to the dispatcher's claim:
79, 56, 57, 63 and 65 ms over five rounds (the claim happens at the first or second wake retry, after COMMIT). Before the change the expected delay was 0–1000 ms (the 1 s
tick).

## Wake mechanism alternatives

- PostgreSQL `LISTEN/NOTIFY`: the existing `mark_outbox_dispatch_ready()`
  trigger could `pg_notify` after commit, which would also wake other replicas
  and the Go worker's writes. It needs a dedicated long-lived listening
  connection per API process, plus reconnect handling. Not added (new
  infrastructure); the in-process wake covers every API enqueue path, and
  production runs one replica.
- NATS: the API already holds a NATS connection, but a NATS wake would add a
  subject and a delivery path for an optimisation. Not proposed.

## Left open

- `channel-message-delivery.service.ts` (owned by channel-pollers) has the
  same two 1 s lanes, each opening `BEGIN … FOR UPDATE SKIP LOCKED … COMMIT`
  every second (6 statements, 2 transactions per second). The same change
  applies directly: use `DispatchPoller` with a `min(next_attempt_at)` probe
  on `channel_message_delivery_outbox` (index
  `channel_message_delivery_outbox_due_idx` exists in migration 091), and call
  a `wakeChannelMessageDelivery()` from `enqueueOutboundRealtimeFanout`
  (channel-message-fanout.service.ts, owned here) and from the event-processor
  and attachment-fetch inserts. Expected effect: −360 statements and −120
  transactions per idle minute.
- `history-apply-barrier.service.ts` (worker-outbox) can reuse `DispatchPoller`.
