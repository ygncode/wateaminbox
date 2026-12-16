import { db, getTenantSchemaName } from "@wateaminbox/database";
import { sql, type Transaction } from "kysely";
import { createLogger, formatError } from "../lib/logger.js";
import { broadcastToUsers } from "../lib/realtime.js";
import { CHANNEL_POLLERS, registerChannelPoller } from "./channel-poller.js";
import { DispatchPoller, type TickResult } from "./dispatch-poller.js";
import {
  resolveContactViewerIds,
  resolveConversationViewerIds,
} from "./message-broadcast.service.js";
import { getPushMessagePreview } from "./message-push-preview.js";
import { sendPushToUsers } from "./notification-delivery.service.js";
import { resolveIncomingMessageRecipients } from "./notification-recipient.service.js";
import type { TenantDatabase } from "./tenant.service.js";

interface ChannelDeliveryJob {
  company_id: string;
  channel_account_id: string;
  conversation_id: string;
  message_id: string;
  kind: "realtime" | "push";
}

const logger = createLogger("ChannelMessageDelivery");

export async function dispatchChannelMessageDelivery(
  kind?: ChannelDeliveryJob["kind"],
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const job = (
      await sql<ChannelDeliveryJob>`SELECT company_id, channel_account_id,
          conversation_id, message_id, kind
        FROM public.channel_message_delivery_outbox
        WHERE next_attempt_at <= statement_timestamp()
          AND (${kind ?? null}::text IS NULL OR kind = ${kind ?? null})
        ORDER BY next_attempt_at, created_at
        FOR UPDATE SKIP LOCKED LIMIT 1`.execute(trx)
    ).rows[0];
    if (!job) return 0;
    const tenant = trx.withSchema(
      getTenantSchemaName(job.company_id),
    ) as unknown as Transaction<TenantDatabase>;
    try {
      await deliver(job, tenant);
      await sql`DELETE FROM public.channel_message_delivery_outbox
        WHERE company_id = ${job.company_id}::uuid
          AND message_id = ${job.message_id}::uuid
          AND kind = ${job.kind}`.execute(trx);
    } catch (error) {
      await sql`UPDATE public.channel_message_delivery_outbox
        SET attempts = LEAST(attempts + 1, 30),
          next_attempt_at = statement_timestamp() + interval '1 second' *
            LEAST(300, power(2, LEAST(attempts + 1, 8)))
        WHERE company_id = ${job.company_id}::uuid
          AND message_id = ${job.message_id}::uuid
          AND kind = ${job.kind}`.execute(trx);
      logger.warn(
        { err: formatError(error), messageId: job.message_id, kind: job.kind },
        "Channel message delivery will retry",
      );
    }
    return 1;
  });
}

