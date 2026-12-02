import { expect, test } from "bun:test";
import { db } from "@wateaminbox/database";
import { sql } from "kysely";
import { dispatchChannelMessageDelivery } from "./channel-message-delivery.service.js";
import { getSchemaName } from "./tenant.service.js";

const integration = process.env.RUN_DB_INTEGRATION === "1" ? test : test.skip;

integration(
  "a delivery whose query fails is backed off, not retried at the head of the lane",
  async () => {
    // A job outlives its workspace's tables: the schema is gone (here it never
    // existed), so the first statement of the delivery fails. That aborted the
    // surrounding transaction, the retry record was refused with it, and the
    // job stayed due - claimed again every second, ahead of everyone else's.
    const companyId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    try {
      await db
        .insertInto("companies")
        .values({
          id: companyId,
          name: "Delivery retry test",
          schema_name: getSchemaName(companyId),
          status: "active",
        })
        .execute();
      await sql`INSERT INTO public.channel_message_delivery_outbox
          (company_id, channel_account_id, conversation_id, message_id, kind,
           case_event, next_attempt_at)
        VALUES (${companyId}::uuid, ${crypto.randomUUID()}::uuid,
          ${crypto.randomUUID()}::uuid, ${messageId}::uuid, 'realtime', NULL,
          'epoch')`.execute(db);

      // Resolves: the failure belongs to the job, not to the poll. Another
      // poller sharing this database may take the job first, so the claim is
      // not asserted - what it leaves behind is.
      await dispatchChannelMessageDelivery("realtime");

      const job = (
        await sql<{ attempts: number; backed_off: boolean }>`
          SELECT attempts, next_attempt_at > statement_timestamp() AS backed_off
          FROM public.channel_message_delivery_outbox
          WHERE company_id = ${companyId}::uuid
            AND message_id = ${messageId}::uuid`.execute(db)
      ).rows[0];
      expect(job).toEqual({ attempts: 1, backed_off: true });
    } finally {
      await db.deleteFrom("companies").where("id", "=", companyId).execute();
    }
  },
  60_000,
);
