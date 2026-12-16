# Idle API + PostgreSQL CPU benchmark

A reproducible local benchmark of what the API and PostgreSQL do when nobody
is using the product. It extends the method of
[api-idle-polling.md](api-idle-polling.md) to the production shape: every
workspace is neutral, the channel-spine readiness indexes are valid, and the
API runs with the production pool and rate-limit settings.

## Running it

```sh
bun install --frozen-lockfile
bun scripts/benchmarks/idle-cpu/run.ts --label <name> [--api-root <worktree>]
```

- `--api-root` is the checkout whose API is measured (default: the checkout
  that contains the script). The harness can live in one worktree and measure
  another, for example the integration branch. The API root needs
  `bun install`; missing `packages/*/dist` builds are built automatically.
- Results go to `tmp/idle-cpu/<label>.json` and `<label>.md` in the harness
  checkout (`tmp/` is git-ignored), together with one API log per variant.
- `--compare tmp/idle-cpu/<earlier>.json` adds "previous mean" and "change"
  columns to the markdown.
- Other options: `--health-intervals-ms 10000,1000` (the variants),
  `--warmup-s 120`, `--sample-s 30`, `--samples 3`, `--workspaces 53`, `--bun
  <binary>`, `--keep` (leave the containers running for inspection).
- One run takes about 8.5 minutes. It needs Docker and the images
  `postgres:18-alpine` and `nats:2.10-alpine`.

Bun version: production pins Bun in `apps/api/Dockerfile` (`ARG BUN_VERSION`,
currently 1.3.14). The harness uses that version if it is in the local Bun
cache, and warns otherwise. To populate the cache: `bunx bun@1.3.14 --version`.

Safety: the harness starts its own PostgreSQL and NATS containers, publishes
them only on `127.0.0.1` random ports, and removes them at the end. The seeder
refuses any non-loopback database. Children get a minimal environment, so no
`DATABASE_URL`/`NATS_URL` from the shell can leak in. Centrifugo, the LINE and
Telegram gateways, and S3 all point at an in-process stub on loopback. The
credentials are bench-only literals. Nothing connects to production.

## What it builds

1. PostgreSQL 18 with the production settings that matter for idle cost
   (`shared_buffers 256MB`, `effective_cache_size 1GB`, `work_mem 4MB`,
   `max_connections 60`, `max_locks_per_transaction 1024`, `random_page_cost
   1.1`, `jit on`). It also enables `pg_stat_statements` with planning
   tracking, and turns `fsync`/`synchronous_commit` off because the data is
   disposable and idle writes are near zero. NATS 2.10 runs with JetStream and
   the four streams of `services/shared/nats/streams.go`.
2. `scripts/init-db.sql`, then every migration (`packages/database/migrate.ts`).
3. Seeding (`seed.ts`) uses the code under test:
   - 53 active and 4 deleted companies, each active one with a
     `channel_spine_workspace_flags` row: dual write, shadow and reads on,
     `write_authority = 'neutral'`, providers `telegram_bot,
     whatsapp_linked_device, external_gateway` (production since the
     2026-12-02 LINE rollout);
   - `createTenantSchema` for each workspace, then the concurrent index runner
     (`reconcileChannelSpineConcurrentIndexes`, which is what
     `reconcile-channel-spine-indexes.ts --apply` runs). The seed fails unless
     `isChannelSpineTenantReady` is true for every workspace;
   - in 8 workspaces: a connected WhatsApp linked-device connection with 5
     contacts and 40 messages, bridged onto the spine with the real backfill
     (`backfillLinkedDeviceTenant`). Each also gets a connected LINE
     external-gateway account with a group and a direct conversation and 10
     messages, so 2 channel accounts per workspace and 400 messages in total;
   - every queue (outboxes, inbox, attachments, schedules, alerts) left empty,
     and every avatar marked as fetched recently. Production's 24 h avatar TTL
     means the 60 s sweep claims nothing at idle. Then `VACUUM ANALYZE`.
4. The full API (`apps/api/src/index.ts` with every startup service) runs
   through `api-entry.ts`. It starts once per variant, with
   `API_REPLICA_COUNT=1`, `PUBLIC_DB_POOL_MAX=5`, `TENANT_DB_POOL_MAX=10`,
   `RATE_LIMIT_STORE_TYPE=postgres` (production values) and
   `CHANNEL_GATEWAYS` for LINE and Telegram. Pool idle timeouts are left at
   node-postgres defaults, exactly as the API configures them. The only
   instrumentation is a counter around `pg.Client.prototype.query` plus a
   loopback stats endpoint.
5. Each variant sends one `GET /api/health/ready` every 10 s (close to the
   production probe mix), and then once per second.

`NODE_ENV` is `development`. `test` would disable every background service,
and `production` rejects loopback service URLs at startup. On the idle path the
only differences are the cookie `secure` flag, the mail driver (`log`), and
whether the rate-limit defaults count as development. None of them runs while
idle.

## What it measures

