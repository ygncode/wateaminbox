import { describe, expect, test } from "bun:test";
import {
  InstagramAdapter,
  MessengerAdapter,
  type MetaChannelAdapter,
  signMetaPayload,
  WhatsAppCloudAdapter,
} from "@wateaminbox/adapter-meta";
import {
  classifyTelegramSendFailure,
  TelegramBotAdapter,
} from "@wateaminbox/adapter-telegram";
import {
  assertNormalizedChannelEvent,
  type ChannelAdapter,
  type ChannelCapabilities,
  type OutboundMessageIntent,
  type ProviderIngress,
  type ProviderSendResult,
  type ResolvedCapabilities,
} from "@wateaminbox/shared";
import { storedContentType } from "../../services/channel-attachment-fetch.service";
import { unwiredGatewayAdapter } from "../providers/external-gateway/test-fixtures";
import { WhatsAppLinkedDeviceAdapter } from "../providers/whatsapp-linked-device/adapter";
import {
  ChannelAdapterRegistry,
  resolveAdapterCapabilities,
} from "./adapter-registry";
import { channelEventPayloadDigest } from "./event-processor";

const context = {
  companyId: "11111111-1111-4111-8111-111111111111",
  channelAccountId: "22222222-2222-4222-8222-222222222222",
  now: "2026-09-08T12:00:00.000Z",
};

const encoder = new TextEncoder();
const CAPABILITY_FLAGS: Array<keyof ChannelCapabilities> = [
  "typing",
  "readReceipts",
  "reactions",
  "messageEditing",
  "messageDeletion",
  "templates",
  "groups",
  "multipleRecipients",
  "outboundInitiation",
  "scheduledMessages",
];

function sendIntent(
  extras: Partial<OutboundMessageIntent> = {},
): OutboundMessageIntent {
  return {
    id: "intent-1",
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    conversationId: "33333333-3333-4333-8333-333333333333",
    operation: "send",
    idempotencyKey: "key",
    requestFingerprint: "a".repeat(64),
    normalizedPayload: { messageType: "text", textContent: "hi" },
    attemptKey: "intent-1:1",
    ...extras,
  };
}

function telegramIngress(
  body: unknown,
  secret = "correct-secret",
  receivedAt = "2026-09-08T12:00:01.000Z",
): ProviderIngress {
  return {
    rawBody: encoder.encode(JSON.stringify(body)),
    headers: { "x-telegram-bot-api-secret-token": secret },
    receivedAt,
    trustedContext: {
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
    },
  };
}

const privateMessage = {
  update_id: 100,
  message: {
    message_id: 50,
    date: 1_788_868_800,
    chat: { id: 42, type: "private", first_name: "Ada" },
    from: { id: 42, is_bot: false, first_name: "Ada", username: "ada" },
    text: "hello",
  },
};

function expectCapabilityContract(capabilities: ResolvedCapabilities) {
  expect(capabilities.version.trim().length).toBeGreaterThan(0);
  expect(Array.isArray(capabilities.messageTypes)).toBe(true);
  expect(typeof capabilities.attachment.enabled).toBe("boolean");
  for (const flag of CAPABILITY_FLAGS) {
    expect(typeof capabilities[flag]).toBe("boolean");
    if (!capabilities[flag]) {
      expect(capabilities.unavailableReasons[flag]?.code).toBeTruthy();
    }
  }
  // Every provider takes an explicit position on blocking, so a new adapter
  // cannot ship without saying whether the workspace is the only defense.
  expect(typeof capabilities.blocking.provider).toBe("boolean");
  expect(typeof capabilities.blocking.providerStopsInbound).toBe("boolean");
  expect(typeof capabilities.blocking.reportsRemoteBlock).toBe("boolean");
  if (capabilities.blocking.providerStopsInbound) {
    expect(capabilities.blocking.provider).toBe(true);
  }
  expect(["chat", "email"]).toContain(capabilities.inboundVolumeClass);
}

