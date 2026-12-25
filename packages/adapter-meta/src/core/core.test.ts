import { describe, expect, test } from "bun:test";
import { META_DELIVERED_PARTS_KEY, metaDeliveredPartCount } from "./adapter";
import { classifyMetaSendFailure, MetaLocalFailureError } from "./errors";
import {
  type MetaFetch,
  MetaGraphClient,
  MetaGraphError,
  MetaMediaError,
  metaRetryAfterMs,
} from "./graph";
import { downloadMetaMedia, isMetaMediaUrl } from "./media";
import {
  isWellFormedMetaSignature,
  signMetaPayload,
  verifyMetaChallenge,
  verifyMetaSignature,
} from "./signature";
import { inspectMetaAccessToken } from "./token";
import {
  cleanMetaText,
  sanitizeMetaText,
  sanitizeMetaValue,
  truncateMetaText,
} from "./text";
import {
  boundedItems,
  MAX_META_WEBHOOK_ITEMS,
  type MetaSkippedItem,
  MetaWebhookPayloadError,
  metaTimestampToIso,
  optionalString,
  parseMetaWebhook,
} from "./webhook";
import { metaMessagingWindow } from "./window";

const encoder = new TextEncoder();
const SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN = "EAAtesttokentesttokentesttoken";

/** Passed to `.then` so a request that must fail yields its Graph error. */
const unexpectedSuccess = (): never => {
  throw new Error("expected the request to fail");
};
const graphError = (caught: unknown): MetaGraphError => {
  if (caught instanceof MetaGraphError) return caught;
  throw caught;
};

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("webhook signature", () => {
  const body = encoder.encode('{"object":"page","entry":[]}');

  test("accepts only the HMAC of the exact bytes under the app secret", () => {
    const signature = signMetaPayload(body, SECRET);
    expect(verifyMetaSignature(body, signature, SECRET)).toBe(true);
    const flipped = signature.endsWith("0")
      ? `${signature.slice(0, -1)}1`
      : `${signature.slice(0, -1)}0`;
    expect(verifyMetaSignature(body, flipped, SECRET)).toBe(false);
    expect(verifyMetaSignature(encoder.encode(" "), signature, SECRET)).toBe(
      false,
    );
    expect(verifyMetaSignature(body, signature, `${SECRET}x`)).toBe(false);
  });

  test("fails closed on a missing secret, header or prefix", () => {
    const signature = signMetaPayload(body, SECRET);
    expect(verifyMetaSignature(body, signature, "")).toBe(false);
    expect(verifyMetaSignature(body, signature, null)).toBe(false);
    expect(verifyMetaSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyMetaSignature(body, signature.slice(7), SECRET)).toBe(false);
    expect(verifyMetaSignature(body, "sha1=abc", SECRET)).toBe(false);
    expect(verifyMetaSignature(body, "sha256=zz", SECRET)).toBe(false);
  });

  test("answers the subscription handshake only for the right token", () => {
    const query = {
      mode: "subscribe",
      verifyToken: "verify-token-123456",
      challenge: "1158201444",
    };
    expect(verifyMetaChallenge(query, "verify-token-123456")).toBe(
      "1158201444",
    );
    expect(verifyMetaChallenge(query, "another-token-123456")).toBeNull();
    expect(verifyMetaChallenge(query, "")).toBeNull();
    expect(
      verifyMetaChallenge({ ...query, mode: "unsubscribe" }, query.verifyToken),
    ).toBeNull();
    expect(
      verifyMetaChallenge({ ...query, challenge: null }, query.verifyToken),
    ).toBeNull();
    expect(
      verifyMetaChallenge(
        { ...query, challenge: "x".repeat(300) },
        query.verifyToken,
      ),
    ).toBeNull();
  });
});

