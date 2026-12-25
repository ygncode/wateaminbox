import {
  buildWhatsAppTemplateMessage,
  listWhatsAppTemplates,
  MetaGraphError,
  type WhatsAppTemplate,
  type WhatsAppTemplateInput,
  WhatsAppTemplateInputError,
} from "@wateaminbox/adapter-meta";
import type { TenantDatabase } from "@wateaminbox/database";
import type { Kysely } from "kysely";
import { META_ACCESS_TOKEN_CREDENTIAL } from "../channel-spine/providers/meta/config.js";
import { metaGraph } from "../channel-spine/providers/meta/modules.js";
import { markMetaTokenInvalid } from "../channel-spine/providers/meta/shared.js";
import {
  ChannelCredentialKeyError,
  readChannelCredential,
} from "./channel-credential.service.js";
import { META_PROVIDER } from "./meta-account.service.js";

/** A refusal a route answers with as it is. */
export class ChannelTemplateError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 502 | 503,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ChannelTemplateError";
  }
}

/**
 * How long a business account's template list is reused.
 *
 * Templates change when someone edits them in WhatsApp Manager and Meta
 * re-approves them, which takes minutes at best. A short cache keeps a
 * picker that is opened and closed from spending Graph rate limit, and a
 * send always re-reads when the cached list does not hold what it names.
 */
const TEMPLATE_CACHE_TTL_MS = 60_000;
const TEMPLATE_CACHE_MAX_ACCOUNTS = 500;
const templateCache = new Map<
  string,
  { at: number; templates: WhatsAppTemplate[] }
>();

/** Exported for tests. */
export function clearWhatsAppTemplateCache(): void {
  templateCache.clear();
}

interface TemplateAccount {
  id: string;
  companyId: string;
  wabaId: string;
  accessToken: string;
}

async function resolveAccount(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
  accountId: string,
): Promise<TemplateAccount> {
  const account = await tenantDb
    .selectFrom("channel_accounts")
    .select(["id", "channel", "provider", "status", "provider_metadata"])
    .where("id", "=", accountId)
    .where("archived_at", "is", null)
    .executeTakeFirst();
  if (!account) {
    throw new ChannelTemplateError(
      404,
      "Channel account not found",
      "NOT_FOUND",
    );
  }
  if (account.provider !== META_PROVIDER || account.channel !== "whatsapp") {
    throw new ChannelTemplateError(
      400,
      "This channel does not use message templates",
      "TEMPLATES_UNSUPPORTED",
    );
  }
  if (!metaGraph) {
    throw new ChannelTemplateError(
      503,
      "This channel is not set up on this server",
      "META_NOT_CONFIGURED",
    );
  }
  if (account.status !== "connected") {
    throw new ChannelTemplateError(
      409,
      "This channel account is not connected",
      "ACCOUNT_NOT_CONNECTED",
    );
  }
  const wabaId = account.provider_metadata?.wabaId;
  if (typeof wabaId !== "string" || !/^\d{5,32}$/.test(wabaId)) {
    throw new ChannelTemplateError(
      409,
      "This account has no WhatsApp Business Account on record. Connect it again with its IDs and access token; its conversations are kept.",
      "ACCOUNT_INCOMPLETE",
    );
  }
  let accessToken: string | null;
  try {
    accessToken = await readChannelCredential(
      tenantDb,
      companyId,
      account.id,
      META_ACCESS_TOKEN_CREDENTIAL,
    );
  } catch (error) {
    if (!(error instanceof ChannelCredentialKeyError)) throw error;
    accessToken = null;
  }
  if (!accessToken) {
    throw new ChannelTemplateError(
      503,
      "Channel credentials are unavailable",
      "CREDENTIAL_UNAVAILABLE",
    );
  }
  return { id: account.id, companyId, wabaId, accessToken };
}

