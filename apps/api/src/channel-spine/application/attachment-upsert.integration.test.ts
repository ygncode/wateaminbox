/**
 * `replaceAttachments` on a re-delivered `message.upsert`.
 *
 * - An attachment without a provider id (the WhatsApp linked-device shape:
 *   fetched on demand, never by the queue) keeps an `available` row - status,
 *   storage and error code - whatever non-`available` state a re-upsert
 *   carries; such a replay may refresh file name, type and size but never
 *   blanks them. Turning `available` clears a failed row's error code.
 * - An attachment with a provider id (Telegram/LINE fetch queue) keeps the
 *   transitions it had before that rule existed. The matrix below is the
 *   reference: it was produced by the previous expressions, and
 *   `ATTACHMENT_MATRIX_DUMP=1` prints what the current code yields so the two
 *   can be compared.
 */
import { describe, expect, test } from "bun:test";
import type {
  NormalizedAttachment,
  NormalizedChannelEvent,
} from "@wateaminbox/shared";
import { applyNormalizedChannelEvent } from "./event-processor.js";
import {
  createSpineTestTenant,
  type SpineTestTenant,
} from "./spine-test-tenant.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

let eventCounter = 0;

function upsert(
  tenant: SpineTestTenant,
  externalMessageId: string,
  attachment: NormalizedAttachment,
): Extract<NormalizedChannelEvent, { kind: "message.upsert" }> {
  eventCounter += 1;
  return {
    contractVersion: 1,
    eventId: `attachment-upsert-${externalMessageId}-${eventCounter}`,
    companyId: tenant.companyId,
    channelAccountId: tenant.accountId,
    channel: "telegram",
    provider: "telegram_bot",
    kind: "message.upsert",
    providerOccurredAt: "2026-09-08T12:00:00.000Z",
    receivedAt: "2026-09-08T12:00:01.000Z",
    payload: {
      conversation: {
        externalThreadId: "chat-1",
        clientThreadKey: "telegram:chat-1:root",
        kind: "direct",
      },
      externalMessageId,
      externalIdentityScope: "telegram:chat-1",
      direction: "inbound",
      sender: {
        externalId: "user-1",
        identityScope: "telegram:user",
        endpointKind: "person",
        displayName: "Ada",
      },
      normalizedType: "image",
      attachments: [attachment],
    },
  };
}

async function apply(
  tenant: SpineTestTenant,
  externalMessageId: string,
  attachment: NormalizedAttachment,
) {
  const result = await applyNormalizedChannelEvent(
    tenant.tenantDb,
    upsert(tenant, externalMessageId, attachment),
  );
  expect(result.outcome).toBe("applied");
}

async function row(tenant: SpineTestTenant, externalMessageId: string) {
  return tenant.tenantDb
    .selectFrom("message_attachments as a")
    .innerJoin("messages as m", "m.id", "a.message_id")
    .select([
      "a.status",
      "a.error_code",
      "a.storage_uri",
      "a.file_name",
      "a.byte_size",
      "a.content_type",
      "a.provider_attachment_id",
    ])
    .where("m.external_message_id", "=", externalMessageId)
    .where("a.ordinal", "=", 0)
    .executeTakeFirstOrThrow();
}

/** Settle an existing row the way a download or the fetch queue would. */
async function settle(
  tenant: SpineTestTenant,
  externalMessageId: string,
  values: {
    status: "pending" | "available" | "failed";
    storage_uri: string | null;
    error_code: string | null;
    byte_size: string | null;
    content_type: string | null;
  },
) {
  const message = await tenant.tenantDb
    .selectFrom("messages")
    .select("id")
    .where("external_message_id", "=", externalMessageId)
    .executeTakeFirstOrThrow();
  await tenant.tenantDb
    .updateTable("message_attachments")
    .set(values)
    .where("message_id", "=", message.id)
    .where("ordinal", "=", 0)
    .execute();
}

const AVAILABLE = {
  status: "available" as const,
  storage_uri: "s3://whatsapp-media/downloaded",
  error_code: null,
  byte_size: "2048",
  content_type: "image/jpeg",
};

