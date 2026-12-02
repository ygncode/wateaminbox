import { describe, expect, test } from "bun:test";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import {
  type LineRawMessage,
  lineChatKind,
  lineChatMid,
  lineHistoryCursor,
  normalizeLineAccountStatus,
  normalizeLineDirectParticipant,
  normalizeLineMessage,
  normalizeLineSyncCheckpoint,
  parseLineHistoryCursor,
  sniffLineImageType,
} from "./normalize";

const SELF = `u${"a".repeat(32)}`;
const PEER = `u${"b".repeat(32)}`;
const GROUP = `c${"c".repeat(32)}`;
const ROOM = `r${"d".repeat(32)}`;
const SQUARE = `m${"e".repeat(32)}`;

const context = {
  companyId: "company-1",
  channelAccountId: "account-1",
  selfMid: SELF,
  receivedAt: "2026-12-01T10:00:00.000Z",
};

function raw(overrides: Partial<LineRawMessage> = {}): LineRawMessage {
  return {
    id: "1000",
    from: PEER,
    to: SELF,
    createdTime: 1_700_000_000_000,
    text: "hello",
    contentType: 0,
    ...overrides,
  };
}

type MessageEvent = Extract<NormalizedChannelEvent, { kind: "message.upsert" }>;

function only(events: NormalizedChannelEvent[]): MessageEvent {
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event?.kind !== "message.upsert") throw new Error("not a message");
  return event;
}

describe("LINE chat identity", () => {
  test("classifies user, group and room mids, and nothing else", () => {
    expect(lineChatKind(PEER)).toBe("direct");
    expect(lineChatKind(GROUP)).toBe("group");
    expect(lineChatKind(ROOM)).toBe("group");
    expect(lineChatKind(SQUARE)).toBeNull();
  });

  test("a 1:1 chat is the other person, whichever side sent", () => {
    expect(lineChatMid({ from: PEER, to: SELF }, SELF)).toBe(PEER);
    expect(lineChatMid({ from: SELF, to: PEER }, SELF)).toBe(PEER);
  });

  test("a group message belongs to the group, not to its sender", () => {
    expect(lineChatMid({ from: PEER, to: GROUP }, SELF)).toBe(GROUP);
    expect(lineChatMid({ from: SELF, to: ROOM }, SELF)).toBe(ROOM);
  });

  test("an open chat is not carried", () => {
    expect(lineChatMid({ from: PEER, to: SQUARE }, SELF)).toBeNull();
  });
});

