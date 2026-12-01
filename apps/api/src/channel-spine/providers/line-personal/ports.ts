import {
  LINE_PERSONAL_PROVIDER,
  type LineMediaInput,
  type LineSessionPorts,
  type LineSessionTarget,
  type LineStoragePort,
} from "@wateaminbox/adapter-line-personal";
import type { NormalizedChannelEvent } from "@wateaminbox/shared";
import {
  getPresignedUrl,
  resolveMediaKeyForCompany,
  uploadMedia,
} from "../../../lib/storage.js";
import {
  ChannelCredentialKeyError,
  readChannelCredential,
  storeChannelCredential,
} from "../../../services/channel-credential.service.js";
import { getTenantConnection } from "../../../services/tenant.service.js";
import { applyNormalizedChannelEvent } from "../../application/event-processor.js";

/**
 * The key a LINE session value is stored under.
 *
 * The client library reads and writes a handful of small values (auth token,
 * refresh token, sequence counter, Letter Sealing keys). Each is its own
 * encrypted credential rather than one blob, so a corrupted or oversized
 * value cannot take the whole session with it, and a rotation of one does not
 * rewrite the rest.
 */
function credentialKind(key: string): `line_personal:${string}` {
  return `line_personal:${key}`;
}

/**
 * A LINE session's storage, backed by the encrypted credential table.
 *
 * Values are JSON-encoded because the library stores numbers, strings and
 * records under the same interface and the credential table holds text.
 */
export function createLineStoragePort(
  target: LineSessionTarget,
): LineStoragePort {
  const tenantDb = () => getTenantConnection(target.companyId);
  return {
    async get(key) {
      const raw = await readLineCredential(target, key);
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        // A value this cannot parse is not usable as any of the shapes the
        // library expects; treat it as absent so the session re-registers
        // rather than starting half-configured.
        return undefined;
      }
    },
    async set(key, value) {
      await storeChannelCredential(
        tenantDb(),
        target.companyId,
        target.channelAccountId,
        credentialKind(key),
        JSON.stringify(value ?? null),
      );
    },
    async delete(key) {
      await tenantDb()
        .deleteFrom("channel_account_credentials")
        .where("channel_account_id", "=", target.channelAccountId)
        .where("credential_kind", "=", credentialKind(key))
        .execute();
    },
    async clear() {
      await tenantDb()
        .deleteFrom("channel_account_credentials")
        .where("channel_account_id", "=", target.channelAccountId)
        .where("credential_kind", "like", "line_personal:%")
        .execute();
    },
  };
}

async function readLineCredential(
  target: LineSessionTarget,
  key: string,
): Promise<string | null> {
  try {
    return await readChannelCredential(
      getTenantConnection(target.companyId),
      target.companyId,
      target.channelAccountId,
      credentialKind(key),
    );
  } catch (error) {
    // A key this process was started without is a deployment fault, not an
    // empty session: reporting it as "no session" would send the operator to
    // reconnect an account that is perfectly healthy.
    if (error instanceof ChannelCredentialKeyError) throw error;
    return null;
  }
}

/** Whether this process can open this account's stored session at all. */
export async function lineSessionIsReadable(
  target: LineSessionTarget,
): Promise<boolean> {
  return (await readLineCredential(target, "authToken")) !== null;
}

/**
 * Persist inbound media and answer the reference the inbox reads.
 *
 * The same storage the rest of the product uses, so a LINE image is served,
 * authorized and counted exactly like a WhatsApp one.
 */
export async function storeLineMedia(
  target: LineSessionTarget,
  media: LineMediaInput,
): Promise<{ storageUri: string }> {
  const uploaded = await uploadMedia(
    Buffer.from(media.data),
    media.mimeType,
    target.companyId,
    media.fileName,
  );
  return { storageUri: uploaded.reference };
}

/** Apply normalized LINE events through the one spine pipeline. */
export async function emitLineEvents(
  target: LineSessionTarget,
  events: readonly NormalizedChannelEvent[],
): Promise<void> {
  const tenantDb = getTenantConnection(target.companyId);
  for (const event of events) {
    try {
      await applyNormalizedChannelEvent(tenantDb, event);
    } catch (error) {
      // One unappliable event (a quarantined identity, a missing conversation
      // dependency) must not stop the rest of a page of history, and it must
      // not stop the session: the inbox records the failure and event retry
      // picks it up.
      if (
        error instanceof Error &&
        /event identity was reused|message_dependency_missing/.test(
          error.message,
        )
      ) {
        continue;
      }
      throw error;
    }
  }
}

export interface LineOutboundContext {
  chatMid: string;
  accountStatus: string;
  conversationId: string;
}

/**
 * Where one outbound LINE message is addressed.
 *
 * The conversation row is the authority for which chat a thread is, exactly
 * as it is for Telegram: the intent carries no provider address.
 */
export async function resolveLineOutboundContext(target: {
  companyId: string;
  channelAccountId: string;
  conversationId: string;
}): Promise<LineOutboundContext> {
  const tenantDb = getTenantConnection(target.companyId);
  const row = await tenantDb
    .selectFrom("conversations as conversation")
    .innerJoin(
      "channel_accounts as account",
      "account.id",
      "conversation.channel_account_id",
    )
    .select([
      "conversation.external_thread_id",
      "conversation.id as conversation_id",
      "account.status as account_status",
      "account.provider as provider",
    ])
    .where("conversation.id", "=", target.conversationId)
    .where("conversation.channel_account_id", "=", target.channelAccountId)
    .where("conversation.archived_at", "is", null)
    .where("account.archived_at", "is", null)
    .executeTakeFirst();
  if (
    !row ||
    row.provider !== LINE_PERSONAL_PROVIDER ||
    !row.external_thread_id
  ) {
    throw new Error("line_conversation_unavailable");
  }
  return {
    chatMid: row.external_thread_id,
    accountStatus: row.account_status,
    conversationId: row.conversation_id,
  };
}

/**
 * The bytes of an attachment this workspace stored.
 *
 * LINE uploads media rather than handing the provider a URL, so the transport
 * needs the file itself. A key from another company resolves to nothing,
 * which is what keeps one workspace's media out of another's outbound queue.
 */
export async function readLineOutboundMedia(
  companyId: string,
  attachment: Record<string, unknown> | undefined,
): Promise<{ data: Uint8Array; mimeType: string; fileName?: string }> {
  const storageUri =
    attachment && typeof attachment.storageUri === "string"
      ? attachment.storageUri
      : undefined;
  if (!storageUri) throw new Error("line_attachment_missing");
  const key = resolveMediaKeyForCompany(storageUri, companyId);
  const url = await getPresignedUrl(key, 5 * 60);
  const response = await fetch(url);
  if (!response.ok) throw new Error("line_attachment_missing");
  const data = new Uint8Array(await response.arrayBuffer());
  const mimeType =
    (attachment?.contentType as string | undefined) ||
    response.headers.get("content-type") ||
    "application/octet-stream";
  const fileName =
    typeof attachment?.fileName === "string" ? attachment.fileName : undefined;
  return { data, mimeType, ...(fileName ? { fileName } : {}) };
}

export type { LineSessionPorts };
