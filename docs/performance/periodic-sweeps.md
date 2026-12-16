# Idle periodic sweeps

## Change

Periodic sweeps use a read-only `UNION ALL` of per-tenant `EXISTS` probes before
entering their existing processing paths. A statement covers at most 64
workspaces. Each tick reads the current company list and current due work; there
is no negative cache, wake-up dependency, or longer polling interval. Scheduled
messages retain their 15-second cadence, including bulk leaves, orphan cleanup,
and expired processing leases. Application-clock deadlines remain application
clock deadlines; database-clock deadlines remain database clock deadlines.

The probes are advisory. Claims, locks, ordering, lease checks, provider authority
validation, retries, and tenant-scoped writes stay in the existing paths. A failed
batch falls back to those paths for every company in that batch, preserving
per-tenant error isolation during incomplete provisioning or migrations.

The reconciler filters its public company query by `dual_write_enabled`, then
retains canonical authority validation and readiness checks for candidates.
Message cleanup batches only the media-recovery probe. Its processed-command
reconciliation and timeout queries are unchanged, as are all pool settings.
No migration or new index is needed.

## Measured idle work

Local measurement on 2026-12-16: macOS arm64, installed Bun 1.2.18 (the repository
pins 1.3.14), disposable Docker `postgres:18-alpine`, 53 active synthetic companies
with fully migrated empty tenant schemas. Every workspace has configured neutral
authority and all three providers enabled; dual write is disabled. There are no
connections, schedules, alerts, cleanup items, or avatars. No production system
or data was used.

Baseline source: `69ff986e`. A Bun runtime loader substituted the baseline's eight
service modules; the remaining code and database fixture were identical. Private
cycle functions were exposed by the loader only to invoke a single tick.
`pg.Client.prototype.query` counted statements, including BEGIN and COMMIT.
Each variant warmed each loop once, then measured three ticks. All three ticks
had identical query counts. Latencies below are their arithmetic means; they are
local elapsed time, not production CPU measurements.

For N eligible companies and B = ceil(N / 64), the empty-tick costs are:

| Loop | Interval | Statements before | Statements after | At N=53, before → after | Mean tick ms, before → after |
| --- | --- | --- | --- | --- | --- |
| Scheduled messages, including bulk | 15 s | 1 + 6N | 1 + B | 319 → 2 | 301.55 → 21.35 |
| Connection email alerts | 15 s | 1 + 3N | 1 + B | 160 → 2 | 68.30 → 5.26 |
| Endpoint/group avatars | 60 s idle | 1 + 2N | 1 + B | 107 → 2 | 66.18 → 18.33 |
| Purge cleanup | 60 s | 1 + 3N | 1 + B | 160 → 2 | 65.31 → 4.19 |
| Abandoned pairing | 60 s | 1 + 3N | 1 + B | 160 → 2 | 75.65 → 4.75 |
| Message cleanup, including media | 60 s default | 1 + 5N | 1 + B + 3N | 266 → 161 | 80.47 → 58.53 |
| Telegram webhook watch | 600 s | 1 + 2N | 1 + B | 107 → 2 | 54.69 → 4.63 |
| Reconciler, dual write disabled | 300 s | 1 + N | 1 | 54 → 1 | 36.33 → 0.74 |

Dividing these measured counts by the configured intervals gives **43.84 → 3.06
statements/second (14.3× fewer)** across this piece. Counting each empty claim
transaction once gives **26.18 → 3.06 transactions/second (8.6× fewer)**.
Scheduled messages plus alerts alone fall from **17.80 → 0.267 transactions/s**.
The remaining 3N message-cleanup statements contribute 2.65 statements/s and
belong to the unchanged message/worker-ledger path. Whole-cycle cleanup leadership
adds up to two advisory-lock statements per cycle in both versions; the direct
cycle measurement excludes that unchanged wrapper. Real setTimeout loops also
include their processing duration in the time between ticks.

The UNION probes still inspect tenant tables: these numbers do not claim that
all per-tenant scans disappear. With due work, the existing processors add their
normal queries. With dual write enabled, the reconciler still checks readiness,
drains the journal and sweeps missing mirrors; no reduction is claimed for that
case. A missing tenant table causes the bounded fallback, sacrificing that
batch's savings until the schema is repaired.

## Avatar finding

No perpetual 250 ms loop was reproduced. Both endpoint and group claims stamp
`avatar_fetched_at` before calling the provider. No-photo results wait one day;
gateway errors retain the existing ten-minute retry stamp. Tests cover concurrent
claims, no-photo results, failure backoff, and returning zero on subsequent polls.
A real backlog still drains at 250 ms per item, as before.

The change removes **106 empty avatar UPDATE statements per idle tick** in this
fixture. `pg_stat_statements.wal_bytes` was zero before and after on every measured
empty tick. Therefore this fixture does **not** substantiate a WAL-byte reduction
or the production report's attribution of idle WAL to empty avatar UPDATEs.
Actual due-avatar updates and other heartbeat writers can still generate WAL.

## Verification and reproduction

- `bun install --frozen-lockfile`: passed.
- `bun run typecheck`: passed.
- `cd apps/api && bun test`: 1,107 passed, 659 skipped, zero failed at the first
  complete run with the new tests. A final targeted rerun covered the candidate
  helper, scheduled messages, and message-cleanup units after the last edits:
  30 passed. The HTTP-server test requires local socket access.
- `bunx biome lint` on all changed TypeScript files: passed; existing Biome schema
  version/deprecation notices remain.
- `RUN_DB_INTEGRATION=1 bun test --timeout 30000` for periodic sweeps, scheduled
  messages, connection email alerts, purge cleanup, abandoned pairing, message
  cleanup, Telegram webhook watch, channel-spine reconciler, and bulk jobs: run against a
  disposable loopback PostgreSQL and S3-compatible object store, each suite in a
  separate process: **90 passed, zero failed**.
- `git diff --check`: passed.

New tests cover bounded batches, parameter binding, stable tenant order, failed
batch fallback, no negative cache, avatar claim/backoff behavior, new scheduled
work and expired claims after an idle tick, both unfinished alert-delivery states,
suspended-workspace purge, live leases, and media recovery. The reconciler's repair
test now exercises the whole cycle across a dual-write flag change.

To repeat query measurements, migrate an empty disposable local database, create
53 companies and tenant schemas with `createTenantSchema`, and insert valid
neutral authority flags with dual write off and all providers enabled. Wrap
`pg.Client.prototype.query`, invoke the eight exported cycle/dispatch functions
once to warm them, then count three invocations each. Run the same fixture with
the baseline service modules loaded through a Bun plugin. Do not count fixture
setup or measurement queries. The local runner and raw samples for this work are
in `.temp/periodic-sweeps/` (ignored, synthetic data only).
