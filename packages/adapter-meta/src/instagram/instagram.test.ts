import { describe, expect, test } from "bun:test";
import type {
  ChannelActionIntent,
  NormalizedChannelEvent,
  OutboundMessageIntent,
} from "@wateaminbox/shared";
import { MetaLocalFailureError } from "../core/errors";
import { type MetaFetch, MetaGraphClient } from "../core/graph";
import { signMetaPayload } from "../core/signature";
import {
  InstagramAdapter,
  instagramCapabilities,
  instagramUnresolvedEvents,
} from "./adapter";
import {
  downloadInstagramAttachment,
  downloadInstagramProfilePicture,
  getInstagramAccountOfPage,
  getInstagramTokenPage,
  getInstagramUserProfile,
  subscribeInstagramPage,
} from "./api";
import {
  INSTAGRAM_MESSAGE_SCOPE,
  type InstagramNormalization,
  instagramReferenceEvents,
  normalizeInstagramDelivery,
  splitInstagramEntry,
} from "./normalize";
import {
  type InstagramOutboundContext,
  InstagramTransport,
  type InstagramTransportPorts,
  splitInstagramText,
} from "./transport";
import { instagramSendWindow } from "./window";

const encoder = new TextEncoder();
const SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN = "EAAtesttokentesttokentesttoken";
const ACCOUNT = "17841405822304914";
const PAGE = "104567890123456";
const IGSID = "6543210987654321";
const APP = "1234567890123456";
const context = {
  companyId: "11111111-1111-4111-8111-111111111111",
  channelAccountId: "22222222-2222-4222-8222-222222222222",
  receivedAt: "2026-09-08T12:00:01.000Z",
};
const STAMP = 1_788_868_800_000;

function fromCustomer(extra: Record<string, unknown>, timestamp = STAMP) {
  return {
    sender: { id: IGSID },
    recipient: { id: ACCOUNT },
    timestamp,
    ...extra,
  };
}

function echo(message: Record<string, unknown>, timestamp = STAMP) {
  return {
    sender: { id: ACCOUNT },
    recipient: { id: IGSID },
    timestamp,
    message: { is_echo: true, ...message },
  };
}

function normalize(...messaging: unknown[]): InstagramNormalization {
  return normalizeInstagramDelivery(
    { externalAccountId: ACCOUNT, payload: { messaging, standby: [] } },
    context,
  );
}

function upserts(events: NormalizedChannelEvent[]) {
  return events.flatMap((event) =>
    event.kind === "message.upsert" ? [event.payload] : [],
  );
}