describe("signature shape", () => {
  test("a header that cannot be a Meta signature is known before the body is read", () => {
    expect(isWellFormedMetaSignature(signMetaPayload("{}", SECRET))).toBe(true);
    expect(isWellFormedMetaSignature(` sha256=${"A".repeat(64)} `)).toBe(true);
    for (const header of [
      undefined,
      null,
      "",
      "sha256=abc",
      `sha1=${"a".repeat(40)}`,
      `sha256=${"g".repeat(64)}`,
    ]) {
      expect(isWellFormedMetaSignature(header)).toBe(false);
    }
  });
});

describe("webhook envelope", () => {
  test("reads entries and skips the unreadable ones", () => {
    const envelope = parseMetaWebhook(
      encoder.encode(
        JSON.stringify({
          object: "page",
          entry: [{ id: "123", time: 1 }, "junk", { time: 2 }, { id: 456 }],
        }),
      ),
    );
    expect(envelope.object).toBe("page");
    expect(envelope.entries.map((entry) => entry.id)).toEqual(["123", "456"]);
  });

  test("rejects what is not a Meta delivery", () => {
    for (const body of [
      "",
      "not json",
      "[]",
      '{"object":1,"entry":[]}',
      '{"object":"page"}',
    ]) {
      expect(() => parseMetaWebhook(encoder.encode(body))).toThrow(
        MetaWebhookPayloadError,
      );
    }
  });

  test("reads timestamps in seconds or milliseconds", () => {
    expect(metaTimestampToIso("1788868800")).toBe("2026-09-08T12:00:00.000Z");
    expect(metaTimestampToIso(1788868800000)).toBe("2026-09-08T12:00:00.000Z");
    expect(metaTimestampToIso("soon")).toBeUndefined();
    expect(metaTimestampToIso(0)).toBeUndefined();
  });
});

describe("text a database can store", () => {
  // PostgreSQL rejects a NUL (22P05) and an unpaired
  // surrogate (22P02) in text and jsonb, the same way on every redelivery.
  test("strips NUL and replaces unpaired surrogates", () => {
    expect(sanitizeMetaText("a\u0000b")).toBe("ab");
    expect(sanitizeMetaText("a\ud83db")).toBe("a\ufffdb");
    expect(sanitizeMetaText("a\ude00b")).toBe("a\ufffdb");
    expect(sanitizeMetaText("ok 😀 fine")).toBe("ok 😀 fine");
    expect(sanitizeMetaText("\ud83d")).toBe("\ufffd");
  });

  test("never cuts a character in half", () => {
    expect(truncateMetaText("ab😀", 3)).toBe("ab");
    expect(truncateMetaText("ab😀", 4)).toBe("ab😀");
    expect(truncateMetaText("abc", 2)).toBe("ab");
    expect(truncateMetaText("😀", 1)).toBe("");
    expect(cleanMetaText(`a${"😀".repeat(10)}`, 4)).toBe("a😀");
    // Sanitised first, so what the cut sees is already well formed.
    expect(cleanMetaText("\u0000\u0000ab", 2)).toBe("ab");
  });

  test("every string a webhook yields goes through it", () => {
    expect(optionalString(`a${"😀".repeat(5)}`, 4)).toBe("a😀");
    expect(optionalString("x\u0000y")).toBe("xy");
    expect(optionalString("\u0000")).toBeUndefined();
    expect(optionalString(7)).toBeUndefined();
    const title = optionalString(`${"😀".repeat(200)}`, 255)!;
    expect(title.length).toBe(254);
    expect(() => encodeURIComponent(title)).not.toThrow();
  });

  test("sanitises a whole event, keys included, and bounds its depth", () => {
    expect(
      sanitizeMetaValue<unknown>({
        "k\u0000ey": ["a\u0000", { deep: "\ud83d", n: 1, b: true, z: null }],
      }),
    ).toEqual({ key: ["a", { deep: "\ufffd", n: 1, b: true, z: null }] });
    // What a JSON round trip would drop is dropped here, so an event is the
    // same before it is stored and after it is read back.
    const sparse = sanitizeMetaValue<unknown>({
      a: undefined,
      b: { c: undefined, d: 1 },
    });
    expect(sparse).toEqual({ b: { d: 1 } });
    expect(Object.keys(sparse as object)).toEqual(["b"]);
    let nested: unknown = "leaf";
    for (let depth = 0; depth < 40; depth += 1) nested = { nested };
    expect(JSON.stringify(sanitizeMetaValue(nested))).toContain("null");
  });
});

