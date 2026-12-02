import { expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import { app } from "../app.js";
import { applyNormalizedChannelEvent } from "../channel-spine/application/event-processor.js";
import { createSpineTestTenant } from "../channel-spine/application/spine-test-tenant.js";
import { hashPassword } from "../lib/password.js";
import { uploadMedia } from "../lib/storage.js";
import {
  describeOutboundMedia,
  insertNeutralOutboundSend,
} from "./channel-outbound.service.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

// The smallest file that is still a JPEG to anything sniffing it.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

integration(
  "a sent image is recorded as attachment 0, the way a received one is",
  async () => {
    const tenant = await createSpineTestTenant("outbound-attachment");
    try {
      const conversation = await tenant.tenantDb
        .insertInto("conversations")
        .values({
          channel_account_id: tenant.accountId,
          client_thread_key: `telegram:${crypto.randomUUID()}`,
          kind: "direct",
          subject: null,
          legacy_contact_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const send = (input: {
        messageType: string;
        mediaUrl?: string;
        media?: Awaited<ReturnType<typeof describeOutboundMedia>>;
      }) =>
        tenant.tenantDb.transaction().execute((trx) =>
          insertNeutralOutboundSend(trx, {
            companyId: tenant.companyId,
            actorUserId: tenant.ownerId,
            contactId: null,
            conversationId: conversation.id,
            channelAccountId: tenant.accountId,
            content: "",
            caseId: null,
            idempotencyKey: crypto.randomUUID(),
            ...input,
          }),
        );
      const read = async (messageId: string) => ({
        message: await tenant.tenantDb
          .selectFrom("messages")
          .select(["media_url", "media_mime_type", "media_size"])
          .where("id", "=", messageId)
          .executeTakeFirstOrThrow(),
        attachments: await tenant.tenantDb
          .selectFrom("message_attachments")
          .select([
            "ordinal",
            "kind",
            "status",
            "storage_uri",
            "content_type",
            "byte_size",
            "error_code",
            sql<boolean>`fetch_lease_token IS NULL`.as("unclaimed"),
          ])
          .where("message_id", "=", messageId)
          .execute(),
      });

      const uploaded = await uploadMedia(
        JPEG,
        "image/jpeg",
        tenant.companyId,
        "photo.jpg",
      );
      const media = await describeOutboundMedia(
        uploaded.reference,
        tenant.companyId,
      );
      expect(media).toMatchObject({
        contentType: "image/jpeg",
        byteSize: JPEG.byteLength,
      });
      const image = await read(
        (
          await send({
            messageType: "image",
            mediaUrl: uploaded.reference,
            media,
          })
        ).messageId,
      );
      expect(image.attachments).toEqual([
        {
          ordinal: 0,
          kind: "image",
          // Already stored, so there is nothing for the fetch service to do.
          status: "available",
          storage_uri: uploaded.reference,
          content_type: "image/jpeg",
          byte_size: String(JPEG.byteLength),
          error_code: null,
          unclaimed: true,
        },
      ]);
      // The inbox reads the message row; it says the same thing.
      expect(image.message).toEqual({
        media_url: uploaded.reference,
        media_mime_type: "image/jpeg",
        media_size: JPEG.byteLength,
      });

      // A file that cannot be described is still sent, and still recorded.
      const missing = `${uploaded.reference}.gone`;
      const undescribed = await describeOutboundMedia(
        missing,
        tenant.companyId,
      );
      expect(undescribed).toEqual({});
      const bare = await read(
        (
          await send({
            messageType: "image",
            mediaUrl: missing,
            media: undescribed,
          })
        ).messageId,
      );
      expect(bare.attachments).toMatchObject([
        {
          status: "available",
          storage_uri: missing,
          content_type: null,
          byte_size: null,
        },
      ]);

      // Text carries no file, and gets no attachment.
      expect(
        (await read((await send({ messageType: "text" })).messageId))
          .attachments,
      ).toEqual([]);
    } finally {
      await sql`DELETE FROM public.channel_message_delivery_outbox
        WHERE company_id = ${tenant.companyId}::uuid`.execute(db);
      await tenant.drop();
    }
  },
  60_000,
);

integration(
  "an image sent from the inbox composer is recorded the same way",
  async () => {
    const tenant = await createSpineTestTenant("composer-attachment");
    try {
      const password = "correct horse battery staple";
      const owner = await db
        .updateTable("users")
        .set({
          password_hash: await hashPassword(password),
          email_verified_at: new Date(),
        })
        .where("id", "=", tenant.ownerId)
        .returning("email")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("company_members")
        .values({
          company_id: tenant.companyId,
          user_id: tenant.ownerId,
          role: "owner",
        })
        .execute();
      await db
        .insertInto("channel_spine_workspace_flags")
        .values({
          company_id: tenant.companyId,
          dual_write_enabled: true,
          dual_write_revision: "test",
          shadow_normalization_enabled: true,
          shadow_normalization_revision: "test",
          neutral_reads_enabled: true,
          neutral_read_revision: "test",
          write_authority: "neutral",
          write_authority_revision: "test",
          enabled_providers: sql<string[]>`ARRAY['telegram_bot']::text[]`,
          provider_enable_revision: "test",
          revision: "1",
          created_by: tenant.ownerId,
          updated_by: tenant.ownerId,
        })
        .execute();
      // The customer writes first, which is what opens the conversation and
      // the case a reply is sent on.
      await applyNormalizedChannelEvent(tenant.tenantDb, {
        contractVersion: 1,
        eventId: "event-1",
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
          normalizedType: "text",
          textContent: "can you send the photo?",
        },
      });
      const conversation = await tenant.tenantDb
        .selectFrom("conversations")
        .select("id")
        .executeTakeFirstOrThrow();
      const uploaded = await uploadMedia(
        JPEG,
        "image/jpeg",
        tenant.companyId,
        "photo.jpg",
      );

      const login = await app.request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: owner.email, password }),
      });
      expect(login.status).toBe(200);
      const { tokens } = (await login.json()) as {
        tokens: { accessToken: string };
      };
      const sent = await app.request(
        `/api/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens.accessToken}`,
            "x-company-id": tenant.companyId,
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            messageType: "image",
            mediaUrl: uploaded.reference,
          }),
        },
      );
      expect({ status: sent.status, body: await sent.text() }).toMatchObject({
        status: 202,
      });

      const message = await tenant.tenantDb
        .selectFrom("messages")
        .select(["id", "media_url", "media_mime_type", "media_size"])
        .where("conversation_id", "=", conversation.id)
        .where("direction", "=", "outbound")
        .executeTakeFirstOrThrow();
      expect(message).toMatchObject({
        media_url: uploaded.reference,
        media_mime_type: "image/jpeg",
        media_size: JPEG.byteLength,
      });
      expect(
        await tenant.tenantDb
          .selectFrom("message_attachments")
          .select([
            "ordinal",
            "kind",
            "status",
            "storage_uri",
            "content_type",
            "byte_size",
          ])
          .where("message_id", "=", message.id)
          .execute(),
      ).toEqual([
        {
          ordinal: 0,
          kind: "image",
          status: "available",
          storage_uri: uploaded.reference,
          content_type: "image/jpeg",
          byte_size: String(JPEG.byteLength),
        },
      ]);
    } finally {
      await sql`DELETE FROM public.channel_message_delivery_outbox
        WHERE company_id = ${tenant.companyId}::uuid`.execute(db);
      await db
        .deleteFrom("channel_spine_workspace_flags")
        .where("company_id", "=", tenant.companyId)
        .execute();
      await db
        .deleteFrom("company_members")
        .where("company_id", "=", tenant.companyId)
        .execute();
      await tenant.drop();
    }
  },
  60_000,
);
