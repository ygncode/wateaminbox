import { describe, expect, test } from "bun:test";
import type {
  NormalizedChannelEvent,
  OutboundMessageIntent,
} from "@wateaminbox/shared";
import { MetaLocalFailureError } from "../core/errors";
import { type MetaFetch, MetaGraphClient } from "../core/graph";
import { signMetaPayload } from "../core/signature";
import { MessengerAdapter, messengerCapabilities } from "./adapter";
import {
  downloadMessengerAttachment,
  downloadMessengerProfilePicture,
  getMessengerTokenPage,
  getMessengerUserProfile,
  MESSENGER_WEBHOOK_FIELDS,
  subscribeMessengerPage,
} from "./api";
import {
  fileNameFromUrl,
  MESSENGER_MESSAGE_SCOPE,
  MESSENGER_SEND_METADATA_PREFIX,
  normalizeMessengerDelivery,
  splitMessengerEntry,
} from "./normalize";
import {
  type MessengerOutboundContext,
  MessengerTransport,
  type MessengerTransportPorts,
} from "./transport";
import { messengerSendWindow } from "./window";

const encoder = new TextEncoder();
const SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN = "EAAtesttokentesttokentesttoken";
const PAGE = "104567890123456";
const PSID = "6543210987654321";
const STAMP = 1_788_868_800_000;
const context = {
  companyId: "11111111-1111-4111-8111-111111111111",
  channelAccountId: "22222222-2222-4222-8222-222222222222",
  receivedAt: "2026-09-08T12:00:01.000Z",
};

function inbound(extra: Record<string, unknown>, timestamp = STAMP) {
  return {
    sender: { id: PSID },
    recipient: { id: PAGE },
    timestamp,
    ...extra,
  };
}

function echo(message: Record<string, unknown>, timestamp = STAMP) {
  return {
    sender: { id: PAGE },
    recipient: { id: PSID },
    timestamp,
    message: { is_echo: true, app_id: 1234567890123456, ...message },
  };
}

function normalize(...messaging: unknown[]) {
  return normalizeMessengerDelivery(
    { externalAccountId: PAGE, payload: { messaging, standby: [] } },
    context,
  );
}

function upserts(events: NormalizedChannelEvent[]) {
  return events.flatMap((event) =>
    event.kind === "message.upsert" ? [event.payload] : [],
  );
}

describe("Messenger webhook routing", () => {
  test("routes an entry to its Page, standby events included", () => {
    expect(
      splitMessengerEntry({
        id: PAGE,
        raw: { id: PAGE, time: 1, messaging: [inbound({})] },
      }),
    ).toEqual([
      {
        externalAccountId: PAGE,
        payload: { messaging: [inbound({})], standby: [] },
      },
    ]);
    expect(
      splitMessengerEntry({ id: PAGE, raw: { standby: [inbound({})] } })[0]
        ?.externalAccountId,
    ).toBe(PAGE);
    // A Page entry without messaging (a feed change) is not ours to read.
    expect(
      splitMessengerEntry({ id: PAGE, raw: { changes: [{ field: "feed" }] } }),
    ).toEqual([]);
    expect(
      splitMessengerEntry({ id: PAGE, raw: { messaging: "x", standby: 1 } }),
    ).toEqual([]);
  });

  test("ignores a delivery addressed to something that is not a Page ID", () => {
    expect(
      normalizeMessengerDelivery(
        { externalAccountId: "not-a-page", payload: { messaging: [] } },
        context,
      ).events,
    ).toEqual([]);
    expect(
      normalizeMessengerDelivery(
        { externalAccountId: PAGE, payload: "junk" },
        context,
      ).events,
    ).toEqual([]);
  });
});

