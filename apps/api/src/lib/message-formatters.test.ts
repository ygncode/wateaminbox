import { describe, expect, test } from "bun:test";
import {
  buildInboundMessageMetadata,
  buildOutboundMediaColumns,
  buildQuotedMessageData,
  formatMessageForConversation,
  type MessageDbRow,
} from "./message-formatters";

const baseMessage = (overrides: Partial<MessageDbRow>): MessageDbRow => ({
  id: "00000000-0000-4000-8000-000000000001",
  message_id: "wa-message-id",
  contact_id: "00000000-0000-4000-8000-000000000002",
  whatsapp_connection_id: "00000000-0000-4000-8000-000000000003",
  from_me: false,
  sender_jid: "15551234567@s.whatsapp.net",
  sender_name: "Customer",
  sender_avatar_url: null,
  sent_by_user_id: null,
  message_type: "text",
  content: "Incoming reply",
  media_url: null,
  media_mime_type: null,
  media_size: null,
  media_direct_path: null,
  media_download_status: null,
  metadata: null,
  quoted_message_id: null,
  reply_to_message_id: null,
  is_forwarded: false,
  is_starred: false,
  deleted_by_sender: false,
  deleted_at: null,
  status: "delivered",
  timestamp: new Date("2026-01-01T00:01:00Z"),
  created_at: new Date("2026-01-01T00:01:00Z"),
  ...overrides,
});

describe("incoming reply formatting", () => {
  test("exposes the WhatsApp stanza ID using the shared Message field", () => {
    const formatted = formatMessageForConversation(
      baseMessage({}),
      new Map(),
      new Map(),
    );

    expect(formatted.whatsappMessageId).toBe("wa-message-id");
  });

  test("uses the original WhatsApp timestamp instead of the history import time", () => {
    const whatsappTimestamp = new Date("2026-01-15T09:01:17Z");
    const importedAt = new Date("2026-07-30T03:23:03Z");
    const imported = baseMessage({
      timestamp: whatsappTimestamp,
      created_at: importedAt,
    });

    const formatted = formatMessageForConversation(
      imported,
      new Map(),
      new Map(),
    );

    expect(formatted.createdAt).toEqual(whatsappTimestamp);
    expect(formatted.updatedAt).toEqual(importedAt);
  });

  test("hydrates the quoted message preview from its WhatsApp message ID", () => {
    const quoted = baseMessage({
      id: "00000000-0000-4000-8000-000000000010",
      message_id: "quoted-wa-id",
      from_me: true,
      sender_jid: null,
      sender_name: null,
      content: "Original outgoing message",
      timestamp: new Date("2026-01-01T00:00:00Z"),
      created_at: new Date("2026-01-01T00:00:00Z"),
    });
    const incoming = baseMessage({ quoted_message_id: "quoted-wa-id" });

    const formatted = formatMessageForConversation(
      incoming,
      new Map([["quoted-wa-id", buildQuotedMessageData(quoted)]]),
      new Map(),
    );

    expect(formatted.replyToMessageId).toBe("quoted-wa-id");
    expect(formatted.replyToMessage).toMatchObject({
      id: quoted.id,
      senderType: "user",
      content: "Original outgoing message",
    });
  });

  test("includes the team member identity for outbound messages", () => {
    const userId = "00000000-0000-4000-8000-000000000099";
    const outgoing = baseMessage({
      from_me: true,
      sent_by_user_id: userId,
      sender_jid: null,
    });

    const formatted = formatMessageForConversation(
      outgoing,
      new Map(),
      new Map(),
      new Map([[userId, "Aye Aye"]]),
      new Map([
        [
          userId,
          {
            avatarUrl: "https://example.com/aye-aye.jpg",
            gravatarUrl: "https://example.com/aye-aye-gravatar.jpg",
          },
        ],
      ]),
    );

    expect(formatted.sentByUserId).toBe(userId);
    expect(formatted.sentByUserName).toBe("Aye Aye");
    expect(formatted.sentByUserAvatarUrl).toBe(
      "https://example.com/aye-aye.jpg",
    );
    expect(formatted.sentByUserGravatarUrl).toBe(
      "https://example.com/aye-aye-gravatar.jpg",
    );
  });

  test("exposes valid media album metadata to the conversation client", () => {
    const formatted = formatMessageForConversation(
      baseMessage({
        message_type: "image",
        metadata: {
          mediaAlbumId: "album-parent",
          mediaAlbumIndex: 0,
          mediaAlbumCount: 13,
        },
      }),
      new Map(),
      new Map(),
    );

    expect(formatted.metadata).toMatchObject({
      mediaAlbumId: "album-parent",
      mediaAlbumIndex: 0,
      mediaAlbumCount: 13,
    });
  });
});

