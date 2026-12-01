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

export function getChannelAccountCapabilities(
  channelAccountId: string,
): Promise<ResolvedCapabilities> {
  return api.get<ResolvedCapabilities>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/capabilities`,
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

/**
 * Where a LINE login attempt has got to.
 *
 * The QR and the PIN are held server-side because LINE issues them to the
 * process holding the connection, and any replica may answer this route. Each
 * step is single-use, so a stale value is worse than none: the dialog only
 * renders whatever the newest response says.
 */
export interface LineLoginStatus {
  status: "pending" | "qr" | "pin" | "connected" | "error";
  /** The URL a phone scans, while `status` is `qr`. */
  qrUrl: string | null;
  /** When that URL was issued, so the dialog can show it ageing. */
  qrIssuedAt: string | null;
  /** The PIN the phone asks for after the scan. */
  pincode: string | null;
  /** Server sentences, already fit to show. */
  error: string | null;
  displayName: string | null;
}

/**
 * Start a personal LINE login.
 *
 * Unlike Telegram there is no credential to paste: the account is signed in
 * by scanning a QR with the phone that owns it, so the connect call only
 * creates the account and begins the attempt.
 */
export function connectLinePersonal(input: {
  displayName?: string;
}): Promise<ChannelAccount> {
  return api.post<ChannelAccount>("/channel-accounts/line-personal", input);
}

export function getLineLoginStatus(
  channelAccountId: string,
): Promise<LineLoginStatus> {
  return api.get<LineLoginStatus>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/line-login`,
  );
}

/** Abandon the current QR and ask LINE for a fresh one. */
export function restartLineLogin(
  channelAccountId: string,
): Promise<LineLoginStatus> {
  return api.post<LineLoginStatus>(
    `/channel-accounts/${encodeURIComponent(channelAccountId)}/line-login/restart`,
    {},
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