describe("Messenger inbound normalization", () => {
  test("text becomes endpoint, conversation and message events", () => {
    const { events } = normalize(
      inbound({ message: { mid: "m_1", text: "hello" } }),
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      expect(event.channel).toBe("messenger");
      expect(event.provider).toBe("meta_cloud");
      expect(event.companyId).toBe(context.companyId);
      expect(event.channelAccountId).toBe(context.channelAccountId);
      expect(event.providerOccurredAt).toBe("2026-09-08T12:00:00.000Z");
    }
    expect(upserts(events)[0]).toMatchObject({
      conversation: {
        kind: "direct",
        externalThreadId: PSID,
        clientThreadKey: `messenger:${PSID}`,
      },
      externalMessageId: "m_1",
      externalIdentityScope: MESSENGER_MESSAGE_SCOPE,
      direction: "inbound",
      normalizedType: "text",
      textContent: "hello",
      sender: {
        externalId: PSID,
        identityScope: "messenger-user",
        endpointKind: "person",
      },
    });
  });

  test("a redelivery produces the same event identities, once each", () => {
    const item = inbound({ message: { mid: "m_1", text: "hello" } });
    const first = normalize(item).events;
    const again = normalizeMessengerDelivery(
      { externalAccountId: PAGE, payload: { messaging: [item, item] } },
      { ...context, receivedAt: "2026-09-08T12:30:00.000Z" },
    ).events;
    expect(again.map((event) => event.eventId)).toEqual(
      first.map((event) => event.eventId),
    );
    expect(new Set(first.map((event) => event.eventId)).size).toBe(3);
  });

  test("media attachments keep their CDN URL for the fetch queue", () => {
    const url = "https://scontent.xx.fbcdn.net/v/t1/photo.jpg?_nc_cat=1&oh=abc";
    const message = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_2",
            text: "look",
            attachments: [{ type: "image", payload: { url } }],
          },
        }),
      ).events,
    )[0];
    expect(message).toMatchObject({
      normalizedType: "image",
      textContent: "look",
      attachments: [
        {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: url,
          status: "pending",
        },
      ],
    });
  });

  test("maps video, audio, file and reels to their kinds", () => {
    const kinds = ["video", "audio", "file", "reel", "ig_reel"].map(
      (type, index) =>
        upserts(
          normalize(
            inbound({
              message: {
                mid: `m_k${index}`,
                attachments: [
                  {
                    type,
                    payload: {
                      url: `https://cdn.fbsbx.com/v/t59/report%20final.pdf?x=${index}`,
                    },
                  },
                ],
              },
            }),
          ).events,
        )[0],
    );
    expect(kinds.map((message) => message?.normalizedType)).toEqual([
      "video",
      "audio",
      "document",
      "video",
      "video",
    ]);
    expect(kinds[2]?.attachments?.[0]?.fileName).toBe("report final.pdf");
    expect(kinds[0]?.attachments?.[0]?.fileName).toBeUndefined();
  });

  test("a sticker and the thumbs-up are stickers", () => {
    const message = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_s",
            attachments: [
              {
                type: "image",
                payload: {
                  url: "https://scontent.xx.fbcdn.net/v/like.png",
                  sticker_id: 369239263222822,
                },
              },
            ],
          },
        }),
      ).events,
    )[0];
    expect(message?.normalizedType).toBe("sticker");
    expect(message?.attachments?.[0]?.kind).toBe("sticker");
    expect(message?.providerMetadata).toMatchObject({
      stickerId: "369239263222822",
    });
  });

  test("several attachments become one message each, none lost", () => {
    const messages = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_multi",
            text: "two photos",
            reply_to: { mid: "m_before" },
            attachments: [
              { type: "image", payload: { url: "https://a.fbcdn.net/1.jpg" } },
              { type: "image", payload: { url: "https://a.fbcdn.net/2.jpg" } },
            ],
          },
        }),
      ).events,
    );
    expect(messages.map((message) => message.externalMessageId)).toEqual([
      "m_multi",
      "m_multi:a1",
    ]);
    expect(messages[0]?.textContent).toBe("two photos");
    expect(messages[0]?.replyToExternalMessageId).toBe("m_before");
    expect(messages[1]?.textContent).toBeUndefined();
    expect(messages[1]?.replyToExternalMessageId).toBeUndefined();
    expect(messages[1]?.providerMetadata).toMatchObject({ partOf: "m_multi" });
  });

  test("never hands the fetch queue a URL outside Meta's hosts", () => {
    for (const url of [
      "https://evil.example.com/a.jpg",
      "http://scontent.xx.fbcdn.net/a.jpg",
      "https://169.254.169.254/latest/meta-data",
      `https://scontent.xx.fbcdn.net/${"a".repeat(2100)}.jpg`,
    ]) {
      const attachment = upserts(
        normalize(
          inbound({
            message: {
              mid: "m_bad",
              attachments: [{ type: "image", payload: { url } }],
            },
          }),
        ).events,
      )[0]?.attachments?.[0];
      expect(attachment?.providerAttachmentId).toBeUndefined();
      expect(attachment?.status).toBe("failed");
      expect(attachment?.errorCode).toBe("attachment_reference_rejected");
    }
  });

  test("a shared link and a location read as text", () => {
    const link = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_l",
            text: "see this",
            attachments: [
              {
                type: "fallback",
                title: "A page",
                url: "https://example.com/page",
                payload: null,
              },
            ],
          },
        }),
      ).events,
    )[0];
    expect(link?.normalizedType).toBe("text");
    expect(link?.textContent).toBe(
      "see this\nA page\nhttps://example.com/page",
    );
    expect(link?.attachments).toBeUndefined();

    const place = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_p",
            attachments: [
              {
                type: "location",
                title: "Ada's Location",
                payload: { coordinates: { lat: 13.75, long: 100.5 } },
              },
            ],
          },
        }),
      ).events,
    )[0];
    expect(place?.normalizedType).toBe("location");
    expect(place?.textContent).toBe(
      "Ada's Location\nhttps://maps.google.com/?q=13.75,100.5",
    );
    expect(place?.providerMetadata).toMatchObject({
      latitude: 13.75,
      longitude: 100.5,
    });
  });

  test("a quick reply keeps its payload beside the visible text", () => {
    const message = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_q",
            text: "Yes",
            quick_reply: { payload: "CONFIRM_ORDER" },
            reply_to: { mid: "m_asked" },
          },
        }),
      ).events,
    )[0];
    expect(message).toMatchObject({
      textContent: "Yes",
      replyToExternalMessageId: "m_asked",
      providerMetadata: { quickReplyPayload: "CONFIRM_ORDER" },
    });
  });

  test("a postback is the person speaking, with or without a message ID", () => {
    const tapped = upserts(
      normalize(
        inbound({
          postback: { mid: "m_pb", title: "Track order", payload: "TRACK" },
        }),
      ).events,
    )[0];
    expect(tapped).toMatchObject({
      externalMessageId: "m_pb",
      direction: "inbound",
      textContent: "Track order",
      providerMetadata: { postback: true, postbackPayload: "TRACK" },
    });
    const started = upserts(
      normalize(
        inbound({
          postback: {
            payload: "GET_STARTED",
            referral: {
              ref: "summer",
              source: "SHORTLINK",
              type: "OPEN_THREAD",
            },
          },
        }),
      ).events,
    )[0];
    expect(started?.externalMessageId).toBe(`postback:${PSID}:${STAMP}`);
    expect(started?.textContent).toBe(
      "[Button: GET_STARTED]\n[Came from an m.me link - ref: summer]",
    );
  });

  test("a referral is readable context, not a customer message", () => {
    const { events } = normalize(
      inbound({
        referral: {
          source: "ADS",
          type: "OPEN_THREAD",
          ad_id: "6045246247433",
          ads_context_data: { ad_title: "Winter sale" },
        },
      }),
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "participant.upsert",
      "message.upsert",
    ]);
    expect(upserts(events)[0]).toMatchObject({
      direction: "system",
      normalizedType: "system",
      textContent: '[Came from an ad ("Winter sale")]',
      providerMetadata: { referral: { source: "ADS", adId: "6045246247433" } },
    });
    // Following a link is not writing: it must not look them up or open
    // the reply window.
  });

  test("a reaction and its removal address the same reaction", () => {
    const react = normalize(
      inbound({
        reaction: { mid: "m_1", action: "react", reaction: "love", emoji: "❤" },
      }),
    ).events.at(-1);
    const unreact = normalize(
      inbound({ reaction: { mid: "m_1", action: "unreact" } }, STAMP + 5_000),
    ).events.at(-1);
    expect(react?.kind).toBe("reaction.upsert");
    expect(unreact?.kind).toBe("reaction.delete");
    if (
      react?.kind !== "reaction.upsert" ||
      unreact?.kind !== "reaction.delete"
    )
      throw new Error("unexpected kinds");
    expect(react.payload).toMatchObject({
      messageExternalId: "m_1",
      messageIdentityScope: MESSENGER_MESSAGE_SCOPE,
      externalReactionId: `${PSID}:m_1`,
      emoji: "❤",
      reactor: { externalId: PSID },
    });
    expect(unreact.payload.externalReactionId).toBe(
      react.payload.externalReactionId,
    );
    expect(unreact.eventId).not.toBe(react.eventId);
  });

  test("delivery and read receipts are handed back, not guessed at", () => {
    const result = normalize(
      inbound({ delivery: { mids: ["m_a", "m_b"], watermark: STAMP } }),
      inbound({ read: { watermark: STAMP + 1000 } }),
      inbound({ read: {} }),
    );
    expect(result.events).toEqual([]);
    expect(result.receipts).toEqual([
      {
        psid: PSID,
        status: "delivered",
        watermark: "2026-09-08T12:00:00.000Z",
        messageIds: ["m_a", "m_b"],
      },
      {
        psid: PSID,
        status: "read",
        watermark: "2026-09-08T12:00:01.000Z",
        messageIds: [],
      },
    ]);
  });

  test("an unknown kind degrades to a readable placeholder", () => {
    const odd = upserts(
      normalize(
        inbound({
          message: {
            mid: "m_u",
            attachments: [{ type: "hologram", payload: { url: "x" } }],
          },
        }),
      ).events,
    )[0];
    expect(odd?.normalizedType).toBe("text");
    expect(odd?.textContent).toContain("Unsupported Messenger message");
    expect(odd?.textContent).toContain("hologram");
    const empty = upserts(
      normalize(inbound({ message: { mid: "m_e" } })).events,
    )[0];
    expect(empty?.textContent).toContain("Unsupported Messenger message");
  });

  test("skips malformed items and keeps the rest of the delivery", () => {
    const { events } = normalize(
      "junk",
      null,
      { sender: {}, message: { mid: "m_x", text: "no sender" } },
      inbound({ message: { text: "no mid" } }),
      inbound({ reaction: { mid: "m_1", action: "explode" } }),
      inbound({ optin: { ref: "x" } }),
      {
        sender: { id: PAGE },
        recipient: { id: PAGE },
        message: { mid: "m_s" },
      },
      inbound({ message: { mid: "m_ok", text: "kept" } }),
    );
    expect(upserts(events).map((message) => message.textContent)).toEqual([
      "kept",
    ]);
  });

  test("reports every item it does not turn into an event, once", () => {
    const skipped: string[] = [];
    const messaging = [
      "junk",
      { sender: {}, message: { mid: "m_x", text: "no sender" } },
      inbound({ message: { text: "no mid" } }),
      inbound({ reaction: { mid: "m_1", action: "explode" } }),
      inbound({ optin: { ref: "x" } }),
      inbound({ message: { mid: "m_ok", text: "kept" } }),
    ];
    const delivery = {
      externalAccountId: PAGE,
      payload: { messaging, standby: [] },
    };
    normalizeMessengerDelivery(delivery, {
      ...context,
      onSkip: (item) => skipped.push(`${item.item}:${item.reason}`),
    });
    expect(skipped).toEqual([
      "messaging:not_an_object",
      "messaging:participant_missing",
      "messaging:message_id_missing",
      "messaging:reaction_incomplete",
      "messaging:kind_not_read",
    ]);
    // The second reading of the same delivery, for follow-up work, does
    // not count the same items again.
    const again: string[] = [];
    normalizeMessengerDelivery(
      delivery,
      { ...context, onSkip: (item) => again.push(item.reason) },
      { followUpOnly: true },
    );
    expect(again).toEqual([]);
  });

  test("validates the item's Page and bounds messaging plus standby", () => {
    const items = Array.from({ length: 1001 }, (_, index) =>
      inbound({ message: { mid: `m_${index}`, text: "hello" } }),
    );
    const result = normalizeMessengerDelivery(
      {
        externalAccountId: PAGE,
        payload: {
          messaging: [
            { ...items[0], recipient: { id: "100000000000001" } },
            ...items,
          ],
          standby: [
            inbound({ message: { mid: "m_standby", text: "not in batch" } }),
          ],
        },
      },
      context,
    );
    expect(upserts(result.events)).toHaveLength(999);
    expect(upserts(result.events).at(-1)?.externalMessageId).toBe("m_998");
  });
});

