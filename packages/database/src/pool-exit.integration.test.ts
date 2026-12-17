import { describe, expect, test } from "bun:test";

const integrationTest =
  process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

describe("shared pool and process exit", () => {
  // The shared pool keeps idle connections for minutes. A short-lived script
  // that queries it and never calls db.destroy() must still exit as soon as
  // its work is done, not when the idle timeout expires.
  integrationTest(
    "a script that only leaves idle connections exits promptly",
    async () => {
      const started = performance.now();
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          'const { db } = await import("./src/client.ts"); const { sql } = await import("kysely"); await sql`select 1`.execute(db); console.log("queried");',
        ],
        {
          cwd: new URL("..", import.meta.url).pathname,
          env: { ...process.env, DB_POOL_IDLE_TIMEOUT_MS: "300000" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const timer = setTimeout(() => child.kill(), 20_000);
      const [exitCode, stdout] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
      ]);
      clearTimeout(timer);

      expect(stdout.trim()).toBe("queried");
      expect(exitCode).toBe(0);
      expect(performance.now() - started).toBeLessThan(15_000);
    },
    30_000,
  );
});
