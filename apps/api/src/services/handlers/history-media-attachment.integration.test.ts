/**
 * WhatsApp history media in the channel-neutral attachment table.
 *
 * - The shadow mirror records deferred, never-downloaded media as
 *   `failed` + `history_media_not_fetched` rather than a `pending` row nothing
 *   would ever process.
 * - An on-demand download settles the mirror as well as the legacy row.
 * - A re-upsert (history re-import, reconciler sweep) never regresses the row.
 * - A row with a provider attachment id keeps its fetch-queue behaviour.
 * - The A2 marking script: dry-run, apply (ids saved first) and revert.
 *
 * `broadcastToContactViewers` is stubbed (no realtime server); `mock.module`
 * applies to this whole process, so the suite lives in its own file.
 */
import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  db,
  reconcileChannelSpineConcurrentIndexes,
} from "@wateaminbox/database";
import { sql } from "kysely";
import {
  DOWNLOAD_MIRROR_FAILED,
  HISTORY_MEDIA_NOT_FETCHED,
  LINKED_DEVICE_DOWNLOAD_FAILED,
  shadowLinkedDeviceLegacyMutation,
} from "../../channel-spine/providers/whatsapp-linked-device/shadow.js";
import type { DownloadResponseEvent } from "../../lib/nats/index.js";
import {
  readIdsFile,
  runHistoryMediaMarking,
} from "../../scripts/history-media-marking.js";
import {
  clearTenantConnection,
  createTenantSchema,
  getSchemaName,
  getTenantConnection,
} from "../tenant.service.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

mock.module("../message-broadcast.service.js", () => ({
  broadcastToContactViewers: () => Promise.resolve(),
}));

const { handleDownloadResponseEvent } = await import("./status-handlers.js");

interface Fixture {
  companyId: string;
  schemaName: string;
  connectionId: string;
  contactId: string;
}

async function withTenant(run: (fixture: Fixture) => Promise<void>) {
  const companyId = crypto.randomUUID();
  const schemaName = getSchemaName(companyId);
  const connectionId = crypto.randomUUID();
  const contactId = crypto.randomUUID();
  try {
    await db
      .insertInto("companies")
      .values({
        id: companyId,
        name: "History media test",
        schema_name: schemaName,
        status: "active",
      })
      .execute();
    await createTenantSchema(companyId);
    await reconcileChannelSpineConcurrentIndexes(db, schemaName);
    const tenantDb = getTenantConnection(companyId);
    await tenantDb
      .insertInto("whatsapp_connections")
      .values({
        id: connectionId,
        name: "Support line",
        phone_number: "60123456789",
        jid: "60123456789@s.whatsapp.net",
        status: "connected",
      })
      .execute();
    await tenantDb
      .insertInto("contacts")
      .values({
        id: contactId,
        whatsapp_connection_id: connectionId,
        jid: "60129999999@s.whatsapp.net",
        phone_number: "60129999999",
      })
      .execute();
    await run({ companyId, schemaName, connectionId, contactId });
  } finally {
    clearTenantConnection(companyId);
    await sql.raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).execute(db);
    await db.deleteFrom("companies").where("id", "=", companyId).execute();
  }
}

