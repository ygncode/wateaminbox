import type { MediaDownloadStatus, Message } from "@wateaminbox/shared";

/** One entry of a lightbox gallery. `src` is absent while media is not available. */
export interface MediaLightboxItem {
  id: string;
  src?: string;
  mediaType: "image" | "video";
  caption?: string;
  /** Caption of this item itself (not inherited from the album). */
  ownCaption?: string;
  /** Media exists on WhatsApp but has not been downloaded yet. */
  pending?: boolean;
  downloadStatus?: MediaDownloadStatus;
}

/** What the lightbox shows in place of an item without a media URL. */
export type GalleryPlaceholderKind =
  | "pending"
  | "downloading"
  | "failed"
  | "unavailable";

/** Placeholder state of an item without media; `null` when it has a URL. */
export function galleryPlaceholderKind(
  item: Pick<MediaLightboxItem, "src" | "pending" | "downloadStatus">,
): GalleryPlaceholderKind | null {
  if (item.src) return null;
  if (!item.pending) return "unavailable";
  if (item.downloadStatus === "downloading") return "downloading";
  if (item.downloadStatus === "failed") return "failed";
  return "pending";
}

/**
 * Total shown in the position counter: the album's announced size when more
 * items are expected than have arrived, never fewer than the received items.
 */
export function galleryDisplayTotal(
  itemCount: number,
  totalCount?: number,
): number {
  const announced =
    typeof totalCount === "number" && Number.isFinite(totalCount)
      ? Math.floor(totalCount)
      : 0;
  return Math.max(itemCount, announced);
}

/** i18n key of the accessible label for an item without its own caption. */
export function galleryItemLabelKey(
  mediaType: MediaLightboxItem["mediaType"],
): "chat.albumPhotoLabel" | "chat.albumVideoLabel" {
  return mediaType === "video"
    ? "chat.albumVideoLabel"
    : "chat.albumPhotoLabel";
}

/** Minimum horizontal travel (px) for a touch gesture to count as a swipe. */
export const SWIPE_THRESHOLD_PX = 48;

/**
 * Album messages as lightbox items, in album order. Items without a media URL
 * stay in the sequence (shown as unavailable) so positions match the grid.
 * An item's own caption wins; otherwise the album caption is shown.
 */
export function buildAlbumLightboxItems(
  messages: Message[],
  albumCaption?: string,
): MediaLightboxItem[] {
  return messages.map((message) => {
    const ownCaption = message.content.trim() ? message.content : undefined;
    return {
      id: message.id,
      src: message.metadata?.mediaUrl || undefined,
      mediaType: message.messageType === "video" ? "video" : "image",
      caption: ownCaption ?? (albumCaption || undefined),
      ownCaption,
      pending: Boolean(message.metadata?.mediaPending),
      downloadStatus: message.metadata?.mediaDownloadStatus ?? null,
    };
  });
}

/** True unless the page is pinch-zoomed (one-finger drags then pan, not swipe). */
export function isPageUnzoomed(scale: number | undefined): boolean {
  return (scale ?? 1) <= 1.01;
}

/** Next index after moving by `delta`, or `null` at either end (no wrap). */
export function stepGalleryIndex(
  index: number,
  delta: number,
  count: number,
): number | null {
  const next = index + delta;
  if (!Number.isInteger(next) || next < 0 || next >= count) return null;
  return next;
}

/** Logical step for an arrow key, mirrored in right-to-left layouts. */
export function galleryKeyDelta(key: string, rtl: boolean): -1 | 1 | null {
  if (key !== "ArrowLeft" && key !== "ArrowRight") return null;
  const forward = key === "ArrowRight";
  return forward !== rtl ? 1 : -1;
}

/**
 * Logical step for a touch gesture. Swiping towards the start edge (left in
 * LTR, right in RTL) moves forward. Mostly vertical or short gestures are
 * ignored.
 */
export function gallerySwipeDelta(
  deltaX: number,
  deltaY: number,
  rtl: boolean,
  threshold = SWIPE_THRESHOLD_PX,
): -1 | 1 | null {
  if (Math.abs(deltaX) < threshold || Math.abs(deltaX) <= Math.abs(deltaY))
    return null;
  const swipedLeft = deltaX < 0;
  return swipedLeft !== rtl ? 1 : -1;
}
