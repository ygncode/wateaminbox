import { describe, expect, test } from "bun:test";
import { app, redactRequestLogLine, shouldSkipGlobalRateLimit } from "./app.js";

describe("global rate-limit routing", () => {
  test("leaves sensitive auth endpoints to their dedicated limiters", () => {
    expect(shouldSkipGlobalRateLimit("/api/auth/login")).toBe(true);
    expect(shouldSkipGlobalRateLimit("/api/auth/register")).toBe(true);
    expect(shouldSkipGlobalRateLimit("/api/auth/refresh")).toBe(true);
    expect(shouldSkipGlobalRateLimit("/api/contacts")).toBe(false);
  });
});

describe("Meta webhook edge", () => {
  test("is outside the per-address bucket every tenant's traffic would share", () => {
    // Review finding 10.
    expect(shouldSkipGlobalRateLimit("/api/channel-ingress/meta")).toBe(true);
    expect(
      shouldSkipGlobalRateLimit("/api/channel-ingress/telegram_bot/key"),
    ).toBe(false);
    expect(shouldSkipGlobalRateLimit("/api/channel-ingress/meta/x")).toBe(
      false,
    );
  });

  test("the verify token never reaches the request log", () => {
    // Review finding 18: Hono's logger prints the path with its query.
    const secret = "hub.verify_token=super-secret-token";
    const incoming = `<-- GET /api/channel-ingress/meta?hub.mode=subscribe&${secret}&hub.challenge=1`;
    const outgoing = `--> GET /api/channel-ingress/meta?hub.mode=subscribe&${secret} \u001b[32m200\u001b[0m 2ms`;
    expect(redactRequestLogLine(incoming)).toBe(
      "<-- GET /api/channel-ingress/meta?[redacted]",
    );
    expect(redactRequestLogLine(outgoing)).toBe(
      "--> GET /api/channel-ingress/meta?[redacted] \u001b[32m200\u001b[0m 2ms",
    );
    expect(redactRequestLogLine(incoming)).not.toContain("super-secret");
    // Nothing else is touched.
    for (const line of [
      "<-- POST /api/channel-ingress/meta",
      "<-- GET /api/contacts?search=meta",
      "<-- GET /api/channel-ingress/metadata?x=1",
    ]) {
      expect(redactRequestLogLine(line)).toBe(line);
    }
  });
});

describe("CORS", () => {
  test("allows the realtime client header for action requests", async () => {
    const response = await app.request("/api/actions/messages/typing", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:4444",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers":
          "authorization,content-type,x-company-id,x-realtime-client-id",
      },
    });

    expect(response.status).toBe(204);
    const allowedHeaders =
      response.headers.get("Access-Control-Allow-Headers")?.toLowerCase() ?? "";
    expect(allowedHeaders.split(",").map((header) => header.trim())).toContain(
      "x-realtime-client-id",
    );
  });
});