describe("channel adapter conformance", () => {
  const telegram = new TelegramBotAdapter({
    resolveWebhookSecret: async () => "correct-secret",
  });
  const linkedDevice = new WhatsAppLinkedDeviceAdapter();
  const META_APP_SECRET = "0123456789abcdef0123456789abcdef";
  const MESSENGER_PAGE_ID = "104567890123456";
  const whatsAppCloud = new WhatsAppCloudAdapter({
    resolveAppSecret: () => META_APP_SECRET,
    resolveExternalAccountId: async () => "106540352242922",
  });
  // EXTENSION POINT: every Meta channel adapter is listed here, unwired, so
  // the shared contract below runs against it. A channel replaces only its
  // own slot line.
  const metaAdapters: MetaChannelAdapter[] = [
    // instagram:
    new InstagramAdapter({
      resolveAppSecret: () => META_APP_SECRET,
      resolveExternalAccountId: async () => "17841405822304914",
    }),
    // messenger:
    new MessengerAdapter({
      resolveAppSecret: () => META_APP_SECRET,
      resolveExternalAccountId: async () => MESSENGER_PAGE_ID,
    }),
    // whatsapp:
    whatsAppCloud,
  ];
  const adapters: ChannelAdapter[] = [
    telegram,
    linkedDevice,
    unwiredGatewayAdapter(),
    ...metaAdapters,
  ];

  test("every adapter publishes identity and fail-closed capabilities", async () => {
    const registry = new ChannelAdapterRegistry();
    for (const adapter of adapters) {
      expect(adapter.channel.length).toBeGreaterThan(0);
      expect(adapter.provider.length).toBeGreaterThan(0);
      registry.register(adapter);
      expectCapabilityContract(await adapter.resolveCapabilities(context));
    }

    const unavailable = await resolveAdapterCapabilities(
      registry,
      "telegram",
      "meta_cloud",
      context,
    );
    expect(unavailable.outboundInitiation).toBe(false);
    expect(unavailable.version).toContain("unavailable:");
  });

  test("unwired outbound send and actions never throw unimplemented", async () => {
    for (const adapter of adapters) {
      const send = await adapter.send(sendIntent());
      expect(["unsupported", "permanent_failure", "uncertain"]).toContain(
        send.outcome,
      );
      if ("errorCode" in send) {
        expect(send.errorCode.length).toBeGreaterThan(0);
      }
      const action = await adapter.perform({
        companyId: context.companyId,
        channelAccountId: context.channelAccountId,
        conversationId: sendIntent().conversationId,
        operation: "mark_read",
        idempotencyKey: "action-1",
        payload: {},
      });
      expect([
        "unsupported",
        "permanent_failure",
        "uncertain",
        "confirmed",
        "accepted",
      ]).toContain(action.outcome);
    }
  });

  test("endpoint block actions resolve to a result, never a throw", async () => {
    for (const adapter of adapters) {
      const capabilities = await adapter.resolveCapabilities(context);
      for (const operation of ["endpoint.block", "endpoint.unblock"]) {
        const action = await adapter.perform({
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
          conversationId: sendIntent().conversationId,
          operation,
          idempotencyKey: `${operation}-1`,
          payload: {
            endpoint: {
              externalId: "42",
              identityScope: "user",
              endpointKind: "person",
            },
          },
        });
        if (!capabilities.blocking.provider) {
          expect(action.outcome).not.toBe("confirmed");
          expect(action.outcome).not.toBe("accepted");
        }
        if ("errorCode" in action) {
          expect(action.errorCode.length).toBeGreaterThan(0);
        }
      }
    }
  });

  test("Telegram HTTP ingress authenticates before normalization", async () => {
    await expect(
      telegram.verifyAndNormalizeIngress(
        telegramIngress(privateMessage, "wrong"),
      ),
    ).rejects.toThrow("Telegram webhook verification failed");

    const events = await telegram.verifyAndNormalizeIngress(
      telegramIngress(privateMessage),
    );
    expect(events.map(({ kind }) => kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      assertNormalizedChannelEvent(event);
      expect(event.companyId).toBe(context.companyId);
      expect(event.channelAccountId).toBe(context.channelAccountId);
      expect(event.channel).toBe("telegram");
      expect(event.provider).toBe("telegram_bot");
    }
    expect(JSON.stringify(events)).not.toContain("correct-secret");
    expect(JSON.stringify(events)).not.toContain("bot_token");
  });

  test("Telegram replay keeps event identity and ignores receive time", async () => {
    const first = await telegram.verifyAndNormalizeIngress(
      telegramIngress(
        privateMessage,
        "correct-secret",
        "2026-09-08T12:00:01.000Z",
      ),
    );
    const replay = await telegram.verifyAndNormalizeIngress(
      telegramIngress(
        privateMessage,
        "correct-secret",
        "2026-09-08T12:05:00.000Z",
      ),
    );
    expect(first.map(({ eventId }) => eventId)).toEqual(
      replay.map(({ eventId }) => eventId),
    );
    const message = first.find((event) => event.kind === "message.upsert");
    const replayed = replay.find((event) => event.kind === "message.upsert");
    expect(message).toBeDefined();
    expect(replayed).toBeDefined();
    expect(channelEventPayloadDigest(message!)).toBe(
      channelEventPayloadDigest(replayed!),
    );
  });

  test("Telegram endpoint and conversation kinds stay scoped", async () => {
    const direct = await telegram.verifyAndNormalizeIngress(
      telegramIngress(privateMessage),
    );
    const conversation = direct.find(
      (event) => event.kind === "conversation.upsert",
    );
    expect(conversation?.payload).toMatchObject({
      conversation: {
        kind: "direct",
        clientThreadKey: "telegram:42",
        externalThreadId: "42",
      },
    });

    const group = await telegram.verifyAndNormalizeIngress(
      telegramIngress({
        update_id: 101,
        message: {
          message_id: 7,
          date: 1_788_868_800,
          chat: { id: -100, type: "supergroup", title: "Ops" },
          from: { id: 9, is_bot: false, first_name: "Ada" },
          text: "in group",
        },
      }),
    );
    expect(
      group.find((event) => event.kind === "conversation.upsert")?.payload,
    ).toMatchObject({
      conversation: { kind: "group", subject: "Ops" },
    });

    const thread = await telegram.verifyAndNormalizeIngress(
      telegramIngress({
        update_id: 102,
        message: {
          message_id: 8,
          message_thread_id: 55,
          date: 1_788_868_800,
          chat: { id: -100, type: "supergroup", title: "Ops" },
          from: { id: 9, is_bot: false, first_name: "Ada" },
          text: "in topic",
        },
      }),
    );
    expect(
      thread.find((event) => event.kind === "conversation.upsert")?.payload,
    ).toMatchObject({
      conversation: {
        kind: "thread",
        externalThreadId: "-100:thread:55",
      },
    });
  });

  test("Telegram edits, reactions, and deferred media are explicit events", async () => {
    const edited = await telegram.verifyAndNormalizeIngress(
      telegramIngress({
        update_id: 200,
        edited_message: {
          ...privateMessage.message,
          edit_date: 1_788_868_860,
          text: "hello edited",
        },
      }),
    );
    expect(edited.some((event) => event.kind === "message.edit")).toBe(true);

    const reacted = await telegram.verifyAndNormalizeIngress(
      telegramIngress({
        update_id: 201,
        message_reaction: {
          chat: { id: 42, type: "private" },
          message_id: 50,
          date: 1_788_868_870,
          user: { id: 42, is_bot: false, first_name: "Ada" },
          old_reaction: [],
          new_reaction: [{ type: "emoji", emoji: "👍" }],
        },
      }),
    );
    expect(reacted.some((event) => event.kind === "reaction.upsert")).toBe(
      true,
    );

    const photo = await telegram.verifyAndNormalizeIngress(
      telegramIngress({
        update_id: 202,
        message: {
          ...privateMessage.message,
          text: undefined,
          photo: [
            {
              file_id: "file-small",
              file_unique_id: "u1",
              width: 10,
              height: 10,
            },
            {
              file_id: "file-large",
              file_unique_id: "u2",
              mime_type: "image/jpeg",
              file_size: 2048,
              width: 800,
              height: 600,
            },
          ],
        },
      }),
    );
    const upsert = photo.find((event) => event.kind === "message.upsert");
    expect(upsert?.payload).toMatchObject({
      normalizedType: "image",
      attachments: [
        {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: "file-large",
          status: "pending",
        },
      ],
    });
  });

  test("Telegram send outcomes cover success, failure, rate limit, and uncertain", async () => {
    const outcomes: ProviderSendResult[] = [
      { outcome: "confirmed", externalMessageId: "9" },
      { outcome: "permanent_failure", errorCode: "telegram_request_rejected" },
      {
        outcome: "transient_failure",
        errorCode: "telegram_rate_limited",
        retryAfterMs: 1000,
      },
      { outcome: "uncertain", errorCode: "telegram_send_outcome_unknown" },
    ];
    for (const result of outcomes) {
      const adapter = new TelegramBotAdapter({
        resolveWebhookSecret: async () => "correct-secret",
        outboundTransport: {
          send: async () => result,
          perform: async () => ({
            outcome: "unsupported",
            errorCode: "telegram_action_unsupported",
          }),
        },
      });
      expect(await adapter.send(sendIntent())).toEqual(result);
      expect(
        await adapter.perform({
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
          conversationId: sendIntent().conversationId,
          operation: "mark_read",
          idempotencyKey: "read",
          payload: {},
        }),
      ).toEqual({
        outcome: "unsupported",
        errorCode: "telegram_action_unsupported",
      });
    }

    expect(
      classifyTelegramSendFailure(new Error("Telegram Bot API is unavailable")),
    ).toEqual({
      outcome: "uncertain",
      errorCode: "telegram_send_outcome_unknown",
    });
    expect(
      classifyTelegramSendFailure(
        new Error("Telegram Bot API rejected the request"),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "telegram_request_rejected",
    });
  });

  test("Meta adapters share one provider and never read an unsigned delivery", async () => {
    const objects = new Set<string>();
    for (const adapter of metaAdapters) {
      expect(adapter.provider).toBe("meta_cloud");
      // One webhook object per adapter: the app-level endpoint dispatches on
      // it, so two adapters claiming the same one would shadow each other.
      expect(objects.has(adapter.webhookObject)).toBe(false);
      objects.add(adapter.webhookObject);
      const body = encoder.encode(
        JSON.stringify({ object: adapter.webhookObject, entry: [] }),
      );
      const ingress = (signature: string): ProviderIngress => ({
        rawBody: body,
        headers: { "x-hub-signature-256": signature },
        receivedAt: "2026-09-08T12:00:01.000Z",
        trustedContext: {
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
        },
      });
      await expect(
        adapter.verifyAndNormalizeIngress(ingress(`sha256=${"0".repeat(64)}`)),
      ).rejects.toThrow("Meta webhook verification failed");
      expect(
        await adapter.verifyAndNormalizeIngress(
          ingress(signMetaPayload(body, META_APP_SECRET)),
        ),
      ).toEqual([]);
      // A delivery for another Meta product is not this adapter's to read.
      const foreign = encoder.encode('{"object":"something_else","entry":[]}');
      await expect(
        adapter.verifyAndNormalizeIngress({
          ...ingress(signMetaPayload(foreign, META_APP_SECRET)),
          rawBody: foreign,
        }),
      ).rejects.toThrow("another product");
      // Never throws on junk, whatever the entry holds.
      expect(
        adapter.splitEntry({ id: "1", raw: { changes: "x", messaging: 1 } }),
      ).toEqual([]);
    }
  });

  test("WhatsApp Cloud ingress is scoped to the trusted account's number", async () => {
    const delivery = (phoneNumberId: string, id: string, text: string) => ({
      field: "messages",
      value: {
        messaging_product: "whatsapp",
        metadata: { phone_number_id: phoneNumberId },
        contacts: [{ profile: { name: "Ada" }, wa_id: "16505551234" }],
        messages: [
          {
            from: "16505551234",
            id,
            timestamp: "1788868800",
            type: "text",
            text: { body: text },
          },
        ],
      },
    });
    const body = encoder.encode(
      JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "WABA",
            changes: [
              delivery("106540352242922", "wamid.1", "mine"),
              delivery("999999999999999", "wamid.2", "another tenant's"),
            ],
          },
        ],
      }),
    );
    const read = (receivedAt: string) =>
      whatsAppCloud.verifyAndNormalizeIngress({
        rawBody: body,
        headers: {
          "X-Hub-Signature-256": signMetaPayload(body, META_APP_SECRET),
        },
        receivedAt,
        trustedContext: {
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
        },
      });
    const events = await read("2026-09-08T12:00:01.000Z");
    expect(events.map(({ kind }) => kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      assertNormalizedChannelEvent(event);
      expect(event.companyId).toBe(context.companyId);
      expect(event.channelAccountId).toBe(context.channelAccountId);
      expect(event.channel).toBe("whatsapp");
      expect(event.provider).toBe("meta_cloud");
    }
    expect(JSON.stringify(events)).not.toContain("another tenant's");
    expect(JSON.stringify(events)).not.toContain(META_APP_SECRET);
    // Meta redelivers: identity and digest must not depend on receive time.
    const replay = await read("2026-09-08T12:05:00.000Z");
    expect(replay.map(({ eventId }) => eventId)).toEqual(
      events.map(({ eventId }) => eventId),
    );
    expect(replay.map(channelEventPayloadDigest)).toEqual(
      events.map(channelEventPayloadDigest),
    );
  });

  test("Messenger ingress is scoped to the trusted account's Page", async () => {
    const messenger = metaAdapters.find(
      (adapter) => adapter.channel === "messenger",
    );
    if (!messenger) throw new Error("Messenger adapter is not registered");
    const item = (pageId: string, mid: string, text: string) => ({
      sender: { id: "6543210987654321" },
      recipient: { id: pageId },
      timestamp: 1_788_868_800_000,
      message: { mid, text },
    });
    const body = encoder.encode(
      JSON.stringify({
        object: "page",
        entry: [
          {
            id: MESSENGER_PAGE_ID,
            time: 1_788_868_800_000,
            messaging: [
              item(MESSENGER_PAGE_ID, "m_1", "mine"),
              // Our own send coming back must not become a second message.
              {
                sender: { id: MESSENGER_PAGE_ID },
                recipient: { id: "6543210987654321" },
                timestamp: 1_788_868_801_000,
                message: {
                  mid: "m_2",
                  is_echo: true,
                  text: "our reply",
                  metadata: "wateaminbox:intent-1",
                },
              },
            ],
          },
          {
            id: "999999999999999",
            time: 1_788_868_800_000,
            messaging: [item("999999999999999", "m_3", "another tenant's")],
          },
        ],
      }),
    );
    const read = (receivedAt: string) =>
      messenger.verifyAndNormalizeIngress({
        rawBody: body,
        headers: {
          "X-Hub-Signature-256": signMetaPayload(body, META_APP_SECRET),
        },
        receivedAt,
        trustedContext: {
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
        },
      });
    const events = await read("2026-09-08T12:00:01.000Z");
    expect(events.map(({ kind }) => kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      assertNormalizedChannelEvent(event);
      expect(event.companyId).toBe(context.companyId);
      expect(event.channelAccountId).toBe(context.channelAccountId);
      expect(event.channel).toBe("messenger");
      expect(event.provider).toBe("meta_cloud");
    }
    expect(JSON.stringify(events)).not.toContain("another tenant's");
    expect(JSON.stringify(events)).not.toContain("our reply");
    expect(JSON.stringify(events)).not.toContain(META_APP_SECRET);
    // Meta redelivers: identity and digest must not depend on receive time.
    const replay = await read("2026-09-08T12:05:00.000Z");
    expect(replay.map(({ eventId }) => eventId)).toEqual(
      events.map(({ eventId }) => eventId),
    );
    expect(replay.map(channelEventPayloadDigest)).toEqual(
      events.map(channelEventPayloadDigest),
    );
    // A Page cannot write first, and says so.
    const capabilities = await messenger.resolveCapabilities(context);
    expect(capabilities.outboundInitiation).toBe(false);
    expect(capabilities.constraints.contactLookup).toEqual([]);
  });

  test("Instagram ingress is scoped to the trusted account and stable on replay", async () => {
    const instagram = metaAdapters.find(
      (adapter) => adapter.channel === "instagram",
    );
    if (!instagram) throw new Error("Instagram adapter is not registered");
    const item = (account: string, mid: string, text: string) => ({
      id: account,
      time: 1_788_868_800_000,
      messaging: [
        {
          sender: { id: "6543210987654321" },
          recipient: { id: account },
          timestamp: 1_788_868_800_000,
          message: { mid, text },
        },
      ],
    });
    const body = encoder.encode(
      JSON.stringify({
        object: "instagram",
        entry: [
          item("17841405822304914", "m_1", "mine"),
          item("17841400000000000", "m_2", "another tenant's"),
        ],
      }),
    );
    const read = (receivedAt: string) =>
      instagram.verifyAndNormalizeIngress({
        rawBody: body,
        headers: {
          "X-Hub-Signature-256": signMetaPayload(body, META_APP_SECRET),
        },
        receivedAt,
        trustedContext: {
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
        },
      });
    const events = await read("2026-09-08T12:00:01.000Z");
    expect(events.map(({ kind }) => kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      assertNormalizedChannelEvent(event);
      expect(event.companyId).toBe(context.companyId);
      expect(event.channelAccountId).toBe(context.channelAccountId);
      expect(event.channel).toBe("instagram");
      expect(event.provider).toBe("meta_cloud");
    }
    expect(JSON.stringify(events)).not.toContain("another tenant's");
    expect(JSON.stringify(events)).not.toContain(META_APP_SECRET);
    // Meta redelivers: identity and digest must not depend on receive time.
    const replay = await read("2026-09-08T12:05:00.000Z");
    expect(replay.map(({ eventId }) => eventId)).toEqual(
      events.map(({ eventId }) => eventId),
    );
    expect(replay.map(channelEventPayloadDigest)).toEqual(
      events.map(channelEventPayloadDigest),
    );
    // An account can never write first, and says so.
    const capabilities = await instagram.resolveCapabilities(context);
    expect(capabilities.outboundInitiation).toBe(false);
    expect(capabilities.constraints.contactLookup).toEqual([]);
  });

  test("attachment storage pins inert MIME types", () => {
    expect(storedContentType("image/jpeg", "text/html")).toBe("image/jpeg");
    expect(storedContentType("text/html")).toBe("application/octet-stream");
    expect(storedContentType("image/svg+xml")).toBe("application/octet-stream");
    expect(storedContentType("application/javascript")).toBe(
      "application/octet-stream",
    );
  });

  test("linked-device HTTP ingress is explicitly unsupported", async () => {
    await expect(
      linkedDevice.verifyAndNormalizeIngress(telegramIngress(privateMessage)),
    ).rejects.toThrow("trusted NATS adapter");
    const capabilities = await linkedDevice.resolveCapabilities(context);
    expect(capabilities.readReceipts).toBe(true);
    expect(capabilities.outboundInitiation).toBe(true);
    expect(capabilities.messageEditing).toBe(false);
    expect(capabilities.unavailableReasons.messageEditing?.code).toBeTruthy();
  });
});
