import { expect, test } from "bun:test";
import type { TenantDatabase } from "@wateaminbox/database";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import { type Kysely, sql } from "kysely";
import { applyNormalizedChannelEvent } from "../channel-spine/application/event-processor.js";
import { createSpineTestTenant } from "../channel-spine/application/spine-test-tenant.js";
import { readStoredLineMedia } from "../channel-spine/providers/line-personal/ports.js";
import { requestChannelAttachmentFetch } from "./channel-attachment-fetch.service.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

type Attachment = NonNullable<
  Extract<
    NormalizedChannelEvent,
    { kind: "message.upsert" }
  >["payload"]["attachments"]
>[number];

/** An imported image message, as a history import delivers it. */
function historyImage(
  tenant: { companyId: string; accountId: string },
  eventId: string,
  attachment: Attachment,
): NormalizedChannelEvent {
  return {
    contractVersion: 1,
    eventId,
    companyId: tenant.companyId,
    channelAccountId: tenant.accountId,
    channel: "telegram",
    provider: "telegram_bot",
    kind: "message.upsert",
    providerOccurredAt: "2026-09-08T12:00:00.000Z",
    receivedAt: "2026-09-08T12:00:01.000Z",
    payload: {
      conversation: {
        externalThreadId: "chat-10",
        clientThreadKey: "telegram:chat-10:root",
        kind: "direct",
      },
      externalMessageId: "message-20",
      externalIdentityScope: "telegram:chat-10",
      direction: "inbound",
      sender: {
        externalId: "user-30",
        identityScope: "telegram:user",
        endpointKind: "person",
        displayName: "Ada",
      },
      normalizedType: "image",
      attachments: [attachment],
      historySync: true,
    },
  };
}

const deferred: Attachment = {
  ordinal: 0,
  kind: "image",
  providerAttachmentId: "file-1",
  status: "pending",
  errorCode: "line_history_media_deferred",
};

async function readState(tenantDb: Kysely<TenantDatabase>) {
  const row = await tenantDb
    .selectFrom("message_attachments as attachment")
    .innerJoin("messages as message", "message.id", "attachment.message_id")
    .select([
      "message.id as message_id",
      "attachment.status",
      "attachment.error_code",
      "attachment.storage_uri",
      "attachment.fetch_attempts",
      "message.media_url",
      "message.media_download_status",
      sql<boolean>`attachment.next_fetch_at = 'infinity'`.as("unscheduled"),
      sql<boolean>`attachment.next_fetch_at <= now()`.as("due"),
    ])
    .executeTakeFirstOrThrow();
  return row;
}

integration(
  "imported media waits unscheduled until someone asks for it",
  async () => {
    const tenant = await createSpineTestTenant("history-media");
    try {
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-1", deferred),
      );
      const imported = await readState(tenant.tenantDb);
      expect(imported).toMatchObject({
        status: "pending",
        error_code: "line_history_media_deferred",
        unscheduled: true,
        due: false,
        // What the inbox reads to say "not downloaded" rather than "gone".
        media_download_status: "pending",
        media_url: null,
      });

      expect(
        await requestChannelAttachmentFetch(
          tenant.companyId,
          imported.message_id,
        ),
      ).toEqual({ status: "downloading" });
      expect(await readState(tenant.tenantDb)).toMatchObject({
        status: "pending",
        unscheduled: false,
        due: true,
        media_download_status: "downloading",
      });

      // A repeat import says "not fetched yet" again. The request stands.
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-2", deferred),
      );
      expect(await readState(tenant.tenantDb)).toMatchObject({
        status: "pending",
        unscheduled: false,
        media_download_status: "downloading",
      });
    } finally {
      await tenant.drop();
    }
  },
  60_000,
);