describe("bounded deliveries", () => {
  test("an array is cut at the limit and the rest is reported", () => {
    const skipped: MetaSkippedItem[] = [];
    const items = Array.from({ length: MAX_META_WEBHOOK_ITEMS + 2 }, () => 1);
    expect(
      boundedItems(items, "message", (item) => skipped.push(item)),
    ).toHaveLength(MAX_META_WEBHOOK_ITEMS);
    expect(skipped).toEqual([
      { item: "message", reason: "over_delivery_limit" },
      { item: "message", reason: "over_delivery_limit" },
    ]);
    expect(boundedItems("nope", "message")).toEqual([]);
    expect(boundedItems([1, 2], "message")).toEqual([1, 2]);
  });

  test("the envelope bounds every channel's item arrays and reports skips", () => {
    const skipped: MetaSkippedItem[] = [];
    const many = Array.from({ length: MAX_META_WEBHOOK_ITEMS + 1 }, () => ({}));
    const envelope = parseMetaWebhook(
      encoder.encode(
        JSON.stringify({
          object: "page",
          entry: [
            { id: "1", messaging: many, changes: many, standby: [{}] },
            "junk",
            { time: 1 },
          ],
        }),
      ),
      (item) => skipped.push(item),
    );
    const raw = envelope.entries[0]!.raw;
    expect(raw.messaging).toHaveLength(MAX_META_WEBHOOK_ITEMS);
    expect(raw.changes).toHaveLength(MAX_META_WEBHOOK_ITEMS);
    expect(raw.standby).toHaveLength(1);
    expect(skipped).toEqual([
      { item: "changes", reason: "over_delivery_limit" },
      { item: "messaging", reason: "over_delivery_limit" },
      { item: "entry", reason: "not_an_object" },
      { item: "entry", reason: "id_missing" },
    ]);
  });
});

describe("parts of a send that were already delivered", () => {
  test("are counted from the intent's payload", () => {
    expect(metaDeliveredPartCount({})).toBe(0);
    expect(metaDeliveredPartCount({ [META_DELIVERED_PARTS_KEY]: "m_1" })).toBe(
      0,
    );
    expect(
      metaDeliveredPartCount({
        [META_DELIVERED_PARTS_KEY]: ["m_1", "", 7, "m_2"],
      }),
    ).toBe(2);
  });
});