describe("LINE message normalization", () => {
  test("an inbound 1:1 text names its sender and its chat", () => {
    const event = only(
      normalizeLineMessage(raw(), {
        ...context,
        names: new Map([[PEER, "Aye Aye"]]),
      }),
    );
    expect(event).toMatchObject({
      contractVersion: 1,
      eventId: "line:message:1000",
      companyId: "company-1",
      channelAccountId: "account-1",
      channel: "line",
      provider: "line_personal",
      providerOccurredAt: "2023-11-14T22:13:20.000Z",
      receivedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(event.payload).toMatchObject({
      conversation: {
        externalThreadId: PEER,
        clientThreadKey: `line:${PEER}`,
        kind: "direct",
      },
      externalMessageId: "1000",
      externalIdentityScope: `line-chat:${PEER}`,
      direction: "inbound",
      sender: {
        externalId: PEER,
        identityScope: "line-user",
        endpointKind: "person",
        displayName: "Aye Aye",
      },
      normalizedType: "text",
      textContent: "hello",
    });
    expect(event.payload.historySync).toBeUndefined();
  });

  test("a message this account sent is outbound and has no sender", () => {
    const event = only(
      normalizeLineMessage(raw({ from: SELF, to: PEER }), context),
    );
    expect(event.payload.direction).toBe("outbound");
    expect(event.payload.sender).toBeUndefined();
    expect(event.payload.conversation.externalThreadId).toBe(PEER);
  });

  test("a group message keeps the group as the thread and the member as sender", () => {
    const event = only(
      normalizeLineMessage(raw({ to: GROUP }), {
        ...context,
        names: new Map([[GROUP, "Support team"]]),
      }),
    );
    expect(event.payload.conversation).toEqual({
      externalThreadId: GROUP,
      clientThreadKey: `line:${GROUP}`,
      kind: "group",
      subject: "Support team",
    });
    expect(event.payload.externalIdentityScope).toBe(`line-chat:${GROUP}`);
    expect(event.payload.sender?.externalId).toBe(PEER);
  });

  test("a chat type this adapter does not carry produces nothing", () => {
    expect(normalizeLineMessage(raw({ to: SQUARE }), context)).toEqual([]);
    expect(normalizeLineMessage(raw({ id: "" }), context)).toEqual([]);
  });

  test("a reply points at the message it answers", () => {
    const event = only(
      normalizeLineMessage(raw({ relatedMessageId: "999" }), context),
    );
    expect(event.payload.replyToExternalMessageId).toBe("999");
  });

  test("an image carries the media the host already stored", () => {
    const event = only(
      normalizeLineMessage(raw({ contentType: 1, text: null }), {
        ...context,
        attachment: {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: "1000",
          status: "available",
          storageUri: "s3://whatsapp-media/company-1/photo.jpg",
          contentType: "image/jpeg",
          byteSize: 4,
        },
      }),
    );
    expect(event.payload.normalizedType).toBe("image");
    expect(event.payload.textContent).toBeUndefined();
    expect(event.payload.attachments).toEqual([
      {
        ordinal: 0,
        kind: "image",
        providerAttachmentId: "1000",
        status: "available",
        storageUri: "s3://whatsapp-media/company-1/photo.jpg",
        contentType: "image/jpeg",
        byteSize: 4,
      },
    ]);
  });

  test("an image without stored media is still a message: failed live, deferred in history", () => {
    const live = only(
      normalizeLineMessage(raw({ contentType: "IMAGE", text: null }), context),
    );
    expect(live.payload.attachments).toEqual([
      {
        ordinal: 0,
        kind: "image",
        providerAttachmentId: "1000",
        status: "failed",
        errorCode: "line_media_unavailable",
      },
    ]);
    const history = only(
      normalizeLineMessage(raw({ contentType: 1, text: null }), {
        ...context,
        historySync: true,
      }),
    );
    // Imported history brings most of its media later: that is a state to
    // wait in, not a failure.
    expect(history.payload.attachments).toEqual([
      {
        ordinal: 0,
        kind: "image",
        providerAttachmentId: "1000",
        status: "pending",
        errorCode: "line_history_media_deferred",
      },
    ]);
  });

  test("a message type outside v1 is kept as a labelled placeholder", () => {
    const event = only(
      normalizeLineMessage(raw({ contentType: 7, text: null }), context),
    );
    expect(event.payload.normalizedType).toBe("text");
    expect(event.payload.textContent).toBe("[Sticker]");
  });

  test("a sealed message that could not be opened says so", () => {
    const event = only(
      normalizeLineMessage(
        raw({
          text: null,
          chunks: ["a", "b"],
          contentMetadata: { e2eeVersion: "2" },
        }),
        { ...context, undecryptable: true },
      ),
    );
    expect(event.payload.textContent).toBe(
      "[Encrypted message could not be decrypted]",
    );
    expect(event.payload.providerMetadata).toEqual({
      line: { contentType: "NONE", sealed: true },
    });
  });

  test("history and live deliveries of one message use different event ids", () => {
    // The pipeline quarantines an event id reused with another payload, and
    // the two deliveries can legitimately differ (a name resolved later,
    // media fetched or not). The message row is deduplicated on its own id.
    const live = only(normalizeLineMessage(raw(), context));
    const history = only(
      normalizeLineMessage(raw(), { ...context, historySync: true }),
    );
    expect(history.eventId).not.toBe(live.eventId);
    expect(history.eventId).toStartWith("line:history:1000:");
    expect(history.payload.historySync).toBe(true);
    expect(history.payload.externalMessageId).toBe(
      live.payload.externalMessageId,
    );
    expect(history.payload.externalIdentityScope).toBe(
      live.payload.externalIdentityScope,
    );
  });

  test("the same history message twice is the same event", () => {
    const first = only(
      normalizeLineMessage(raw(), { ...context, historySync: true }),
    );
    const second = only(
      normalizeLineMessage(raw(), {
        ...context,
        historySync: true,
        receivedAt: "2026-12-02T10:00:00.000Z",
      }),
    );
    expect(second.eventId).toBe(first.eventId);
  });

  test("64-bit timestamps decoded as bigint or string are accepted", () => {
    const event = only(
      normalizeLineMessage(
        raw({
          createdTime: 1_700_000_000_000n,
          deliveredTime: "1700000000500",
        }),
        context,
      ),
    );
    expect(event.providerOccurredAt).toBe("2023-11-14T22:13:20.000Z");
    expect(event.payload.providerMetadata).toEqual({
      line: {
        contentType: "NONE",
        sealed: false,
        deliveredTime: 1_700_000_000_500,
      },
    });
  });
});

describe("LINE history cursor", () => {
  test("round-trips the delivered time and the message id", () => {
    const cursor = lineHistoryCursor(
      raw({ id: "12345678901234567890", deliveredTime: 1_700_000_000_500 }),
    );
    expect(cursor).toBe("1700000000500:12345678901234567890");
    // The id stays text: it does not fit in a double.
    expect(parseLineHistoryCursor(cursor)).toEqual({
      deliveredTime: 1_700_000_000_500,
      messageId: "12345678901234567890",
    });
  });

  test("falls back to the created time", () => {
    expect(lineHistoryCursor(raw())).toBe("1700000000000:1000");
  });

  test("refuses anything that is not a cursor", () => {
    expect(lineHistoryCursor(raw({ id: "local-1" }))).toBeNull();
    expect(lineHistoryCursor(raw({ createdTime: 0 }))).toBeNull();
    for (const value of [
      null,
      undefined,
      "",
      "abc",
      "1:",
      ":1",
      "1:2:3",
      "1:x",
    ]) {
      expect(parseLineHistoryCursor(value)).toBeNull();
    }
  });
});

describe("LINE sync checkpoints", () => {
  const checkpointContext = {
    companyId: "company-1",
    channelAccountId: "account-1",
    receivedAt: "2026-12-01T10:00:00.000Z",
  };

  test("records where older history resumes", () => {
    const event = normalizeLineSyncCheckpoint(PEER, checkpointContext, {
      status: "available",
      cursor: "1700000000000:1000",
    });
    expect(event.kind).toBe("sync.checkpoint");
    expect(event.payload).toEqual({
      conversation: {
        externalThreadId: PEER,
        clientThreadKey: `line:${PEER}`,
        kind: "direct",
      },
      status: "available",
      cursorOrAnchor: "1700000000000:1000",
    });
  });

  test("an unchanged checkpoint is the same event; a new request is not", () => {
    const checkpoint = { status: "exhausted" as const, cursor: null };
    const first = normalizeLineSyncCheckpoint(
      PEER,
      checkpointContext,
      checkpoint,
    );
    const repeat = normalizeLineSyncCheckpoint(
      PEER,
      { ...checkpointContext, receivedAt: "2026-12-02T10:00:00.000Z" },
      checkpoint,
    );
    expect(repeat.eventId).toBe(first.eventId);
    const requested = normalizeLineSyncCheckpoint(PEER, checkpointContext, {
      ...checkpoint,
      requestGeneration: 7,
    });
    expect(requested.eventId).not.toBe(first.eventId);
    expect(requested.payload).toMatchObject({
      status: "exhausted",
      requestGeneration: 7,
    });
  });

  test("a failed import carries a code and no cursor", () => {
    const event = normalizeLineSyncCheckpoint(GROUP, checkpointContext, {
      status: "failed",
      errorCode: "line_history_fetch_failed",
    });
    expect(event.payload).toMatchObject({
      status: "failed",
      errorCode: "line_history_fetch_failed",
    });
    expect(event.payload).not.toHaveProperty("cursorOrAnchor");
  });
});

describe("LINE participants and account status", () => {
  test("the other person of a 1:1 chat is an external participant", () => {
    const event = normalizeLineDirectParticipant(PEER, {
      companyId: "company-1",
      channelAccountId: "account-1",
      receivedAt: "2026-12-01T10:00:00.000Z",
      names: new Map([[PEER, "Aye Aye"]]),
    });
    expect(event.kind).toBe("participant.upsert");
    expect(event.payload).toMatchObject({
      conversation: { externalThreadId: PEER, kind: "direct" },
      endpoint: { externalId: PEER, displayName: "Aye Aye" },
      participantKind: "external",
      isSelf: false,
    });
  });

  test("a renamed contact is a new participant event, not a collision", () => {
    const base = {
      companyId: "company-1",
      channelAccountId: "account-1",
      receivedAt: "2026-12-01T10:00:00.000Z",
    };
    const unnamed = normalizeLineDirectParticipant(PEER, base);
    const named = normalizeLineDirectParticipant(PEER, {
      ...base,
      names: new Map([[PEER, "Aye Aye"]]),
    });
    expect(named.eventId).not.toBe(unnamed.eventId);
    expect(normalizeLineDirectParticipant(PEER, base).eventId).toBe(
      unnamed.eventId,
    );
  });

  test("a sign-out is reported with the provider's reason", () => {
    const event = normalizeLineAccountStatus(
      {
        companyId: "company-1",
        channelAccountId: "account-1",
        receivedAt: "2026-12-01T10:00:00.000Z",
      },
      "disconnected",
      "signed_out",
    );
    expect(event.kind).toBe("account.status");
    expect(event.payload).toEqual({
      status: "disconnected",
      providerStatus: "signed_out",
    });
  });
});

describe("LINE image type sniffing", () => {
  test("recognises the image types LINE delivers", () => {
    expect(sniffLineImageType(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe(
      "image/jpeg",
    );
    expect(sniffLineImageType(Uint8Array.of(0x89, 0x50, 0x4e, 0x47))).toBe(
      "image/png",
    );
    expect(sniffLineImageType(Uint8Array.of(0x47, 0x49, 0x46, 0x38))).toBe(
      "image/gif",
    );
    expect(
      sniffLineImageType(
        Uint8Array.of(
          0x52,
          0x49,
          0x46,
          0x46,
          0,
          0,
          0,
          0,
          0x57,
          0x45,
          0x42,
          0x50,
        ),
      ),
    ).toBe("image/webp");
  });

  test("answers nothing for bytes it does not know", () => {
    expect(sniffLineImageType(Uint8Array.of(1, 2, 3, 4))).toBeNull();
    expect(sniffLineImageType(new Uint8Array())).toBeNull();
  });
});
