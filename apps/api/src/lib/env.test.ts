import { describe, expect, test } from "bun:test";
import {
  type Env,
  env,
  validateProductionEnv,
  validateSigningSecrets,
} from "./env.js";

function productionEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    NODE_ENV: "production",
    DATABASE_URL:
      "postgresql://postgres:strong-database-password@db.acme.internal:5432/inbox?sslmode=require",
    JWT_SECRET: "a-strong-jwt-signing-secret-with-entropy-123456789",
    MAIL_DRIVER: "resend",
    RESEND_API_KEY: "re_live_acme_123456789",
    EMAIL_FROM: "WATeamInbox <noreply@acme.test>",
    FEEDBACK_TO_EMAIL: "feedback@acme.test",
    APP_URL: "https://inbox.acme.test",
    CORS_ORIGINS: "https://inbox.acme.test,https://admin.acme.test",
    CENTRIFUGO_API_URL: "https://realtime.acme.test/api",
    CENTRIFUGO_HEALTH_URL: "https://realtime.acme.test/health",
    CENTRIFUGO_API_KEY: "centrifugo-live-api-key-123",
    CENTRIFUGO_TOKEN_HMAC_SECRET:
      "a-distinct-centrifugo-signing-secret-with-entropy-987654321",
    NATS_URL: "tls://connect.ngs.global:4222",
    S3_ENDPOINT: "https://account.r2.cloudflarestorage.com",
    S3_ACCESS_KEY: "R2LIVEACCESSKEY123",
    S3_SECRET_KEY: "r2-live-secret-key-456",
    S3_BUCKET: "whatsapp-media",
    S3_REGION: "auto",
    RATE_LIMIT_ENABLED: true,
    RATE_LIMIT_STORE_TYPE: "memory",
    RATE_LIMIT_REDIS_URL: "",
    TRUSTED_PROXY_IPS: "",
    TRUSTED_PROXY_IP_HEADER: "x-forwarded-for",
    ...overrides,
  };
}

function expectInvalid(overrides: Partial<Env>, message: RegExp): void {
  expect(() => validateProductionEnv(productionEnv(overrides))).toThrow(
    message,
  );
}

