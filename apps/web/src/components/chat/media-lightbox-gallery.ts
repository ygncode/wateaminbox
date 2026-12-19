import type { Message } from "@wateaminbox/shared";

/** One entry of a lightbox gallery. `src` is absent while media is not available. */
export interface MediaLightboxItem {
  id: string;
  src?: string;
  mediaType: "image" | "video";
  caption?: string;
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
    };
  });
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