describe("Messenger echoes", () => {
  test("the echo of our own send is not stored again", () => {
    const result = normalize(
      echo({
        mid: "m_ours",
        text: "hi",
        metadata: `${MESSENGER_SEND_METADATA_PREFIX}33333333-3333-4333-8333-333333333333`,
      }),
    );
    expect(result.events).toEqual([]);
    expect(result.ownEchoes).toEqual([
      {
        psid: PSID,
        messageId: "m_ours",
        reference: "33333333-3333-4333-8333-333333333333",
        occurredAt: "2026-09-08T12:00:00.000Z",
      },
    ]);
  });

  test("a message sent from the Page inbox appears as outbound", () => {
    const { events } = normalize(
      echo({
        mid: "m_human",
        text: "from the Page inbox",
        app_id: 263902037430900,
      }),
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "participant.upsert",
      "message.upsert",
    ]);
    const message = upserts(events)[0];
    expect(message).toMatchObject({
      externalMessageId: "m_human",
      direction: "outbound",
      textContent: "from the Page inbox",
      conversation: { externalThreadId: PSID },
      providerMetadata: { echo: true, sentByAppId: "263902037430900" },
    });
    // The business is not its own customer.
    expect(message?.sender).toBeUndefined();
  });

  test("another app cannot claim our intent reference", () => {
    const { events, ownEchoes } = normalizeMessengerDelivery(
      {
        externalAccountId: PAGE,
        payload: {
          messaging: [
            echo({
              mid: "m_bot",
              text: "bot says",
              metadata: `${MESSENGER_SEND_METADATA_PREFIX}33333333-3333-4333-8333-333333333333`,
            }),
          ],
        },
      },
      context,
      { appId: "9999999999999999" },
    );
    expect(ownEchoes).toEqual([]);
    expect(upserts(events)[0]?.direction).toBe("outbound");
  });
});