/** A history-sync image: deferred reference, no stored object. */
async function insertHistoryMedia(
  fixture: Fixture,
  overrides: { mediaUrl?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await getTenantConnection(fixture.companyId)
    .insertInto("messages")
    .values({
      id,
      whatsapp_connection_id: fixture.connectionId,
      contact_id: fixture.contactId,
      message_id: `wa-${id}`,
      from_me: false,
      message_type: "image",
      content: "",
      media_url: overrides.mediaUrl ?? null,
      media_mime_type: "image/jpeg",
      media_direct_path: "/v/t62.history",
      media_key: Buffer.from("k"),
      media_download_status: overrides.mediaUrl ? "completed" : "pending",
      timestamp: new Date("2026-06-01T12:00:00Z"),
    })
    .execute();
  return id;
}

async function mirror(fixture: Fixture, messageId: string): Promise<void> {
  const ok = await getTenantConnection(fixture.companyId)
    .transaction()
    .execute((trx) =>
      shadowLinkedDeviceLegacyMutation(
        trx,
        fixture.companyId,
        fixture.contactId,
        messageId,
      ),
    );
  expect(ok).toBe(true);
}

async function attachment(fixture: Fixture, messageId: string) {
  return getTenantConnection(fixture.companyId)
    .selectFrom("message_attachments")
    .select([
      "id",
      "status",
      "error_code",
      "storage_uri",
      "provider_attachment_id",
      "byte_size",
      "content_type",
    ])
    .where("message_id", "=", messageId)
    .where("ordinal", "=", 0)
    .executeTakeFirstOrThrow();
}

function response(
  fixture: Fixture,
  messageId: string,
  result: { mediaUrl: string } | { error: string },
): DownloadResponseEvent {
  return {
    contractVersion: 1,
    type: "download_response" as const,
    companyId: fixture.companyId,
    connectionId: fixture.connectionId,
    sessionId: fixture.connectionId,
    timestamp: new Date().toISOString(),
    payload:
      "mediaUrl" in result
        ? {
            messageId,
            success: true,
            mediaUrl: result.mediaUrl,
            mediaSize: 2048,
          }
        : { messageId, success: false, error: result.error },
  };
}

async function setDownloading(fixture: Fixture, messageId: string) {
  await getTenantConnection(fixture.companyId)
    .updateTable("messages")
    .set({ media_download_status: "downloading" })
    .where("id", "=", messageId)
    .execute();
}

describe("history media attachment state", () => {
  integration(
    "mirrors never-downloaded history media as terminal, and a re-upsert keeps it",
    () =>
      withTenant(async (fixture) => {
        const messageId = await insertHistoryMedia(fixture);
        await mirror(fixture, messageId);
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "failed",
          error_code: HISTORY_MEDIA_NOT_FETCHED,
          storage_uri: null,
          provider_attachment_id: null,
        });
        // History re-import / reconciler sweep: still not pending.
        await mirror(fixture, messageId);
        expect((await attachment(fixture, messageId)).status).toBe("failed");
        expect((await attachment(fixture, messageId)).error_code).toBe(
          HISTORY_MEDIA_NOT_FETCHED,
        );
        // Already-downloaded media mirrors as available.
        const downloaded = await insertHistoryMedia(fixture, {
          mediaUrl: "s3://whatsapp-media/done",
        });
        await mirror(fixture, downloaded);
        expect(await attachment(fixture, downloaded)).toMatchObject({
          status: "available",
          error_code: null,
          storage_uri: "s3://whatsapp-media/done",
        });
      }),
    60_000,
  );

  integration(
    "a successful download upgrades the mirror; a re-upsert or late failure never takes it back",
    () =>
      withTenant(async (fixture) => {
        const messageId = await insertHistoryMedia(fixture);
        await mirror(fixture, messageId);
        await setDownloading(fixture, messageId);
        await handleDownloadResponseEvent(
          response(fixture, messageId, {
            mediaUrl: "s3://whatsapp-media/fetched",
          }),
        );
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "available",
          error_code: null,
          storage_uri: "s3://whatsapp-media/fetched",
        });

        // A late failure is ignored for the legacy row and the mirror alike.
        await handleDownloadResponseEvent(
          response(fixture, messageId, { error: "late" }),
        );
        expect((await attachment(fixture, messageId)).status).toBe("available");

        expect((await attachment(fixture, messageId)).byte_size).toBe("2048");

        // A re-upsert from a stale copy (no URL, size or type) must not hide
        // the media nor blank what the download recorded.
        const tenantDb = getTenantConnection(fixture.companyId);
        await tenantDb
          .updateTable("messages")
          .set({
            media_url: null,
            media_size: null,
            media_mime_type: null,
            media_download_status: "pending",
          })
          .where("id", "=", messageId)
          .execute();
        await mirror(fixture, messageId);
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "available",
          storage_uri: "s3://whatsapp-media/fetched",
          byte_size: "2048",
          content_type: "image/jpeg",
        });
      }),
    60_000,
  );

  integration(
    "a failed download marks the mirror failed and keeps the legacy update",
    () =>
      withTenant(async (fixture) => {
        const messageId = await insertHistoryMedia(fixture);
        await mirror(fixture, messageId);
        await setDownloading(fixture, messageId);
        await handleDownloadResponseEvent(
          response(fixture, messageId, { error: "media expired" }),
        );
        const legacy = await getTenantConnection(fixture.companyId)
          .selectFrom("messages")
          .select(["media_download_status", "media_download_error"])
          .where("id", "=", messageId)
          .executeTakeFirstOrThrow();
        expect(legacy).toEqual({
          media_download_status: "failed",
          media_download_error: "media expired",
        });
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "failed",
          error_code: LINKED_DEVICE_DOWNLOAD_FAILED,
        });
        // Re-upsert keeps the failure; it never returns to pending.
        await mirror(fixture, messageId);
        expect((await attachment(fixture, messageId)).status).toBe("failed");

        // A retry that then succeeds upgrades it.
        await setDownloading(fixture, messageId);
        await handleDownloadResponseEvent(
          response(fixture, messageId, {
            mediaUrl: "s3://whatsapp-media/retry",
          }),
        );
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "available",
          storage_uri: "s3://whatsapp-media/retry",
        });
      }),
    60_000,
  );

  integration(
    "a mirror that cannot record a download is journalled; the legacy settlement commits",
    () =>
      withTenant(async (fixture) => {
        const messageId = await insertHistoryMedia(fixture);
        await mirror(fixture, messageId);
        await setDownloading(fixture, messageId);
        const tenantDb = getTenantConnection(fixture.companyId);
        // Make every attachment update fail, as a lock timeout would.
        const attachments = `"${fixture.schemaName}".message_attachments`;
        await sql
          .raw(`CREATE FUNCTION "${fixture.schemaName}".refuse_update()
            RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'simulated mirror failure'; END $$;
            CREATE TRIGGER refuse_update BEFORE UPDATE ON ${attachments}
            FOR EACH ROW EXECUTE FUNCTION "${fixture.schemaName}".refuse_update();`)
          .execute(db);

        await handleDownloadResponseEvent(
          response(fixture, messageId, {
            mediaUrl: "s3://whatsapp-media/drifted",
          }),
        );
        const legacy = await tenantDb
          .selectFrom("messages")
          .select(["media_url", "media_download_status"])
          .where("id", "=", messageId)
          .executeTakeFirstOrThrow();
        expect(legacy).toEqual({
          media_url: "s3://whatsapp-media/drifted",
          media_download_status: "completed",
        });
        expect((await attachment(fixture, messageId)).status).toBe("failed");
        const journal = await tenantDb
          .selectFrom("channel_spine_reconciliation_journal")
          .select(["kind", "legacy_table", "error_code", "status"])
          .where("legacy_id", "=", messageId)
          .execute();
        expect(journal).toEqual([
          {
            kind: "message",
            legacy_table: "messages",
            error_code: DOWNLOAD_MIRROR_FAILED,
            status: "pending",
          },
        ]);

        // What the reconciler does with that journal row: re-mirror the
        // message from its settled legacy row.
        await sql
          .raw(`DROP TRIGGER refuse_update ON ${attachments}`)
          .execute(db);
        await mirror(fixture, messageId);
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "available",
          storage_uri: "s3://whatsapp-media/drifted",
          error_code: null,
        });
      }),
    60_000,
  );

  integration(
    "a row with a provider attachment id keeps its queue state on re-upsert and download",
    () =>
      withTenant(async (fixture) => {
        const messageId = await insertHistoryMedia(fixture);
        await mirror(fixture, messageId);
        const tenantDb = getTenantConnection(fixture.companyId);
        // Simulate a provider-id (fetch queue) row on the same slot.
        await tenantDb
          .updateTable("message_attachments")
          .set({
            provider_attachment_id: "file-queue-1",
            status: "pending",
            error_code: null,
          })
          .where("message_id", "=", messageId)
          .execute();
        await mirror(fixture, messageId);
        expect(await attachment(fixture, messageId)).toMatchObject({
          status: "pending",
          error_code: null,
          provider_attachment_id: "file-queue-1",
        });
        await setDownloading(fixture, messageId);
        await handleDownloadResponseEvent(
          response(fixture, messageId, { error: "nope" }),
        );
        expect((await attachment(fixture, messageId)).status).toBe("pending");
      }),
    60_000,
  );
});

