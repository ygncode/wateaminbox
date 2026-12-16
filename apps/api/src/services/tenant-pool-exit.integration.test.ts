import { describe, expect, test } from "bun:test";

const integrationTest =
  process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

describe("tenant pool and process exit", () => {
  // The tenant pool keeps idle connections for minutes, like the shared pool.
  // A short-lived script that queries a tenant handle and never calls
  // shutdownTenantConnections() must still exit once its work is done, not
  // when the idle timeout expires.
  integrationTest(
    "a script that only leaves idle tenant connections exits promptly",
    async () => {
      const started = performance.now();
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          [
            'const { getTenantConnection } = await import("./src/services/tenant.service.ts");',
            'const { sql } = await import("kysely");',
            "await sql`select 1`.execute(getTenantConnection(crypto.randomUUID()));",
            'console.log("queried");',
          ].join(" "),
        ],
        {
          cwd: new URL("../..", import.meta.url).pathname,
          env: { ...process.env, DB_POOL_IDLE_TIMEOUT_MS: "300000" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const timer = setTimeout(() => child.kill(), 20_000);
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      clearTimeout(timer);

      // stderr is attached to the assertion so a failing script explains itself.
      expect({ exitCode, stdout: stdout.trim(), stderr }).toMatchObject({
        exitCode: 0,
        stdout: "queried",
      });
      expect(performance.now() - started).toBeLessThan(15_000);
    },
    30_000,
  );
});