describe("Instagram webhook routing", () => {
  test("routes an entry's messaging to the account the entry names", () => {
    const deliveries = splitInstagramEntry({
      id: ACCOUNT,
      raw: { id: ACCOUNT, messaging: [fromCustomer({ message: {} })] },
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.externalAccountId).toBe(ACCOUNT);
  });

  test("reads standby events and ignores comment notifications", () => {
    expect(
      splitInstagramEntry({
        id: ACCOUNT,
        raw: { standby: [fromCustomer({ message: { mid: "m1" } })] },
      }),
    ).toHaveLength(1);
    expect(
      splitInstagramEntry({
        id: ACCOUNT,
        raw: { changes: [{ field: "comments", value: { text: "hi" } }] },
      }),
    ).toEqual([]);
    expect(
      splitInstagramEntry({ id: ACCOUNT, raw: { messaging: "x" } }),
    ).toEqual([]);
  });
});

describe("Instagram inbound normalization", () => {
  test("text becomes endpoint, conversation and message events", () => {
    const { events, senders, echoes, references } = normalize(
      fromCustomer({ message: { mid: "m_1", text: "hello" } }),
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    for (const event of events) {
      expect(event.channel).toBe("instagram");
      expect(event.provider).toBe("meta_cloud");
      expect(event.companyId).toBe(context.companyId);
      expect(event.providerOccurredAt).toBe("2026-09-08T12:00:00.000Z");
    }
    expect(upserts(events)[0]).toMatchObject({
      externalMessageId: "m_1",
      externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
      direction: "inbound",
      normalizedType: "text",
      textContent: "hello",
      sender: { externalId: IGSID, endpointKind: "person" },
      conversation: {
        externalThreadId: IGSID,
        clientThreadKey: `instagram:${IGSID}`,
        kind: "direct",
      },
    });
    expect(senders).toEqual([IGSID]);
    expect(echoes).toEqual([]);
    expect(references).toEqual([]);
  });

  test("a redelivery produces the same event identities", () => {
    const item = fromCustomer({ message: { mid: "m_1", text: "hello" } });
    const first = normalize(item).events;
    const again = normalizeInstagramDelivery(
      { externalAccountId: ACCOUNT, payload: { messaging: [item] } },
      { ...context, receivedAt: "2026-09-08T12:30:00.000Z" },
    ).events;
    expect(again.map((event) => event.eventId)).toEqual(
      first.map((event) => event.eventId),
    );
    // The same event in `messaging` and `standby` is one event.
    expect(
      normalizeInstagramDelivery(
        {
          externalAccountId: ACCOUNT,
          payload: { messaging: [item], standby: [item] },
        },
        context,
      ).events,
    ).toHaveLength(3);
  });

  test("media carries its CDN URL for a prompt, deferred download", () => {
    const { events } = normalize(
      fromCustomer({
        message: {
          mid: "m_media",
          text: "look",
          attachments: [
            {
              type: "image",
              payload: { url: "https://lookaside.fbsbx.com/ig/1.jpg?sig=a" },
            },
            {
              type: "video",
              payload: { url: "https://scontent.cdninstagram.com/v/2.mp4" },
            },
            {
              type: "audio",
              payload: { url: "https://cdn.fbsbx.com/v/3.m4a" },
            },
            {
              type: "file",
              payload: { url: "https://cdn.fbsbx.com/v/report%20final.pdf" },
            },
          ],
        },
      }),
    );
    const messages = upserts(events);
    expect(messages.map((message) => message.externalMessageId)).toEqual([
      "m_media",
      "m_media:a1",
      "m_media:a2",
      "m_media:a3",
    ]);
    expect(messages.map((message) => message.normalizedType)).toEqual([
      "image",
      "video",
      "audio",
      "document",
    ]);
    // The text rides on the first file only.
    expect(messages.map((message) => message.textContent)).toEqual([
      "look",
      undefined,
      undefined,
      undefined,
    ]);
    expect(messages[0]?.attachments?.[0]).toMatchObject({
      kind: "image",
      status: "pending",
      providerAttachmentId: "https://lookaside.fbsbx.com/ig/1.jpg?sig=a",
    });
    expect(messages[3]?.attachments?.[0]?.fileName).toBe("report final.pdf");
    expect(messages[1]?.providerMetadata).toMatchObject({ partOf: "m_media" });
  });

  test("a media URL outside Meta's hosts is never queued for download", () => {
    const { events } = normalize(
      fromCustomer({
        message: {
          mid: "m_evil",
          attachments: [
            { type: "image", payload: { url: "https://169.254.169.254/x" } },
            { type: "image", payload: { url: "http://cdn.fbsbx.com/x.jpg" } },
            {
              type: "image",
              payload: { url: "https://cdn.fbsbx.com.evil.test/x.jpg" },
            },
          ],
        },
      }),
    );
    for (const message of upserts(events)) {
      expect(message.attachments?.[0]).toMatchObject({
        status: "failed",
        errorCode: "attachment_reference_rejected",
      });
      expect(message.attachments?.[0]?.providerAttachmentId).toBeUndefined();
    }
  });

  test("shares, story mentions and story replies keep a readable reference", () => {
    const share = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_share",
            attachments: [
              {
                type: "share",
                payload: { url: "https://www.instagram.com/p/abc/" },
              },
            ],
          },
        }),
      ).events,
    )[0];
    expect(share).toMatchObject({
      normalizedType: "text",
      textContent: "[Shared a post]\nhttps://www.instagram.com/p/abc/",
      providerMetadata: {
        sharedContent: {
          type: "share",
          url: "https://www.instagram.com/p/abc/",
        },
      },
    });
    expect(share?.attachments).toBeUndefined();

    const mention = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_mention",
            attachments: [
              {
                type: "story_mention",
                payload: { url: "https://lookaside.fbsbx.com/ig/story/1" },
              },
            ],
          },
        }),
      ).events,
    )[0];
    expect(mention?.textContent).toBe(
      "[Mentioned you in their story]\nhttps://lookaside.fbsbx.com/ig/story/1",
    );
    // Story media must not be stored: a link, never a download.
    expect(mention?.attachments).toBeUndefined();
    expect(mention?.providerMetadata).toMatchObject({
      storyMention: { type: "story_mention" },
    });

    const reply = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_story_reply",
            text: "love this!",
            reply_to: {
              story: {
                url: "https://lookaside.fbsbx.com/ig/story/2",
                id: "17900000000000001",
              },
            },
          },
        }),
      ).events,
    )[0];
    expect(reply?.textContent).toBe(
      "[Replied to your story: https://lookaside.fbsbx.com/ig/story/2]\nlove this!",
    );
    expect(reply?.replyToExternalMessageId).toBeUndefined();
    expect(reply?.providerMetadata).toMatchObject({
      storyReply: {
        id: "17900000000000001",
        url: "https://lookaside.fbsbx.com/ig/story/2",
      },
    });
  });

  test("a reel arrives as its video with its title", () => {
    const reel = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_reel",
            attachments: [
              {
                type: "ig_reel",
                payload: {
                  reel_video_id: "17912345678901234",
                  title: "Summer drop",
                  url: "https://scontent.cdninstagram.com/v/reel.mp4",
                },
              },
            ],
          },
        }),
      ).events,
    )[0];
    expect(reel).toMatchObject({
      normalizedType: "video",
      textContent: "Summer drop",
      providerMetadata: { sharedReel: { reelVideoId: "17912345678901234" } },
    });
    expect(reel?.attachments?.[0]).toMatchObject({
      kind: "video",
      status: "pending",
    });
  });

  test("a like-heart, a quick reply and an inline reply stay readable", () => {
    const heart = upserts(
      normalize(
        fromCustomer({
          message: { mid: "m_heart", attachments: [{ type: "like_heart" }] },
        }),
      ).events,
    )[0];
    expect(heart).toMatchObject({
      normalizedType: "text",
      textContent: "\u2764\uFE0F",
      providerMetadata: { likeHeart: true },
    });

    const quick = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_quick",
            text: "Yes please",
            quick_reply: { payload: "ORDER_YES" },
            reply_to: { mid: "m_question" },
          },
        }),
      ).events,
    )[0];
    expect(quick).toMatchObject({
      textContent: "Yes please",
      replyToExternalMessageId: "m_question",
      providerMetadata: { quickReplyPayload: "ORDER_YES" },
    });
  });

  test("unsupported and unknown kinds degrade to a readable placeholder", () => {
    const flagged = upserts(
      normalize(
        fromCustomer({ message: { mid: "m_u1", is_unsupported: true } }),
      ).events,
    )[0];
    expect(flagged?.normalizedType).toBe("text");
    expect(flagged?.textContent).toContain("Unsupported Instagram message");
    expect(flagged?.providerMetadata).toMatchObject({
      unsupportedType: "unknown",
    });

    const unknown = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_u2",
            attachments: [{ type: "hologram", payload: { url: "x" } }],
          },
        }),
      ).events,
    )[0];
    expect(unknown?.textContent).toContain("Unsupported Instagram message");
    expect(
      upserts(normalize(fromCustomer({ message: { mid: "m_u3" } })).events)[0]
        ?.textContent,
    ).toContain("Unsupported Instagram message");
  });

  test("postbacks are the person speaking; referrals are context", () => {
    const postback = normalize(
      fromCustomer({
        postback: { mid: "m_pb", title: "Track my order", payload: "TRACK" },
      }),
    );
    expect(upserts(postback.events)[0]).toMatchObject({
      externalMessageId: "m_pb",
      direction: "inbound",
      textContent: "Track my order",
      providerMetadata: { postback: true, postbackPayload: "TRACK" },
    });
    expect(postback.senders).toEqual([IGSID]);

    const referral = normalize(
      fromCustomer({
        referral: { ref: "spring", source: "SHORTLINK", type: "OPEN_THREAD" },
      }),
    );
    expect(upserts(referral.events)[0]).toMatchObject({
      externalMessageId: `referral:${IGSID}:${STAMP}`,
      direction: "system",
      textContent: "[Came from an ig.me link - ref: spring]",
    });
    // A link visit is not a message: it does not name anyone as a sender.
    expect(referral.senders).toEqual([]);
    expect(referral.events.map((event) => event.kind)).toContain(
      "participant.upsert",
    );

    const ad = upserts(
      normalize(
        fromCustomer({
          message: {
            mid: "m_ad",
            text: "Is this in stock?",
            referral: {
              source: "ADS",
              ad_id: "6001",
              ads_context_data: { ad_title: "Sale" },
            },
          },
        }),
      ).events,
    )[0];
    expect(ad?.textContent).toBe(
      'Is this in stock?\n[Came from an ad ("Sale")]',
    );
  });

  test("reactions, reads, unsends and edits are handed over as references", () => {
    const { events, references } = normalize(
      fromCustomer({
        reaction: {
          mid: "m_out",
          action: "react",
          reaction: "love",
          emoji: "\u2764\uFE0F",
        },
      }),
      fromCustomer(
        { reaction: { mid: "m_out", action: "react", reaction: "like" } },
        STAMP + 1,
      ),
      fromCustomer(
        { reaction: { mid: "m_out", action: "unreact" } },
        STAMP + 2,
      ),
      fromCustomer({ read: { mid: "m_out" } }),
      fromCustomer({ message: { mid: "m_gone", is_deleted: true } }),
      fromCustomer({
        message_edit: { mid: "m_typo", text: "fixed", num_edit: 2 },
      }),
    );
    expect(events).toEqual([]);
    expect(references.map((reference) => reference.kind)).toEqual([
      "react",
      "react",
      "unreact",
      "read",
      "delete",
      "edit",
    ]);
    expect(references[0]).toMatchObject({
      messageId: "m_out",
      emoji: "\u2764\uFE0F",
    });
    // A named reaction without an emoji is given one.
    expect(references[1]?.emoji).toBe("\uD83D\uDC4D");
    expect(references[2]?.emoji).toBeUndefined();
    expect(references[5]).toMatchObject({ text: "fixed", stamp: "2" });
  });

  test("references become events for the stored message they name", () => {
    const { references } = normalize(
      fromCustomer({
        reaction: { mid: "m_out", action: "react", emoji: "\uD83D\uDD25" },
      }),
      fromCustomer(
        { reaction: { mid: "m_out", action: "unreact" } },
        STAMP + 5,
      ),
      fromCustomer({ read: { mid: "m_out" } }),
      fromCustomer({ message: { mid: "m_in", is_deleted: true } }),
      fromCustomer({ message_edit: { mid: "m_in", text: "new", num_edit: 1 } }),
    );
    const [react, unreact, read, deleted, edit] = references.map(
      (reference) =>
        instagramReferenceEvents(reference, reference.messageId, context)[0],
    );
    expect(react).toMatchObject({
      kind: "reaction.upsert",
      payload: {
        messageExternalId: "m_out",
        messageIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
        externalReactionId: `${IGSID}:m_out`,
        emoji: "\uD83D\uDD25",
        reactor: { externalId: IGSID },
      },
    });
    expect(unreact).toMatchObject({
      kind: "reaction.delete",
      payload: { externalReactionId: `${IGSID}:m_out`, emoji: "" },
    });
    expect(react?.eventId).not.toBe(unreact?.eventId);
    expect(read).toMatchObject({
      kind: "delivery.update",
      eventId: "instagram:m_out:status:read",
      payload: { messageExternalId: "m_out", status: "read" },
    });
    // No provider time: two receipts for one message are one event.
    expect(read?.providerOccurredAt).toBeUndefined();
    expect(deleted).toMatchObject({
      kind: "message.delete",
      eventId: "instagram:m_in:message.delete",
      payload: { externalMessageId: "m_in" },
    });
    // Applied with the time it arrives, so it can never lose to the message.
    expect(deleted?.providerOccurredAt).toBeUndefined();
    expect(edit).toMatchObject({
      kind: "message.edit",
      eventId: "instagram:m_in:message.edit:1",
      payload: { externalMessageId: "m_in", textContent: "new" },
    });
    // A reference to one part of a stored message is re-addressed to it.
    expect(
      instagramReferenceEvents(references[2]!, "m_real", context)[0],
    ).toMatchObject({ payload: { messageExternalId: "m_real" } });
  });

  test("an echo is handed over, with the events to use if it is not ours", () => {
    const { events, echoes, senders } = normalize(
      echo({ mid: "m_echo", text: "from the Instagram app" }),
    );
    expect(events).toEqual([]);
    expect(senders).toEqual([]);
    expect(echoes).toHaveLength(1);
    expect(echoes[0]).toMatchObject({
      igsid: IGSID,
      messageId: "m_echo",
      text: "from the Instagram app",
      hasAttachments: false,
    });
    expect(echoes[0]?.events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "participant.upsert",
      "message.upsert",
    ]);
    const message = upserts(echoes[0]!.events)[0];
    expect(message).toMatchObject({
      externalMessageId: "m_echo",
      direction: "outbound",
      textContent: "from the Instagram app",
      conversation: { externalThreadId: IGSID },
      providerMetadata: { echo: true },
    });
    // The business is not its own customer.
    expect(message?.sender).toBeUndefined();
  });

  test("malformed items are skipped without losing their neighbours", () => {
    const { events } = normalize(
      null,
      "junk",
      { sender: { id: IGSID } },
      fromCustomer({ message: { text: "no id" } }),
      {
        sender: { id: "abc" },
        recipient: { id: ACCOUNT },
        message: { mid: "x" },
      },
      // The account writing to itself (Meta's webhook test) has no customer.
      {
        sender: { id: ACCOUNT },
        recipient: { id: ACCOUNT },
        timestamp: STAMP,
        message: { mid: "m_self", text: "test", is_self: true },
      },
      fromCustomer({ reaction: { mid: "m_1", action: "explode" } }),
      fromCustomer({ message: { mid: "m_ok", text: "still here" } }),
    );
    expect(upserts(events).map((message) => message.textContent)).toEqual([
      "still here",
    ]);
  });

  test("reports every item it does not turn into an event", () => {
    const skipped: string[] = [];
    normalizeInstagramDelivery(
      {
        externalAccountId: ACCOUNT,
        payload: {
          messaging: [
            "junk",
            { sender: { id: IGSID } },
            fromCustomer({ message: { text: "no id" } }),
            fromCustomer({ reaction: { mid: "m_1", action: "explode" } }),
            fromCustomer({ read: {} }),
            fromCustomer({ optin: { ref: "x" } }),
            fromCustomer({ message: { mid: "m_ok", text: "kept" } }),
          ],
          standby: [],
        },
      },
      {
        ...context,
        onSkip: (item) => skipped.push(`${item.item}:${item.reason}`),
      },
    );
    expect(skipped).toEqual([
      "messaging:not_an_object",
      "messaging:kind_not_read",
      "messaging:message_id_missing",
      "messaging:reaction_incomplete",
      "messaging:read_incomplete",
      "messaging:kind_not_read",
    ]);
  });

  test("oversized input is bounded", () => {
    const { events } = normalize(
      fromCustomer({
        message: {
          mid: "m_big",
          text: "x".repeat(20_000),
          attachments: Array.from({ length: 200 }, (_, index) => ({
            type: "image",
            payload: { url: `https://cdn.fbsbx.com/${index}.jpg` },
          })),
        },
      }),
    );
    const messages = upserts(events);
    expect(messages).toHaveLength(30);
    expect(messages[0]?.textContent?.length).toBe(8192);
  });
});

