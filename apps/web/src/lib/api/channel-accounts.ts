import type {
  Channel,
  ChannelProvider,
  ResolvedCapabilities,
} from "@wateaminbox/shared";
import { api } from "./client";

export type ChannelAccountStatus =
  | "connecting"
  | "connected"
  | "degraded"
  | "disconnected"
  | "disabled"
  | "error"
  | "archived";

/** Channel-neutral account identity returned by GET /channel-accounts. */
export interface ChannelAccount {
  id: string;
  channel: Channel;
  provider: ChannelProvider;
  displayName: string | null;
  externalAccountId: string | null;
  status: ChannelAccountStatus;
  providerStatus: string | null;
  /**
   * False while the provider withholds ordinary group messages from this
   * account. Telegram's BotFather privacy mode does this by default.
   */
  canReadAllGroupMessages?: boolean;
  /**
   * The handle the provider knows this account by - a Telegram bot username,
   * for instance. What an operator recognises, unlike the numeric account id.
   */
  username?: string | null;
  /**
   * What the account is reached at when that is not a handle: the phone
   * number of a WhatsApp Business account, for instance.
   */
  displayAddress?: string | null;
  connectedAt: string | null;
  lastSyncAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Set once the account has been disconnected. Its conversations survive
   * until it is purged, which is why a disconnected account is still listed:
   * it is the only handle on the threads it left behind.
   */
  archivedAt?: string | null;
}

export function getChannelAccounts(): Promise<ChannelAccount[]> {
  return api.get<ChannelAccount[]>("/channel-accounts");
}

/**
 * What an account can do. With `conversationId`, what can be sent in that
 * conversation right now: a Meta channel takes free-form messages only while
 * its messaging window is open.
 */
export function getChannelAccountCapabilities(
  channelAccountId: string,
  conversationId?: string,
): Promise<ResolvedCapabilities> {
  return api.get<ResolvedCapabilities>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/capabilities${
      conversationId
        ? `?conversationId=${encodeURIComponent(conversationId)}`
        : ""
    }`,
  );
}

/** What this workspace may connect right now, and why not when it may not. */
export interface ChannelProviderAvailability {
  channel: Channel;
  provider: ChannelProvider;
  available: boolean;
  unavailableReason: string | null;
}

export function getChannelProviderAvailability(): Promise<
  ChannelProviderAvailability[]
> {
  return api.get<ChannelProviderAvailability[]>("/channel-accounts/providers");
}

export function connectTelegramBot(input: {
  botToken: string;
  displayName?: string;
}): Promise<ChannelAccount> {
  return api.post<ChannelAccount>("/channel-accounts/telegram-bot", input);
}

/** One button of a provider message template. */
export interface ChannelTemplateButton {
  index: number;
  type: string;
  text: string;
  url?: string;
  /** True when the button's link ends in a value the sender must supply. */
  needsParameter: boolean;
}

/**
 * A pre-approved message template (WhatsApp Business Platform). Its text is
 * fixed by the provider; a send only fills in the `{{variables}}`.
 */
export interface ChannelTemplate {
  id?: string;
  name: string;
  language: string;
  category?: string;
  status: string;
  header?: { format: string; text?: string; variables: string[] };
  body: { text: string; variables: string[] };
  footer?: string;
  buttons: ChannelTemplateButton[];
  /** False for a template this version cannot send (a media header, say). */
  sendable: boolean;
  unsupportedReason?: string;
}

export function getChannelAccountTemplates(
  channelAccountId: string,
): Promise<ChannelTemplate[]> {
  return api.get<ChannelTemplate[]>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/templates`,
  );
}

/**
 * What an operator needs from this server to finish setting up the Meta app
 * that serves WhatsApp Business, Messenger and Instagram.
 */
export interface MetaChannelSetup {
  appId: string;
  /** Where the Meta app's webhooks must be sent. */
  webhookCallbackUrl: string;
  graphApiVersion: string;
  channels: Channel[];
}

export function getMetaChannelSetup(): Promise<MetaChannelSetup> {
  return api.get<MetaChannelSetup>("/channel-accounts/meta/setup");
}

/**
 * Connect an account on a Meta channel with pasted credentials. `fields` are
 * the channel's own (see `meta-connect-fields.ts`).
 */