describe("Messenger messaging window", () => {
  const now = "2026-09-08T12:00:00.000Z";
  test("standard inside 24 hours, human agent up to 7 days when opted in", () => {
    expect(messengerSendWindow("2026-09-08T00:00:00.000Z", now, false)).toEqual(
      {
        mode: "standard",
        open: true,
        closesAt: "2026-09-09T00:00:00.000Z",
      },
    );
    expect(
      messengerSendWindow("2026-09-07T11:59:59.000Z", now, false).mode,
    ).toBe("closed");
    expect(messengerSendWindow("2026-09-07T11:59:59.000Z", now, true)).toEqual({
      mode: "human_agent",
      open: true,
      closesAt: "2026-09-14T11:59:59.000Z",
    });
    expect(
      messengerSendWindow("2026-09-01T11:59:59.000Z", now, true).open,
    ).toBe(false);
  });

  test("fails closed without a last inbound time", () => {
    expect(messengerSendWindow(null, now, true).open).toBe(false);
    expect(messengerSendWindow("nonsense", now, true).open).toBe(false);
  });
});

describe("Messenger capabilities", () => {
  test("an open conversation can take text and files, never initiate", () => {
    const capabilities = messengerCapabilities({
      mode: "standard",
      open: true,
    });
    expect(capabilities.outboundInitiation).toBe(false);
    expect(capabilities.reactions).toBe(false);
    expect(capabilities.templates).toBe(false);
    expect(capabilities.typing).toBe(false);
    expect(capabilities.readReceipts).toBe(true);
    expect(capabilities.constraints).toMatchObject({
      messagingWindowOpen: true,
      messagingWindowMode: "standard",
      contactLookup: [],
      readReceiptAction: "mark_read",
    });
    expect(
      capabilities.messageTypes
        .filter(({ enabled }) => enabled)
        .map(({ type }) => type),
    ).toEqual(["text", "image", "video", "audio", "voice", "document"]);
    expect(capabilities.attachment.enabled).toBe(true);
    for (const [flag, value] of Object.entries(capabilities)) {
      if (value === false) {
        expect(
          capabilities.unavailableReasons[
            flag as keyof typeof capabilities.unavailableReasons
          ]?.code,
        ).toBeTruthy();
      }
    }
  });

  test("a closed window switches every type off with a reason, no template", () => {
    const capabilities = messengerCapabilities({ mode: "closed", open: false });
    expect(capabilities.constraints.messagingWindowOpen).toBe(false);
    expect(capabilities.attachment.enabled).toBe(false);
    expect(capabilities.actions.reply).toBe(false);
    for (const descriptor of capabilities.messageTypes) {
      expect(descriptor.enabled).toBe(false);
      expect(descriptor.unavailableReasonCode).toBe("messenger_window_closed");
      expect(descriptor.templateRequired).toBeUndefined();
    }
  });

  test("the adapter reflects one conversation's window and opt-in", async () => {
    const adapter = new MessengerAdapter({
      resolveAppSecret: () => SECRET,
      resolveConversationWindow: async ({ conversationId }) => ({
        lastInboundAt: "2026-09-06T12:00:00.000Z",
        humanAgent: conversationId === "opted-in",
      }),
    });
    const ask = (conversationId?: string) =>
      adapter.resolveCapabilities({
        companyId: context.companyId,
        channelAccountId: context.channelAccountId,
        conversationId,
        now: "2026-09-08T12:00:00.000Z",
      });
    expect((await ask()).constraints.messagingWindowOpen).toBe(true);
    expect((await ask("plain")).constraints.messagingWindowOpen).toBe(false);
    const extended = await ask("opted-in");
    expect(extended.constraints).toMatchObject({
      messagingWindowOpen: true,
      messagingWindowMode: "human_agent",
      humanAgentTag: true,
    });
    // Without a resolver every conversation reads as closed.
    const unwired = new MessengerAdapter({ resolveAppSecret: () => SECRET });
    expect(
      (
        await unwired.resolveCapabilities({
          companyId: context.companyId,
          channelAccountId: context.channelAccountId,
          conversationId: "any",
          now: "2026-09-08T12:00:00.000Z",
        })
      ).constraints.messagingWindowOpen,
    ).toBe(false);
  });
});