integration(
  "a repeat import neither loses stored media nor reopens a final answer",
  async () => {
    const tenant = await createSpineTestTenant("history-media-repeat");
    try {
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-1", deferred),
      );
      // The repeat import had room for this image and brought it along.
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-2", {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: "file-1",
          status: "available",
          storageUri: "s3://media/company/photo.jpg",
          contentType: "image/jpeg",
          byteSize: 6,
        }),
      );
      const stored = await readState(tenant.tenantDb);
      expect(stored).toMatchObject({
        status: "available",
        error_code: null,
        storage_uri: "s3://media/company/photo.jpg",
        media_url: "s3://media/company/photo.jpg",
        media_download_status: "completed",
      });
      expect(
        await requestChannelAttachmentFetch(
          tenant.companyId,
          stored.message_id,
        ),
      ).toEqual({
        status: "completed",
        reference: "s3://media/company/photo.jpg",
      });

      // A later import that is out of budget for it must not undo that.
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-3", deferred),
      );
      expect(await readState(tenant.tenantDb)).toMatchObject({
        status: "available",
        storage_uri: "s3://media/company/photo.jpg",
        media_url: "s3://media/company/photo.jpg",
        media_download_status: "completed",
      });
    } finally {
      await tenant.drop();
    }
  },
  60_000,
);

integration(
  "media the provider no longer has is not asked for again",
  async () => {
    const tenant = await createSpineTestTenant("history-media-final");
    try {
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-1", deferred),
      );
      const { message_id: messageId } = await readState(tenant.tenantDb);
      await tenant.tenantDb
        .updateTable("message_attachments")
        .set({ status: "failed", error_code: "line_media_expired" })
        .execute();
      await tenant.tenantDb
        .updateTable("messages")
        .set({ media_download_status: null })
        .execute();

      expect(
        await requestChannelAttachmentFetch(tenant.companyId, messageId),
      ).toEqual({ status: "unavailable" });
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-2", deferred),
      );
      expect(await readState(tenant.tenantDb)).toMatchObject({
        status: "failed",
        error_code: "line_media_expired",
        media_download_status: null,
      });

      // A failure that may pass is another matter: asking starts it over.
      await tenant.tenantDb
        .updateTable("message_attachments")
        .set({
          status: "failed",
          error_code: "attachment_fetch_failed",
          fetch_attempts: 6,
        })
        .execute();
      expect(
        await requestChannelAttachmentFetch(tenant.companyId, messageId),
      ).toEqual({ status: "downloading" });
      expect(await readState(tenant.tenantDb)).toMatchObject({
        status: "pending",
        fetch_attempts: 0,
        due: true,
        media_download_status: "downloading",
      });

      // Signed out, nothing can fetch, and the caller is told so.
      await tenant.tenantDb
        .updateTable("channel_accounts")
        .set({ status: "disconnected" })
        .execute();
      await tenant.tenantDb
        .updateTable("message_attachments")
        .set({ status: "failed" })
        .execute();
      expect(
        await requestChannelAttachmentFetch(tenant.companyId, messageId),
      ).toEqual({ status: "offline" });
    } finally {
      await tenant.drop();
    }
  },
  60_000,
);

integration(
  "an import is told about media already held, wherever it is recorded",
  async () => {
    const tenant = await createSpineTestTenant("history-media-held");
    try {
      const target = {
        companyId: tenant.companyId,
        channelAccountId: tenant.accountId,
      };
      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-1", deferred),
      );
      // Nothing is held for a deferred image, nor for an unknown message.
      expect(
        (await readStoredLineMedia(target, ["message-20", "message-21"])).size,
      ).toBe(0);

      await applyNormalizedChannelEvent(
        tenant.tenantDb,
        historyImage(tenant, "history-2", {
          ordinal: 0,
          kind: "image",
          providerAttachmentId: "file-1",
          status: "available",
          storageUri: "s3://media/company/photo.jpg",
          contentType: "image/jpeg",
          byteSize: 6,
        }),
      );
      expect(
        (await readStoredLineMedia(target, ["message-20"])).get("message-20"),
      ).toEqual({
        storageUri: "s3://media/company/photo.jpg",
        contentType: "image/jpeg",
        byteSize: 6,
      });

      // An image sent from the inbox has its file on the message row and no
      // attachment row. It is held all the same, and must not be fetched back.
      await tenant.tenantDb.deleteFrom("message_attachments").execute();
      await tenant.tenantDb
        .updateTable("messages")
        .set({
          media_url: "s3://media/company/sent.jpg",
          media_mime_type: null,
          media_size: null,
        })
        .execute();
      expect(
        (await readStoredLineMedia(target, ["message-20"])).get("message-20"),
      ).toEqual({ storageUri: "s3://media/company/sent.jpg" });
    } finally {
      await tenant.drop();
    }
  },
  60_000,
);
