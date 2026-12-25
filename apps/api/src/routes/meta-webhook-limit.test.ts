import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import {
  BAD_REQUEST_LIMIT,
  limitUnverifiedMetaRequest,
  type UnverifiedRequestLimiter,
} from "./meta-webhook.js";

/**
 * Review 1, finding 10. The Meta webhook is outside the global per-address
 * limiter (every tenant's traffic comes from the same few Meta addresses);
 * only requests that fail verification are counted.
 */
describe("Meta webhook: limiting unverified requests", () => {
  const store = (
    increment: UnverifiedRequestLimiter["store"]["increment"],
  ): UnverifiedRequestLimiter["store"] => ({ increment });

  test("counts per address and refuses once the limit is passed", async () => {
    const seen: [string, number, number][] = [];
    let count = 0;
    const limiter = {
      enabled: true,
      store: store(async (key, limit, window) => {
        seen.push([key, limit, window]);
        count += 1;
        return { allowed: count <= limit };
      }),
    };
    for (let request = 0; request < BAD_REQUEST_LIMIT; request += 1) {
      await limitUnverifiedMetaRequest("203.0.113.7", limiter);
    }
    const refused = await limitUnverifiedMetaRequest(
      "203.0.113.7",
      limiter,
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HTTPException);
    expect((refused as HTTPException).status).toBe(429);
    expect(seen[0]).toEqual([
      "meta-webhook-unverified:ip:203.0.113.7",
      BAD_REQUEST_LIMIT,
      60,
    ]);
  });

  test("a limiter that cannot answer never blocks the webhook", async () => {
    // A limiter-store outage answered 503 to Meta for every tenant.
    await limitUnverifiedMetaRequest("203.0.113.7", {
      enabled: true,
      store: store(async () => {
        throw new Error("limiter store is down");
      }),
    });
  });

  test("does nothing when rate limiting is switched off", async () => {
    let called = false;
    await limitUnverifiedMetaRequest("203.0.113.7", {
      enabled: false,
      store: store(async () => {
        called = true;
        return { allowed: false };
      }),
    });
    expect(called).toBe(false);
  });
});
