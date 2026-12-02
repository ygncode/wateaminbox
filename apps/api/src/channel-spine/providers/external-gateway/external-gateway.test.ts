import { describe, expect, test } from "bun:test";
import type {
  OutboundMessageIntent,
  ProviderIngress,
} from "@wateaminbox/shared";
import { channelEventPayloadDigest } from "../../application/event-processor";
import { ChannelIngressPayloadError } from "../../application/ingress-errors";
import {
  ExternalGatewayAdapter,
  type ExternalGatewayPorts,
  GatewayIngressVerificationError,
  GatewayLocalFailureError,
} from "./adapter";
import { ChannelGatewayClient } from "./client";
import { parseChannelGateways } from "./config";
import { gatewayCapabilitiesFixture as capabilities } from "./test-fixtures";
import {
  GATEWAY_SIGNATURE_HEADER,
  GATEWAY_TIMESTAMP_HEADER,
  signGatewayIngress,
  signGatewayRequest,
  verifyGatewayIngress,
} from "./signature";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const INGRESS_SECRET = "an-ingress-secret-that-is-long-enough";
const API_SECRET = "an-api-secret-that-is-long-enough-000";
const NOW = 1_800_000_000_000;
const encoder = new TextEncoder();

interface Recorded {
  method: string;
  path: string;
  body: unknown;
  signed: boolean;
}

/** A gateway that records what it was asked and answers from a script. */
function fakeGateway(
  respond: (request: Recorded) => Response | Promise<Response> = () =>
    Response.json({}),
) {
  const requests: Recorded[] = [];
  const client = new ChannelGatewayClient(
    "http://gateway.test",
    API_SECRET,
    async (input, init) => {
      const url = new URL(input);
      const path = url.pathname + url.search;
      const raw = typeof init.body === "string" ? init.body : "";
      const headers = init.headers as Record<string, string>;
      const timestamp = headers[GATEWAY_TIMESTAMP_HEADER] ?? "";
      const expected = signGatewayRequest(
        API_SECRET,
        init.method ?? "GET",
        path,
        raw,
        Number(timestamp),
      ).signature;
      const recorded: Recorded = {
        method: init.method ?? "GET",
        path,
        body: raw ? JSON.parse(raw) : undefined,
        signed: headers[GATEWAY_SIGNATURE_HEADER] === expected,
      };
      requests.push(recorded);
      return respond(recorded);
    },
  );
  return { client, requests };
}

function ports(
  overrides: Partial<ExternalGatewayPorts> = {},
): ExternalGatewayPorts {
  return {
    resolveIngressSecret: async () => INGRESS_SECRET,
    isCredentialUnavailable: () => false,
    resolveSendTarget: async () => ({
      externalThreadId: "Upeer",
      kind: "direct",
    }),
    resolveAttachment: async () => ({ url: "https://media.test/signed" }),
    ...overrides,
  };
}

function adapter(
  gateway = fakeGateway(),
  overrides: Partial<ExternalGatewayPorts> = {},
) {
  return new ExternalGatewayAdapter(
    "line",
    gateway.client,
    ports(overrides),
    () => NOW,
  );
}

function ingress(
  body: unknown,
  options: { secret?: string; at?: number; receivedAt?: string } = {},
): ProviderIngress {
  const rawBody = encoder.encode(JSON.stringify(body));
  const { timestamp, signature } = signGatewayIngress(
    options.secret ?? INGRESS_SECRET,
    rawBody,
    options.at ?? NOW,
  );
  return {
    rawBody,
    headers: {
      [GATEWAY_TIMESTAMP_HEADER]: timestamp,
      [GATEWAY_SIGNATURE_HEADER]: signature,
    },
    receivedAt: options.receivedAt ?? "2027-01-15T08:00:00.000Z",
    trustedContext: { companyId: COMPANY, channelAccountId: ACCOUNT },
  };
}

const conversation = {
  externalThreadId: "Upeer",
  clientThreadKey: "line:Upeer",
  kind: "direct",
};
const sender = {
  externalId: "Upeer",
  identityScope: "line-user",
  endpointKind: "person",
  displayName: "Aung",
};
const message = {
  eventId: "line:message:100:message.upsert:abc",
  kind: "message.upsert",
  providerOccurredAt: "2027-01-15T07:59:58.000Z",
  payload: {
    conversation,
    externalMessageId: "100",
    externalIdentityScope: "line",
    direction: "inbound",
    sender,
    normalizedType: "text",
    textContent: "hello",
  },
};