describe("Messenger adapter ingress", () => {
  const body = encoder.encode(
    JSON.stringify({
      object: "page",
      entry: [
        {
          id: PAGE,
          time: STAMP,
          messaging: [
            inbound({ message: { mid: "m_mine", text: "mine" } }),
            inbound({ read: { watermark: STAMP } }),
          ],
        },
        {
          id: "999990000011111",
          time: STAMP,
          messaging: [
            {
              sender: { id: PSID },
              recipient: { id: "999990000011111" },
              timestamp: STAMP,
              message: { mid: "m_other", text: "another tenant's" },
            },
          ],
        },
      ],
    }),
  );
  const ingress = (signature: string) => ({
    rawBody: body,
    headers: { "x-hub-signature-256": signature },
    receivedAt: context.receivedAt,
    trustedContext: {
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
    },
  });

  test("reads only the trusted account's Page, after the signature", async () => {
    const adapter = new MessengerAdapter({
      resolveAppSecret: () => SECRET,
      resolveExternalAccountId: async () => PAGE,
    });
    await expect(
      adapter.verifyAndNormalizeIngress(ingress(`sha256=${"0".repeat(64)}`)),
    ).rejects.toThrow("Meta webhook verification failed");
    const events = await adapter.verifyAndNormalizeIngress(
      ingress(signMetaPayload(body, SECRET)),
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    expect(JSON.stringify(events)).not.toContain("another tenant's");
  });

  test("answers unwired sends and unsupported blocking without a transport", async () => {
    const adapter = new MessengerAdapter({ resolveAppSecret: () => SECRET });
    expect(await adapter.send(intent({}))).toEqual({
      outcome: "permanent_failure",
      errorCode: "adapter_not_wired",
    });
    expect(
      await adapter.perform({
        companyId: context.companyId,
        channelAccountId: context.channelAccountId,
        conversationId: "c",
        operation: "endpoint.block",
        idempotencyKey: "k",
        payload: {},
      }),
    ).toMatchObject({ outcome: "unsupported" });
  });
});

const INTENT_ID = "44444444-4444-4444-8444-444444444444";

function intent(
  normalizedPayload: Record<string, unknown>,
): OutboundMessageIntent {
  return {
    id: INTENT_ID,
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    conversationId: "33333333-3333-4333-8333-333333333333",
    operation: "send",
    idempotencyKey: "key",
    requestFingerprint: "a".repeat(64),
    normalizedPayload,
    attemptKey: `${INTENT_ID}:1`,
  };
}

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function harness(options: {
  context?: Partial<MessengerOutboundContext>;
  respond?: (call: Call, index: number) => Response | Promise<Response>;
  file?: { data: Uint8Array; contentType: string; fileName?: string };
  ports?: Partial<MessengerTransportPorts>;
}) {
  const calls: Call[] = [];
  const fetchStub: MetaFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    };
    calls.push(call);
    if (options.respond) return options.respond(call, calls.length - 1);
    return Response.json({
      recipient_id: PSID,
      message_id: `m_sent_${calls.length}`,
    });
  };
  const ports: MessengerTransportPorts = {
    resolveOutboundContext: async () => ({
      accessToken: TOKEN,
      pageId: PAGE,
      recipient: PSID,
      lastInboundAt: "2026-09-08T11:00:00.000Z",
      humanAgent: false,
      ...options.context,
    }),
    readAttachment: async () =>
      options.file ?? {
        data: new Uint8Array([1, 2, 3]),
        contentType: "image/jpeg",
        fileName: "photo.jpg",
      },
    ...options.ports,
  };
  const transport = new MessengerTransport(
    new MetaGraphClient({ version: "v24.0", fetch: fetchStub }),
    ports,
    () => new Date("2026-09-08T12:00:00.000Z"),
  );
  return { transport, calls };
}

function formField(call: Call | undefined, name: string): unknown {
  const value = (call?.body as FormData).get(name);
  return typeof value === "string" ? JSON.parse(value) : value;
}