describe("Graph client", () => {
  test("sends the token in a header, never in the URL, with the app secret proof", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchStub: MetaFetch = async (url, init) => {
      calls.push({ url, init });
      return json({ id: "1" });
    };
    const graph = new MetaGraphClient({
      version: "v24.0",
      appSecret: SECRET,
      fetch: fetchStub,
    });
    await graph.request({
      path: "123456/messages",
      accessToken: TOKEN,
      json: {},
    });
    const call = calls[0]!;
    expect(
      call.url.startsWith("https://graph.facebook.com/v24.0/123456/messages?"),
    ).toBe(true);
    expect(call.url).not.toContain(TOKEN);
    expect(call.url).toContain("appsecret_proof=");
    expect((call.init?.headers as Record<string, string>).authorization).toBe(
      `Bearer ${TOKEN}`,
    );
    expect(call.init?.method).toBe("POST");
    expect(call.init?.redirect).toBe("error");
  });

  test("refuses paths and versions that could leave the Graph API", async () => {
    const graph = new MetaGraphClient({ fetch: async () => json({}) });
    for (const path of [
      "../oauth",
      "/abs",
      "a/../b",
      "https://evil.test/x",
      "a b",
      "",
    ]) {
      await expect(graph.request({ path, accessToken: TOKEN })).rejects.toThrow(
        "Invalid Meta Graph API path",
      );
    }
    expect(() => new MetaGraphClient({ version: "latest" })).toThrow();
    expect(
      () => new MetaGraphClient({ origin: "https://evil.test" as never }),
    ).toThrow();
  });

  test("never sends a malformed token", async () => {
    let called = false;
    const graph = new MetaGraphClient({
      fetch: async () => {
        called = true;
        return json({});
      },
    });
    const error = await graph
      .request({ path: "me", accessToken: "short\r\nX-Injected: 1" })
      .then(unexpectedSuccess, graphError);
    expect(error).toBeInstanceOf(MetaGraphError);
    expect((error as MetaGraphError).tokenInvalid).toBe(true);
    expect(called).toBe(false);
  });

  test("classifies Graph errors without echoing the request", async () => {
    const respond = (
      status: number,
      error: Record<string, unknown>,
      headers = {},
    ) =>
      new MetaGraphClient({
        fetch: async () => json({ error }, { status, headers }),
      })
        .request({ path: "me", accessToken: TOKEN })
        .then(unexpectedSuccess, graphError);

    const expired = await respond(401, {
      code: 190,
      type: "OAuthException",
      message: "Session expired",
    });
    expect(expired.tokenInvalid).toBe(true);
    expect(expired.message).not.toContain(TOKEN);

    const limited = await respond(400, {
      code: 130429,
      message: "Rate limit hit",
    });
    expect(limited.rateLimited).toBe(true);
    expect(metaRetryAfterMs(limited)).toBe(60_000);

    const throttled = await respond(429, { code: 4 }, { "retry-after": "7" });
    expect(throttled.rateLimited).toBe(true);
    expect(metaRetryAfterMs(throttled)).toBe(7_000);

    const refused = await respond(400, {
      code: 100,
      message: "Invalid parameter",
      error_data: { details: "bad to" },
    });
    expect(refused.rateLimited).toBe(false);
    expect(refused.serverFault).toBe(false);
    expect(refused.detail).toBe("Invalid parameter - bad to");

    const broken = await respond(500, {
      code: 2,
      message: "Service temporarily unavailable",
    });
    expect(broken.serverFault).toBe(true);
  });

  test("tells an unanswered request from an unreadable answer", async () => {
    const network = await new MetaGraphClient({
      fetch: async () => {
        throw new Error("socket hang up");
      },
    })
      .request({ path: "me", accessToken: TOKEN })
      .then(unexpectedSuccess, graphError);
    expect(network.kind).toBe("network");

    const garbage = await new MetaGraphClient({
      fetch: async () => new Response("<html>", { status: 200 }),
    })
      .request({ path: "me", accessToken: TOKEN })
      .then(unexpectedSuccess, graphError);
    expect(garbage.kind).toBe("invalid_response");

    const gateway = await new MetaGraphClient({
      fetch: async () => new Response("<html>bad gateway", { status: 502 }),
    })
      .request({ path: "me", accessToken: TOKEN })
      .then(unexpectedSuccess, graphError);
    expect(gateway.kind).toBe("http");
    expect(gateway.serverFault).toBe(true);
  });

  test("inspects a token with the app access token", async () => {
    let seen = "";
    const graph = new MetaGraphClient({
      fetch: async (url, init) => {
        seen = `${url} ${(init?.headers as Record<string, string>).authorization}`;
        return json({
          data: {
            app_id: "1234567890",
            is_valid: true,
            scopes: ["a"],
            type: "SYSTEM_USER",
          },
        });
      },
    });
    const info = await inspectMetaAccessToken(
      graph,
      { appId: "1234567890", appSecret: SECRET },
      TOKEN,
    );
    expect(info).toMatchObject({
      appId: "1234567890",
      valid: true,
      type: "SYSTEM_USER",
    });
    expect(seen).toContain(`Bearer 1234567890|${SECRET}`);
    expect(seen).toContain(`input_token=${TOKEN}`);
  });
});

