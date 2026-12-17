import type { MediaDownloadStatus } from "@wateaminbox/shared";

/**
 * WhatsApp keeps delivered media on its servers for a limited time only. A
 * deferred reference older than this almost never downloads, so the
 * placeholder stops promising that it will.
 */
export const WHATSAPP_MEDIA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type MediaPlaceholderState =
  | "pending"
  | "downloading"
  | "failed"
  | "unavailable";

export interface MediaPlaceholderInput {
  downloadStatus?: MediaDownloadStatus;
  /** A download request from this client is in flight. */
  requestInFlight: boolean;
  /** When WhatsApp sent the message (not when it reached us). */
  messageDate: Date | string | null | undefined;
  /**
   * Live status of the connection that would download the media.
   * `undefined` means not known yet (list still loading or unavailable),
   * `null` means the connection is gone (archived or deleted).
   */
  connectionStatus: string | null | undefined;
  now?: number;
}

/**
 * Which placeholder to show for media that has not been downloaded.
 *
 * "unavailable" replaces the old "not yet downloaded" text when WhatsApp can
 * no longer be asked for the file: the connection is not connected, or the
 * media is older than WhatsApp's retention. Recent media on a connected
 * connection keeps the auto-download, spinner and retry behaviour.
 */
export function resolveMediaPlaceholderState({
  downloadStatus,
  requestInFlight,
  messageDate,
  connectionStatus,
  now = Date.now(),
}: MediaPlaceholderInput): MediaPlaceholderState {
  if (downloadStatus === "downloading" || requestInFlight) {
    return "downloading";
  }
  if (isMediaUnavailable(messageDate, connectionStatus, now)) {
    return "unavailable";
  }
  if (downloadStatus === "failed") return "failed";
  return "pending";
}

export function isMediaUnavailable(
  messageDate: Date | string | null | undefined,
  connectionStatus: string | null | undefined,
  now = Date.now(),
): boolean {
  if (connectionStatus !== undefined && connectionStatus !== "connected") {
    return true;
  }
  if (messageDate) {
    const sentAt = new Date(messageDate).getTime();
    if (Number.isFinite(sentAt) && now - sentAt > WHATSAPP_MEDIA_RETENTION_MS) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the placeholder may ask the server for the file when it scrolls into
 * view. Waits while the connection list is still loading, so a disconnected
 * connection is not asked first and labelled afterwards. When the status
 * cannot be learned at all (the list failed), it falls back to today's
 * behaviour and lets the server decide.
 */
export function shouldAutoDownload(
  state: MediaPlaceholderState,
  downloadStatus: MediaDownloadStatus | undefined,
  connectionsLoading: boolean,
): boolean {
  if (state !== "pending") return false;
  if (downloadStatus === "completed") return false;
  return !connectionsLoading;
}
