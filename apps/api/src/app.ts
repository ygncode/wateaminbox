import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { env } from "./lib/env.js";
import { AppError, AuthError } from "./lib/errors.js";
import { createLogger, formatError } from "./lib/logger.js";
import { rateLimitConfig, rateLimitStore } from "./lib/rate-limit-store.js";
import { createRateLimitMiddleware } from "./middleware/rate-limit.js";
import { routes } from "./routes/index.js";
import { wellKnownRoutes } from "./routes/well-known.js";

const appLogger = createLogger("App");

const independentlyRateLimitedAuthPaths = new Set([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/resend-verification",
  "/api/auth/forgot-password",
  "/api/auth/refresh",
]);

/**
 * Meta's one webhook URL for the whole deployment. Every workspace's traffic
 * arrives here from the same few Meta addresses, so the per-address bucket
 * would answer a busy hour with 429 - which Meta counts as failure for every
 * account. The route authenticates each request by its signature and limits
 * the ones that fail (see `routes/meta-webhook.ts`).
 */
const META_WEBHOOK_PATH = "/api/channel-ingress/meta";

export function shouldSkipGlobalRateLimit(path: string): boolean {
  const isHealthProbe =
    path === "/api/health" || path.startsWith("/api/health/");
  return (
    !path.startsWith("/api") ||
    isHealthProbe ||
    path === META_WEBHOOK_PATH ||
    independentlyRateLimitedAuthPaths.has(path)
  );
}

/**
 * A request-log line without the query string of anything that could be
 * Meta's webhook handshake, which carries the verify token as
 * `hub.verify_token`.
 *
 * A mistyped callback URL (trailing or doubled slash, other case, percent
 * encoding) carries the token too, so this over-matches on purpose: any
 * channel webhook, any query naming a verify token, and any path with a
 * percent-encoded character. Keep the rule in
 * infrastructure/production/haproxy-api.cfg in step.
 */
export function redactRequestLogLine(line: string): string {
  // Hono prints "<-- METHOD /path?query" with status and time after it.
  return line.replace(/\/\S*/, (url) =>
    /channel-ingress|verify_token|^[^?]*%/i.test(url)
      ? url.replace(/([?&]|%3f).*/i, "?[redacted]")
      : url,
  );
}

export const app = new Hono();

// Middleware
app.use(
  "*",
  logger((line, ...rest) => console.log(redactRequestLogLine(line), ...rest)),
);
app.use(
  "*",
  cors({
    origin: env.CORS_ORIGINS.split(",").map((origin) => origin.trim()),
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-Company-Id",
      "X-Realtime-Client-Id",
      "Idempotency-Key",
    ],
  }),
);

// Global rate limiting (applied to application /api/* routes; health probes are excluded)
// Positioned after CORS and before route-specific middleware
if (rateLimitConfig.enabled) {
  const globalRateLimiter = createRateLimitMiddleware({
    store: rateLimitStore,
    tier: rateLimitConfig.tiers.global,
    keyStrategy: "ip",
    keyPrefix: "global",
    // Infrastructure probes must remain observable when PostgreSQL-backed
    // limiting is unavailable. Readiness performs its own authoritative
    // dependency checks; liveness must never turn a database outage into a
    // restart loop.
    // Public authentication mutations have narrower, stricter limiters on
    // their routes. Keeping them out of the broad inbox bucket prevents a
    // realtime/history-sync burst from locking a legitimate user out.
    skip: (c) => shouldSkipGlobalRateLimit(c.req.path),
  });

  app.use("*", globalRateLimiter);
}

// Routes - mounted at /api
app.route("/api", routes);

// OAuth discovery. These paths are fixed by RFC 8414 and RFC 9728, so they
// cannot live under /api; the edge forwards them explicitly.
app.route("/.well-known", wellKnownRoutes);

// 404 handler
app.notFound((c) => {
  return c.json({ error: "Not Found" }, 404);
});

// Error handler
app.onError((err, c) => {
  // Handle HTTPException - preserve status code and message
  if (err instanceof HTTPException) {
    return c.json({ error: err.message || "An error occurred" }, err.status);
  }

  // Handle AuthError - includes code field for specific auth error handling
  if (err instanceof AuthError) {
    return c.json(
      { error: err.code, message: err.message },
      err.statusCode as 400 | 401 | 403 | 404 | 409,
    );
  }

  // Handle AppError and its subclasses (ServiceUnavailableError, etc.)
  if (err instanceof AppError) {
    return c.json(
      err.details
        ? { error: err.message, details: err.details }
        : { error: err.message },
      err.statusCode as 400 | 401 | 403 | 404 | 409 | 500 | 503,
    );
  }

  // Log unexpected errors
  appLogger.error(
    { err: formatError(err), path: c.req.path },
    "Unexpected error",
  );
  return c.json({ error: "Internal Server Error" }, 500);
});