describe("send failure classification", () => {
  const options = { prefix: "whatsapp", sendAttempted: true };

  test("a local failure is permanent unless marked transient", () => {
    expect(
      classifyMetaSendFailure(
        new MetaLocalFailureError("whatsapp_window_closed"),
        options,
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_window_closed",
    });
    expect(
      classifyMetaSendFailure(
        new MetaLocalFailureError("storage_down", true),
        options,
      ),
    ).toEqual({ outcome: "transient_failure", errorCode: "storage_down" });
  });

  test("an answered error is never uncertain, an unanswered send always is", () => {
    expect(
      classifyMetaSendFailure(
        new MetaGraphError("http", { status: 400, code: 131026 }),
        {
          ...options,
          knownCodes: { 131026: "whatsapp_recipient_unreachable" },
        },
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_recipient_unreachable",
    });
    expect(
      classifyMetaSendFailure(
        new MetaGraphError("http", { status: 400, code: 999 }),
        options,
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_error_999",
    });
    expect(
      classifyMetaSendFailure(
        new MetaGraphError("http", { status: 401, code: 190 }),
        options,
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_token_invalid",
    });
    expect(
      classifyMetaSendFailure(
        new MetaGraphError("http", {
          status: 429,
          code: 4,
          retryAfterMs: 5_000,
        }),
        options,
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "whatsapp_rate_limited",
      retryAfterMs: 5_000,
    });
    for (const error of [
      new MetaGraphError("network"),
      new MetaGraphError("invalid_response"),
      new Error("boom"),
    ]) {
      expect(classifyMetaSendFailure(error, options)).toEqual({
        outcome: "uncertain",
        errorCode: "whatsapp_send_outcome_unknown",
      });
    }
  });

  test("a code the channel names is final, even one Meta calls a rate limit", () => {
    // 131048 is a restriction on a flagged number, lifted
    // in days. Retried every minute it never stopped, and an outdated
    // template went out when the restriction lifted.
    const restricted = new MetaGraphError("http", {
      status: 400,
      code: 131048,
    });
    expect(restricted.rateLimited).toBe(false);
    expect(
      classifyMetaSendFailure(restricted, {
        prefix: "whatsapp",
        knownCodes: { 131048: "whatsapp_spam_rate_limited" },
        sendAttempted: true,
      }),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_spam_rate_limited",
    });
    // The table is asked before the generic rules, so a channel can make a
    // generic rate-limit code final as well (Messenger's 613).
    const custom = new MetaGraphError("http", { status: 400, code: 613 });
    expect(custom.rateLimited).toBe(true);
    expect(
      classifyMetaSendFailure(custom, {
        prefix: "messenger",
        knownCodes: { 613: "messenger_rate_restricted" },
        sendAttempted: true,
      }),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_rate_restricted",
    });
    // Unnamed, it is still a throughput limit and still retried.
    expect(
      classifyMetaSendFailure(custom, {
        prefix: "messenger",
        sendAttempted: true,
      }).outcome,
    ).toBe("transient_failure");
    // Meta's own fault is never final, whatever code comes with it.
    expect(
      classifyMetaSendFailure(
        new MetaGraphError("http", { status: 500, code: 131048 }),
        {
          prefix: "whatsapp",
          knownCodes: { 131048: "whatsapp_spam_rate_limited" },
          sendAttempted: true,
        },
      ).outcome,
    ).toBe("uncertain");
    // An HTTP 429 with a code the channel named is final too.
    expect(
      classifyMetaSendFailure(
        new MetaGraphError("http", { status: 429, code: 131048 }),
        {
          prefix: "whatsapp",
          knownCodes: { 131048: "whatsapp_spam_rate_limited" },
          sendAttempted: true,
        },
      ).outcome,
    ).toBe("permanent_failure");
  });

  test("before the send leaves, a lost answer is simply retried", () => {
    expect(
      classifyMetaSendFailure(new MetaGraphError("network"), {
        prefix: "whatsapp",
        sendAttempted: false,
      }),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "whatsapp_unavailable",
    });
    expect(
      classifyMetaSendFailure(new MetaMediaError("too_large"), {
        prefix: "whatsapp",
        sendAttempted: false,
      }),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "whatsapp_media_rejected",
    });
  });
});

