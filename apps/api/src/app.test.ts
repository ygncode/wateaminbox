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
    expect(shouldSkipGlobalRateLimit("/api/channel-ingress/meta")).toBe(true);
    expect(
      shouldSkipGlobalRateLimit("/api/channel-ingress/telegram_bot/key"),
    ).toBe(false);
    expect(shouldSkipGlobalRateLimit("/api/channel-ingress/meta/x")).toBe(
      false,
    );
  });

  test("the verify token never reaches the request log", () => {
    // Hono's logger prints the path with its query.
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
      "--> POST /api/channel-ingress/telegram_bot/key 200 2ms",
      "<-- GET /api/contacts?search=meta",
      "<-- GET /api/contacts?search=50%25&page=2",
      "<-- GET /api/contacts/a%40b",
    ]) {
      expect(redactRequestLogLine(line)).toBe(line);
    }
  });

  test("a mistyped callback URL does not log the verify token either", () => {
    for (const path of [
      "/api/channel-ingress/meta/",
      "/api/channel-ingress//meta",
      "//api//channel-ingress/meta",
      "/API/Channel-Ingress/META",
      "/api/channel-ingress/met%61",
      "/api/%63hannel-ingress/meta",
      "/api%2Fchannel-ingress%2Fmeta",
      "/api/channel-ingress/meta%3F",
      "/api/channel-ingress/meta%3fx=1&",
      "/api/channel-ingress/meta&",
      "/api/channel-ingres/meta",
      "/",
    ]) {
      for (const [before, after] of [
        ["<--", ""],
        ["-->", " 404 2ms"],
      ]) {
        const logged = redactRequestLogLine(
          `${before} GET ${path}?hub.mode=subscribe&hub.verify_token=super-secret&hub.challenge=1${after}`,
        );
        expect(logged).not.toContain("super-secret");
        expect(logged).toEndWith(`?[redacted]${after}`);
      }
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