describe("Messenger outbound", () => {
  test("sends text as a RESPONSE and returns the mid as confirmed", async () => {
    const { transport, calls } = harness({});
    const result = await transport.send(
      intent({
        messageType: "text",
        textContent: "hi",
        replyToExternalMessageId: "m_quoted",
      }),
    );
    expect(result).toEqual({
      outcome: "confirmed",
      externalMessageId: "m_sent_1",
      externalIdentityScope: MESSENGER_MESSAGE_SCOPE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toStartWith(
      `https://graph.facebook.com/v24.0/${PAGE}/messages`,
    );
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.body).toEqual({
      recipient: { id: PSID },
      messaging_type: "RESPONSE",
      reply_to: { mid: "m_quoted" },
      message: {
        text: "hi",
        metadata: `${MESSENGER_SEND_METADATA_PREFIX}${INTENT_ID}`,
      },
    });
  });

  test("uses the HUMAN_AGENT tag after 24 hours only when opted in", async () => {
    const stale = { lastInboundAt: "2026-09-06T12:00:00.000Z" };
    const refused = harness({ context: stale });
    expect(
      await refused.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_window_closed",
    });
    expect(refused.calls).toHaveLength(0);

    const tagged = harness({ context: { ...stale, humanAgent: true } });
    expect(
      (
        await tagged.transport.send(
          intent({ messageType: "text", textContent: "hi" }),
        )
      ).outcome,
    ).toBe("confirmed");
    expect(tagged.calls[0]?.body).toMatchObject({
      messaging_type: "MESSAGE_TAG",
      tag: "HUMAN_AGENT",
    });

    const tooOld = harness({
      context: { lastInboundAt: "2026-08-30T12:00:00.000Z", humanAgent: true },
    });
    expect(
      await tooOld.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toMatchObject({ errorCode: "messenger_window_closed" });
    const never = harness({ context: { lastInboundAt: null } });
    expect(
      await never.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toMatchObject({ errorCode: "messenger_window_closed" });
  });

  test("refuses what it cannot send before contacting Meta", async () => {
    const { transport, calls } = harness({});
    const send = (payload: Record<string, unknown>) =>
      transport.send(intent(payload));
    expect(
      await send({ messageType: "text", textContent: "  " }),
    ).toMatchObject({
      outcome: "permanent_failure",
      errorCode: "messenger_message_empty",
    });
    expect(
      await send({ messageType: "text", textContent: "x".repeat(2001) }),
    ).toMatchObject({ errorCode: "messenger_text_too_long" });
    expect(await send({ messageType: "template" })).toMatchObject({
      errorCode: "messenger_message_type_unsupported",
    });
    expect(await send({ messageType: "sticker" })).toMatchObject({
      errorCode: "messenger_message_type_unsupported",
    });
    expect(calls).toHaveLength(0);
    const group = harness({ context: { recipient: "not-a-psid" } });
    expect(
      await group.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toMatchObject({ errorCode: "messenger_conversation_invalid" });
  });

  test("uploads a file with the message", async () => {
    const { transport, calls } = harness({});
    const result = await transport.send(
      intent({
        messageType: "image",
        attachments: [{ ordinal: 0, storageUri: "s3://bucket/key" }],
      }),
    );
    expect(result).toMatchObject({
      outcome: "confirmed",
      externalMessageId: "m_sent_1",
    });
    expect(calls).toHaveLength(1);
    expect(formField(calls[0], "recipient")).toEqual({ id: PSID });
    expect((calls[0]?.body as FormData).get("messaging_type")).toBe("RESPONSE");
    expect(formField(calls[0], "message")).toEqual({
      attachment: { type: "image", payload: { is_reusable: false } },
      metadata: `${MESSENGER_SEND_METADATA_PREFIX}${INTENT_ID}`,
    });
    const file = (calls[0]?.body as FormData).get("filedata") as File;
    expect(file.name).toBe("photo.jpg");
    expect(file.type).toStartWith("image/jpeg");
    expect(file.size).toBe(3);
  });

  test("sends a caption first, as text, and the file after it", async () => {
    const { transport, calls } = harness({});
    const result = await transport.send(
      intent({
        messageType: "document",
        textContent: "the invoice",
        replyToExternalMessageId: "m_quoted:a1",
        attachments: [{ ordinal: 0, storageUri: "s3://bucket/key" }],
      }),
    );
    // The stored message is the file; its ID is the file's.
    expect(result).toMatchObject({
      outcome: "confirmed",
      externalMessageId: "m_sent_2",
    });
    expect(calls[0]?.body).toMatchObject({
      // A part of a split message answers to the message itself.
      reply_to: { mid: "m_quoted" },
      message: {
        text: "the invoice",
        metadata: `${MESSENGER_SEND_METADATA_PREFIX}${INTENT_ID}:caption`,
      },
    });
    expect(formField(calls[1], "message")).toMatchObject({
      attachment: { type: "file" },
    });
    expect((calls[1]?.body as FormData).get("reply_to")).toBeNull();
  });

  test("a file that is not what its type says goes as a file", async () => {
    const { transport, calls } = harness({
      file: {
        data: new Uint8Array([1]),
        contentType: "application/pdf; charset=binary",
      },
    });
    await transport.send(
      intent({ messageType: "image", attachments: [{ storageUri: "x" }] }),
    );
    expect(formField(calls[0], "message")).toMatchObject({
      attachment: { type: "file" },
    });
    const voice = harness({
      file: { data: new Uint8Array([1]), contentType: "audio/mp4" },
    });
    await voice.transport.send(
      intent({ messageType: "voice", attachments: [{ storageUri: "x" }] }),
    );
    expect(formField(voice.calls[0], "message")).toMatchObject({
      attachment: { type: "audio" },
    });
  });

  test("refuses an oversized file and reports storage faults as the host named them", async () => {
    const big = harness({
      file: {
        data: new Uint8Array(25 * 1024 * 1024 + 1),
        contentType: "video/mp4",
      },
    });
    expect(
      await big.transport.send(
        intent({ messageType: "video", attachments: [{ storageUri: "x" }] }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_media_too_large",
    });
    expect(big.calls).toHaveLength(0);
    const storage = harness({
      ports: {
        readAttachment: async () => {
          throw new MetaLocalFailureError(
            "messenger_attachment_unavailable",
            true,
          );
        },
      },
    });
    expect(
      await storage.transport.send(
        intent({ messageType: "image", attachments: [{ storageUri: "x" }] }),
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "messenger_attachment_unavailable",
    });
  });

  test("names the failures an operator can act on", async () => {
    const graphError = (
      status: number,
      error: Record<string, unknown>,
      headers?: Record<string, string>,
    ) =>
      harness({
        respond: () => Response.json({ error }, { status, headers }),
      }).transport.send(intent({ messageType: "text", textContent: "hi" }));
    expect(await graphError(400, { code: 10, error_subcode: 2018278 })).toEqual(
      {
        outcome: "permanent_failure",
        errorCode: "messenger_window_closed",
      },
    );
    expect(
      await graphError(400, { code: 551, error_subcode: 1545041 }),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_recipient_unavailable",
    });
    expect(await graphError(403, { code: 10, error_subcode: 2018108 })).toEqual(
      {
        outcome: "permanent_failure",
        errorCode: "messenger_recipient_unavailable",
      },
    );
    for (const error of [
      { code: 613 },
      { code: 613, error_subcode: 2018338 },
      { code: 613, error_subcode: 1893016 },
    ]) {
      expect(await graphError(429, error)).toEqual({
        outcome: "permanent_failure",
        errorCode: "messenger_sending_restricted",
      });
    }
    expect(await graphError(403, { code: 200 })).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_permission_denied",
    });
    expect(await graphError(401, { code: 190 })).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_token_invalid",
    });
    expect(
      await graphError(
        429,
        { code: 613, error_subcode: 2534040 },
        { "retry-after": "30" },
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "messenger_rate_limited",
      retryAfterMs: 30_000,
    });
    expect(await graphError(400, { code: 9999 })).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_error_9999",
    });
  });

  test("an unanswered send is uncertain, never retried blindly", async () => {
    const lost = harness({
      respond: () => {
        throw new Error("socket hang up");
      },
    });
    expect(
      await lost.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "uncertain",
      errorCode: "messenger_send_outcome_unknown",
    });
    const noId = harness({
      respond: () => Response.json({ recipient_id: PSID }),
    });
    expect(
      (
        await noId.transport.send(
          intent({ messageType: "text", textContent: "hi" }),
        )
      ).outcome,
    ).toBe("uncertain");
    const serverFault = harness({
      respond: () => new Response("<html>", { status: 502 }),
    });
    expect(
      (
        await serverFault.transport.send(
          intent({ messageType: "text", textContent: "hi" }),
        )
      ).outcome,
    ).toBe("uncertain");
  });

  test("a revoked token notifies the host without affecting send classification", async () => {
    const asked: string[] = [];
    const { transport } = harness({
      respond: () => Response.json({ error: { code: 190 } }, { status: 401 }),
      ports: {
        onTokenInvalid: async (_target, accessToken) => {
          asked.push(accessToken);
        },
      },
    });
    expect(await transport.send(intent({ textContent: "hi" }))).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_token_invalid",
    });
    expect(asked).toEqual([TOKEN]);
  });

  test("a file refused after its caption went out is not retried", async () => {
    const { transport, calls } = harness({
      respond: (_call, index) =>
        index === 0
          ? Response.json({ message_id: "m_caption" })
          : Response.json(
              { error: { code: 613, error_subcode: 2534040 } },
              { status: 429, headers: { "retry-after": "5" } },
            ),
    });
    expect(
      await transport.send(
        intent({
          messageType: "image",
          textContent: "caption",
          attachments: [{ storageUri: "x" }],
        }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_attachment_failed_after_caption",
    });
    expect(calls).toHaveLength(2);
  });

  test("any failure after the caption says so, and a retry sends the file alone", async () => {
    const recorded: string[] = [];
    const refused = harness({
      respond: (_call, index) =>
        index === 0
          ? Response.json({ message_id: "m_caption" })
          : Response.json(
              { error: { code: 100, error_subcode: 2018047 } },
              { status: 400 },
            ),
      ports: {
        recordPartMessageId: async (_intent, messageId) => {
          recorded.push(messageId);
        },
      },
    });
    const payload = {
      messageType: "image",
      textContent: "caption",
      attachments: [{ storageUri: "x" }],
    };
    // Not `messenger_media_rejected` alone: the customer has the caption.
    expect(await refused.transport.send(intent(payload))).toEqual({
      outcome: "permanent_failure",
      errorCode: "messenger_attachment_failed_after_caption",
    });
    expect(recorded).toEqual(["m_caption"]);

    // The host kept the caption's ID with the intent; a retry skips it.
    const retried = harness({});
    expect(
      await retried.transport.send(
        intent({ ...payload, deliveredPartMessageIds: ["m_caption"] }),
      ),
    ).toMatchObject({ outcome: "confirmed" });
    expect(retried.calls).toHaveLength(1);
    expect(retried.calls[0]?.body).toBeInstanceOf(FormData);

    // A host that cannot record the part does not stop the file.
    const unrecorded = harness({
      ports: {
        recordPartMessageId: async () => {
          throw new Error("database is down");
        },
      },
    });
    expect((await unrecorded.transport.send(intent(payload))).outcome).toBe(
      "confirmed",
    );
    expect(unrecorded.calls).toHaveLength(2);
  });

  test("performs typing and mark_seen as sender actions", async () => {
    const { transport, calls } = harness({});
    const perform = (
      operation: string,
      payload: Record<string, unknown> = {},
    ) =>
      transport.perform({
        companyId: context.companyId,
        channelAccountId: context.channelAccountId,
        conversationId: "c",
        operation,
        idempotencyKey: "k",
        payload,
      });
    expect(await perform("mark_read", { externalMessageId: "m_1" })).toEqual({
      outcome: "confirmed",
    });
    expect(await perform("typing")).toEqual({ outcome: "confirmed" });
    expect(await perform("typing", { isTyping: false })).toEqual({
      outcome: "confirmed",
    });
    expect(calls.map((call) => call.body)).toEqual([
      { recipient: { id: PSID }, sender_action: "mark_seen" },
      { recipient: { id: PSID }, sender_action: "typing_on" },
      { recipient: { id: PSID }, sender_action: "typing_off" },
    ]);
    for (const operation of ["reaction", "edit", "delete"]) {
      expect(await perform(operation, { emoji: "👍" })).toEqual({
        outcome: "unsupported",
        errorCode: "messenger_action_unsupported",
      });
    }
    expect(calls).toHaveLength(3);
  });

  test("sender actions respect the window and retry when unanswered", async () => {
    const closed = harness({ context: { lastInboundAt: null } });
    const action = {
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
      conversationId: "c",
      operation: "mark_read",
      idempotencyKey: "k",
      payload: {},
    };
    expect(await closed.transport.perform(action)).toMatchObject({
      outcome: "permanent_failure",
      errorCode: "messenger_window_closed",
    });
    expect(closed.calls).toHaveLength(0);
    // The HUMAN_AGENT tag is for messages; it does not cover sender actions.
    const tagged = harness({
      context: { lastInboundAt: "2026-09-06T12:00:00.000Z", humanAgent: true },
    });
    expect(await tagged.transport.perform(action)).toMatchObject({
      errorCode: "messenger_window_closed",
    });
    expect(tagged.calls).toHaveLength(0);
    const lost = harness({
      respond: () => {
        throw new Error("socket hang up");
      },
    });
    expect((await lost.transport.perform(action)).outcome).toBe(
      "transient_failure",
    );
  });
});