function sendIntent(
  normalizedPayload: Record<string, unknown> = {
    messageType: "text",
    textContent: "hi",
  },
): OutboundMessageIntent {
  return {
    id: "intent-1",
    companyId: COMPANY,
    channelAccountId: ACCOUNT,
    conversationId: "33333333-3333-4333-8333-333333333333",
    operation: "send",
    idempotencyKey: "key",
    requestFingerprint: "a".repeat(64),
    normalizedPayload,
    attemptKey: "intent-1:1",
  };
}

describe("gateway signatures", () => {
  // The gateway asserts these same values in its own suite. A change to the
  // scheme on either side fails that side's vector test first.
  test("match the vectors the gateway implements", () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const at = 1_700_000_000_000;
    expect(signGatewayIngress(secret, '{"events":[]}', at).signature).toBe(
      "v1=f8e01603c3fe627ff7287ae691de97c80d0494bfc69d0a847b0cdae44b540fe5",
    );
    expect(
      signGatewayRequest(
        secret,
        "post",
        "/v1/accounts/abc/send?x=1",
        '{"a":1}',
        at,
      ).signature,
    ).toBe(
      "v1=4a3526bf987a0b7c3c1e75e45f18b4b5b563d7522e2f13705a5da9f9837943c5",
    );
    expect(
      signGatewayRequest(secret, "GET", "/v1/capabilities", "", at).signature,
    ).toBe(
      "v1=d7f7277cd2442783d7737dd2d43daa9b4bac5cb82a50f9612a12baf48adf8be9",
    );
  });

  test("ingress verification fails closed", () => {
    const body = encoder.encode('{"events":[]}');
    const signed = signGatewayIngress(INGRESS_SECRET, body, NOW);
    const headers = {
      [GATEWAY_TIMESTAMP_HEADER]: signed.timestamp,
      [GATEWAY_SIGNATURE_HEADER]: signed.signature,
    };
    expect(verifyGatewayIngress(INGRESS_SECRET, headers, body, NOW)).toBe(true);
    // Another account's secret.
    expect(verifyGatewayIngress("x".repeat(40), headers, body, NOW)).toBe(
      false,
    );
    // A body changed after signing.
    expect(
      verifyGatewayIngress(
        INGRESS_SECRET,
        headers,
        encoder.encode('{"events":[1]}'),
        NOW,
      ),
    ).toBe(false);
    // A capture replayed ten minutes later.
    expect(
      verifyGatewayIngress(INGRESS_SECRET, headers, body, NOW + 10 * 60_000),
    ).toBe(false);
    expect(verifyGatewayIngress(INGRESS_SECRET, {}, body, NOW)).toBe(false);
    expect(
      verifyGatewayIngress(
        INGRESS_SECRET,
        { ...headers, [GATEWAY_TIMESTAMP_HEADER]: "soon" },
        body,
        NOW,
      ),
    ).toBe(false);
    // A header an intermediary repeated is ambiguous, so it is refused.
    expect(
      verifyGatewayIngress(
        INGRESS_SECRET,
        { ...headers, "X-Gateway-Signature": signed.signature },
        body,
        NOW,
      ),
    ).toBe(false);
  });
});