describe("production environment validation", () => {
  test("accepts managed services and a single-instance memory rate limiter", () => {
    expect(() => validateProductionEnv(productionEnv())).not.toThrow();
  });

  test("accepts managed Redis, workload identity, and exact trusted proxy IPs", () => {
    expect(() =>
      validateProductionEnv(
        productionEnv({
          S3_ACCESS_KEY: "",
          S3_SECRET_KEY: "",
          RATE_LIMIT_STORE_TYPE: "redis",
          RATE_LIMIT_REDIS_URL:
            "rediss://default:strong-redis-password@cache.acme.test:6380/0",
          TRUSTED_PROXY_IPS: "10.0.0.10,2001:db8::10",
          TRUSTED_PROXY_IP_HEADER: "cf-connecting-ip",
        }),
      ),
    ).not.toThrow();
  });

  test.each([
    "DATABASE_URL",
    "NATS_URL",
    "S3_ENDPOINT",
    "S3_BUCKET",
    "RESEND_API_KEY",
    "EMAIL_FROM",
    "FEEDBACK_TO_EMAIL",
    "JWT_SECRET",
    "CENTRIFUGO_API_KEY",
    "CORS_ORIGINS",
  ] as const)("requires production setting %s", (key) => {
    expectInvalid(
      { [key]: "" },
      /Missing required production environment variables/,
    );
  });

  test.each([
    ["DATABASE_URL", "postgresql://postgres:strong@localhost:5432/inbox"],
    ["NATS_URL", "nats://127.0.0.1:4222"],
    ["S3_ENDPOINT", "https://localhost:4450"],
    ["CENTRIFUGO_API_URL", "http://localhost:4451/api"],
    ["CENTRIFUGO_HEALTH_URL", "http://localhost:4451/health"],
  ] as const)("rejects local production service URL %s", (key, value) => {
    expectInvalid({ [key]: value }, /local development host/);
  });

  test("rejects development database and NATS credentials", () => {
    expectInvalid(
      { DATABASE_URL: "postgresql://postgres:postgres@db.acme.test/inbox" },
      /development database credentials/,
    );
    expectInvalid(
      { NATS_URL: "nats://nats:password@nats.acme.test:4222" },
      /development NATS credentials/,
    );
  });

  test("rejects unsafe production object-storage signing configuration", () => {
    expectInvalid(
      { S3_ACCESS_KEY: "", S3_SECRET_KEY: "configured-secret" },
      /must either both be set or both be omitted/,
    );
    expectInvalid({ S3_ENDPOINT: "http://storage.acme.test" }, /https/i);
    expectInvalid(
      { S3_ENDPOINT: "https://account.r2.cloudflarestorage.com/path" },
      /path-free HTTPS R2 S3 API endpoint/,
    );
    for (const endpoint of [
      "https://pub.r2.dev",
      "https://media.acme.test",
      "https://account.r2.cloudflarestorage.com.evil.test",
    ]) {
      expectInvalid({ S3_ENDPOINT: endpoint }, /account R2 S3 endpoint/);
    }
    expectInvalid({ S3_REGION: "us-east-1" }, /must be auto/);
    expectInvalid(
      { S3_BUCKET: "replacement-media" },
      /must remain whatsapp-media/,
    );
    expectInvalid({ S3_FORCE_PATH_STYLE: false }, /must be true/);
    expectInvalid({ S3_SIGNED_URL_TTL_SECONDS: 901 }, /between 60 and 900/);
  });

  test.each([
    ["S3_ACCESS_KEY", "minioadmin"],
    ["S3_SECRET_KEY", "minioadmin"],
    ["CENTRIFUGO_API_KEY", "development-centrifugo-api-key"],
  ] as const)("rejects placeholder credential %s", (key, value) => {
    expectInvalid({ [key]: value }, /development or placeholder value/);
  });

  test("rejects non-delivering or placeholder mail configuration", () => {
    expectInvalid({ MAIL_DRIVER: "log" }, /must deliver mail in production/);
    expectInvalid({ MAIL_DRIVER: "smtp" }, /MAIL_DRIVER must be one of/);
    expectInvalid({ RESEND_API_KEY: "re_xxxxxxxxxxxxx" }, /placeholder value/);
    expectInvalid({ EMAIL_FROM: "not-an-email" }, /valid email address/);
    expectInvalid(
      { FEEDBACK_TO_EMAIL: "not-an-email" },
      /FEEDBACK_TO_EMAIL must contain a valid email address/,
    );
    expectInvalid(
      { EMAIL_FROM: "WATeamInbox <noreply@example.com>" },
      /reserved example domain/,
    );
  });

  /**
   * An operator running one provider must never have to invent credentials for
   * the other just to satisfy startup validation.
   */
  describe("selected mail provider", () => {
    const cloudflare = {
      MAIL_DRIVER: "cloudflare",
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_EMAIL_API_TOKEN: "cf-live-email-sending-token-123",
      RESEND_API_KEY: "",
    } as const;

    test("accepts Cloudflare without any Resend credential", () => {
      expect(() =>
        validateProductionEnv(productionEnv(cloudflare)),
      ).not.toThrow();
    });

    test("accepts Resend without any Cloudflare credential", () => {
      expect(() =>
        validateProductionEnv(
          productionEnv({
            CLOUDFLARE_ACCOUNT_ID: "",
            CLOUDFLARE_EMAIL_API_TOKEN: "",
          }),
        ),
      ).not.toThrow();
    });

    test.each(["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_EMAIL_API_TOKEN"] as const)(
      "requires Cloudflare setting %s",
      (key) => {
        expectInvalid(
          { ...cloudflare, [key]: "" },
          /Missing required production environment variables/,
        );
      },
    );

    test("rejects an account ID that is not a Cloudflare account ID", () => {
      for (const accountId of [
        "ACCOUNT_ID",
        "0123456789abcdef",
        "z".repeat(32),
      ]) {
        expectInvalid(
          { ...cloudflare, CLOUDFLARE_ACCOUNT_ID: accountId },
          /32-character Cloudflare account ID/,
        );
      }
    });

    test("rejects a placeholder Cloudflare token", () => {
      expectInvalid(
        { ...cloudflare, CLOUDFLARE_EMAIL_API_TOKEN: "replace-with-token" },
        /placeholder value/,
      );
    });
  });

  test("rejects weak, placeholder, or reused signing secrets", () => {
    expectInvalid({ JWT_SECRET: "short" }, /at least 32 characters/);
    expectInvalid(
      { JWT_SECRET: "replace-with-at-least-32-random-characters" },
      /placeholder value/,
    );
    expectInvalid(
      {
        CENTRIFUGO_TOKEN_HMAC_SECRET:
          "development-centrifugo-token-secret-change-me",
      },
      /placeholder value/,
    );
    const shared = "strong-but-reused-signing-secret-123456789";
    expectInvalid(
      { JWT_SECRET: shared, CENTRIFUGO_TOKEN_HMAC_SECRET: shared },
      /must be different/,
    );
  });

  test("rejects unsafe CORS origins", () => {
    expectInvalid({ CORS_ORIGINS: "*" }, /wildcard or null/);
    expectInvalid(
      { CORS_ORIGINS: "http://localhost:4444" },
      /local development host/,
    );
    expectInvalid({ CORS_ORIGINS: "http://inbox.acme.test" }, /must use HTTPS/);
    expectInvalid(
      { CORS_ORIGINS: "https://inbox.acme.test/path" },
      /without paths or credentials/,
    );
    expectInvalid({ APP_URL: "http://inbox.acme.test" }, /must use HTTPS/);
  });

  test("rejects broad or ineffective trusted proxy settings", () => {
    expectInvalid(
      { TRUSTED_PROXY_IPS: "0.0.0.0/0" },
      /only exact proxy IP addresses/,
    );
    expectInvalid({ TRUSTED_PROXY_IPS: "*" }, /only exact proxy IP addresses/);
    expectInvalid(
      {
        TRUSTED_PROXY_IPS: "10.0.0.10",
        TRUSTED_PROXY_IP_HEADER: "authorization",
      },
      /supported client IP header/,
    );
  });

  test("Google sign-in is optional but must be configured as a pair", () => {
    expect(() =>
      validateProductionEnv(
        productionEnv({ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }),
      ),
    ).not.toThrow();
    expect(() =>
      validateProductionEnv(
        productionEnv({
          GOOGLE_CLIENT_ID: "123.apps.googleusercontent.com",
          GOOGLE_CLIENT_SECRET: "GOCSPX-live-google-secret",
        }),
      ),
    ).not.toThrow();
    expectInvalid(
      {
        GOOGLE_CLIENT_ID: "123.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "",
      },
      /must both be set/,
    );
    expectInvalid(
      {
        GOOGLE_CLIENT_ID: "",
        GOOGLE_CLIENT_SECRET: "GOCSPX-live-google-secret",
      },
      /must both be set/,
    );
    expectInvalid(
      {
        GOOGLE_CLIENT_ID: "123.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "secret",
      },
      /GOOGLE_CLIENT_SECRET/,
    );
  });

  test("requires effective production rate limiting", () => {
    expectInvalid({ RATE_LIMIT_ENABLED: false }, /must be true/);
    expectInvalid(
      { RATE_LIMIT_STORE_TYPE: "invalid" },
      /must be one of: memory, postgres, redis/,
    );
    expectInvalid(
      { API_REPLICA_COUNT: 2, RATE_LIMIT_STORE_TYPE: "memory" },
      /postgres is required when API_REPLICA_COUNT is greater than 1/,
    );
    expectInvalid(
      {
        API_REPLICA_COUNT: 2,
        RATE_LIMIT_STORE_TYPE: "redis",
        RATE_LIMIT_REDIS_URL: "redis://redis.internal:6379",
      },
      /postgres is required when API_REPLICA_COUNT is greater than 1/,
    );
    expectInvalid(
      { API_REPLICA_COUNT: 11, RATE_LIMIT_STORE_TYPE: "postgres" },
      /between 1 and 10/,
    );
    expectInvalid(
      { PUBLIC_DB_POOL_MAX: 51 },
      /pool limits must be integers between 1 and 50/,
    );
    expectInvalid(
      { TENANT_DB_POOL_MAX: 0 },
      /pool limits must be integers between 1 and 50/,
    );
    expect(() =>
      validateProductionEnv(
        productionEnv({
          API_REPLICA_COUNT: 3,
          RATE_LIMIT_STORE_TYPE: "postgres",
        }),
      ),
    ).not.toThrow();
    expectInvalid(
      { RATE_LIMIT_STORE_TYPE: "redis", RATE_LIMIT_REDIS_URL: "" },
      /RATE_LIMIT_REDIS_URL is required/,
    );
    expectInvalid(
      {
        RATE_LIMIT_STORE_TYPE: "redis",
        RATE_LIMIT_REDIS_URL: "redis://localhost:6379",
      },
      /local development host/,
    );
    expectInvalid(
      {
        RATE_LIMIT_STORE_TYPE: "redis",
        RATE_LIMIT_REDIS_URL: "redis://default:password@cache.acme.test:6379",
      },
      /development Redis credentials/,
    );
  });
});