describe("Instagram webhook text and bounds", () => {
  test("text PostgreSQL cannot store is cleaned, in IDs too, and cut by character", () => {
    const long = `${"a".repeat(8191)}\u{1FAB4}!`;
    const normalization = normalize(
      fromCustomer({ message: { mid: "m_long", text: long } }),
      fromCustomer({
        message: { mid: "m_\u0000nul\uD800", text: "hi\u0000 there\uDFFF" },
      }),
      echo({ mid: "m_e\u0000cho", text: "ours\u0000" }),
      fromCustomer({ read: { mid: "m_r\u0000ead" } }),
    );
    const messages = upserts(normalization.events);
    expect(messages[0]?.textContent).toBe("a".repeat(8191));
    expect(messages[1]).toMatchObject({
      externalMessageId: "m_nul\uFFFD",
      textContent: "hi there\uFFFD",
    });
    expect(normalization.echoes[0]).toMatchObject({
      messageId: "m_echo",
      text: "ours",
    });
    expect(normalization.references[0]?.messageId).toBe("m_read");
    expect(JSON.stringify(normalization)).not.toMatch(
      /\\u0000|\\ud800|\\udfff/i,
    );
  });

  test("a delivery is bounded, and what is left out is reported", () => {
    const skipped: string[] = [];
    const items = Array.from({ length: 1003 }, (_, index) =>
      fromCustomer({ message: { mid: `m_${index}`, text: "x" } }),
    );
    const normalization = normalizeInstagramDelivery(
      { externalAccountId: ACCOUNT, payload: { messaging: items } },
      { ...context, onSkip: (item) => skipped.push(item.reason) },
    );
    expect(upserts(normalization.events)).toHaveLength(1000);
    expect(skipped).toEqual([
      "too_many_items",
      "too_many_items",
      "too_many_items",
    ]);
  });
});

