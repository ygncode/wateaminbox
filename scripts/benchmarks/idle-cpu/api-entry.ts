/**
 * Runs the real API (all startup services) inside the benchmark, plus a tiny
 * loopback-only stats endpoint the harness reads at sample boundaries.
 *
 * Started by run.ts with `cwd = <api-root>/apps/api` and BENCH_API_ROOT set.
 * The only instrumentation is a counter around `pg.Client.prototype.query`;
 * pool settings and every service are left exactly as the API configures them.
 */
import path from "node:path";

const apiRoot = process.env.BENCH_API_ROOT;
const port = Number(process.env.BENCH_API_PORT);
const statsPort = Number(process.env.BENCH_STATS_PORT);
if (!apiRoot || !port || !statsPort) {
  throw new Error(
    "BENCH_API_ROOT, BENCH_API_PORT and BENCH_STATS_PORT are required",
  );
}
if (
  process.env.NODE_ENV === "test" ||
  Bun.argv.some((a) => a.includes("test"))
) {
  // apps/api/src/index.ts skips every background service in that case.
  throw new Error(
    "The API must not look like a test run (NODE_ENV/argv contain 'test')",
  );
}

// Patch every distinct `pg` the API can load (normally one hoisted copy).
const pgPaths = new Set<string>();
for (const from of ["apps/api", "packages/database"]) {
  try {
    pgPaths.add(Bun.resolveSync("pg", path.join(apiRoot, from)));
  } catch {
    // not resolvable from there
  }
}
let queries = 0;
const shapes = new Map<string, number>();
const TENANT =
  /tenant_[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12}/g;
function shapeOf(config: unknown): string {
  const text =
    typeof config === "string"
      ? config
      : typeof config === "object" && config && "text" in config
        ? String((config as { text: unknown }).text)
        : "<non-text>";
  return text
    .slice(0, 400)
    .replace(TENANT, "tenant_*")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}
for (const pgPath of pgPaths) {
  const pg = (await import(pgPath)).default ?? (await import(pgPath));
  const proto = pg.Client.prototype as {
    query: (...args: unknown[]) => unknown;
    __benchPatched?: boolean;
  };
  if (proto.__benchPatched) continue;
  const original = proto.query;
  proto.query = function patchedQuery(this: unknown, ...args: unknown[]) {
    queries++;
    const key = shapeOf(args[0]);
    shapes.set(key, (shapes.get(key) ?? 0) + 1);
    return original.apply(this, args);
  };
  proto.__benchPatched = true;
}

Bun.serve({
  hostname: "127.0.0.1",
  port: statsPort,
  fetch() {
    const cpu = process.cpuUsage();
    return Response.json({
      now: performance.now(),
      cpuUserUs: cpu.user,
      cpuSystemUs: cpu.system,
      rss: process.memoryUsage().rss,
      queries,
      shapes: Object.fromEntries(shapes),
      pgModules: [...pgPaths],
      bunVersion: Bun.version,
    });
  },
});

const api = (await import(path.join(apiRoot, "apps/api/src/index.ts"))).default;
Bun.serve({ ...api, hostname: "127.0.0.1", port });
console.log(
  JSON.stringify({ level: 30, msg: "bench api listening", port, statsPort }),
);