describe("Messenger Graph helpers", () => {
  const graphWith = (fetchStub: MetaFetch) =>
    new MetaGraphClient({ version: "v24.0", fetch: fetchStub });

  test("the token's Page is read as `me`", async () => {
    const page = await getMessengerTokenPage(
      graphWith(async (url) => {
        expect(url).toContain("/v24.0/me?");
        return Response.json({ id: PAGE, name: "Acme", username: "acme" });
      }),
      TOKEN,
    );
    expect(page).toEqual({ id: PAGE, name: "Acme", username: "acme" });
    expect(
      await getMessengerTokenPage(
        graphWith(async () => Response.json({ id: "abc" })),
        TOKEN,
      ),
    ).toBeNull();
  });

  test("subscribes the Page to exactly the fields this channel reads", async () => {
    let seen = "";
    await subscribeMessengerPage(
      graphWith(async (url, init) => {
        seen = url;
        expect(init?.method).toBe("POST");
        return Response.json({ success: true });
      }),
      TOKEN,
      PAGE,
    );
    expect(new URL(seen).pathname).toBe(`/v24.0/${PAGE}/subscribed_apps`);
    expect(new URL(seen).searchParams.get("subscribed_fields")).toBe(
      MESSENGER_WEBHOOK_FIELDS.join(","),
    );
    expect([...MESSENGER_WEBHOOK_FIELDS]).toEqual(
      expect.arrayContaining([
        "messages",
        "messaging_postbacks",
        "message_deliveries",
        "message_reads",
        "message_echoes",
        "message_reactions",
      ]),
    );
    await expect(
      subscribeMessengerPage(
        graphWith(async () => Response.json({ success: false })),
        TOKEN,
        PAGE,
      ),
    ).rejects.toThrow();
  });

  test("a withheld profile is an answer, a fault is not", async () => {
    expect(
      await getMessengerUserProfile(
        graphWith(async () =>
          Response.json({
            first_name: "Ada",
            last_name: "Lovelace",
            profile_pic: "https://platform-lookaside.fbsbx.com/p.jpg",
          }),
        ),
        TOKEN,
        PSID,
      ),
    ).toEqual({
      name: "Ada Lovelace",
      pictureUrl: "https://platform-lookaside.fbsbx.com/p.jpg",
    });
    expect(
      await getMessengerUserProfile(
        graphWith(async () =>
          Response.json(
            { error: { code: 100, error_subcode: 2018218 } },
            {
              status: 400,
            },
          ),
        ),
        TOKEN,
        PSID,
      ),
    ).toBeNull();
    await expect(
      getMessengerUserProfile(
        graphWith(async () =>
          Response.json({ error: { code: 190 } }, { status: 401 }),
        ),
        TOKEN,
        PSID,
      ),
    ).rejects.toThrow();
    expect(
      await getMessengerUserProfile(
        graphWith(async () => {
          throw new Error("must not be called");
        }),
        TOKEN,
        "../etc",
      ),
    ).toBeNull();
  });

  test("media is fetched without the token and only from Meta's hosts", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetchStub: MetaFetch = async (url, init) => {
      seen.push({
        url,
        auth: (init?.headers as Record<string, string>).authorization,
      });
      return new Response(new Uint8Array([9, 9]), {
        headers: { "content-type": "image/jpeg" },
      });
    };
    const downloaded = await downloadMessengerAttachment(
      "https://scontent.xx.fbcdn.net/a.jpg",
      1024,
      fetchStub,
    );
    expect(downloaded.data.byteLength).toBe(2);
    expect(seen[0]?.auth).toBeUndefined();
    await expect(
      downloadMessengerAttachment(
        "https://evil.example.com/a.jpg",
        1024,
        fetchStub,
      ),
    ).rejects.toThrow("invalid file");
    expect(seen).toHaveLength(1);

    expect(
      await downloadMessengerProfilePicture(null, 1024, fetchStub),
    ).toBeNull();
    expect(
      await downloadMessengerProfilePicture(
        { pictureUrl: "https://evil.example.com/p.jpg" },
        1024,
        fetchStub,
      ),
    ).toBeNull();
    expect(
      (
        await downloadMessengerProfilePicture(
          { pictureUrl: "https://platform-lookaside.fbsbx.com/p.jpg" },
          1024,
          fetchStub,
        )
      )?.byteLength,
    ).toBe(2);
  });

  test("decoded file names strip NUL and use the shared code-point-safe cutoff", () => {
    expect(fileNameFromUrl("https://cdn.fbsbx.com/v/a/re%00port.pdf")).toBe(
      "report.pdf",
    );
    // The encoded non-BMP letter straddles the filename's bound.
    const cut = `/a/${"x".repeat(195)}.pdf${encodeURIComponent("𐐀")}`;
    expect(fileNameFromUrl(`https://cdn.fbsbx.com${cut}`)).toBe(
      `${"x".repeat(195)}.pdf`,
    );
  });

  test("file names are taken from a URL only when they look like one", () => {
    expect(fileNameFromUrl("https://cdn.fbsbx.com/v/a/My%20Doc.pdf?x=1")).toBe(
      "My Doc.pdf",
    );
    expect(fileNameFromUrl("https://cdn.fbsbx.com/v/a/12345")).toBeUndefined();
    expect(fileNameFromUrl("not a url")).toBeUndefined();
    expect(
      fileNameFromUrl("https://cdn.fbsbx.com/a/..%2F..%2Fpasswd.txt"),
    ).toBe(".._.._passwd.txt");
  });
});
