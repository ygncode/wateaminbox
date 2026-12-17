/**
 * Channel-neutral state of a WhatsApp linked-device attachment.
 *
 * One rule shared by the legacy shadow mirror (`shadow.ts`) and the
 * channel-neutral normalizer (`normalize.ts`), so both record the same
 * `message_attachments` status and error code for the same media.
 */

/**
 * Error code of a linked-device attachment whose media WhatsApp only offered
 * as a deferred reference (history sync) and that was never downloaded.
 *
 * Nothing queues such a row: the attachment fetcher claims only rows with a
 * provider attachment id, and WhatsApp media is fetched on demand through
 * `POST /media/download/:id`. Recording it as `pending` therefore showed a
 * backlog that nothing would ever process. A successful on-demand download
 * still upgrades the row to `available` (see `mirrorLinkedDeviceDownloadResult`).
 */
export const HISTORY_MEDIA_NOT_FETCHED = "history_media_not_fetched";

/** Error code recorded on the mirror when an on-demand download fails. */
export const LINKED_DEVICE_DOWNLOAD_FAILED = "media_download_failed";

/**
 * Mirror state of the single attachment of a legacy linked-device message.
 * Never `pending`: a linked-device attachment has no provider id, so no queue
 * would ever pick a pending row up.
 */
export function linkedDeviceAttachmentState(message: {
  media_url: string | null;
  media_download_status: string | null;
  media_download_error: string | null;
}): {
  status: "available" | "failed";
  errorCode: string | null;
} {
  if (message.media_download_status === "failed") {
    // A stable code rather than the worker's free-text error, which stays on
    // the legacy row.
    return { status: "failed", errorCode: LINKED_DEVICE_DOWNLOAD_FAILED };
  }
  if (message.media_url) return { status: "available", errorCode: null };
  return { status: "failed", errorCode: HISTORY_MEDIA_NOT_FETCHED };
}

/**
 * Legacy `messages.media_download_status` of a freshly received linked-device
 * message: `completed` when the worker already stored the object, `pending`
 * for a deferred reference (history sync), otherwise none. The message event
 * never reports a failed download; that only arrives later through a download
 * response.
 */
export function linkedDeviceEventDownloadStatus(payload: {
  mediaUrl?: string;
  mediaDirectPath?: string;
  mediaKey?: string;
}): "completed" | "pending" | null {
  if (payload.mediaUrl) return "completed";
  if (payload.mediaDirectPath && payload.mediaKey) return "pending";
  return null;
}
