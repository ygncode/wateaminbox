#!/usr/bin/env bun
/**
 * Idle-CPU benchmark for the WATeamInbox API.
 *
 *   bun scripts/benchmarks/idle-cpu/run.ts --label <name> [--api-root <path>]
 *
 * Starts a disposable PostgreSQL 18 + NATS (JetStream) pair in Docker on
 * loopback-only random ports, migrates and seeds a production-shaped idle
 * fixture with the API code under test (53 neutral workspaces, ready
 * channel-spine indexes, a few connected accounts, empty queues), runs the full
 * API with every startup service, and measures API CPU, PostgreSQL CPU,
 * queries/s, backend session churn and per-table/catalog scan rates over
 * 3 × 30 s samples per readiness-probe variant (1 per 10 s, then 1 per 1 s).
 *
 * Results: tmp/idle-cpu/<label>.json and tmp/idle-cpu/<label>.md in the
 * worktree that contains this script (git-ignored). See
 * docs/performance/idle-cpu.md. It never connects to anything but the
 * containers it created; they are removed at the end unless --keep is given.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";

// ---------------------------------------------------------------- options --
interface Options {
  label: string;
  apiRoot: string;
  bun: string;
  variants: number[];
  warmupS: number;
  sampleS: number;
  samples: number;
  workspaces: number;
  keep: boolean;
  compare?: string;
  pgImage: string;
  natsImage: string;
}

const benchDir = import.meta.dir;
const benchRepo = path.resolve(benchDir, "../../..");

function parseArgs(argv: string[]): Options {
  const options: Options = {
    label: "",
    apiRoot: benchRepo,
    bun: "",
    variants: [10_000, 1_000],
    // > 90 s: the channel-spine reconciler's startup cycle runs at 90 s.
    warmupS: 120,
    sampleS: 30,
    samples: 3,
    workspaces: 53,
    keep: false,
    pgImage: "postgres:18-alpine",
    natsImage: "nats:2.10-alpine",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case "--label":
        options.label = value();
        break;
      case "--api-root":
        options.apiRoot = path.resolve(value());
        break;
      case "--bun":
        options.bun = value();
        break;
      case "--health-intervals-ms":
        options.variants = value().split(",").map(Number);
        break;
      case "--warmup-s":
        options.warmupS = Number(value());
        break;
      case "--sample-s":
        options.sampleS = Number(value());
        break;
      case "--samples":
        options.samples = Number(value());
        break;
      case "--workspaces":
        options.workspaces = Number(value());
        break;
      case "--keep":
        options.keep = true;
        break;
      case "--compare":
        options.compare = path.resolve(value());
        break;
      case "--pg-image":
        options.pgImage = value();
        break;
      case "--nats-image":
        options.natsImage = value();
        break;
      case "-h":
      case "--help":
        console.log(
          "bun scripts/benchmarks/idle-cpu/run.ts --label <name> [--api-root <worktree>] [--bun <bun binary>]\n" +
            "  [--health-intervals-ms 10000,1000] [--warmup-s 100] [--sample-s 30] [--samples 3]\n" +
            "  [--workspaces 53] [--compare <previous result .json>] [--keep]",
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.label)) {
    throw new Error("--label <name> is required ([A-Za-z0-9._-]+)");
  }
  if (!options.bun) options.bun = defaultBun(options.apiRoot);
  if (options.variants.some((v) => !Number.isFinite(v) || v < 100)) {
    throw new Error("--health-intervals-ms must be numbers >= 100");
  }
  return options;
}

/**
 * The Bun the production image pins (apps/api/Dockerfile ARG BUN_VERSION), if
 * it is in the local bun cache (e.g. after `bunx bun@<version> --version`);
 * otherwise the Bun running this script.
 */
function defaultBun(apiRoot: string): string {
  try {
    const dockerfile = require("node:fs").readFileSync(
      path.join(apiRoot, "apps/api/Dockerfile"),
      "utf8",
    ) as string;
    const version = dockerfile.match(/ARG BUN_VERSION=(\S+)/)?.[1];
    if (version && version !== Bun.version) {
      const platform = `${process.platform}-${process.arch === "arm64" ? "aarch64" : "x64"}`;
      const cache = path.join(
        process.env.HOME ?? "",
        ".bun/install/cache/@oven",
      );
      const { readdirSync } = require("node:fs");
      const entry = (readdirSync(cache) as string[]).find((d) =>
        d.startsWith(`bun-${platform}@${version}`),
      );
      if (entry && existsSync(path.join(cache, entry, "bin/bun")))
        return path.join(cache, entry, "bin/bun");
    }
  } catch {
    // fall through
  }
  return process.execPath;
}

const options = parseArgs(Bun.argv.slice(2));
const outDir = path.join(benchRepo, "tmp/idle-cpu");
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const runId = `${options.label}-${Date.now().toString(36)}`;
const log = (msg: string) =>
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