describe("send error formatting", () => {
  test("hands the stored error code to the client, without the internal detail", () => {
    const formatted = formatMessageForConversation(
      baseMessage({
        from_me: true,
        status: "pending",
        metadata: {
          error: "send_outcome_unknown",
          error_message: "telegram_send_outcome_unknown",
        },
      }),
      new Map(),
      new Map(),
    );

    expect(formatted.metadata.error).toBe("send_outcome_unknown");
    expect(JSON.stringify(formatted)).not.toContain(
      "telegram_send_outcome_unknown",
    );
  });

  test("adds no error to a message that has none", () => {
    const formatted = formatMessageForConversation(
      baseMessage({ metadata: { fileName: "a.pdf" } }),
      new Map(),
      new Map(),
    );

    expect("error" in formatted.metadata).toBe(false);
  });
});

describe("outbound media formatting", () => {
  test("persists album metadata alongside the media filename", () => {
    expect(
      buildOutboundMediaColumns({
        file_name: "holiday.jpg",
        mime_type: "image/jpeg",
        media_album_id: "3EB0000102030405FAFBFF",
        media_album_index: 2,
        media_album_count: 4,
      }),
    ).toEqual({
      media_mime_type: "image/jpeg",
      metadata: {
        fileName: "holiday.jpg",
        mediaAlbumId: "3EB0000102030405FAFBFF",
        mediaAlbumIndex: 2,
        mediaAlbumCount: 4,
      },
    });
  });
});

describe("contact card formatting", () => {
  test("stores normalized vCard details and returns them to the message UI", () => {
    const metadata = buildInboundMessageMetadata({
      messageType: "contact",
      content: "My Universe",
      contactCards: [
        {
          displayName: "My Universe",
          vcard:
            "BEGIN:VCARD\nFN:My Universe\nTEL;TYPE=CELL:+65 9123 4567\nEND:VCARD",
        },
      ],
    });
    const formatted = formatMessageForConversation(
      baseMessage({ message_type: "contact", metadata }),
      new Map(),
      new Map(),
    );

    expect(formatted.metadata.contactCards).toEqual([
      {
        displayName: "My Universe",
        phoneNumbers: [{ value: "+6591234567", label: "Cell" }],
      },
    ]);
  });
});

describe("media that has not been downloaded", () => {
  const pending = (overrides: Partial<MessageDbRow>) =>
    formatMessageForConversation(
      baseMessage({ message_type: "image", ...overrides }),
      new Map(),
      new Map(),
    ).metadata.mediaPending;

  test("a WhatsApp row is pending only while it can still be fetched", () => {
    expect(
      pending({ media_download_status: "pending", media_direct_path: "/v/1" }),
    ).toBe(true);
    expect(pending({ media_download_status: "pending" })).toBe(false);
    expect(
      pending({ media_download_status: "failed", media_direct_path: "/v/1" }),
    ).toBe(false);
  });

  test("a row of another channel is pending through its attachment's fetch", () => {
    const neutral = { whatsapp_connection_id: null };
    // Imported without its media, asked for, and failed in a way that may
    // pass: each of these still has an image to offer.
    for (const status of ["pending", "downloading", "failed"]) {
      expect(pending({ ...neutral, media_download_status: status })).toBe(true);
    }
    // Nothing was ever going to be fetched, or the provider said no for good.
    expect(pending({ ...neutral, media_download_status: null })).toBe(false);
    expect(
      pending({
        ...neutral,
        media_download_status: "completed",
        media_url: "s3://media/1",
      }),
    ).toBe(false);
  });
});