export function connectMetaAccount(input: {
  channel: Channel;
  fields: Record<string, string>;
  displayName?: string;
}): Promise<ChannelAccount> {
  return api.post<ChannelAccount>(
    `/channel-accounts/meta/${encodeURIComponent(input.channel)}`,
    {
      ...input.fields,
      ...(input.displayName ? { displayName: input.displayName } : {}),
    },
  );
}

/**
 * Where a gateway pairing stands.
 *
 * A gateway channel is linked the way a phone is: a code is shown, the
 * operator scans it (and sometimes types a second one), and the account
 * connects. The server finishes the link on the poll that first sees it
 * complete, so `connected` is the only success state there is.
 */
export interface GatewayPairing {
  state:
    | "starting"
    | "qr"
    | "code"
    | "password"
    | "connected"
    | "failed"
    | "expired";
  /** Text to render as a QR code while `state` is `qr`. */
  qr?: string;
  /** A code the operator types on their phone while `state` is `code`. */
  code?: string;
  expiresAt?: string;
  errorCode?: string;
  /**
   * While `state` is `password`: the reminder the account's owner saved for
   * their own password. Plain text.
   */
  hint?: string;
  /** Codes for what to know before linking, such as `single_session`. */
  notices?: string[];
  account?: {
    id: string;
    channel: Channel;
    provider: ChannelProvider;
    displayName: string;
    status: ChannelAccountStatus;
  };
}

/** Begin linking. `accountId` links an existing account again. */
export function startGatewayPairing(
  channel: Channel,
  accountId?: string,
): Promise<{ pairingId: string }> {
  return api.post<{ pairingId: string }>(
    `/channel-accounts/gateway/${encodeURIComponent(channel)}/pairings`,
    accountId ? { accountId } : {},
  );
}

export function getGatewayPairing(
  channel: Channel,
  pairingId: string,
): Promise<GatewayPairing> {
  return api.get<GatewayPairing>(
    `/channel-accounts/gateway/${encodeURIComponent(channel)}/pairings/${encodeURIComponent(pairingId)}`,
  );
}

/**
 * Answer a pairing that is waiting in `password`: the account's own
 * two-step verification password. It is sent once to finish this sign-in.
 */
export function submitGatewayPairingInput(
  channel: Channel,
  pairingId: string,
  value: string,
): Promise<void> {
  return api.post(
    `/channel-accounts/gateway/${encodeURIComponent(channel)}/pairings/${encodeURIComponent(pairingId)}/input`,
    { value },
  );
}

export function cancelGatewayPairing(
  channel: Channel,
  pairingId: string,
): Promise<void> {
  return api.delete(
    `/channel-accounts/gateway/${encodeURIComponent(channel)}/pairings/${encodeURIComponent(pairingId)}`,
  );
}

/** The ways a channel says a new person can be found. */
export type ContactLookupKind = "handle" | "phone";

/**
 * Start a conversation with someone this account has not talked to yet.
 * Nothing is sent: the conversation is opened for the first message.
 */
export function addChannelContact(
  channelAccountId: string,
  input: { kind: ContactLookupKind; value: string },
): Promise<{ conversationId: string; displayName: string | null }> {
  return api.post<{ conversationId: string; displayName: string | null }>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/contacts`,
    input,
  );
}

export function renameChannelAccount(
  channelAccountId: string,
  displayName: string,
): Promise<ChannelAccount> {
  return api.patch<ChannelAccount>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}`,
    { displayName },
  );
}

/**
 * Pause delivery, keeping the account and its stored credential.
 *
 * Distinct from `disconnectChannelAccount`, which archives and erases: this
 * one is reversible with `resumeChannelAccount`.
 */
export function pauseChannelAccount(channelAccountId: string): Promise<void> {
  return api.post(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/disconnect`,
    {},
  );
}

export function resumeChannelAccount(channelAccountId: string): Promise<void> {
  return api.post(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/resume`,
    {},
  );
}

export function disconnectChannelAccount(
  channelAccountId: string,
): Promise<void> {
  return api.delete(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}`,
  );
}

/**
 * Erase a disconnected account and everything it brought in.
 *
 * Disconnecting stops the account and leaves its history; this removes the
 * conversations, messages, and customers that came from it. Only an archived
 * account can be purged, and the server enforces that.
 */
export function purgeChannelAccount(channelAccountId: string): Promise<{
  contactIds: string[];
}> {
  return api.post<{ contactIds: string[] }>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/purge`,
    {},
  );
}