describe("gateway ingress", () => {
  test("a signed delivery becomes events for the route's own tenant", async () => {
    const events = await adapter().verifyAndNormalizeIngress(
      ingress({ events: [message] }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      contractVersion: 1,
      eventId: message.eventId,
      companyId: COMPANY,
      channelAccountId: ACCOUNT,
      channel: "line",
      provider: "external_gateway",
      kind: "message.upsert",
      providerOccurredAt: message.providerOccurredAt,
    });
  });

  test("the body cannot choose the tenant, account, channel or provider", async () => {
    const forged = {
      ...message,
      companyId: "99999999-9999-4999-8999-999999999999",
      channelAccountId: "88888888-8888-4888-8888-888888888888",
      channel: "whatsapp",
      provider: "whatsapp_linked_device",
    };
    const [event] = await adapter().verifyAndNormalizeIngress(
      ingress({ events: [forged] }),
    );
    expect(event?.companyId).toBe(COMPANY);
    expect(event?.channelAccountId).toBe(ACCOUNT);
    expect(event?.channel).toBe("line");
    expect(event?.provider).toBe("external_gateway");
  });

  test("an unsigned or wrongly signed delivery is refused before parsing", async () => {
    await expect(
      adapter().verifyAndNormalizeIngress(
        ingress({ events: [message] }, { secret: "y".repeat(40) }),
      ),
    ).rejects.toBeInstanceOf(GatewayIngressVerificationError);
    await expect(
      adapter(fakeGateway(), {
        resolveIngressSecret: async () => null,
      }).verifyAndNormalizeIngress(ingress({ events: [message] })),
    ).rejects.toBeInstanceOf(GatewayIngressVerificationError);
    // Not JSON at all, and still reported as a signature failure: nothing
    // about the body is examined until the sender is known.
    const garbage = ingress({ events: [message] }, { secret: "z".repeat(40) });
    garbage.rawBody = encoder.encode("not json");
    await expect(
      adapter().verifyAndNormalizeIngress(garbage),
    ).rejects.toBeInstanceOf(GatewayIngressVerificationError);
  });

  test("a missing keyring is reported as such, not as a bad signature", async () => {
    class KeyringMissing extends Error {}
    await expect(
      adapter(fakeGateway(), {
        resolveIngressSecret: async () => {
          throw new KeyringMissing();
        },
        isCredentialUnavailable: (error) => error instanceof KeyringMissing,
      }).verifyAndNormalizeIngress(ingress({ events: [message] })),
    ).rejects.toBeInstanceOf(KeyringMissing);
  });

  test("a gateway cannot attach stored media or speak for a workspace user", async () => {
    const [event] = await adapter().verifyAndNormalizeIngress(
      ingress({
        events: [
          {
            ...message,
            payload: {
              ...message.payload,
              normalizedType: "image",
              sentByUserId: "44444444-4444-4444-8444-444444444444",
              attachments: [
                {
                  ordinal: 0,
                  kind: "image",
                  status: "pending",
                  providerAttachmentId: "opaque-reference",
                  // Would name an object in this deployment's media store.
                  storageUri: "s3://whatsapp-media/another-company/secret.png",
                },
              ],
            },
          },
        ],
      }),
    );
    const payload = event?.payload as unknown as {
      sentByUserId?: string;
      attachments: Record<string, unknown>[];
    };
    expect(payload.sentByUserId).toBeUndefined();
    expect(payload.attachments[0]).toEqual({
      ordinal: 0,
      kind: "image",
      status: "pending",
      providerAttachmentId: "opaque-reference",
    });
  });

  test("a gateway cannot mark its own attachment as already stored", async () => {
    await expect(
      adapter().verifyAndNormalizeIngress(
        ingress({
          events: [
            {
              ...message,
              payload: {
                ...message.payload,
                attachments: [
                  { ordinal: 0, kind: "image", status: "available" },
                ],
              },
            },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(ChannelIngressPayloadError);
  });

  test("a gateway may report a lost session but not take an account away", async () => {
    const status = (value: string) => ({
      eventId: `account:${value}`,
      kind: "account.status",
      payload: { status: value, providerStatus: "session_ended:logged_out" },
    });
    const [event] = await adapter().verifyAndNormalizeIngress(
      ingress({ events: [status("error")] }),
    );
    expect(event?.kind).toBe("account.status");
    for (const forbidden of ["archived", "disabled", "connecting"]) {
      await expect(
        adapter().verifyAndNormalizeIngress(
          ingress({ events: [status(forbidden)] }),
        ),
      ).rejects.toBeInstanceOf(ChannelIngressPayloadError);
    }
  });

  test("kinds a gateway has no business sending are rejected", async () => {
    for (const kind of [
      "attachment.available",
      "sync.checkpoint",
      "presence.update",
      "made.up",
      "constructor",
    ]) {
      await expect(
        adapter().verifyAndNormalizeIngress(
          ingress({ events: [{ eventId: "e", kind, payload: {} }] }),
        ),
      ).rejects.toBeInstanceOf(ChannelIngressPayloadError);
    }
  });

  test("one malformed event rejects the whole delivery", async () => {
    await expect(
      adapter().verifyAndNormalizeIngress(
        ingress({
          events: [message, { ...message, eventId: "", payload: {} }],
        }),
      ),
    ).rejects.toBeInstanceOf(ChannelIngressPayloadError);
    await expect(
      adapter().verifyAndNormalizeIngress(ingress({ events: [] })),
    ).rejects.toBeInstanceOf(ChannelIngressPayloadError);
  });

  // The processor deduplicates on the event ID plus a digest of the event
  // with its arrival time removed. A replay must match on both.
  test("a replayed delivery keeps its identity and digest", async () => {
    const [first] = await adapter().verifyAndNormalizeIngress(
      ingress({ events: [message] }),
    );
    const [replay] = await adapter().verifyAndNormalizeIngress(
      ingress(
        { events: [message] },
        { receivedAt: "2027-01-15T09:30:00.000Z" },
      ),
    );
    expect(replay?.eventId).toBe(first!.eventId);
    expect(channelEventPayloadDigest(replay!)).toBe(
      channelEventPayloadDigest(first!),
    );
  });
});

describe("gateway capabilities", () => {
  test("are taken from the gateway, minus any claim to block customers", async () => {
    const gateway = fakeGateway(() => Response.json(capabilities));
    const resolved = await adapter(gateway).resolveCapabilities({
      companyId: COMPANY,
      channelAccountId: ACCOUNT,
      now: "2027-01-15T08:00:00.000Z",
    });
    expect(resolved.version).toBe("test-gateway:v1");
    expect(resolved.groups).toBe(true);
    expect(resolved.blocking).toEqual({
      provider: false,
      providerStopsInbound: false,
      reportsRemoteBlock: false,
    });
    expect(gateway.requests[0]?.signed).toBe(true);
  });

  test("are cached briefly instead of fetched on every conversation open", async () => {
    const gateway = fakeGateway(() => Response.json(capabilities));
    const subject = adapter(gateway);
    const context = { companyId: COMPANY, channelAccountId: ACCOUNT, now: "" };
    await subject.resolveCapabilities(context);
    await subject.resolveCapabilities(context);
    expect(gateway.requests).toHaveLength(1);
  });

  test("an unreachable or nonsensical gateway throws, so the composer fails closed", async () => {
    const context = { companyId: COMPANY, channelAccountId: ACCOUNT, now: "" };
    await expect(
      adapter(
        fakeGateway(() => Response.json({ hello: "world" })),
      ).resolveCapabilities(context),
    ).rejects.toThrow();
    await expect(
      adapter(
        fakeGateway(() => new Response("down", { status: 502 })),
      ).resolveCapabilities(context),
    ).rejects.toThrow();
  });
});

describe("gateway send", () => {
  test("a confirmed send carries the remote message identity back", async () => {
    const gateway = fakeGateway(() =>
      Response.json({
        outcome: "confirmed",
        externalMessageId: "9001",
        externalIdentityScope: "line",
        somethingElse: "ignored",
      }),
    );
    const result = await adapter(gateway).send(sendIntent());
    expect(result).toEqual({
      outcome: "confirmed",
      externalMessageId: "9001",
      externalIdentityScope: "line",
    });
    const request = gateway.requests[0]!;
    expect(request.signed).toBe(true);
    expect(request.method).toBe("POST");
    expect(request.path).toBe(`/v1/accounts/${ACCOUNT}/send`);
    expect(request.body).toEqual({
      companyId: COMPANY,
      intentId: "intent-1",
      attemptKey: "intent-1:1",
      conversation: { externalThreadId: "Upeer", kind: "direct" },
      messageType: "text",
      textContent: "hi",
    });
  });

  test("an attachment travels as a short-lived URL, never as a storage reference", async () => {
    const gateway = fakeGateway(() => Response.json({ outcome: "confirmed" }));
    await adapter(gateway).send(
      sendIntent({
        messageType: "image",
        textContent: "",
        attachments: [
          { ordinal: 0, storageUri: "s3://whatsapp-media/company/file.png" },
        ],
      }),
    );
    const sent = JSON.stringify(gateway.requests[0]?.body);
    expect(sent).toContain("https://media.test/signed");
    expect(sent).not.toContain("s3://");
  });

  test("nothing is sent when the conversation cannot be resolved", async () => {
    const gateway = fakeGateway();
    const result = await adapter(gateway, {
      resolveSendTarget: async () => null,
    }).send(sendIntent());
    expect(result).toEqual({
      outcome: "permanent_failure",
      errorCode: "gateway_conversation_unavailable",
    });
    expect(gateway.requests).toHaveLength(0);
  });

  test("a local failure before the request is final; a lookup error is retried", async () => {
    const gateway = fakeGateway();
    expect(
      await adapter(gateway, {
        resolveAttachment: async () => {
          throw new GatewayLocalFailureError("gateway_attachment_missing");
        },
      }).send(
        sendIntent({
          messageType: "image",
          attachments: [{ storageUri: "x" }],
        }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "gateway_attachment_missing",
    });
    expect(
      await adapter(gateway, {
        resolveSendTarget: async () => {
          throw new Error("database is restarting");
        },
      }).send(sendIntent()),
    ).toMatchObject({ outcome: "transient_failure" });
    expect(gateway.requests).toHaveLength(0);
  });

  // The dispatcher never retries "uncertain", and retries "transient_failure"
  // automatically. Getting this wrong means a duplicate message to a customer.
  test("only a request that provably never arrived is retried", async () => {
    const refused = Object.assign(new Error("refused"), {
      code: "ConnectionRefused",
    });
    const unreachable = new ChannelGatewayClient(
      "http://gateway.test",
      API_SECRET,
      async () => {
        throw refused;
      },
    );
    expect(
      await new ExternalGatewayAdapter("line", unreachable, ports()).send(
        sendIntent(),
      ),
    ).toMatchObject({
      outcome: "transient_failure",
      errorCode: "gateway_unreachable",
    });

    const timedOut = new ChannelGatewayClient(
      "http://gateway.test",
      API_SECRET,
      async () => {
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      },
    );
    expect(
      await new ExternalGatewayAdapter("line", timedOut, ports()).send(
        sendIntent(),
      ),
    ).toEqual({
      outcome: "uncertain",
      errorCode: "gateway_send_outcome_unknown",
    });

    const dropped = new ChannelGatewayClient(
      "http://gateway.test",
      API_SECRET,
      async () => {
        throw new Error("socket hang up");
      },
    );
    expect(
      (
        await new ExternalGatewayAdapter("line", dropped, ports()).send(
          sendIntent(),
        )
      ).outcome,
    ).toBe("uncertain");
  });

  test("an answer the adapter cannot read is never taken for a failure", async () => {
    for (const body of [{}, { outcome: "sent!" }, null, "ok"]) {
      const result = await adapter(fakeGateway(() => Response.json(body))).send(
        sendIntent(),
      );
      expect(result.outcome).toBe("uncertain");
    }
    const crashed = await adapter(
      fakeGateway(() => new Response("oops", { status: 500 })),
    ).send(sendIntent());
    expect(crashed.outcome).toBe("uncertain");
  });

  test("a gateway's own verdicts pass through with their retry hint", async () => {
    expect(
      await adapter(
        fakeGateway(() =>
          Response.json({
            outcome: "transient_failure",
            errorCode: "line_rate_limited",
            retryAfterMs: 60_000,
          }),
        ),
      ).send(sendIntent()),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "line_rate_limited",
      retryAfterMs: 60_000,
    });
    expect(
      await adapter(
        fakeGateway(() => Response.json({ outcome: "permanent_failure" })),
      ).send(sendIntent()),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "gateway_send_failed",
    });
  });
});

describe("gateway actions", () => {
  test("blocking a customer is never delegated to a gateway", async () => {
    const gateway = fakeGateway();
    for (const operation of ["endpoint.block", "endpoint.unblock"]) {
      expect(
        await adapter(gateway).perform({
          companyId: COMPANY,
          channelAccountId: ACCOUNT,
          conversationId: "33333333-3333-4333-8333-333333333333",
          operation,
          idempotencyKey: "k",
          payload: {},
        }),
      ).toEqual({
        outcome: "unsupported",
        errorCode: "gateway_action_unsupported",
      });
    }
    expect(gateway.requests).toHaveLength(0);
  });

  test("an unknown action gets an answer, not an exception", async () => {
    const result = await adapter(
      fakeGateway(() =>
        Response.json({ outcome: "unsupported", errorCode: "nope" }),
      ),
    ).perform({
      companyId: COMPANY,
      channelAccountId: ACCOUNT,
      conversationId: "33333333-3333-4333-8333-333333333333",
      operation: "mark_read",
      idempotencyKey: "k",
      payload: {},
    });
    expect(result).toEqual({ outcome: "unsupported", errorCode: "nope" });
  });
});

describe("gateway configuration", () => {
  test("parses channel=url pairs", () => {
    const gateways = parseChannelGateways(
      " line=http://line-gateway:8790/ , viber=https://viber.internal ",
    );
    expect([...gateways.keys()]).toEqual(["line", "viber"]);
    expect(gateways.get("line")?.baseUrl).toBe("http://line-gateway:8790");
    expect(parseChannelGateways("").size).toBe(0);
  });

  test("refuses to start on a configuration it cannot honour", () => {
    expect(() => parseChannelGateways("fax=http://x")).toThrow(/unknown/);
    expect(() => parseChannelGateways("line=not a url")).toThrow(/invalid/);
    expect(() => parseChannelGateways("line=ftp://x")).toThrow(/http/);
    expect(() => parseChannelGateways("line=http://a,line=http://b")).toThrow(
      /twice/,
    );
    expect(() => parseChannelGateways("line")).toThrow();
  });
});
