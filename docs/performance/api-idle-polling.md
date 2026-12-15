# Idle API channel polling

## Finding and fix

The outbound, event-retry, and attachment-fetch pollers used to enumerate every
active workspace once per second, then read each workspace's channel flags just
to discover whether it could use a neutral channel queue. Idle legacy workspaces
therefore added three database round trips per second each, even with no messages
or accounts.

`listChannelPollingCompanies` filters active/neutral candidates in one SQL join.
Each dispatcher retains its existing fresh authority/provider checks and storage
readiness checks. Nothing is cached, and polling intervals, ordering, leases,
retry behavior, and delivery semantics are unchanged. A flag change is visible
on the next scan.

## Local measurements (2026-12-15)

Environment: macOS arm64, Bun 1.3.14, PostgreSQL 18.1, NATS 2.10.26; all services
on loopback. Forty synthetic active workspaces, each with an empty migrated tenant
schema and no channel flags. No customer data, external providers, or media.
Docker was unavailable, so disposable native servers were used.

The full API ran all startup services, runtime diagnostics, and one HTTP
`/api/health/ready` request per second. PostgreSQL and all three NATS consumers
were connected. Centrifugo was unconfigured (readiness was degraded). After a
five-second warmup, three consecutive twenty-second samples measured process
CPU, as a percentage of one core:

| Version | Sample 1 | Sample 2 | Sample 3 | Mean |
| --- | ---: | ---: | ---: | ---: |
| Before | 5.85% | 8.40% | 7.87% | 7.37% |
| After | 3.89% | 3.92% | 5.12% | 4.31% |

Mean CPU fell by 41.5%. These are local synthetic measurements, not production measurements.

Baseline: `e50f741ce925b1188f104c752c65d8434d33e642`. The repeat baseline loaded
that revision's three dispatcher sources with a Bun runtime loader; all other
code and the fixture were identical. These comparison samples used no profiler.
A separate CPU profile showed PostgreSQL result handling, socket writes, and
query-builder work; the three NATS consumers alone used 0.44% over twenty seconds.

Instrumenting `pg.Client.prototype.query` for one empty turn of each dispatcher
confirmed the mechanism:

| Dispatcher | Queries before | Queries after |
| --- | ---: | ---: |
| Outbound | 41 | 1 |
| Event retry | 41 | 1 |
| Attachment fetch | 41 | 1 |

## Repeating the measurement

Use a disposable local database with all repository migrations and a local NATS
JetStream stream named `WHATSAPP_EVENTS`, with subjects `WHATSAPP.events.>`.
Insert forty active `companies` rows with random UUIDs and matching schema names;
call `createTenantSchema(id)` for each. Leave channel flags and queues empty.
Use dummy signing keys from `apps/api/src/test-env.ts`, `LOG_PRETTY=false`, and
local-only `DATABASE_URL` / `NATS_URL`. Do not set `NODE_ENV=test`: that disables
background services. Run with `bun --no-env-file` so local settings are explicit.

Import the default export of `apps/api/src/index.ts` and pass it to `Bun.serve`
with a loopback hostname. Send a readiness request every second, consuming its
response body. After warmup, calculate each sample with:

```ts
const before = process.cpuUsage();
const started = performance.now();
await Bun.sleep(20_000);
const elapsedMs = performance.now() - started;
const cpu = process.cpuUsage(before);
console.log((cpu.user + cpu.system) / (elapsedMs * 10));
```

Stop the API with SIGTERM and remove the disposable database/broker afterwards.

## Validation and limits

- `bun install --frozen-lockfile`, `bun run typecheck`, and `bun run build` passed.
- API lint passed (existing Biome configuration warnings remain).
- API unit suite: 1,103 passed, 654 integration cases skipped.
- Explicit database regression run: seven passed, including candidate filtering,
  immediate authority/status changes, absent/deleted flags, fresh authority
  validation, and existing uncertain-outbound/lease-expiry delivery behavior.

This establishes avoidable idle CPU in the legacy-workspace polling path. It
does not establish the complete cause of a Linux deployment's CPU usage: runtime,
TLS, workspace authority mix, data, and hardware differ. An installation with
only neutral workspaces will not gain from skipping legacy candidates. Confirm
remaining CPU on a disposable Linux instance matching the deployment before
attributing the whole incident to this change or changing the Bun runtime.