The harness waits 120 s first (past the reconciler's 90 s startup cycle), then
takes three 30 s samples:

| metric | source |
| --- | --- |
| API CPU, % of one core | `process.cpuUsage()` inside the API process |
| PostgreSQL CPU, % of one core | the container cgroup `cpu.stat usage_usec` (all backends plus background processes) |
| API pg queries/s | the instrumented `pg` client (every statement, including `BEGIN`/`COMMIT`) |
| transactions/s | `pg_stat_database` `xact_commit + xact_rollback` |
| new backend sessions/min | `pg_stat_database.sessions` (backend churn from pool idle timeouts) |
| tup_returned/s | `pg_stat_database` |
| catalog scans/s | `pg_stat_sys_tables` for `pg_namespace`, `pg_class`, `pg_index`, `pg_attribute`, `pg_statistic` (readiness lookups and relcache rebuilds) |
| per-table seq/idx scans/s | `pg_stat_user_tables`; `tenant_*` is summed over all tenant schemas |
| query shapes/s | instrumented client, tenant schema names normalised |
| statements | `pg_stat_statements`: calls/s, mean exec and plan time |

## Baseline: `origin/main` `69ff986e` (2026-12-16)

Environment: macOS arm64 (10 cores) under Docker Desktop. Bun 1.3.14 (the
production version), `postgres:18-alpine` (18.1) and `nats:2.10-alpine`, all on
loopback. Harness command:

```sh
bun scripts/benchmarks/idle-cpu/run.ts --label baseline-69ff986e
```

| metric (mean of 3 × 30 s) | probe every 10 s | probe every 1 s | production (prod-profile, 2026-12-16) |
| --- | ---: | ---: | ---: |
| API CPU, % of one core | **14.6 %** (15.4 / 14.0 / 14.3) | **14.4 %** (12.0 / 15.2 / 16.0) | 45 % |
| PostgreSQL CPU, % of one core | **19.1 %** (20.8 / 19.1 / 17.5) | **20.9 %** (18.4 / 25.1 / 19.1) | 49 % |
| API pg queries/s | **597** | **594** | ≈600 statements/s (derived) |
| transactions/s | **397** | **398** | 313 |
| new backend sessions/min | **7.9** | **5.9** | 7.5 |
| tup_returned/s | **60 400** | **61 000** | 49 000–56 000 |
| pg_namespace seq scans/s | **625** | **630** | 476 |
| pg_class idx scans/s | **1 019** | **1 042** | 943 |
| pg_index idx scans/s | **964** | **983** | 863 |
| pg_attribute idx scans/s | **401** | **424** | 603 |
| pg_statistic idx scans/s | **295** | **314** | 408 |

Top tables with the probe every 10 s (scans/s over the whole 90 s window):

| table | seq/s | idx/s | production seq/idx |
| --- | ---: | ---: | ---: |
| public.channel_spine_workspace_flags | 2.5 | 137.9 | 0 / 102.4 |
| tenant_*.channel_event_inbox | 46.8 | 0 | 34.6 / 2.1 |
| tenant_*.message_attachments | 45.0 | 0 | 23.3 / 40.0 |
| tenant_*.outbound_message_intents | 43.9 | 0 | 30.5 / 1.8 |
| tenant_*.channel_accounts | 0 | 28.6 | 0.15 / 5.3 |
| tenant_*.scheduled_messages | 11.1 | 0 | 9.7 / 1.2 |
| tenant_*.connection_email_alerts | 4.1 | 0 | 3.7 / 0 |
| tenant_*.whatsapp_connections | 3.5 | 0 | 3.3 / 0 |
| tenant_*.messages | 3.2 | 1.6 | 1.7 / 27.3 |
| public.companies | 2.8 | 2.5 | 2.2 / 1.2 |
| public.message_delivery_outbox | 2.0 | 0 | 2.0 / 0 |
| public.channel_message_delivery_outbox | 2.0 | 0 | 2.0 / 0 |
| tenant_*.conversations / contact_endpoints | 1.35 / 1.35 | 0 | 1.5 / 0.34 |
| public.outbox_dispatch_ready / recovery | 1.1 / 1.0 | 0 | 2.1 / 1.0 |
| whatsapp_sessions.worker_event_outbox | 1.0 | 0 | 5.0 (incl. Go workers) |

Top API statements per second (probe every 10 s): flag lookup 133.7,
`BEGIN`/`COMMIT` 102.3 each, `isChannelSpineTenantReady` 88.5, event-inbox
select 46.3, attachment claim 45.2, outbound claim 42.2. Together the three
channel pollers produce about 560 of the 597 queries/s (94 %).

### How well it matches production

The fixture reproduces production's idle shape. The same three per-workspace
channel pollers dominate; most per-table and catalog rates are within ±35 %
(message_attachments shows as seq scans here, a mix of seq and index scans in
production, because the local tables are smaller);
backend churn matches (6–8 new sessions/min against 7.5). The readiness probe
frequency barely matters (1 per 10 s vs 1 per 1 s: within noise).

The absolute rates run about 25 % higher than production because an M-series
core finishes a 53-workspace pass faster, so the "1 s after the pass ends"
pollers cycle more often. CPU percentages are lower: about 3× for the API and
2.5× for PostgreSQL, because each statement costs less on this hardware and
there is no TLS, container networking or steal. **Compare runs by ratio on the
same machine, not by absolute CPU against production.** Queries/s,
transactions/s, session churn and catalog scans are the hardware-independent
metrics; the target "10× fewer idle queries/s" is measured on API pg
queries/s and transactions/s.

The fixture leaves out the Go WhatsApp workers (`worker_event_outbox`
`published_at IS NULL` polls, `processed_commands`), the orchestrator,
cloud-control (`cloud_control.subscriptions`/`administrative_holds`) and
admin. Production shows they are under 2 % of idle CPU together. pg_attribute
and pg_statistic rates (relcache/catcache rebuilds) depend on how often
backends are replaced, so they vary more between samples than the other
metrics.

## Repeating against another branch

```sh
# from the harness checkout, against any worktree (bun install done there)
bun scripts/benchmarks/idle-cpu/run.ts --label integration \
  --api-root /path/to/worktree \
  --compare tmp/idle-cpu/baseline-69ff986e.json
```

Run the baseline and the candidate on the same machine with nothing else busy.
A single run's sample-to-sample spread is about ±10 % for CPU and ±5 % for
queries/s.