describe("media download", () => {
  test("follows only HTTPS URLs on Meta's own hosts", () => {
    expect(
      isMetaMediaUrl(
        "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
      ),
    ).toBe(true);
    expect(isMetaMediaUrl("https://scontent.xx.fbcdn.net/v/t1/x.jpg")).toBe(
      true,
    );
    expect(isMetaMediaUrl("https://scontent.cdninstagram.com/x.jpg")).toBe(
      true,
    );
    for (const url of [
      "http://lookaside.fbsbx.com/x",
      "https://fbsbx.com.evil.test/x",
      "https://evilfbcdn.net/x",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/x",
      "https://user:pass@lookaside.fbsbx.com/x",
      "https://lookaside.fbsbx.com:8443/x",
      "file:///etc/passwd",
      "not a url",
    ]) {
      expect(isMetaMediaUrl(url)).toBe(false);
    }
  });

  test("never sends the token to a host off the allow-list, even by redirect", async () => {
    const seen: string[] = [];
    const fetchStub: MetaFetch = async (url) => {
      seen.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: "https://internal.example/steal" },
      });
    };
    await expect(
      downloadMetaMedia({
        url: "https://lookaside.fbsbx.com/a",
        accessToken: TOKEN,
        maxBytes: 100,
        fetch: fetchStub,
      }),
    ).rejects.toThrow("invalid file reference");
    expect(seen).toEqual(["https://lookaside.fbsbx.com/a"]);
    await expect(
      downloadMetaMedia({
        url: "https://internal.example/x",
        maxBytes: 100,
        fetch: fetchStub,
      }),
    ).rejects.toBeInstanceOf(MetaMediaError);
    expect(seen).toHaveLength(1);
  });

  test("bounds the download and reports expiry as permanent", async () => {
    const big: MetaFetch = async () => new Response(new Uint8Array(200));
    await expect(
      downloadMetaMedia({
        url: "https://x.fbcdn.net/a",
        maxBytes: 100,
        fetch: big,
      }),
    ).rejects.toThrow("exceeds the download limit");
    const gone: MetaFetch = async () => new Response(null, { status: 404 });
    await expect(
      downloadMetaMedia({
        url: "https://x.fbcdn.net/a",
        maxBytes: 100,
        fetch: gone,
      }),
    ).rejects.toThrow("invalid file reference");
    const down: MetaFetch = async () => new Response(null, { status: 503 });
    await expect(
      downloadMetaMedia({
        url: "https://x.fbcdn.net/a",
        maxBytes: 100,
        fetch: down,
      }),
    ).rejects.toThrow("unavailable");
    const ok: MetaFetch = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/jpeg" },
      });
    const result = await downloadMetaMedia({
      url: "https://x.fbcdn.net/a",
      maxBytes: 100,
      fetch: ok,
    });
    expect([...result.data]).toEqual([1, 2, 3]);
    expect(result.contentType).toBe("image/jpeg");
  });
});

describe("messaging window", () => {
  const now = "2026-09-08T12:00:00.000Z";
  test("is open for 24 hours after the last inbound message and closed otherwise", () => {
    expect(metaMessagingWindow("2026-09-07T12:00:01.000Z", now)).toEqual({
      open: true,
      closesAt: "2026-09-08T12:00:01.000Z",
    });
    expect(metaMessagingWindow("2026-09-07T12:00:00.000Z", now).open).toBe(
      false,
    );
    expect(metaMessagingWindow(null, now).open).toBe(false);
    expect(metaMessagingWindow("garbage", now).open).toBe(false);
    expect(
      metaMessagingWindow(new Date("2026-09-08T11:00:00Z"), "garbage").open,
    ).toBe(false);
  });
});