describe("Instagram adapter ingress", () => {
  const body = (messaging: unknown[], account = ACCOUNT) =>
    encoder.encode(
      JSON.stringify({
        object: "instagram",
        entry: [{ id: account, time: STAMP, messaging }],
      }),
    );
  const ingress = (raw: Uint8Array, signature?: string) => ({
    rawBody: raw,
    headers: {
      "x-hub-signature-256": signature ?? signMetaPayload(raw, SECRET),
    },
    receivedAt: context.receivedAt,
    trustedContext: {
      companyId: context.companyId,
      channelAccountId: context.channelAccountId,
    },
  });

  test("verifies the signature before reading anything", async () => {
    const adapter = new InstagramAdapter({
      resolveAppSecret: () => SECRET,
      resolveExternalAccountId: async () => ACCOUNT,
    });
    const raw = body([fromCustomer({ message: { mid: "m_1", text: "hi" } })]);
    await expect(
      adapter.verifyAndNormalizeIngress(
        ingress(raw, `sha256=${"0".repeat(64)}`),
      ),
    ).rejects.toThrow("Meta webhook verification failed");
    const events = await adapter.verifyAndNormalizeIngress(ingress(raw));
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
    ]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  test("keeps only the trusted account's share of a delivery", async () => {
    const adapter = new InstagramAdapter({
      resolveAppSecret: () => SECRET,
      resolveExternalAccountId: async () => ACCOUNT,
    });
    const raw = encoder.encode(
      JSON.stringify({
        object: "instagram",
        entry: [
          {
            id: ACCOUNT,
            messaging: [
              fromCustomer({ message: { mid: "m_1", text: "mine" } }),
            ],
          },
          {
            id: "17841400000000000",
            messaging: [
              {
                sender: { id: IGSID },
                recipient: { id: "17841400000000000" },
                timestamp: STAMP,
                message: { mid: "m_2", text: "another tenant's" },
              },
            ],
          },
        ],
      }),
    );
    const events = await adapter.verifyAndNormalizeIngress(ingress(raw));
    expect(JSON.stringify(events)).toContain("mine");
    expect(JSON.stringify(events)).not.toContain("another tenant's");
  });

  test("without a host, echoes and references are turned into events as they are", async () => {
    const adapter = new InstagramAdapter({
      resolveAppSecret: () => SECRET,
      resolveExternalAccountId: async () => ACCOUNT,
    });
    const events = await adapter.verifyAndNormalizeIngress(
      ingress(
        body([
          echo({ mid: "m_echo", text: "sent from the app" }),
          fromCustomer({ read: { mid: "m_echo" } }),
        ]),
      ),
    );
    expect(events.map((event) => event.kind)).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "participant.upsert",
      "message.upsert",
      "delivery.update",
    ]);
  });

  test("a host that takes the follow-up gets only what people wrote", () => {
    const adapter = new InstagramAdapter({
      resolveAppSecret: () => SECRET,
      resolveExternalAccountId: async () => ACCOUNT,
      hostResolvesFollowUp: true,
    });
    const events = adapter.normalizeDelivery(
      {
        externalAccountId: ACCOUNT,
        payload: {
          messaging: [
            echo({ mid: "m_ours", text: "our own send" }),
            fromCustomer({ message: { mid: "m_in", text: "thanks" } }),
            fromCustomer({ read: { mid: "m_ours" } }),
          ],
        },
      },
      context,
    );
    expect(upserts(events).map((message) => message.textContent)).toEqual([
      "thanks",
    ]);
    expect(events.some((event) => event.kind === "delivery.update")).toBe(
      false,
    );
  });

  test("unresolved events cover everything a delivery holds", () => {
    const normalization = normalize(
      fromCustomer({ message: { mid: "m_in", text: "hi" } }),
      echo({ mid: "m_echo", text: "hello" }),
      fromCustomer({ read: { mid: "m_echo" } }),
    );
    expect(
      instagramUnresolvedEvents(normalization, context).map(
        (event) => event.kind,
      ),
    ).toEqual([
      "endpoint.upsert",
      "conversation.upsert",
      "message.upsert",
      "endpoint.upsert",
      "conversation.upsert",
      "participant.upsert",
      "message.upsert",
      "delivery.update",
    ]);
  });
});

describe("Instagram messaging window", () => {
  const now = "2026-09-08T12:00:00.000Z";
  test("standard inside 24 hours, human agent up to 7 days when opted in", () => {
    expect(instagramSendWindow("2026-09-08T00:00:00.000Z", now, false)).toEqual(
      {
        mode: "standard",
        open: true,
        closesAt: "2026-09-09T00:00:00.000Z",
      },
    );
    expect(
      instagramSendWindow("2026-09-07T11:59:59.000Z", now, false).mode,
    ).toBe("closed");
    expect(instagramSendWindow("2026-09-07T11:59:59.000Z", now, true)).toEqual({
      mode: "human_agent",
      open: true,
      closesAt: "2026-09-14T11:59:59.000Z",
    });
    expect(
      instagramSendWindow("2026-09-01T11:59:59.000Z", now, true).open,
    ).toBe(false);
  });

  test("fails closed without a last inbound time", () => {
    expect(instagramSendWindow(null, now, true).open).toBe(false);
    expect(instagramSendWindow("nonsense", now, true).open).toBe(false);
  });
});