async function fetchTemplates(
  account: TemplateAccount,
  fresh: boolean,
  /**
   * Ask Meta for one template by name instead of the account's first pages.
   * How a template beyond those pages is found; never cached.
   */
  name?: string,
): Promise<WhatsAppTemplate[]> {
  const cached = templateCache.get(account.id);
  if (
    !name &&
    !fresh &&
    cached &&
    Date.now() - cached.at < TEMPLATE_CACHE_TTL_MS
  ) {
    return cached.templates;
  }
  let templates: WhatsAppTemplate[];
  try {
    // `metaGraph` was checked by resolveAccount.
    templates = await listWhatsAppTemplates(
      metaGraph!,
      account.accessToken,
      account.wabaId,
      name ? { name } : {},
    );
  } catch (error) {
    if (error instanceof MetaGraphError && error.kind === "http") {
      if (error.tokenInvalid) {
        await markMetaTokenInvalid(
          { companyId: account.companyId, channelAccountId: account.id },
          account.accessToken,
        );
        throw new ChannelTemplateError(
          409,
          "Meta rejected this account's access token. Connect the account again with a new access token; its conversations are kept.",
          "META_TOKEN_INVALID",
        );
      }
      if (error.rateLimited) {
        throw new ChannelTemplateError(
          503,
          "Meta is rate limiting this app right now. Try again in a few minutes.",
          "META_RATE_LIMITED",
        );
      }
      if (!error.serverFault) {
        throw new ChannelTemplateError(
          409,
          "Meta refused to list this account's templates. The access token needs the whatsapp_business_management permission.",
          "META_REQUEST_REFUSED",
        );
      }
    }
    throw new ChannelTemplateError(
      502,
      "Meta could not be reached. Try again in a moment.",
      "META_UNAVAILABLE",
    );
  }
  if (name) return templates;
  if (templateCache.size >= TEMPLATE_CACHE_MAX_ACCOUNTS) {
    // Oldest first: a Map iterates in insertion order.
    const oldest = templateCache.keys().next().value;
    if (oldest !== undefined) templateCache.delete(oldest);
  }
  templateCache.delete(account.id);
  templateCache.set(account.id, { at: Date.now(), templates });
  return templates;
}

/** The approved templates of a WhatsApp Business account. */
export async function listAccountTemplates(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
  accountId: string,
): Promise<WhatsAppTemplate[]> {
  return fetchTemplates(
    await resolveAccount(tenantDb, companyId, accountId),
    false,
  );
}

export interface PreparedTemplateSend {
  /** The `template` object of the Cloud API send request. */
  template: Record<string, unknown>;
  /** What the customer will read, stored as the message's text. */
  previewText: string;
  name: string;
  language: string;
}

/**
 * Turn "send template X with these values" into a send the adapter can make.
 *
 * The template is looked up on Meta's side, never taken from the request: a
 * request names a template and fills its variables, and everything else -
 * the text, the buttons, whether it is approved - is what Meta holds. That is
 * also what makes the stored message say what was actually sent.
 */
export async function prepareTemplateSend(
  tenantDb: Kysely<TenantDatabase>,
  companyId: string,
  accountId: string,
  input: { name: string; language: string } & WhatsAppTemplateInput,
): Promise<PreparedTemplateSend> {
  const account = await resolveAccount(tenantDb, companyId, accountId);
  const find = (templates: WhatsAppTemplate[]) =>
    templates.find(
      (template) =>
        template.name === input.name && template.language === input.language,
    );
  // Not in the cached list: either approved a moment ago, or beyond the
  // pages the list holds (an account can have more approved templates than
  // are listed). Asking Meta for it by name finds it in both cases, without
  // fetching the same first pages again.
  const template =
    find(await fetchTemplates(account, false)) ??
    find(await fetchTemplates(account, true, input.name));
  if (!template) {
    throw new ChannelTemplateError(
      404,
      "That template is not approved for this WhatsApp Business Account.",
      "TEMPLATE_NOT_FOUND",
    );
  }
  try {
    const built = buildWhatsAppTemplateMessage(template, input);
    return { ...built, name: template.name, language: template.language };
  } catch (error) {
    if (error instanceof WhatsAppTemplateInputError) {
      throw new ChannelTemplateError(
        400,
        error.reason.startsWith("template_unsupported")
          ? "This template uses a header or button type that cannot be sent from here yet."
          : "A value is missing or not allowed for one of this template's variables. Values cannot be empty or contain line breaks.",
        error.reason.toUpperCase(),
      );
    }
    throw error;
  }
}