/**
 * HS256 accepts a zero-length key, so an empty signing secret is not a loud
 * failure - it silently makes every issued token forgeable. A process that
 * merely forgot to set NODE_ENV must therefore still refuse to start.
 */
describe("signing secrets are validated in every environment", () => {
  function nonProductionEnv(overrides: Partial<Env> = {}): Env {
    return {
      ...env,
      NODE_ENV: "development",
      JWT_SECRET: "an-explicitly-supplied-local-secret-123456789",
      CENTRIFUGO_TOKEN_HMAC_SECRET:
        "a-distinct-explicitly-supplied-local-secret-987654321",
      ...overrides,
    };
  }

  test("explicitly supplied local secrets start cleanly", () => {
    expect(() => validateSigningSecrets(nonProductionEnv())).not.toThrow();
  });

  test("a server with no signing secrets refuses to start", async () => {
    // Behavioural rather than a source-text match: `env.ts` is evaluated once
    // per process and Bun caches it, so the only way to observe module-load
    // behaviour under different environment variables is a fresh process.
    const child = Bun.spawn(
      [process.execPath, "-e", 'await import("./src/lib/env.ts")'],
      {
        cwd: new URL("../..", import.meta.url).pathname,
        env: {
          ...process.env,
          NODE_ENV: "development",
          JWT_SECRET: "",
          CENTRIFUGO_TOKEN_HMAC_SECRET: "",
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    const stderr = await new Response(child.stderr).text();
    const exitCode = await child.exited;

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/is required and must not be blank/);
    expect(stderr).toMatch(/openssl rand/);
  }, 30_000);

  test("a server with explicit signing secrets starts", async () => {
    // The other half: the failure above is about the secrets being absent, not
    // about the module being unable to load at all.
    const child = Bun.spawn(
      [process.execPath, "-e", 'await import("./src/lib/env.ts")'],
      {
        cwd: new URL("../..", import.meta.url).pathname,
        env: {
          ...process.env,
          NODE_ENV: "development",
          JWT_SECRET: "an-explicitly-supplied-secret-123456789",
          CENTRIFUGO_TOKEN_HMAC_SECRET: "a-distinct-explicit-secret-987654321",
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    const exitCode = await child.exited;
    expect(exitCode).toBe(0);
  }, 30_000);

  test("the test process supplied its own secrets", () => {
    expect(env.JWT_SECRET.trim().length).toBeGreaterThan(0);
    expect(env.CENTRIFUGO_TOKEN_HMAC_SECRET.trim().length).toBeGreaterThan(0);
    expect(() => validateSigningSecrets()).not.toThrow();
  });

  test.each(["development", "test", "staging", ""])(
    "a missing JWT_SECRET fails closed when NODE_ENV is %p",
    (nodeEnv) => {
      expect(() =>
        validateSigningSecrets(
          nonProductionEnv({ NODE_ENV: nodeEnv, JWT_SECRET: "" }),
        ),
      ).toThrow(/JWT_SECRET is required and must not be blank/);
    },
  );

  test("a whitespace-only JWT_SECRET is treated as missing", () => {
    expect(() =>
      validateSigningSecrets(nonProductionEnv({ JWT_SECRET: "   " })),
    ).toThrow(/JWT_SECRET is required and must not be blank/);
  });

  test("the failure names the variable and how to generate one", () => {
    // The whole point is that an operator hits this at startup and can fix it
    // without reading the source.
    expect(() =>
      validateSigningSecrets(nonProductionEnv({ JWT_SECRET: "" })),
    ).toThrow(/openssl rand/);
  });

  test("a missing Centrifugo signing secret also fails closed", () => {
    expect(() =>
      validateSigningSecrets(
        nonProductionEnv({ CENTRIFUGO_TOKEN_HMAC_SECRET: "" }),
      ),
    ).toThrow(/CENTRIFUGO_TOKEN_HMAC_SECRET is required and must not be blank/);
  });

  test("reusing one secret for both roles fails outside production too", () => {
    const shared = "a-single-secret-used-for-both-roles-123456789";
    expect(() =>
      validateSigningSecrets(
        nonProductionEnv({
          JWT_SECRET: shared,
          CENTRIFUGO_TOKEN_HMAC_SECRET: shared,
        }),
      ),
    ).toThrow(/must be different/);
  });

  test("two empty production secrets report as missing, not as identical", () => {
    // The required-variable check lists every missing name at once, which is
    // the more useful production failure.
    expect(() =>
      validateProductionEnv(
        productionEnv({ JWT_SECRET: "", CENTRIFUGO_TOKEN_HMAC_SECRET: "" }),
      ),
    ).toThrow(/Missing required production environment variables/);
  });

  test("production still rejects a reused secret", () => {
    const shared = "strong-but-reused-signing-secret-123456789";
    expectInvalid(
      { JWT_SECRET: shared, CENTRIFUGO_TOKEN_HMAC_SECRET: shared },
      /must be different/,
    );
  });
});

/**
 * The membership cache is an optimization. Production must not be able to turn
 * it into a policy window where a revoked permission keeps applying.
 */
describe("realtime tuning bounds in production", () => {
  test("accepts the shipped defaults", () => {
    expect(() =>
      validateProductionEnv(
        productionEnv({
          REALTIME_MEMBERSHIP_CACHE_TTL_MS: 5_000,
          REALTIME_EPHEMERAL_MIN_INTERVAL_MS: 1_500,
        }),
      ),
    ).not.toThrow();
  });

  test("accepts 0, which disables caching and reads live", () => {
    expect(() =>
      validateProductionEnv(
        productionEnv({
          REALTIME_MEMBERSHIP_CACHE_TTL_MS: 0,
          REALTIME_EPHEMERAL_MIN_INTERVAL_MS: 0,
        }),
      ),
    ).not.toThrow();
  });

  test("rejects a membership TTL long enough to matter", () => {
    expectInvalid(
      { REALTIME_MEMBERSHIP_CACHE_TTL_MS: 600_000 },
      /REALTIME_MEMBERSHIP_CACHE_TTL_MS must be between 0 and 60000/,
    );
  });

  test("rejects a negative or non-integer TTL", () => {
    expectInvalid(
      { REALTIME_MEMBERSHIP_CACHE_TTL_MS: -1 },
      /must be between 0 and 60000/,
    );
    expectInvalid(
      { REALTIME_MEMBERSHIP_CACHE_TTL_MS: 1.5 },
      /must be between 0 and 60000/,
    );
  });

  test("rejects an ephemeral interval long enough to look like a bug", () => {
    // A 60s throttle would make typing indicators appear broken.
    expectInvalid(
      { REALTIME_EPHEMERAL_MIN_INTERVAL_MS: 60_000 },
      /REALTIME_EPHEMERAL_MIN_INTERVAL_MS must be between 0 and 30000/,
    );
  });
});

describe("refresh token reuse grace window", () => {
  /**
   * `env.ts` is evaluated once per process and Bun caches it, so the only way
   * to observe how a setting is parsed is a fresh process. Each case prints the
   * resolved value on stdout, which keeps the assertion about the value rather
   * than about the parser's internals.
   */
  async function resolveGraceSeconds(
    value: string | undefined,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      NODE_ENV: "development",
      JWT_SECRET: "an-explicitly-supplied-secret-123456789",
      CENTRIFUGO_TOKEN_HMAC_SECRET: "a-distinct-explicit-secret-987654321",
    };
    if (value === undefined) delete env.JWT_REFRESH_REUSE_GRACE_SECONDS;
    else env.JWT_REFRESH_REUSE_GRACE_SECONDS = value;

    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const { env } = await import("./src/lib/env.ts"); console.log(env.JWT_REFRESH_REUSE_GRACE_SECONDS)',
      ],
      {
        cwd: new URL("../..", import.meta.url).pathname,
        env,
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    return { exitCode: await child.exited, stdout: stdout.trim(), stderr };
  }

  test("defaults to a minute when the setting is absent", async () => {
    const result = await resolveGraceSeconds(undefined);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("60");
  }, 30_000);

  test("accepts 0, which stops recording new retirements", async () => {
    const result = await resolveGraceSeconds("0");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("0");
  }, 30_000);

  test("rejects a window long enough to weaken replay detection", async () => {
    // Rejecting at startup rather than clamping keeps a typo from quietly
    // widening how long a stolen retired token stays usable.
    const result = await resolveGraceSeconds("86400");

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(
      /JWT_REFRESH_REUSE_GRACE_SECONDS must be an integer between 0 and 3600/,
    );
  }, 30_000);

  test("rejects a fractional or negative value", async () => {
    const fractional = await resolveGraceSeconds("1.5");
    expect(fractional.exitCode).not.toBe(0);

    const negative = await resolveGraceSeconds("-1");
    expect(negative.exitCode).not.toBe(0);
  }, 30_000);
});

describe("database pool recycling", () => {
  async function resolvePoolRecycling(
    overrides: Record<string, string | undefined>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const childEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      NODE_ENV: "development",
      JWT_SECRET: "an-explicitly-supplied-secret-123456789",
      CENTRIFUGO_TOKEN_HMAC_SECRET: "a-distinct-explicit-secret-987654321",
    };
    delete childEnv.DB_POOL_IDLE_TIMEOUT_MS;
    delete childEnv.DB_POOL_MAX_LIFETIME_SECONDS;
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) childEnv[key] = value;
    }

    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const { env } = await import("./src/lib/env.ts"); console.log(`${env.DB_POOL_IDLE_TIMEOUT_MS} ${env.DB_POOL_MAX_LIFETIME_SECONDS}`)',
      ],
      {
        cwd: new URL("../..", import.meta.url).pathname,
        env: childEnv,
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode: await child.exited, stdout: stdout.trim(), stderr };
  }

  test("defaults to a 5-minute idle timeout and a 1-hour lifetime", async () => {
    const result = await resolvePoolRecycling({});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("300000 3600");
  }, 30_000);

  test("accepts 0 for both, which turns each limit off", async () => {
    const result = await resolvePoolRecycling({
      DB_POOL_IDLE_TIMEOUT_MS: "0",
      DB_POOL_MAX_LIFETIME_SECONDS: "0",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("0 0");
  }, 30_000);

  test("rejects an idle timeout above an hour", async () => {
    const result = await resolvePoolRecycling({
      DB_POOL_IDLE_TIMEOUT_MS: "3600001",
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(
      /DB_POOL_IDLE_TIMEOUT_MS must be an integer between 0 and 3600000/,
    );
  }, 30_000);

  test("rejects a fractional or negative lifetime", async () => {
    for (const value of ["1.5", "-1"]) {
      const result = await resolvePoolRecycling({
        DB_POOL_MAX_LIFETIME_SECONDS: value,
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(
        /DB_POOL_MAX_LIFETIME_SECONDS must be an integer between 0 and 86400/,
      );
    }
  }, 30_000);

  test("production validation rejects out-of-bounds values", () => {
    expect(() =>
      validateProductionEnv(
        productionEnv({ DB_POOL_IDLE_TIMEOUT_MS: 3_600_001 }),
      ),
    ).toThrow(/pool recycling settings are out of bounds/);
    expect(() =>
      validateProductionEnv(
        productionEnv({ DB_POOL_MAX_LIFETIME_SECONDS: -1 }),
      ),
    ).toThrow(/pool recycling settings are out of bounds/);
  });
});
