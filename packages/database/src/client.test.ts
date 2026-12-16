import { describe, expect, test } from "bun:test";
import {
  configuredPoolRecycling,
  configuredPoolSetting,
  createDatabase,
  createTenantDatabase,
  DEFAULT_DB_POOL_IDLE_TIMEOUT_MS,
  DEFAULT_DB_POOL_MAX_LIFETIME_SECONDS,
} from "./client.js";

describe("database pool configuration", () => {
  test("accepts bounded per-process pools", async () => {
    const database = createDatabase("postgresql://unused.invalid/test", 5);
    await database.destroy();
  });

  test.each([0, 51, 1.5, Number.MAX_SAFE_INTEGER])(
    "rejects invalid pool maximum %s",
    (maximum) => {
      expect(() =>
        createDatabase("postgresql://unused.invalid/test", maximum),
      ).toThrow(/between 1 and 50/);
    },
  );

  test("accepts recycling options, including 0 for off", async () => {
    for (const options of [
      { idleTimeoutMillis: 300_000, maxLifetimeSeconds: 3_600 },
      { idleTimeoutMillis: 0, maxLifetimeSeconds: 0 },
      { idleTimeoutMillis: 300_000, allowExitOnIdle: true },
    ]) {
      const database = createDatabase(
        "postgresql://unused.invalid/test",
        5,
        options,
      );
      await database.destroy();
      const tenant = createTenantDatabase(
        "postgresql://unused.invalid/test",
        "tenant_x",
        options,
      );
      await tenant.destroy();
    }
  });

  test.each([
    { idleTimeoutMillis: -1 },
    { idleTimeoutMillis: 1.5 },
    { idleTimeoutMillis: 3_600_001 },
    { maxLifetimeSeconds: -1 },
    { maxLifetimeSeconds: 86_401 },
  ])("rejects out-of-bounds recycling option %o", (options) => {
    expect(() =>
      createDatabase("postgresql://unused.invalid/test", 5, options),
    ).toThrow(RangeError);
  });
});

describe("pool recycling from the environment", () => {
  test("defaults keep connections warm for 5 minutes and cap them at 1 hour", () => {
    expect(configuredPoolRecycling({})).toEqual({
      idleTimeoutMillis: DEFAULT_DB_POOL_IDLE_TIMEOUT_MS,
      maxLifetimeSeconds: DEFAULT_DB_POOL_MAX_LIFETIME_SECONDS,
    });
    expect(DEFAULT_DB_POOL_IDLE_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_DB_POOL_MAX_LIFETIME_SECONDS).toBe(3_600);
    expect(
      configuredPoolRecycling({
        DB_POOL_IDLE_TIMEOUT_MS: "",
        DB_POOL_MAX_LIFETIME_SECONDS: "",
      }),
    ).toEqual({ idleTimeoutMillis: 300_000, maxLifetimeSeconds: 3_600 });
  });

  test("reads explicit values, including 0", () => {
    expect(
      configuredPoolRecycling({
        DB_POOL_IDLE_TIMEOUT_MS: "0",
        DB_POOL_MAX_LIFETIME_SECONDS: "86400",
      }),
    ).toEqual({ idleTimeoutMillis: 0, maxLifetimeSeconds: 86_400 });
  });

  test.each(["-1", "1.5", "1e3", " 10", "abc", "3600001"])(
    "rejects DB_POOL_IDLE_TIMEOUT_MS=%p",
    (value) => {
      expect(() =>
        configuredPoolRecycling({ DB_POOL_IDLE_TIMEOUT_MS: value }),
      ).toThrow(
        /DB_POOL_IDLE_TIMEOUT_MS must be an integer between 0 and 3600000/,
      );
    },
  );

  test("rejects a lifetime above a day", () => {
    expect(() =>
      configuredPoolSetting(
        "DB_POOL_MAX_LIFETIME_SECONDS",
        "86401",
        3_600,
        86_400,
      ),
    ).toThrow(/between 0 and 86400/);
  });
});