async function deliver(
  job: ChannelDeliveryJob,
  tenant: Transaction<TenantDatabase>,
): Promise<void> {
  const row = await tenant
    .selectFrom("messages as message")
    .innerJoin(
      "conversations as conversation",
      "conversation.id",
      "message.conversation_id",
    )
    .innerJoin(
      "channel_accounts as account",
      "account.id",
      "message.channel_account_id",
    )
    .select([
      "message.id",
      "message.external_message_id",
      "message.direction",
      "message.normalized_type",
      "message.text_content",
      "message.status",
      "message.timestamp",
      "message.deleted_by_sender",
      "message.sender_name",
      "message.metadata",
      "conversation.id as conversation_id",
      "conversation.subject",
      "conversation.legacy_contact_id",
      "account.id as account_id",
      "account.channel",
      "account.provider",
      "account.display_name as account_name",
    ])
    .where("message.id", "=", job.message_id)
    .where("conversation.id", "=", job.conversation_id)
    .where("account.id", "=", job.channel_account_id)
    .executeTakeFirst();
  if (!row || row.deleted_by_sender) return;

  const contactViewers = row.legacy_contact_id
    ? await resolveContactViewerIds(
        job.company_id,
        row.legacy_contact_id,
        tenant,
      )
    : [];
  const conversationViewers = await resolveConversationViewerIds(
    job.company_id,
    row.conversation_id,
    tenant,
  );
  const viewerIds = [...new Set([...contactViewers, ...conversationViewers])];
  if (job.kind === "realtime") {
    await broadcastToUsers(
      job.company_id,
      viewerIds,
      "channel_message:new",
      {
        message: {
          id: row.id,
          conversationId: row.conversation_id,
          channelAccountId: row.account_id,
          externalMessageId: row.external_message_id,
          direction: row.direction,
          messageType: row.normalized_type,
          textContent: row.text_content,
          status: row.status,
          senderName: row.sender_name,
          createdAt: row.timestamp,
          // Imported history refreshes open screens like any other message,
          // but a client must not ring or pop a notification for it.
          ...((row.metadata as { historySync?: unknown } | null)
            ?.historySync === true
            ? { historySync: true }
            : {}),
        },
        conversation: {
          id: row.conversation_id,
          // The inbox row that holds this thread when it is bridged to a
          // customer, so a client can link to `/chat/<row>?thread=<id>`.
          legacyContactId: row.legacy_contact_id,
          subject: row.subject,
          channel: row.channel,
          provider: row.provider,
          accountName: row.account_name,
        },
      },
      { requireDelivery: true },
    );
    return;
  }
  if (row.direction !== "inbound") return;
  const allowed = new Set(
    await resolveIncomingMessageRecipients({
      companyId: job.company_id,
      contactId: row.legacy_contact_id,
      conversationId: row.conversation_id,
      contactJid: "",
      fromMe: false,
      isHistorySync: false,
    }),
  );
  const recipients = viewerIds.filter((id) => allowed.has(id));
  if (recipients.length === 0) return;
  const push = await sendPushToUsers(job.company_id, recipients, {
    version: 1,
    type: "message",
    title: row.subject ?? row.sender_name ?? row.account_name ?? "New message",
    body: getPushMessagePreview(
      row.normalized_type ?? "text",
      row.text_content,
    ),
    tag: `channel-message-${row.id}`,
    actionUrl: `/chat/${row.legacy_contact_id ?? row.conversation_id}`,
    icon: "/apple-touch-icon.png",
    badge: "/favicon-96x96.png",
  });
  if (push.failed > 0) throw new Error("Channel message push delivery failed");
}

/**
 * One lane pass. An idle lane costs one non-locking read on the
 * `(kind, next_attempt_at, created_at)` due index instead of a transaction
 * with a locking claim; the claim runs only when a row is due, and the read
 * also tells the poller when the next retry becomes due.
 */
export async function runChannelMessageDeliveryLane(
  kind: ChannelDeliveryJob["kind"],
): Promise<TickResult> {
  // Autocommit read, as message-delivery-outbox's tickLane does.
  const next = (
    await sql<{ due_in_ms: number | string | null }>`SELECT
        EXTRACT(EPOCH FROM (min(next_attempt_at) - statement_timestamp())) * 1000
          AS due_in_ms
      FROM public.channel_message_delivery_outbox
      WHERE kind = ${kind}`.execute(db)
  ).rows[0]?.due_in_ms;
  if (next === null || next === undefined)
    return { worked: false, nextDueMs: null };
  const dueInMs = Number(next);
  if (dueInMs > 0) return { worked: false, nextDueMs: dueInMs };
  // A due job held by another replica is retried at the idle cadence.
  return { worked: (await dispatchChannelMessageDelivery(kind)) > 0 };
}

const lanes = {
  realtime: CHANNEL_POLLERS.deliveryRealtime,
  push: CHANNEL_POLLERS.deliveryPush,
} as const;

// Independent lanes: a push provider timeout cannot stall realtime.
const pollers = (["realtime", "push"] as const).map((kind) =>
  registerChannelPoller(
    lanes[kind],
    new DispatchPoller(
      () => runChannelMessageDeliveryLane(kind),
      (error) =>
        logger.warn(
          { err: formatError(error), kind },
          "Channel delivery polling failed",
        ),
    ),
  ),
);

export function initializeChannelMessageDelivery(): void {
  for (const poller of pollers) poller.start();
}

export async function shutdownChannelMessageDelivery(): Promise<void> {
  await Promise.all(pollers.map((poller) => poller.stop()));
}