describe("Instagram capabilities", () => {
  test("an open conversation takes text and media, never initiates", () => {
    const capabilities = instagramCapabilities({
      mode: "standard",
      open: true,
    });
    expect(capabilities.outboundInitiation).toBe(false);
    expect(capabilities.unavailableReasons.outboundInitiation?.code).toBe(
      "instagram_person_must_write_first",
    );
    expect(capabilities.constraints.contactLookup).toEqual([]);
    expect(capabilities.reactions).toBe(true);
    expect(capabilities.reactionEmojis).toEqual(["\u2764\uFE0F"]);
    expect(capabilities.readReceipts).toBe(true);
    expect(capabilities.templates).toBe(false);
    expect(capabilities.typing).toBe(false);
    // The Send API cannot quote a message.
    expect(capabilities.actions.reply).toBe(false);
    expect(capabilities.constraints.messagingWindowOpen).toBe(true);
    expect(
      capabilities.messageTypes
        .filter((descriptor) => descriptor.enabled)
        .map((descriptor) => descriptor.type),
    ).toEqual(["text", "image", "video", "audio"]);
    expect(
      capabilities.messageTypes.find(({ type }) => type === "text")
        ?.maxTextLength,
    ).toBe(1000);
    expect(
      capabilities.messageTypes.some(({ type }) => type === "document"),
    ).toBe(false);
    expect(capabilities.attachment.acceptedContentTypes).toContain("image/png");
  });

  test("a closed window switches every type off with a reason", () => {
    const capabilities = instagramCapabilities({ mode: "closed", open: false });
    expect(capabilities.constraints.messagingWindowOpen).toBe(false);
    expect(capabilities.attachment.enabled).toBe(false);
    expect(capabilities.reactions).toBe(false);
    expect(capabilities.unavailableReasons.reactions?.code).toBe(
      "instagram_window_closed",
    );
    for (const descriptor of capabilities.messageTypes) {
      expect(descriptor.enabled).toBe(false);
      expect(descriptor.unavailableReasonCode).toBe("instagram_window_closed");
      expect(descriptor.templateRequired).toBeUndefined();
    }
  });

  test("the human agent window allows messages but not reactions", () => {
    const capabilities = instagramCapabilities(
      { mode: "human_agent", open: true, closesAt: "2026-09-14T00:00:00.000Z" },
      true,
    );
    expect(capabilities.constraints).toMatchObject({
      messagingWindowOpen: true,
      messagingWindowMode: "human_agent",
      messagingWindowClosesAt: "2026-09-14T00:00:00.000Z",
      humanAgentTag: true,
    });
    expect(capabilities.messageTypes[0]?.enabled).toBe(true);
    expect(capabilities.reactions).toBe(false);
    expect(capabilities.unavailableReasons.reactions?.code).toBeTruthy();
  });

  test("the adapter resolves a conversation's window through the host", async () => {
    const adapter = new InstagramAdapter({
      resolveAppSecret: () => SECRET,
      resolveConversationWindow: async ({ conversationId }) => ({
        lastInboundAt:
          conversationId === "open"
            ? "2026-09-08T11:00:00.000Z"
            : "2026-09-05T11:00:00.000Z",
        humanAgent: conversationId === "agent",
      }),
    });
    const resolve = (conversationId?: string) =>
      adapter.resolveCapabilities({
        companyId: context.companyId,
        channelAccountId: context.channelAccountId,
        conversationId,
        now: "2026-09-08T12:00:00.000Z",
      });
    expect((await resolve()).constraints.messagingWindowOpen).toBe(true);
    expect((await resolve("open")).constraints.messagingWindowMode).toBe(
      "standard",
    );
    expect((await resolve("old")).constraints.messagingWindowOpen).toBe(false);
    expect((await resolve("agent")).constraints.messagingWindowMode).toBe(
      "human_agent",
    );
    // Without a host every conversation reads as closed.
    const unwired = new InstagramAdapter({ resolveAppSecret: () => SECRET });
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

interface Call {
  url: string;
  method: string;
  body: unknown;
  authorization: string;
}

function harness(
  options: {
    context?: Partial<InstagramOutboundContext>;
    respond?: (call: Call, index: number) => Response | Promise<Response>;
    media?: { url?: string; contentType: string; byteSize: number };
    ports?: Partial<InstagramTransportPorts>;
  } = {},
) {
  const calls: Call[] = [];
  const fetchStub: MetaFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      authorization:
        (init?.headers as Record<string, string> | undefined)?.authorization ??
        "",
    };
    calls.push(call);
    if (options.respond) return options.respond(call, calls.length - 1);
    return Response.json({
      recipient_id: IGSID,
      message_id: `m_sent_${calls.length}`,
    });
  };
  const parts: string[] = [];
  const ports: InstagramTransportPorts = {
    resolveOutboundContext: async () => ({
      accessToken: TOKEN,
      sendNodeId: PAGE,
      recipient: IGSID,
      lastInboundAt: "2026-09-08T11:00:00.000Z",
      humanAgent: false,
      ...options.context,
    }),
    resolveAttachment: async () => ({
      url: "https://media.example.test/signed/photo.jpg?sig=abc",
      contentType: "image/jpeg",
      byteSize: 1024,
      ...options.media,
    }),
    recordPartMessageId: async (_intent, messageId) => {
      parts.push(messageId);
    },
    ...options.ports,
  };
  const transport = new InstagramTransport(
    new MetaGraphClient({ version: "v24.0", fetch: fetchStub }),
    ports,
    () => new Date("2026-09-08T12:00:00.000Z"),
  );
  return { transport, calls, parts };
}

const graphError = (
  status: number,
  error: Record<string, unknown>,
  headers: Record<string, string> = {},
) => Response.json({ error }, { status, headers });

function intent(
  normalizedPayload: Record<string, unknown>,
): OutboundMessageIntent {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    conversationId: "44444444-4444-4444-8444-444444444444",
    messageId: "55555555-5555-4555-8555-555555555555",
    operation: "send",
    idempotencyKey: "key",
    requestFingerprint: "a".repeat(64),
    normalizedPayload,
    attemptKey: "intent:1",
  };
}

function action(
  operation: string,
  payload: Record<string, unknown>,
): ChannelActionIntent {
  return {
    companyId: context.companyId,
    channelAccountId: context.channelAccountId,
    conversationId: "44444444-4444-4444-8444-444444444444",
    operation,
    idempotencyKey: "action-key",
    payload,
  };
}

describe("Instagram outbound", () => {
  test("sends text through the linked Page and hands back the message ID", async () => {
    const { transport, calls } = harness();
    const result = await transport.send(
      intent({ messageType: "text", textContent: "hello there" }),
    );
    expect(result).toEqual({
      outcome: "confirmed",
      externalMessageId: "m_sent_1",
      externalIdentityScope: INSTAGRAM_MESSAGE_SCOPE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://graph.facebook.com/v24.0/${PAGE}/messages`,
    );
    expect(calls[0]?.method).toBe("POST");
    // The token travels in the header, never in the URL.
    expect(calls[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.body).toEqual({
      recipient: { id: IGSID },
      message: { text: "hello there" },
    });
  });

  test("refuses to send outside the window without calling Meta", async () => {
    const { transport, calls } = harness({
      context: { lastInboundAt: "2026-09-07T11:00:00.000Z" },
    });
    expect(
      await transport.send(intent({ messageType: "text", textContent: "hi" })),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_window_closed",
    });
    const never = harness({ context: { lastInboundAt: null } });
    expect(
      (
        await never.transport.send(
          intent({ messageType: "text", textContent: "hi" }),
        )
      ).outcome,
    ).toBe("permanent_failure");
    expect(calls).toHaveLength(0);
    expect(never.calls).toHaveLength(0);
  });

  test("tags a late reply HUMAN_AGENT only for an account that opted in", async () => {
    const { transport, calls } = harness({
      context: { lastInboundAt: "2026-09-05T11:00:00.000Z", humanAgent: true },
    });
    expect(
      (await transport.send(intent({ messageType: "text", textContent: "hi" })))
        .outcome,
    ).toBe("confirmed");
    expect(calls[0]?.body).toEqual({
      recipient: { id: IGSID },
      messaging_type: "MESSAGE_TAG",
      tag: "HUMAN_AGENT",
      message: { text: "hi" },
    });
    // Past seven days even the tag does not help.
    const late = harness({
      context: { lastInboundAt: "2026-08-30T11:00:00.000Z", humanAgent: true },
    });
    expect(
      await late.transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_window_closed",
    });
  });

  test("sends media by URL, with its caption as a message before it", async () => {
    const { transport, calls, parts } = harness();
    const result = await transport.send(
      intent({
        messageType: "image",
        textContent: "the receipt",
        attachments: [{ ordinal: 0, storageUri: "s3://bucket/key" }],
      }),
    );
    expect(result).toMatchObject({
      outcome: "confirmed",
      externalMessageId: "m_sent_2",
    });
    expect(
      calls.map((call) => (call.body as { message: unknown }).message),
    ).toEqual([
      { text: "the receipt" },
      {
        attachment: {
          type: "image",
          payload: {
            url: "https://media.example.test/signed/photo.jpg?sig=abc",
          },
        },
      },
    ]);
    // The caption's ID is noted, so its echo is known to be ours.
    expect(parts).toEqual(["m_sent_1"]);
  });

  test("the file's own type decides how it is sent", async () => {
    const video = harness({
      media: { contentType: "video/mp4; codecs=avc1", byteSize: 10 },
    });
    await video.transport.send(
      intent({
        messageType: "image",
        attachments: [{ storageUri: "s3://b/k" }],
      }),
    );
    expect(video.calls[0]?.body).toMatchObject({
      message: { attachment: { type: "video" } },
    });
    const audio = harness({
      media: { contentType: "audio/mp4", byteSize: 10 },
    });
    await audio.transport.send(
      intent({
        messageType: "voice",
        attachments: [{ storageUri: "s3://b/k" }],
      }),
    );
    expect(audio.calls[0]?.body).toMatchObject({
      message: { attachment: { type: "audio" } },
    });
  });

  test("refuses formats and sizes Instagram does not take, before contacting Meta", async () => {
    const cases: Array<[Record<string, unknown>, object, string]> = [
      [
        { messageType: "image", attachments: [{ storageUri: "s3://b/k" }] },
        { media: { contentType: "image/webp", byteSize: 10 } },
        "instagram_media_format_unsupported",
      ],
      [
        { messageType: "audio", attachments: [{ storageUri: "s3://b/k" }] },
        { media: { contentType: "audio/ogg", byteSize: 10 } },
        "instagram_media_format_unsupported",
      ],
      [
        { messageType: "image", attachments: [{ storageUri: "s3://b/k" }] },
        { media: { contentType: "image/png", byteSize: 9 * 1024 * 1024 } },
        "instagram_media_too_large",
      ],
      [
        { messageType: "video", attachments: [{ storageUri: "s3://b/k" }] },
        { media: { contentType: "video/mp4", byteSize: 26 * 1024 * 1024 } },
        "instagram_media_too_large",
      ],
      [
        { messageType: "document", attachments: [{ storageUri: "s3://b/k" }] },
        {},
        "instagram_message_type_unsupported",
      ],
      [
        { messageType: "text", textContent: "   " },
        {},
        "instagram_message_empty",
      ],
      [
        { messageType: "text", textContent: "x".repeat(6000) },
        {},
        "instagram_text_too_long",
      ],
    ];
    for (const [payload, options, errorCode] of cases) {
      const { transport, calls } = harness(options);
      expect(await transport.send(intent(payload))).toEqual({
        outcome: "permanent_failure",
        errorCode,
      });
      expect(calls).toHaveLength(0);
    }
    const missing = harness({
      ports: {
        resolveAttachment: async () => {
          throw new MetaLocalFailureError("instagram_attachment_missing");
        },
      },
    });
    expect(
      await missing.transport.send(intent({ messageType: "image" })),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_attachment_missing",
    });
  });

  test("a text longer than 1000 bytes goes out as several messages", async () => {
    // 600 characters of three bytes each: within the character limit the
    // composer is given, beyond the byte limit Instagram applies.
    const text = "\u1000".repeat(600);
    const { transport, calls, parts } = harness();
    const result = await transport.send(
      intent({ messageType: "text", textContent: text }),
    );
    expect(calls).toHaveLength(2);
    const sent = calls.map(
      (call) => (call.body as { message: { text: string } }).message.text,
    );
    for (const piece of sent) {
      expect(encoder.encode(piece).byteLength).toBeLessThanOrEqual(1000);
    }
    expect(sent.join("")).toBe(text);
    // The stored message is named after the last piece.
    expect(result).toMatchObject({ externalMessageId: "m_sent_2" });
    expect(parts).toEqual(["m_sent_1"]);
  });

  test("splits text on whitespace and never inside a character", () => {
    expect(splitInstagramText("  hello  ")).toEqual(["hello"]);
    expect(splitInstagramText("")).toEqual([]);
    expect(splitInstagramText("one two three", 7)).toEqual([
      "one two",
      "three",
    ]);
    const emoji = "\uD83D\uDC69\u200D\uD83D\uDC69\u200D\uD83D\uDC67".repeat(4);
    const pieces = splitInstagramText(emoji, 40);
    expect(pieces.join("")).toBe(emoji);
    for (const piece of pieces) {
      expect(encoder.encode(piece).byteLength).toBeLessThanOrEqual(40);
      // Every piece is whole families, not halves of one.
      expect(piece.length % 8).toBe(0);
    }
  });

  test("maps Meta's answers to outcomes the dispatcher can act on", async () => {
    const answer = async (response: () => Response | Promise<Response>) => {
      const { transport } = harness({ respond: response });
      return transport.send(intent({ messageType: "text", textContent: "hi" }));
    };
    expect(
      await answer(() =>
        graphError(400, { code: 10, error_subcode: 2534022, message: "x" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_window_closed",
    });
    expect(
      await answer(() =>
        graphError(400, { code: 100, error_subcode: 2534014, message: "x" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_recipient_unavailable",
    });
    expect(await answer(() => graphError(401, { code: 190 }))).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_token_invalid",
    });
    expect(await answer(() => graphError(403, { code: 200 }))).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_permission_denied",
    });
    expect(
      await answer(() =>
        graphError(
          429,
          { code: 613, error_subcode: 2534040 },
          { "retry-after": "30" },
        ),
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "instagram_rate_limited",
      retryAfterMs: 30_000,
    });
    // No idempotency key: an unanswered or half-answered send is unknown.
    expect(
      await answer(() => {
        throw new Error("socket hang up");
      }),
    ).toEqual({
      outcome: "uncertain",
      errorCode: "instagram_send_outcome_unknown",
    });
    expect(await answer(() => graphError(500, { code: 2 }))).toEqual({
      outcome: "uncertain",
      errorCode: "instagram_send_outcome_unknown",
    });
    expect(await answer(() => Response.json({ recipient_id: IGSID }))).toEqual({
      outcome: "uncertain",
      errorCode: "instagram_send_outcome_unknown",
    });
  });

  test("a file that fails after its caption is not retried", async () => {
    const { transport, calls } = harness({
      respond: (_call, index) =>
        index === 0
          ? Response.json({ recipient_id: IGSID, message_id: "m_caption" })
          : Response.json(
              { error: { code: 613, error_subcode: 2534040 } },
              { status: 429 },
            ),
    });
    expect(
      await transport.send(
        intent({
          messageType: "image",
          textContent: "caption",
          attachments: [{ storageUri: "s3://b/k" }],
        }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_partially_sent",
    });
    expect(calls).toHaveLength(2);
  });

  test("any failure after a delivered part says so, and a retry sends only what is missing", async () => {
    // A file Instagram refuses outright, after its caption went out: the
    // sender is told the caption arrived, not only that the file was bad.
    const refused = harness({
      respond: (_call, index) =>
        index === 0
          ? Response.json({ recipient_id: IGSID, message_id: "m_caption" })
          : Response.json(
              { error: { code: 100, error_subcode: 2018047 } },
              { status: 400 },
            ),
    });
    const payload = {
      messageType: "image",
      textContent: "caption",
      attachments: [{ storageUri: "s3://b/k" }],
    };
    expect(await refused.transport.send(intent(payload))).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_partially_sent",
    });
    expect(refused.parts).toEqual(["m_caption"]);

    // The host kept the delivered part with the intent. Sending the same
    // intent again sends the file alone.
    const retried = harness({});
    expect(
      await retried.transport.send(
        intent({ ...payload, deliveredPartMessageIds: ["m_caption"] }),
      ),
    ).toMatchObject({ outcome: "confirmed" });
    expect(retried.calls).toHaveLength(1);
    expect(
      (retried.calls[0]!.body as { message: Record<string, unknown> }).message,
    ).toHaveProperty("attachment");
    expect(retried.parts).toEqual([]);

    // A long text cut into three pieces, two of which arrived.
    const text = `${"a".repeat(990)} ${"b".repeat(990)} ${"c".repeat(990)}`;
    const rest = harness({});
    expect(
      await rest.transport.send(
        intent({
          messageType: "text",
          textContent: text,
          deliveredPartMessageIds: ["m_1", "m_2"],
        }),
      ),
    ).toMatchObject({ outcome: "confirmed" });
    expect(
      rest.calls.map(
        (call) => (call.body as { message: { text: string } }).message.text,
      ),
    ).toEqual(["c".repeat(990)]);

    // A send whose answer was lost stays "uncertain": nothing is known.
    const lost = harness({
      respond: (_call, index) => {
        if (index === 0) {
          return Response.json({ recipient_id: IGSID, message_id: "m_cap" });
        }
        throw new Error("socket closed");
      },
    });
    expect((await lost.transport.send(intent(payload))).outcome).toBe(
      "uncertain",
    );
  });

  test("an image is offered at Instagram's own, smaller limit", () => {
    const capabilities = instagramCapabilities({
      open: true,
      mode: "standard",
    });
    const limit = (type: string) =>
      capabilities.messageTypes.find((entry) => entry.type === type)?.attachment
        ?.maxBytes;
    expect(limit("image")).toBe(8 * 1024 * 1024);
    expect(limit("video")).toBe(25 * 1024 * 1024);
    expect(limit("audio")).toBe(25 * 1024 * 1024);
  });

  test("a failure to reach storage is retried; nothing was sent", async () => {
    const { transport, calls } = harness({
      ports: {
        resolveAttachment: async () => {
          throw new MetaLocalFailureError(
            "instagram_attachment_unavailable",
            true,
          );
        },
      },
    });
    expect(
      await transport.send(
        intent({
          messageType: "image",
          attachments: [{ storageUri: "s3://b/k" }],
        }),
      ),
    ).toEqual({
      outcome: "transient_failure",
      errorCode: "instagram_attachment_unavailable",
    });
    expect(calls).toHaveLength(0);
  });

  test("reacts with a heart, takes it back, and refuses any other emoji", async () => {
    const { transport, calls } = harness({
      respond: () => Response.json({ recipient_id: IGSID }),
    });
    expect(
      await transport.perform(
        action("reaction", {
          externalMessageId: "m_in:a2",
          emoji: "\u2764\uFE0F",
        }),
      ),
    ).toEqual({ outcome: "confirmed" });
    expect(calls[0]?.body).toEqual({
      recipient: { id: IGSID },
      sender_action: "react",
      // A further attachment answers to its message.
      payload: { message_id: "m_in", reaction: "love" },
    });
    expect(
      await transport.perform(
        action("reaction", { externalMessageId: "m_in", emoji: "" }),
      ),
    ).toEqual({ outcome: "confirmed" });
    expect(calls[1]?.body).toEqual({
      recipient: { id: IGSID },
      sender_action: "unreact",
      payload: { message_id: "m_in" },
    });
    expect(
      await transport.perform(
        action("reaction", {
          externalMessageId: "m_in",
          emoji: "\uD83D\uDD25",
        }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_reaction_unsupported",
    });
    expect(
      await transport.perform(
        action("reaction", {
          externalMessageId: `referral:${IGSID}:1`,
          emoji: "\u2764\uFE0F",
        }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_message_id_missing",
    });
    expect(calls).toHaveLength(2);
  });

  test("marks as seen, and declines what the API cannot do", async () => {
    const { transport, calls } = harness({
      respond: () => Response.json({ recipient_id: IGSID }),
    });
    expect(
      await transport.perform(action("mark_read", { externalMessageId: "m" })),
    ).toEqual({ outcome: "confirmed" });
    expect(calls[0]?.body).toEqual({
      recipient: { id: IGSID },
      sender_action: "mark_seen",
    });
    for (const operation of ["edit", "delete"]) {
      expect(
        await transport.perform(action(operation, { externalMessageId: "m" })),
      ).toEqual({
        outcome: "unsupported",
        errorCode: "instagram_action_unsupported",
      });
    }
    expect(calls).toHaveLength(1);
    // Sender actions exist only inside the standard 24 hours.
    const late = harness({
      context: { lastInboundAt: "2026-09-05T11:00:00.000Z", humanAgent: true },
    });
    expect(
      await late.transport.perform(
        action("reaction", { externalMessageId: "m", emoji: "\u2764" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_window_closed",
    });
    expect(late.calls).toHaveLength(0);
    // A "seen" mark that could not be given is dropped, not queued.
    const lost = harness({
      respond: () => {
        throw new Error("timeout");
      },
    });
    expect(
      await lost.transport.perform(
        action("mark_read", { externalMessageId: "m" }),
      ),
    ).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_unavailable",
    });
  });

  test("a restricted account is failed, only a throttle is retried", async () => {
    const answer = async (error: Record<string, unknown>) =>
      harness({ respond: () => graphError(400, error) }).transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      );
    // Bare 613, or one with a subcode that names a restriction.
    expect(await answer({ code: 613 })).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_sending_restricted",
    });
    expect(await answer({ code: 613, error_subcode: 1893063 })).toEqual({
      outcome: "permanent_failure",
      errorCode: "instagram_sending_restricted",
    });
    expect((await answer({ code: 613, error_subcode: 2534040 })).outcome).toBe(
      "transient_failure",
    );
  });

  test("a dead token is reported to the host, with the token it was", async () => {
    const reported: string[] = [];
    const dead = () =>
      harness({
        respond: () => graphError(401, { code: 190 }),
        ports: {
          onTokenInvalid: async (_target, accessToken) => {
            reported.push(accessToken);
          },
        },
      });
    expect(
      await dead().transport.send(
        intent({ messageType: "text", textContent: "hi" }),
      ),
    ).toMatchObject({ outcome: "permanent_failure" });
    await dead().transport.perform(
      action("mark_read", { externalMessageId: "m" }),
    );
    expect(reported).toEqual([TOKEN, TOKEN]);
    // Any other failure says nothing about the token.
    const other = harness({
      respond: () => graphError(400, { code: 100 }),
      ports: {
        onTokenInvalid: async () => {
          reported.push("unexpected");
        },
      },
    });
    await other.transport.send(
      intent({ messageType: "text", textContent: "hi" }),
    );
    expect(reported).toHaveLength(2);
  });

  test("an adapter without a transport answers, never throws", async () => {
    const adapter = new InstagramAdapter({ resolveAppSecret: () => SECRET });
    expect(await adapter.send(intent({ textContent: "hi" }))).toEqual({
      outcome: "permanent_failure",
      errorCode: "adapter_not_wired",
    });
    expect(await adapter.perform(action("endpoint.block", {}))).toEqual({
      outcome: "unsupported",
      errorCode: "meta_block_unsupported",
    });
  });
});