describe("replaceAttachments", () => {
  integration(
    "an available row without a provider id survives any non-available re-upsert",
    async () => {
      const tenant = await createSpineTestTenant("attachment-upsert");
      try {
        const incoming: NormalizedAttachment[] = [
          { ordinal: 0, kind: "image", status: "pending" },
          {
            ordinal: 0,
            kind: "image",
            status: "failed",
            errorCode: "history_media_not_fetched",
          },
          {
            ordinal: 0,
            kind: "image",
            status: "failed",
            errorCode: "media_download_failed",
            contentType: "image/webp",
            byteSize: 7,
          },
          { ordinal: 0, kind: "image", status: "deleted" },
        ];
        for (const [index, attachment] of incoming.entries()) {
          const id = `no-provider-${index}`;
          await apply(tenant, id, {
            ordinal: 0,
            kind: "image",
            status: "failed",
            errorCode: "history_media_not_fetched",
          });
          expect(await row(tenant, id)).toMatchObject({
            status: "failed",
            error_code: "history_media_not_fetched",
            provider_attachment_id: null,
          });
          await settle(tenant, id, AVAILABLE);
          await apply(tenant, id, attachment);
          const stored = await row(tenant, id);
          expect(stored.status).toBe("available");
          expect(stored.storage_uri).toBe(AVAILABLE.storage_uri);
          expect(stored.error_code).toBeNull();
          // A replay that carries a type or size may refresh it; one that
          // carries none never blanks what the download recorded.
          expect(stored.content_type).toBe(
            attachment.contentType ?? AVAILABLE.content_type,
          );
          expect(stored.byte_size).toBe(
            attachment.byteSize?.toString() ?? AVAILABLE.byte_size,
          );
        }

        // An available re-upsert still replaces the row.
        await apply(tenant, "no-provider-0", {
          ordinal: 0,
          kind: "image",
          status: "available",
          storageUri: "s3://whatsapp-media/newer",
          contentType: "image/png",
          byteSize: 99,
        });
        expect(await row(tenant, "no-provider-0")).toMatchObject({
          status: "available",
          storage_uri: "s3://whatsapp-media/newer",
          content_type: "image/png",
          byte_size: "99",
        });

        // A row that is not available still takes the incoming state.
        await apply(tenant, "no-provider-fresh", {
          ordinal: 0,
          kind: "image",
          status: "failed",
          errorCode: "history_media_not_fetched",
        });
        await apply(tenant, "no-provider-fresh", {
          ordinal: 0,
          kind: "image",
          status: "failed",
          errorCode: "media_download_failed",
        });
        expect(await row(tenant, "no-provider-fresh")).toMatchObject({
          status: "failed",
          error_code: "media_download_failed",
        });
      } finally {
        await tenant.drop();
      }
    },
    60_000,
  );

  integration(
    "a failed row without a provider id becomes available without its error",
    async () => {
      const tenant = await createSpineTestTenant("attachment-upsert-upgrade");
      try {
        for (const errorCode of [
          "history_media_not_fetched",
          "media_download_failed",
        ]) {
          const id = `upgrade-${errorCode}`;
          await apply(tenant, id, {
            ordinal: 0,
            kind: "image",
            status: "failed",
            errorCode,
          });
          await apply(tenant, id, {
            ordinal: 0,
            kind: "image",
            status: "available",
            storageUri: "s3://whatsapp-media/late",
            contentType: "image/jpeg",
          });
          expect(await row(tenant, id)).toMatchObject({
            status: "available",
            error_code: null,
            storage_uri: "s3://whatsapp-media/late",
            content_type: "image/jpeg",
            provider_attachment_id: null,
          });
        }
      } finally {
        await tenant.drop();
      }
    },
    60_000,
  );

  integration(
    "a kept available row keeps its file name and type against empty metadata",
    async () => {
      const tenant = await createSpineTestTenant("attachment-upsert-meta");
      try {
        const incoming: NormalizedAttachment[] = [
          {
            ordinal: 0,
            kind: "document",
            status: "failed",
            errorCode: "history_media_not_fetched",
          },
          {
            ordinal: 0,
            kind: "document",
            status: "pending",
            fileName: "",
            contentType: "",
          },
        ];
        for (const [index, attachment] of incoming.entries()) {
          const id = `meta-${index}`;
          await apply(tenant, id, {
            ordinal: 0,
            kind: "document",
            status: "available",
            storageUri: "s3://whatsapp-media/doc",
            fileName: "report.pdf",
            contentType: "application/pdf",
          });
          await apply(tenant, id, attachment);
          expect(await row(tenant, id)).toMatchObject({
            status: "available",
            error_code: null,
            storage_uri: "s3://whatsapp-media/doc",
            file_name: "report.pdf",
            content_type: "application/pdf",
          });
        }
        // A replay that does carry a file name refreshes it.
        await apply(tenant, "meta-0", {
          ordinal: 0,
          kind: "document",
          status: "failed",
          errorCode: "history_media_not_fetched",
          fileName: "renamed.pdf",
        });
        expect((await row(tenant, "meta-0")).file_name).toBe("renamed.pdf");
      } finally {
        await tenant.drop();
      }
    },
    60_000,
  );

  integration(
    "rows with a provider id keep their fetch-queue transitions",
    async () => {
      const tenant = await createSpineTestTenant("attachment-upsert-queue");
      try {
        const existingStates = [
          {
            name: "pending",
            values: {
              status: "pending" as const,
              storage_uri: null,
              error_code: null,
              byte_size: "10",
              content_type: "image/jpeg",
            },
          },
          {
            name: "available",
            values: {
              status: "available" as const,
              storage_uri: "s3://media/fetched",
              error_code: null,
              byte_size: "10",
              content_type: "image/jpeg",
            },
          },
          {
            name: "failed",
            values: {
              status: "failed" as const,
              storage_uri: null,
              error_code: "attachment_gone",
              byte_size: "10",
              content_type: "image/jpeg",
            },
          },
        ];
        const incomingStates: Array<[string, Partial<NormalizedAttachment>]> = [
          ["pending", { status: "pending" }],
          [
            "pending+meta",
            { status: "pending", contentType: "image/png", byteSize: 20 },
          ],
          ["failed", { status: "failed" }],
          ["failed+code", { status: "failed", errorCode: "too_large" }],
          ["deleted", { status: "deleted" }],
        ];
        const results: Record<string, unknown> = {};
        let index = 0;
        for (const existing of existingStates) {
          for (const [incomingName, incoming] of incomingStates) {
            index += 1;
            const id = `queue-${index}`;
            await apply(tenant, id, {
              ordinal: 0,
              kind: "image",
              providerAttachmentId: `file-${index}`,
              status: "pending",
            });
            await settle(tenant, id, existing.values);
            await apply(tenant, id, {
              ordinal: 0,
              kind: "image",
              providerAttachmentId: `file-${index}`,
              status: "pending",
              ...incoming,
            });
            const stored = await row(tenant, id);
            results[`${existing.name} <- ${incomingName}`] = {
              status: stored.status,
              error_code: stored.error_code,
              storage_uri: stored.storage_uri,
              byte_size: stored.byte_size,
              content_type: stored.content_type,
            };
          }
        }
        if (process.env.ATTACHMENT_MATRIX_DUMP === "1") {
          console.log(JSON.stringify(results, null, 2));
        }
        expect(results).toEqual(QUEUE_MATRIX);
      } finally {
        await tenant.drop();
      }
    },
    60_000,
  );
});