describe("mark-history-media-unavailable", () => {
  integration(
    "dry-run counts, apply saves ids before marking, revert restores exactly those ids",
    () =>
      withTenant(async (fixture) => {
        const tenantDb = getTenantConnection(fixture.companyId);
        // Two legacy-era rows written as pending by the old mirror code.
        const stale = [
          await insertHistoryMedia(fixture),
          await insertHistoryMedia(fixture),
        ];
        for (const id of stale) await mirror(fixture, id);
        await tenantDb
          .updateTable("message_attachments")
          .set({ status: "pending", error_code: null })
          .where("message_id", "in", stale)
          .execute();
        // Not eligible: legacy has a stored object; provider-id queue row.
        const downloaded = await insertHistoryMedia(fixture, {
          mediaUrl: "s3://whatsapp-media/ok",
        });
        await mirror(fixture, downloaded);
        await tenantDb
          .updateTable("message_attachments")
          .set({ status: "pending" })
          .where("message_id", "=", downloaded)
          .execute();
        const queued = await insertHistoryMedia(fixture);
        await mirror(fixture, queued);
        await tenantDb
          .updateTable("message_attachments")
          .set({ status: "pending", provider_attachment_id: "file-q" })
          .where("message_id", "=", queued)
          .execute();
        // Not eligible: the neutral row already holds an object.
        const stored = await insertHistoryMedia(fixture);
        await mirror(fixture, stored);
        await tenantDb
          .updateTable("message_attachments")
          .set({ status: "pending", storage_uri: "s3://whatsapp-media/kept" })
          .where("message_id", "=", stored)
          .execute();
        // Not eligible: not a WhatsApp linked-device message.
        const foreign = await insertHistoryMedia(fixture);
        await mirror(fixture, foreign);
        await tenantDb
          .updateTable("message_attachments")
          .set({ status: "pending", error_code: null })
          .where("message_id", "=", foreign)
          .execute();
        await tenantDb
          .updateTable("messages")
          .set({ whatsapp_connection_id: null })
          .where("id", "=", foreign)
          .execute();

        const schemas = [fixture.schemaName];
        const lines: string[] = [];
        const log = (line: string) => lines.push(line);
        const dry = await runHistoryMediaMarking(db, {
          mode: "dry-run",
          schemas,
          log,
        });
        expect(dry.perSchema).toEqual({ [fixture.schemaName]: 2 });
        expect((await attachment(fixture, stale[0]!)).status).toBe("pending");

        const dir = mkdtempSync(join(tmpdir(), "history-media-"));
        try {
          const idsFile = join(dir, "ids.json");
          const applied = await runHistoryMediaMarking(db, {
            mode: "apply",
            idsFile,
            schemas,
            batchSize: 1,
            log,
          });
          expect(applied.total).toBe(2);
          expect(statSync(idsFile).mode & 0o777).toBe(0o600);
          const saved = readIdsFile(idsFile);
          const staleIds = await Promise.all(
            stale.map(async (id) => (await attachment(fixture, id)).id),
          );
          expect([...saved.schemas[fixture.schemaName]!].sort()).toEqual(
            [...staleIds].sort(),
          );
          for (const id of stale) {
            expect(await attachment(fixture, id)).toMatchObject({
              status: "failed",
              error_code: HISTORY_MEDIA_NOT_FETCHED,
            });
          }
          expect((await attachment(fixture, downloaded)).status).toBe(
            "pending",
          );
          expect((await attachment(fixture, queued)).status).toBe("pending");
          expect((await attachment(fixture, stored)).status).toBe("pending");
          expect((await attachment(fixture, foreign)).status).toBe("pending");
          expect(applied.remaining).toEqual({});

          // Idempotent: nothing left, and an existing id file is protected.
          await expect(
            runHistoryMediaMarking(db, {
              mode: "apply",
              idsFile,
              schemas,
              log,
            }),
          ).rejects.toThrow("already exists");
          expect(
            (
              await runHistoryMediaMarking(db, {
                mode: "dry-run",
                schemas,
                log,
              })
            ).total,
          ).toBe(0);

          // A download upgraded one row meanwhile: revert must keep it.
          await tenantDb
            .updateTable("message_attachments")
            .set({ status: "available", error_code: null })
            .where("message_id", "=", stale[1]!)
            .execute();
          // A mistyped --schema fails instead of reverting nothing.
          await expect(
            runHistoryMediaMarking(db, {
              mode: "revert",
              idsFile,
              schemas: [`${fixture.schemaName}x`],
              log,
            }),
          ).rejects.toThrow("not in");
          const reverted = await runHistoryMediaMarking(db, {
            mode: "revert",
            idsFile,
            log,
          });
          expect(reverted.total).toBe(1);
          expect(reverted.skipped).toBe(1);
          expect(await attachment(fixture, stale[0]!)).toMatchObject({
            status: "pending",
            error_code: null,
          });
          expect((await attachment(fixture, stale[1]!)).status).toBe(
            "available",
          );
          // No message content or media references are ever logged.
          const output = lines.join("\n");
          expect(output).not.toContain("s3://");
          expect(output).not.toContain("/v/t62");
          expect(readFileSync(idsFile, "utf8")).not.toContain("s3://");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    60_000,
  );
});
