import { describe, expect, test } from "bun:test";
import type { MessageEvent } from "../../../lib/nats/index.js";
import {
  HISTORY_MEDIA_NOT_FETCHED,
  linkedDeviceAttachmentState,
  linkedDeviceEventDownloadStatus,
} from "./attachment-state";
import { normalizeLinkedDeviceMessageEvent } from "./normalize";

function messageEvent(): MessageEvent {
  return {
    contractVersion: 1,
    eventId: "worker-event-1",
    type: "message",
    companyId: "11111111-1111-4111-8111-111111111111",
    connectionId: "22222222-2222-4222-8222-222222222222",
    timestamp: "2026-09-08T12:00:01.000Z",
    payload: {
      messageId: "provider-message-1",
      from: "6599999999:2@s.whatsapp.net",
      to: "6588888888@s.whatsapp.net",
      fromMe: false,
      content: "hello",
      messageType: "image",
      timestamp: "2026-09-08T12:00:00.000Z",
      mediaType: "image/jpeg",
      mediaSize: 42,
      mediaDirectPath: "/encrypted/provider/path",
      mediaKey: "secret-key-material",
    },
  };
}

describe("linked-device event normalization", () => {
  test("normalizes identity while excluding deferred-fetch secrets", () => {
    const event = normalizeLinkedDeviceMessageEvent(messageEvent());
    expect(event).toMatchObject({
      eventId: "worker-event-1",
      companyId: "11111111-1111-4111-8111-111111111111",
      channelAccountId: "22222222-2222-4222-8222-222222222222",
      channel: "whatsapp",
      provider: "whatsapp_linked_device",
      kind: "message.upsert",
      payload: {
        externalMessageId: "provider-message-1",
        externalIdentityScope: "linked-device-thread:6599999999@s.whatsapp.net",
        direction: "inbound",
        normalizedType: "image",
      },
    });
    expect(event.payload.sender?.externalId).toBe("6599999999@s.whatsapp.net");
    expect(event.payload.attachments?.[0]).toMatchObject({
      contentType: "image/jpeg",
      byteSize: 42,
      status: "failed",
      errorCode: HISTORY_MEDIA_NOT_FETCHED,
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("secret-key-material");
    expect(serialized).not.toContain("/encrypted/provider/path");
  });

  test("uses a deterministic fallback event identity", () => {
    const input = messageEvent();
    delete input.eventId;
    expect(normalizeLinkedDeviceMessageEvent(input).eventId).toBe(
      normalizeLinkedDeviceMessageEvent(input).eventId,
    );
  });
});

type MediaInput = Partial<
  Pick<
    MessageEvent["payload"],
    "mediaUrl" | "mediaDirectPath" | "mediaKey" | "mediaType" | "mediaSize"
  >
>;

function mediaEvent(media: MediaInput): MessageEvent {
  const base = messageEvent();
  const {
    mediaUrl: _url,
    mediaDirectPath: _path,
    mediaKey: _key,
    mediaType: _type,
    mediaSize: _size,
    ...payload
  } = base.payload;
  return { ...base, payload: { ...payload, ...media } };
}

function attachmentOf(media: MediaInput) {
  return normalizeLinkedDeviceMessageEvent(mediaEvent(media)).payload
    .attachments?.[0];
}

describe("linked-device attachment state in the normalized event", () => {
  test("stored media is available with its URL and no error", () => {
    const attachment = attachmentOf({
      mediaUrl: "s3://whatsapp-media/key",
      mediaType: "image/jpeg",
      mediaSize: 42,
    });
    expect(attachment).toMatchObject({
      status: "available",
      storageUri: "s3://whatsapp-media/key",
    });
    expect(attachment?.errorCode).toBeUndefined();
  });

  test("a deferred reference without a URL is terminal, never pending", () => {
    expect(
      attachmentOf({
        mediaDirectPath: "/v/t62.history",
        mediaKey: "a2V5",
        mediaType: "image/jpeg",
      }),
    ).toMatchObject({
      status: "failed",
      errorCode: HISTORY_MEDIA_NOT_FETCHED,
    });
    // Incomplete references and metadata-only media have nothing to fetch.
    for (const media of [
      { mediaDirectPath: "/v/t62.history" },
      { mediaKey: "a2V5" },
      { mediaType: "image/jpeg" },
    ]) {
      expect(attachmentOf(media)).toMatchObject({
        status: "failed",
        errorCode: HISTORY_MEDIA_NOT_FETCHED,
      });
    }
  });

  test("a URL wins over a deferred reference", () => {
    expect(
      attachmentOf({
        mediaUrl: "s3://whatsapp-media/key",
        mediaDirectPath: "/v/t62.history",
        mediaKey: "a2V5",
      })?.status,
    ).toBe("available");
  });

  test("an empty URL is no stored object", () => {
    const attachment = attachmentOf({ mediaUrl: "", mediaType: "image/png" });
    expect(attachment).toMatchObject({
      status: "failed",
      errorCode: HISTORY_MEDIA_NOT_FETCHED,
      contentType: "image/png",
    });
    expect(attachment?.storageUri).toBeUndefined();
  });

  test("a message without media has no attachment", () => {
    expect(attachmentOf({})).toBeUndefined();
  });
});

/**
 * The shadow mirror derives the attachment from the legacy row the message
 * handler stores: `media_url` is the event's URL and `media_download_status`
 * is `linkedDeviceEventDownloadStatus(payload)`. The normalized event must
 * land on the same status and error code for every media shape. (A failed
 * download is never in a message event; it arrives later as a download
 * response and is covered by `attachment-state.test.ts`.)
 */
describe("normalized event agrees with the shadow mirror", () => {
  const cases: Array<[string, MediaInput]> = [
    ["stored", { mediaUrl: "s3://whatsapp-media/a", mediaType: "image/jpeg" }],
    [
      "stored with reference",
      {
        mediaUrl: "s3://whatsapp-media/b",
        mediaDirectPath: "/p",
        mediaKey: "k",
      },
    ],
    ["deferred", { mediaDirectPath: "/p", mediaKey: "k", mediaSize: 9 }],
    ["path only", { mediaDirectPath: "/p" }],
    ["key only", { mediaKey: "k" }],
    ["type only", { mediaType: "audio/ogg" }],
    ["empty url", { mediaUrl: "", mediaType: "image/png" }],
  ];
  for (const [name, media] of cases) {
    test(name, () => {
      const payload = mediaEvent(media).payload;
      const legacyRow = {
        media_url: payload.mediaUrl || null,
        media_download_status: linkedDeviceEventDownloadStatus(payload),
        media_download_error: null,
      };
      const mirrored = linkedDeviceAttachmentState(legacyRow);
      const normalized = attachmentOf(media);
      expect(normalized?.status).toBe(mirrored.status);
      expect(normalized?.errorCode ?? null).toBe(mirrored.errorCode);
    });
  }
});