const pending = (over: Record<string, unknown> = {}) => ({
  status: "pending",
  error_code: null,
  storage_uri: null,
  byte_size: null,
  content_type: null,
  ...over,
});

/**
 * Transitions of a provider-id row, as the expressions before the
 * preserve-available rule produced them (verified by running this matrix
 * against the previous `event-processor.ts`). Note that an available queue
 * row is kept only against `pending`; `failed`/`deleted` still apply, and an
 * incoming attachment without type or size clears them.
 */
const QUEUE_MATRIX: Record<string, unknown> = {
  "pending <- pending": pending(),
  "pending <- pending+meta": pending({
    byte_size: "20",
    content_type: "image/png",
  }),
  "pending <- failed": pending({ status: "failed" }),
  "pending <- failed+code": pending({
    status: "failed",
    error_code: "too_large",
  }),
  "pending <- deleted": pending({ status: "deleted" }),
  "available <- pending": pending({
    status: "available",
    storage_uri: "s3://media/fetched",
  }),
  "available <- pending+meta": pending({
    status: "available",
    storage_uri: "s3://media/fetched",
    byte_size: "20",
    content_type: "image/png",
  }),
  "available <- failed": pending({
    status: "failed",
    storage_uri: "s3://media/fetched",
  }),
  "available <- failed+code": pending({
    status: "failed",
    storage_uri: "s3://media/fetched",
    error_code: "too_large",
  }),
  "available <- deleted": pending({
    status: "deleted",
    storage_uri: "s3://media/fetched",
  }),
  "failed <- pending": pending({ error_code: "attachment_gone" }),
  "failed <- pending+meta": pending({
    error_code: "attachment_gone",
    byte_size: "20",
    content_type: "image/png",
  }),
  "failed <- failed": pending({
    status: "failed",
    error_code: "attachment_gone",
  }),
  "failed <- failed+code": pending({
    status: "failed",
    error_code: "too_large",
  }),
  "failed <- deleted": pending({
    status: "deleted",
    error_code: "attachment_gone",
  }),
};