describe("Instagram Graph calls", () => {
  function graphWith(
    respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  ) {
    const calls: { url: URL; method: string }[] = [];
    const graph = new MetaGraphClient({
      version: "v24.0",
      fetch: async (url, init) => {
        const parsed = new URL(url);
        calls.push({ url: parsed, method: init?.method ?? "GET" });
        return respond(parsed, init);
      },
    });
    return { graph, calls };
  }

  test("a Page token answers `me` with its Page; the Page names its Instagram account", async () => {
    const { graph, calls } = graphWith((url) =>
      url.pathname.endsWith("/me")
        ? Response.json({ id: PAGE, name: "Acme" })
        : Response.json({
            id: PAGE,
            instagram_business_account: {
              id: ACCOUNT,
              username: "acme.shop",
              name: "Acme Shop",
            },
          }),
    );
    expect(await getInstagramTokenPage(graph, TOKEN)).toEqual({
      id: PAGE,
      name: "Acme",
    });
    expect(await getInstagramAccountOfPage(graph, TOKEN, PAGE)).toEqual({
      id: ACCOUNT,
      username: "acme.shop",
      name: "Acme Shop",
    });
    expect(calls[1]?.url.searchParams.get("fields")).toBe(
      "instagram_business_account{id,username,name}",
    );
    expect(
      await getInstagramAccountOfPage(graph, TOKEN, "not-an-id"),
    ).toBeNull();
    const unlinked = graphWith(() => Response.json({ id: PAGE }));
    expect(
      await getInstagramAccountOfPage(unlinked.graph, TOKEN, PAGE),
    ).toBeNull();
  });

  test("installs the app on the Page, and leaves an existing installation alone", async () => {
    const fresh = graphWith((_url, init) =>
      init?.method === "POST"
        ? Response.json({ success: true })
        : Response.json({ data: [] }),
    );
    await subscribeInstagramPage(fresh.graph, TOKEN, PAGE, APP);
    expect(fresh.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
    expect(fresh.calls[1]?.url.pathname).toBe(`/v24.0/${PAGE}/subscribed_apps`);
    expect(fresh.calls[1]?.url.searchParams.get("subscribed_fields")).toBe(
      "messages",
    );

    // The same Page connected as Messenger already has its own fields;
    // posting would replace them.
    const installed = graphWith(() =>
      Response.json({
        data: [
          { id: "999", subscribed_fields: ["feed"] },
          { id: APP, subscribed_fields: ["messages", "message_echoes"] },
        ],
      }),
    );
    await subscribeInstagramPage(installed.graph, TOKEN, PAGE, APP);
    expect(installed.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  test("falls back to another Page field when the token lacks pages_messaging", async () => {
    const { graph, calls } = graphWith((url, init) => {
      if (init?.method !== "POST") return Response.json({ data: [] });
      return url.searchParams.get("subscribed_fields") === "messages"
        ? Response.json(
            { error: { code: 200, message: "pages_messaging required" } },
            { status: 403 },
          )
        : Response.json({ success: true });
    });
    await subscribeInstagramPage(graph, TOKEN, PAGE, APP);
    expect(
      calls
        .filter((call) => call.method === "POST")
        .map((call) => call.url.searchParams.get("subscribed_fields")),
    ).toEqual(["messages", "feed"]);

    const refused = graphWith((_url, init) =>
      init?.method === "POST"
        ? Response.json({ error: { code: 200 } }, { status: 403 })
        : Response.json({ data: [] }),
    );
    await expect(
      subscribeInstagramPage(refused.graph, TOKEN, PAGE, APP),
    ).rejects.toThrow("rejected the request");
    // A passing fault is not "try the next field".
    const limited = graphWith((_url, init) =>
      init?.method === "POST"
        ? Response.json({ error: { code: 4 } }, { status: 429 })
        : Response.json({ data: [] }),
    );
    await expect(
      subscribeInstagramPage(limited.graph, TOKEN, PAGE, APP),
    ).rejects.toThrow();
    expect(limited.calls.filter((call) => call.method === "POST")).toHaveLength(
      1,
    );
  });

  test("reads a profile, and treats a withheld one as an answer", async () => {
    const { graph } = graphWith(() =>
      Response.json({
        name: "Ada Lovelace",
        username: "ada.l",
        profile_pic: "https://scontent.cdninstagram.com/p/1.jpg",
      }),
    );
    expect(await getInstagramUserProfile(graph, TOKEN, IGSID)).toEqual({
      name: "Ada Lovelace",
      username: "ada.l",
      pictureUrl: "https://scontent.cdninstagram.com/p/1.jpg",
    });
    const withheld = graphWith(() =>
      Response.json({ error: { code: 100, message: "no" } }, { status: 400 }),
    );
    expect(
      await getInstagramUserProfile(withheld.graph, TOKEN, IGSID),
    ).toBeNull();
    const down = graphWith(() =>
      Response.json({ error: { code: 2 } }, { status: 500 }),
    );
    await expect(
      getInstagramUserProfile(down.graph, TOKEN, IGSID),
    ).rejects.toThrow();
    // A handle that is not one is not stored as one.
    const odd = graphWith(() =>
      Response.json({ name: " ", username: "<script>" }),
    );
    expect(await getInstagramUserProfile(odd.graph, TOKEN, IGSID)).toEqual({
      name: undefined,
      username: undefined,
      pictureUrl: undefined,
    });
  });

  test("downloads media and pictures only from Meta's hosts, without the token", async () => {
    const requests: { url: string; authorization?: string }[] = [];
    const fetchStub: MetaFetch = async (url, init) => {
      requests.push({
        url,
        authorization: (init?.headers as Record<string, string> | undefined)
          ?.authorization,
      });
      if (url.includes("gone")) return new Response(null, { status: 404 });
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/jpeg" },
      });
    };
    const downloaded = await downloadInstagramAttachment(
      "https://lookaside.fbsbx.com/ig/1.jpg",
      1024,
      fetchStub,
    );
    expect(downloaded.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(downloaded.contentType).toBe("image/jpeg");
    expect(requests[0]?.authorization).toBeUndefined();
    await expect(
      downloadInstagramAttachment("https://evil.test/1.jpg", 1024, fetchStub),
    ).rejects.toThrow("invalid file");
    await expect(
      downloadInstagramAttachment("https://cdn.fbsbx.com/1.jpg", 2, fetchStub),
    ).rejects.toThrow("exceeds the download limit");
    expect(requests).toHaveLength(2);

    expect(
      await downloadInstagramProfilePicture(
        { pictureUrl: "https://scontent.cdninstagram.com/p/1.jpg" },
        1024,
        fetchStub,
      ),
    ).toEqual(new Uint8Array([1, 2, 3]));
    expect(
      await downloadInstagramProfilePicture(null, 1024, fetchStub),
    ).toBeNull();
    expect(
      await downloadInstagramProfilePicture(
        { pictureUrl: "https://scontent.cdninstagram.com/gone.jpg" },
        1024,
        fetchStub,
      ),
    ).toBeNull();
    expect(
      await downloadInstagramProfilePicture(
        { pictureUrl: "https://evil.test/p.jpg" },
        1024,
        fetchStub,
      ),
    ).toBeNull();
  });
});