// ---------------------------------------------------------------- helpers --
function run(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
  cwd?: string,
): string {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    env: env ? { ...minimalEnv(), ...env } : process.env,
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

/** No inherited DATABASE_URL/NATS_URL/... can leak into a child. */
function minimalEnv(): Record<string, string> {
  const keep = ["PATH", "HOME", "TMPDIR", "USER", "LANG", "TERM"];
  return Object.fromEntries(
    keep.flatMap((k) =>
      process.env[k] ? [[k, process.env[k] as string]] : [],
    ),
  );
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => Bun.sleep(ms);

// ----------------------------------------------------------- infrastructure --
const pgName = `idlecpu-${runId}-pg`.toLowerCase();
const natsName = `idlecpu-${runId}-nats`.toLowerCase();
const containers: string[] = [];
let apiProcess: ReturnType<typeof spawn> | null = null;

function cleanup(): void {
  if (apiProcess && apiProcess.exitCode === null) apiProcess.kill("SIGKILL");
  if (options.keep) {
    if (containers.length)
      log(`--keep: containers left running: ${containers.join(", ")}`);
    return;
  }
  for (const name of containers) {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
}
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

function hostPort(name: string, containerPort: number): number {
  const out = run("docker", ["port", name, String(containerPort)])
    .trim()
    .split("\n")[0];
  const port = Number(out.slice(out.lastIndexOf(":") + 1));
  if (!out.startsWith("127.0.0.1:") || !port)
    throw new Error(`unexpected docker port: ${out}`);
  return port;
}

function startPostgres(): number {
  // Production settings that matter for idle cost (wateaminbox-vps, PG 18.1).
  run("docker", [
    "run",
    "-d",
    "--name",
    pgName,
    "--label",
    "wateaminbox.bench=idle-cpu",
    "-e",
    "POSTGRES_PASSWORD=bench",
    "-e",
    "POSTGRES_DB=wateaminbox",
    "-p",
    "127.0.0.1::5432",
    "--shm-size",
    "512m",
    options.pgImage,
    "-c",
    "shared_buffers=256MB",
    "-c",
    "effective_cache_size=1GB",
    "-c",
    "work_mem=4MB",
    "-c",
    "max_connections=60",
    "-c",
    "max_locks_per_transaction=1024",
    "-c",
    "random_page_cost=1.1",
    "-c",
    "jit=on",
    "-c",
    "track_io_timing=off",
    "-c",
    "shared_preload_libraries=pg_stat_statements",
    "-c",
    "pg_stat_statements.max=5000",
    "-c",
    "pg_stat_statements.track_planning=on",
    "-c",
    "fsync=off",
    "-c",
    "synchronous_commit=off",
  ]);
  containers.push(pgName);
  return hostPort(pgName, 5432);
}

function startNats(): number {
  run("docker", [
    "run",
    "-d",
    "--name",
    natsName,
    "--label",
    "wateaminbox.bench=idle-cpu",
    "-p",
    "127.0.0.1::4222",
    options.natsImage,
    "-js",
  ]);
  containers.push(natsName);
  return hostPort(natsName, 4222);
}

async function waitFor(
  what: string,
  check: () => boolean | Promise<boolean>,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // not yet
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function psql(sqlText: string): string {
  return run("docker", [
    "exec",
    "-i",
    pgName,
    "psql",
    "-U",
    "postgres",
    "-d",
    "wateaminbox",
    "-v",
    "ON_ERROR_STOP=1",
    "-At",
    "-c",
    sqlText,
  ]);
}

function pgCgroupUsageUs(): number {
  const out = run("docker", ["exec", pgName, "cat", "/sys/fs/cgroup/cpu.stat"]);
  const match = out.match(/^usage_usec (\d+)/m);
  if (!match) throw new Error("cannot read postgres cgroup cpu.stat");
  return Number(match[1]);
}

// ------------------------------------------------------------- API runtime --
interface ApiStats {
  now: number;
  cpuUserUs: number;
  cpuSystemUs: number;
  rss: number;
  queries: number;
  shapes: Record<string, number>;
  pgModules: string[];
  bunVersion: string;
}

function apiEnv(ports: {
  pg: number;
  nats: number;
  api: number;
  stats: number;
  stub: number;
}) {
  const stub = `http://127.0.0.1:${ports.stub}`;
  return {
    BENCH_API_ROOT: options.apiRoot,
    BENCH_API_PORT: String(ports.api),
    BENCH_STATS_PORT: String(ports.stats),
    // Not "test": index.ts would skip every background service. Not
    // "production" either: its validator rejects loopback service URLs. See
    // docs/performance/idle-cpu.md for what differs (nothing on the idle path).
    NODE_ENV: "development",
    PORT: String(ports.api),
    DATABASE_URL: `postgresql://postgres:bench@127.0.0.1:${ports.pg}/wateaminbox`,
    NATS_URL: `nats://127.0.0.1:${ports.nats}`,
    // Production values (cloud-control deploy/vps env + compose.production.yml).
    API_REPLICA_COUNT: "1",
    PUBLIC_DB_POOL_MAX: "5",
    TENANT_DB_POOL_MAX: "10",
    RATE_LIMIT_ENABLED: "true",
    RATE_LIMIT_STORE_TYPE: "postgres",
    RATE_LIMIT_POSTGRES_CLEANUP_INTERVAL_SECONDS: "60",
    RATE_LIMIT_POSTGRES_CLEANUP_BATCH_SIZE: "1000",
    REALTIME_MEMBERSHIP_CACHE_TTL_MS: "0",
    CHANNEL_SPINE_DEFAULT_PROVIDERS:
      "telegram_bot,whatsapp_linked_device,external_gateway",
    CHANNEL_SPINE_DEFAULT_REVISION: "idle-cpu-bench",
    CHANNEL_GATEWAYS: `line=${stub}/gateway/line,telegram=${stub}/gateway/telegram`,
    CHANNEL_GATEWAY_SECRET: "bench-only-gateway-secret-0123456789abcdef",
    CHANNEL_GATEWAY_INGRESS_URL: `http://127.0.0.1:${ports.api}`,
    // Synthetic, non-secret keyring (same as scripts/run-integration-tests-ts.sh).
    CHANNEL_CREDENTIAL_ENCRYPTION_KEYS:
      "v1:BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
    CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION: "v1",
    // Bench-only signing keys (apps/api/src/test-env.ts style).
    JWT_SECRET: "bench-only-jwt-signing-secret-with-enough-entropy-1",
    CENTRIFUGO_TOKEN_HMAC_SECRET:
      "bench-only-centrifugo-signing-secret-entropy-2",
    // Centrifugo, gateways and object storage point at a local stub so nothing
    // leaves the machine (and no developer service on default ports is hit).
    CENTRIFUGO_API_URL: `${stub}/centrifugo/api`,
    CENTRIFUGO_HEALTH_URL: `${stub}/centrifugo/health`,
    CENTRIFUGO_API_KEY: "bench-only-centrifugo-api-key",
    S3_ENDPOINT: `${stub}/s3`,
    S3_ACCESS_KEY: "bench-only-access",
    S3_SECRET_KEY: "bench-only-secret",
    S3_BUCKET: "whatsapp-media",
    MAIL_DRIVER: "log",
    APP_URL: "http://127.0.0.1:1",
    CORS_ORIGINS: "http://127.0.0.1:1",
    LOG_PRETTY: "false",
    LOG_LEVEL: "info",
  };
}

function startStub(port: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/centrifugo/health"))
        return new Response("{}");
      if (url.pathname.startsWith("/centrifugo/api"))
        return Response.json({ result: {} });
      if (url.pathname.includes("/avatars/fetch")) {
        return Response.json(
          { error: { code: "avatar_not_found" } },
          { status: 404 },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
}

async function apiStats(statsPort: number): Promise<ApiStats> {
  const res = await fetch(`http://127.0.0.1:${statsPort}/`);
  return (await res.json()) as ApiStats;
}

// ------------------------------------------------------------ PG snapshots --
interface PgSnapshot {
  at: number;
  cgroupUs: number;
  xact: number;
  sessions: number;
  tupReturned: number;
  tables: Record<
    string,
    { seq: number; idx: number; seqTup: number; idxTup: number }
  >;
  catalogs: Record<
    string,
    { seq: number; idx: number; seqTup: number; idxTup: number }
  >;
}

function pgSnapshot(): PgSnapshot {
  const cgroupUs = pgCgroupUsageUs();
  const at = performance.now();
  const out = psql(`
    SELECT 'db', xact_commit + xact_rollback, sessions, tup_returned, 0
      FROM pg_stat_database WHERE datname = 'wateaminbox'
    UNION ALL
    SELECT 'u:' || CASE WHEN schemaname LIKE 'tenant\\_%' THEN 'tenant_*' ELSE schemaname END || '.' || relname,
      sum(coalesce(seq_scan,0)), sum(coalesce(idx_scan,0)), sum(coalesce(seq_tup_read,0)), sum(coalesce(idx_tup_fetch,0))
      FROM pg_stat_user_tables GROUP BY 1
    UNION ALL
    SELECT 'c:' || relname, coalesce(seq_scan,0), coalesce(idx_scan,0), coalesce(seq_tup_read,0), coalesce(idx_tup_fetch,0)
      FROM pg_stat_sys_tables
      WHERE schemaname = 'pg_catalog' AND relname IN
        ('pg_namespace','pg_class','pg_index','pg_attribute','pg_statistic','pg_constraint','pg_trigger','pg_attrdef','pg_type','pg_proc')
  `);
  const snapshot: PgSnapshot = {
    at,
    cgroupUs,
    xact: 0,
    sessions: 0,
    tupReturned: 0,
    tables: {},
    catalogs: {},
  };
  for (const line of out.trim().split("\n")) {
    const [key, a, b, c, d] = line.split("|");
    const [n1, n2, n3, n4] = [a, b, c, d].map(Number);
    if (key === "db") {
      snapshot.xact = n1;
      snapshot.sessions = n2;
      snapshot.tupReturned = n3;
    } else if (key.startsWith("u:")) {
      snapshot.tables[key.slice(2)] = {
        seq: n1,
        idx: n2,
        seqTup: n3,
        idxTup: n4,
      };
    } else if (key.startsWith("c:")) {
      snapshot.catalogs[key.slice(2)] = {
        seq: n1,
        idx: n2,
        seqTup: n3,
        idxTup: n4,
      };
    }
  }
  return snapshot;
}

// ------------------------------------------------------------ measurement --
interface Sample {
  seconds: number;
  apiCpuPct: number;
  pgCpuPct: number;
  apiQueriesPerS: number;
  xactPerS: number;
  sessionsPerMin: number;
  tupReturnedPerS: number;
  catalogs: Record<
    string,
    { seqPerS: number; idxPerS: number; seqTupPerS: number }
  >;
  healthRequests: number;
  healthFailures: number;
}

interface VariantResult {
  healthIntervalMs: number;
  samples: Sample[];
  mean: Omit<Sample, "catalogs"> & { catalogs: Sample["catalogs"] };
  tables: Array<{
    table: string;
    seqPerS: number;
    idxPerS: number;
    seqTupPerS: number;
  }>;
  queryShapes: Array<{ shape: string; perS: number }>;
  statements: Array<{
    query: string;
    callsPerS: number;
    meanMs: number;
    meanPlanMs: number;
    rowsPerCall: number;
  }>;
  apiRssMb: number;
}

const CATALOGS_SHOWN = [
  "pg_namespace",
  "pg_class",
  "pg_index",
  "pg_attribute",
  "pg_statistic",
];

function perS(delta: number, seconds: number): number {
  return delta / seconds;
}

function sampleFrom(
  a: PgSnapshot,
  b: PgSnapshot,
  sa: ApiStats,
  sb: ApiStats,
  health: { ok: number; fail: number },
): Sample {
  const seconds = (b.at - a.at) / 1000;
  const apiSeconds = (sb.now - sa.now) / 1000;
  const catalogs: Sample["catalogs"] = {};
  for (const name of Object.keys(b.catalogs)) {
    const x = a.catalogs[name];
    const y = b.catalogs[name];
    if (!x) continue;
    catalogs[name] = {
      seqPerS: perS(y.seq - x.seq, seconds),
      idxPerS: perS(y.idx - x.idx, seconds),
      seqTupPerS: perS(y.seqTup - x.seqTup, seconds),
    };
  }
  return {
    seconds,
    apiCpuPct:
      ((sb.cpuUserUs + sb.cpuSystemUs - sa.cpuUserUs - sa.cpuSystemUs) /
        (apiSeconds * 1e6)) *
      100,
    pgCpuPct: ((b.cgroupUs - a.cgroupUs) / (seconds * 1e6)) * 100,
    apiQueriesPerS: perS(sb.queries - sa.queries, apiSeconds),
    xactPerS: perS(b.xact - a.xact, seconds),
    sessionsPerMin: perS(b.sessions - a.sessions, seconds) * 60,
    tupReturnedPerS: perS(b.tupReturned - a.tupReturned, seconds),
    catalogs,
    healthRequests: health.ok + health.fail,
    healthFailures: health.fail,
  };
}

function mean(values: number[]): number {
  return values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
}

async function measureVariant(
  healthIntervalMs: number,
  ports: { pg: number; nats: number; stub: number },
): Promise<VariantResult> {
  const api = await freePort();
  const stats = await freePort();
  const env = apiEnv({ ...ports, api, stats });
  const logPath = path.join(outDir, `${runId}-api-${healthIntervalMs}ms.log`);
  const logStream = createWriteStream(logPath);
  log(
    `API starting (health every ${healthIntervalMs} ms), log ${path.relative(benchRepo, logPath)}`,
  );
  apiProcess = spawn(
    options.bun,
    ["--no-env-file", path.join(benchDir, "api-entry.ts")],
    {
      cwd: path.join(options.apiRoot, "apps/api"),
      env: { ...minimalEnv(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  apiProcess.stdout?.pipe(logStream);
  apiProcess.stderr?.pipe(logStream);
  const exited = new Promise<number | null>((resolve) =>
    apiProcess?.once("exit", resolve),
  );

  await waitFor(
    "API stats endpoint",
    async () => Boolean(await apiStats(stats)),
    60_000,
  );
  const readyUrl = `http://127.0.0.1:${api}/api/health/ready`;
  await waitFor(
    "API readiness",
    async () => (await fetch(readyUrl)).ok,
    60_000,
  );
  const readyBody = (await (await fetch(readyUrl)).json()) as {
    status: string;
  };
  log(`API ready (status=${readyBody.status})`);

  const health = { ok: 0, fail: 0 };
  let stopHealth = false;
  const healthLoop = (async () => {
    while (!stopHealth) {
      const started = performance.now();
      try {
        const res = await fetch(readyUrl);
        await res.arrayBuffer();
        res.ok ? health.ok++ : health.fail++;
      } catch {
        health.fail++;
      }
      await sleep(
        Math.max(0, healthIntervalMs - (performance.now() - started)),
      );
    }
  })();

  log(`warmup ${options.warmupS}s`);
  await sleep(options.warmupS * 1000);
  psql("SELECT pg_stat_statements_reset()");
  const startApi = await apiStats(stats);

  const samples: Sample[] = [];
  let prevPg = pgSnapshot();
  let prevApi = await apiStats(stats);
  const firstPg = prevPg;
  const firstApi = prevApi;
  for (let i = 0; i < options.samples; i++) {
    const before = { ...health };
    await sleep(options.sampleS * 1000);
    const nextApi = await apiStats(stats);
    const nextPg = pgSnapshot();
    const sample = sampleFrom(prevPg, nextPg, prevApi, nextApi, {
      ok: health.ok - before.ok,
      fail: health.fail - before.fail,
    });
    samples.push(sample);
    log(
      `sample ${i + 1}: api ${sample.apiCpuPct.toFixed(2)}% pg ${sample.pgCpuPct.toFixed(2)}% ` +
        `xact ${sample.xactPerS.toFixed(1)}/s queries ${sample.apiQueriesPerS.toFixed(1)}/s ` +
        `sessions ${sample.sessionsPerMin.toFixed(1)}/min pg_namespace seq ${(sample.catalogs.pg_namespace?.seqPerS ?? 0).toFixed(0)}/s`,
    );
    prevPg = nextPg;
    prevApi = nextApi;
  }
  const lastPg = prevPg;
  const lastApi = prevApi;
  const statementsOut = psql(`
    SELECT calls, round((total_exec_time / greatest(calls,1))::numeric, 3),
           round((total_plan_time / greatest(calls,1))::numeric, 3),
           round((rows::numeric / greatest(calls,1)), 2),
           regexp_replace(regexp_replace(left(query, 600), 'tenant_[0-9a-f_]{36}', 'tenant_*', 'g'), '\\s+', ' ', 'g')
    FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
    WHERE d.datname = 'wateaminbox'
    ORDER BY calls DESC`);
  stopHealth = true;
  await healthLoop;

  apiProcess.kill("SIGTERM");
  const code = await Promise.race([
    exited,
    sleep(25_000).then(() => "timeout" as const),
  ]);
  if (code === "timeout") apiProcess.kill("SIGKILL");
  logStream.end();
  apiProcess = null;

  const totalSeconds = (lastPg.at - firstPg.at) / 1000;
  const tables = Object.keys(lastPg.tables)
    .map((table) => {
      const x = firstPg.tables[table] ?? {
        seq: 0,
        idx: 0,
        seqTup: 0,
        idxTup: 0,
      };
      const y = lastPg.tables[table];
      return {
        table,
        seqPerS: perS(y.seq - x.seq, totalSeconds),
        idxPerS: perS(y.idx - x.idx, totalSeconds),
        seqTupPerS: perS(y.seqTup - x.seqTup, totalSeconds),
      };
    })
    .filter((t) => t.seqPerS + t.idxPerS > 0.005)
    .sort((p, q) => q.seqPerS + q.idxPerS - (p.seqPerS + p.idxPerS));

  const apiSeconds = (lastApi.now - firstApi.now) / 1000;
  const shapeTotals = new Map<string, number>();
  for (const [shape, count] of Object.entries(lastApi.shapes)) {
    const delta = count - (firstApi.shapes[shape] ?? 0);
    if (delta > 0) shapeTotals.set(shape, delta);
  }
  const queryShapes = [...shapeTotals.entries()]
    .map(([shape, n]) => ({ shape, perS: n / apiSeconds }))
    .sort((p, q) => q.perS - p.perS);

  // pg_stat_statements was reset at the end of warmup, just before sampling.
  const statementSeconds = (lastApi.now - startApi.now) / 1000;
  const statements = statementsOut
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [calls, meanMs, meanPlanMs, rows, ...q] = line.split("|");
      return {
        query: q.join("|"),
        callsPerS: Number(calls) / statementSeconds,
        meanMs: Number(meanMs),
        meanPlanMs: Number(meanPlanMs),
        rowsPerCall: Number(rows),
      };
    })
    .filter(
      (s) =>
        !/pg_stat_statements|pg_stat_user_tables|pg_stat_database/.test(
          s.query,
        ),
    );

  const catalogMean: Sample["catalogs"] = {};
  for (const name of Object.keys(samples[0]?.catalogs ?? {})) {
    catalogMean[name] = {
      seqPerS: mean(samples.map((s) => s.catalogs[name]?.seqPerS ?? 0)),
      idxPerS: mean(samples.map((s) => s.catalogs[name]?.idxPerS ?? 0)),
      seqTupPerS: mean(samples.map((s) => s.catalogs[name]?.seqTupPerS ?? 0)),
    };
  }
  return {
    healthIntervalMs,
    samples,
    mean: {
      seconds: mean(samples.map((s) => s.seconds)),
      apiCpuPct: mean(samples.map((s) => s.apiCpuPct)),
      pgCpuPct: mean(samples.map((s) => s.pgCpuPct)),
      apiQueriesPerS: mean(samples.map((s) => s.apiQueriesPerS)),
      xactPerS: mean(samples.map((s) => s.xactPerS)),
      sessionsPerMin: mean(samples.map((s) => s.sessionsPerMin)),
      tupReturnedPerS: mean(samples.map((s) => s.tupReturnedPerS)),
      catalogs: catalogMean,
      healthRequests: samples.reduce((s, x) => s + x.healthRequests, 0),
      healthFailures: samples.reduce((s, x) => s + x.healthFailures, 0),
    },
    tables,
    queryShapes,
    statements,
    apiRssMb: lastApi.rss / 1024 / 1024,
  };
}

// ----------------------------------------------------------------- report --
const f = (n: number, d = 1) => (Number.isFinite(n) ? n.toFixed(d) : "–");

function markdown(result: BenchResult, previous?: BenchResult): string {
  const lines: string[] = [];
  lines.push(`# Idle-CPU benchmark: ${result.label}`, "");
  lines.push(
    `- API root: \`${result.apiRoot}\` at \`${result.apiCommit}\`${result.apiDirty ? " (uncommitted changes)" : ""}`,
    `- Harness: \`${result.harnessCommit}\`; Bun ${result.bunVersion}; ${result.pgImage}; ${result.natsImage}; ${result.platform}`,
    `- Fixture: ${result.fixture.activeWorkspaces} active + ${result.fixture.deletedWorkspaces} deleted workspaces, all neutral (${result.fixture.providers.join(", ")}), ` +
      `${result.fixture.accountWorkspaces} with a WhatsApp + LINE account, ${result.fixture.messages} messages, empty queues, readiness indexes valid`,
    `- Warmup ${result.warmupS} s, then ${result.samples} × ${result.sampleS} s samples; started ${result.startedAt}`,
    "",
  );
  for (const variant of result.variants) {
    const prev = previous?.variants.find(
      (v) => v.healthIntervalMs === variant.healthIntervalMs,
    );
    lines.push(
      `## Readiness probe every ${variant.healthIntervalMs / 1000} s`,
      "",
    );
    lines.push(
      "| metric | " +
        variant.samples.map((_, i) => `sample ${i + 1}`).join(" | ") +
        " | mean |" +
        (prev ? " previous mean | change |" : ""),
    );
    lines.push(
      "| --- |" +
        " ---: |".repeat(variant.samples.length + 1) +
        (prev ? " ---: | ---: |" : ""),
    );
    const row = (
      name: string,
      get: (
        s: Omit<Sample, "catalogs"> & { catalogs: Sample["catalogs"] },
      ) => number,
      d = 1,
    ) => {
      const cells = variant.samples.map((s) => f(get(s), d));
      const m = get(variant.mean);
      let tail = "";
      if (prev) {
        const p = get(prev.mean);
        tail = ` ${f(p, d)} | ${p ? `${m >= p ? "+" : ""}${f(((m - p) / p) * 100, 0)}% (${f(p / Math.max(m, 1e-9), 1)}×)` : "–"} |`;
      }
      lines.push(`| ${name} | ${cells.join(" | ")} | **${f(m, d)}** |${tail}`);
    };
    row("API CPU, % of one core", (s) => s.apiCpuPct, 2);
    row("PostgreSQL CPU, % of one core (container)", (s) => s.pgCpuPct, 2);
    row("API pg queries/s (instrumented)", (s) => s.apiQueriesPerS);
    row("transactions/s (pg_stat_database)", (s) => s.xactPerS);
    row("new backend sessions/min", (s) => s.sessionsPerMin);
    row("tup_returned/s", (s) => s.tupReturnedPerS, 0);
    for (const name of CATALOGS_SHOWN) {
      row(`${name} seq scans/s`, (s) => s.catalogs[name]?.seqPerS ?? 0);
      row(`${name} idx scans/s`, (s) => s.catalogs[name]?.idxPerS ?? 0);
    }
    lines.push(
      "",
      `Readiness requests: ${variant.mean.healthRequests} (${variant.mean.healthFailures} failed). API RSS ${f(variant.apiRssMb, 0)} MB.`,
      "",
    );
    lines.push(
      "### Table scans/s (tenant_* summed over all schemas, whole window)",
      "",
    );
    lines.push(
      "| table | seq/s | idx/s | seq tuples/s |",
      "| --- | ---: | ---: | ---: |",
    );
    for (const t of variant.tables.slice(0, 30)) {
      lines.push(
        `| ${t.table} | ${f(t.seqPerS, 2)} | ${f(t.idxPerS, 2)} | ${f(t.seqTupPerS, 1)} |`,
      );
    }
    lines.push("", "### Top API query shapes/s (instrumented pg client)", "");
    lines.push("| per s | query |", "| ---: | --- |");
    for (const q of variant.queryShapes.slice(0, 20)) {
      lines.push(
        `| ${f(q.perS, 2)} | \`${q.shape.replace(/\|/g, "\\|").replace(/`/g, "'")}\` |`,
      );
    }
    lines.push("", "### Top statements (pg_stat_statements, all clients)", "");
    lines.push(
      "| calls/s | mean exec ms | mean plan ms | rows/call | query |",
      "| ---: | ---: | ---: | ---: | --- |",
    );
    for (const s of variant.statements.slice(0, 15)) {
      lines.push(
        `| ${f(s.callsPerS, 2)} | ${f(s.meanMs, 3)} | ${f(s.meanPlanMs, 3)} | ${f(s.rowsPerCall, 2)} | \`${s.query.slice(0, 160).replace(/\|/g, "\\|").replace(/`/g, "'")}\` |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

interface BenchResult {
  label: string;
  runId: string;
  startedAt: string;
  apiRoot: string;
  apiCommit: string;
  apiDirty: boolean;
  harnessCommit: string;
  bunVersion: string;
  pgImage: string;
  natsImage: string;
  platform: string;
  warmupS: number;
  sampleS: number;
  samples: number;
  fixture: {
    activeWorkspaces: number;
    deletedWorkspaces: number;
    accountWorkspaces: number;
    messages: number;
    providers: string[];
  };
  variants: VariantResult[];
}

// ------------------------------------------------------------------- main --
async function ensureBuilt(): Promise<void> {
  const missing = [
    "packages/shared/dist",
    "packages/database/dist",
    "packages/adapter-telegram/dist",
  ].filter((p) => !existsSync(path.join(options.apiRoot, p)));
  if (!existsSync(path.join(options.apiRoot, "node_modules"))) {
    throw new Error(
      `${options.apiRoot}: run \`bun install --frozen-lockfile\` first`,
    );
  }
  if (missing.length) {
    log(`building workspace packages (${missing.join(", ")})`);
    for (const pkg of [
      "@wateaminbox/shared",
      "@wateaminbox/database",
      "@wateaminbox/adapter-telegram",
    ]) {
      run(options.bun, ["run", "--filter", pkg, "build"], {}, options.apiRoot);
    }
  }
}

async function createStreams(natsPort: number): Promise<void> {
  const nats = await import(
    Bun.resolveSync("nats", path.join(options.apiRoot, "apps/api"))
  );
  const nc = await nats.connect({ servers: `127.0.0.1:${natsPort}` });
  const jsm = await nc.jetstreamManager();
  const day = 24 * 3600 * 1e9;
  // services/shared/nats/streams.go defaults.
  const streams = [
    {
      name: "WHATSAPP_COMMANDS",
      subjects: ["WHATSAPP.commands", "WHATSAPP.commands.>"],
      max_age: day,
      max_msgs: 100_000,
      max_bytes: 100 * 1024 * 1024,
    },
    {
      name: "WHATSAPP_EVENTS",
      subjects: ["WHATSAPP.events", "WHATSAPP.events.>"],
      max_age: 7 * day,
      max_msgs: 1_000_000,
      max_bytes: 1024 * 1024 * 1024,
      retention: nats.RetentionPolicy.Interest,
      discard: nats.DiscardPolicy.New,
    },
    {
      name: "WHATSAPP_DOWNLOADS",
      subjects: ["WHATSAPP.download", "WHATSAPP.download.>"],
      max_age: day / 24,
      max_msgs: 10_000,
      max_bytes: 10 * 1024 * 1024,
    },
    {
      name: "WHATSAPP_DEAD_LETTERS",
      subjects: ["WHATSAPP.dead_letter", "WHATSAPP.dead_letter.>"],
      max_age: 30 * day,
      max_msgs: 100_000,
      max_bytes: 256 * 1024 * 1024,
    },
  ];
  for (const stream of streams) await jsm.streams.add(stream);
  await nc.close();
}

async function main(): Promise<void> {
  run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  await ensureBuilt();
  const apiCommit = run("git", [
    "-C",
    options.apiRoot,
    "rev-parse",
    "HEAD",
  ]).trim();
  const apiDirty =
    run("git", [
      "-C",
      options.apiRoot,
      "status",
      "--porcelain",
      "--untracked-files=no",
    ]).trim() !== "";
  const harnessCommit = run("git", [
    "-C",
    benchRepo,
    "rev-parse",
    "--short",
    "HEAD",
  ]).trim();
  const bunVersion = run(options.bun, ["--version"]).trim();
  log(
    `api root ${options.apiRoot} @ ${apiCommit.slice(0, 8)}${apiDirty ? " (dirty)" : ""}, bun ${bunVersion}`,
  );
  const dockerfile = await Bun.file(
    path.join(options.apiRoot, "apps/api/Dockerfile"),
  )
    .text()
    .catch(() => "");
  const productionBun = dockerfile.match(/ARG BUN_VERSION=(\S+)/)?.[1];
  if (productionBun && productionBun !== bunVersion) {
    log(
      `WARNING: production image uses Bun ${productionBun}; pass --bun <path to bun ${productionBun}> to match it`,
    );
  }

  const pgPort = startPostgres();
  const natsPort = startNats();
  await waitFor("postgres", () => {
    psql("SELECT 1");
    return true;
  });
  await waitFor("nats", async () => {
    await createStreams(natsPort);
    return true;
  });
  log(`postgres 127.0.0.1:${pgPort}, nats 127.0.0.1:${natsPort}`);

  const databaseUrl = `postgresql://postgres:bench@127.0.0.1:${pgPort}/wateaminbox`;
  run("docker", [
    "exec",
    "-i",
    pgName,
    "psql",
    "-U",
    "postgres",
    "-d",
    "wateaminbox",
    "-q",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    await Bun.file(path.join(options.apiRoot, "scripts/init-db.sql")).text(),
  ]);
  psql("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  log("migrating");
  run(
    options.bun,
    ["--no-env-file", "run", "packages/database/migrate.ts"],
    { DATABASE_URL: databaseUrl },
    options.apiRoot,
  );

  const stubPort = await freePort();
  const stub = startStub(stubPort);
  log(`seeding ${options.workspaces} workspaces`);
  const seedEnv = {
    ...apiEnv({ pg: pgPort, nats: natsPort, api: 1, stats: 1, stub: stubPort }),
    BENCH_WORKSPACES: String(options.workspaces),
  };
  const seedOut = run(
    options.bun,
    ["--no-env-file", path.join(benchDir, "seed.ts")],
    seedEnv,
    path.join(options.apiRoot, "apps/api"),
  );
  const seedLine = seedOut
    .trim()
    .split("\n")
    .find((l) => l.startsWith('{"seeded"'));
  if (!seedLine) throw new Error(`seed did not report success:\n${seedOut}`);
  const fixture = JSON.parse(seedLine);
  log(`seeded: ${seedLine}`);
  psql("SELECT pg_stat_reset()");

  const result: BenchResult = {
    label: options.label,
    runId,
    startedAt: new Date().toISOString(),
    apiRoot: options.apiRoot,
    apiCommit,
    apiDirty,
    harnessCommit,
    bunVersion,
    pgImage: options.pgImage,
    natsImage: options.natsImage,
    platform: `${process.platform}-${process.arch}`,
    warmupS: options.warmupS,
    sampleS: options.sampleS,
    samples: options.samples,
    fixture,
    variants: [],
  };
  for (const interval of options.variants) {
    result.variants.push(
      await measureVariant(interval, {
        pg: pgPort,
        nats: natsPort,
        stub: stubPort,
      }),
    );
  }
  stub.stop(true);

  const previous = options.compare
    ? ((await Bun.file(options.compare).json()) as BenchResult)
    : undefined;
  const jsonPath = path.join(outDir, `${options.label}.json`);
  const mdPath = path.join(outDir, `${options.label}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
  const md = markdown(result, previous);
  writeFileSync(mdPath, `${md}\n`);
  console.log(`\n${md.split("### Table scans")[0]}`);
  log(
    `wrote ${path.relative(benchRepo, jsonPath)} and ${path.relative(benchRepo, mdPath)}`,
  );
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exitCode = 1;
} finally {
  cleanup();
}
