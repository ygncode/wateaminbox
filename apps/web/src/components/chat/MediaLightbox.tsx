import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Minus,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type TouchEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  galleryDisplayTotal,
  galleryItemLabelKey,
  galleryKeyDelta,
  galleryPlaceholderKind,
  gallerySwipeDelta,
  isPageUnzoomed,
  type MediaLightboxItem,
  stepGalleryIndex,
} from "./media-lightbox-gallery";

const MIN_ZOOM = 1;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.5;

interface MediaLightboxProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  src: string;
  alt: string;
  caption?: string;
  mediaType?: "document" | "image" | "video";
  /**
   * Optional gallery (e.g. a WhatsApp album). With two or more items the
   * lightbox shows previous/next navigation and the current item replaces
   * `src`, `caption` and `mediaType`. Without it nothing changes.
   */
  items?: MediaLightboxItem[];
  index?: number;
  onIndexChange?: (index: number) => void;
  /** Album size for the counter when not every item has arrived yet. */
  totalCount?: number;
}

function pageScale(): number | undefined {
  return typeof window === "undefined"
    ? undefined
    : window.visualViewport?.scale;
}

/**
 * React events bubble through portals to the React parent. Keep lightbox
 * gestures from reaching the message bubble (double-tap reactions, context
 * menu, selection clicks). Handlers inside the lightbox still run first.
 */
function stopReactPropagation(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

function isRtl(): boolean {
  return (
    typeof document !== "undefined" && document.documentElement.dir === "rtl"
  );
}

/** Keys typed into media controls (video seeking, inputs) stay with them. */
function ownsArrowKeys(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["VIDEO", "AUDIO", "INPUT", "TEXTAREA", "SELECT"].includes(
        target.tagName,
      ))
  );
}

const navButtonClassName =
  "absolute top-1/2 z-10 grid size-11 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white/85 shadow-lg backdrop-blur-sm transition-colors hover:bg-black/75 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-30";

export function MediaLightbox({
  open,
  onOpenChange,
  src: singleSrc,
  alt,
  caption: singleCaption,
  mediaType: singleMediaType = "image",
  items,
  index = 0,
  onIndexChange,
  totalCount,
}: MediaLightboxProps) {
  const { t } = useTranslation();

  const [zoom, setZoom] = useState(MIN_ZOOM);
  const descriptionId = useId();
  const touchStart = useRef<{ x: number; y: number } | null>(null);

  const galleryCount = items?.length ?? 0;
  const isGallery = galleryCount > 1 && Boolean(onIndexChange);
  const currentIndex = Math.min(
    Math.max(index, 0),
    Math.max(galleryCount - 1, 0),
  );
  const currentItem =
    items && galleryCount > 0 ? items[currentIndex] : undefined;
  const src = currentItem ? currentItem.src : singleSrc;
  const caption = currentItem ? currentItem.caption : singleCaption;
  const mediaType = currentItem ? currentItem.mediaType : singleMediaType;
  // Single-media callers keep one stable key: no remount or zoom reset on src change.
  const itemKey = currentItem?.id ?? "single";
  const displayTotal = galleryDisplayTotal(galleryCount, totalCount);
  const placeholderKind = currentItem
    ? galleryPlaceholderKind(currentItem)
    : src
      ? null
      : "unavailable";
  const mediaLabel = currentItem
    ? currentItem.ownCaption ||
      t(galleryItemLabelKey(currentItem.mediaType), {
        current: currentIndex + 1,
        total: displayTotal,
      })
    : alt;
  const previousIndex = isGallery
    ? stepGalleryIndex(currentIndex, -1, galleryCount)
    : null;
  const nextIndex = isGallery
    ? stepGalleryIndex(currentIndex, 1, galleryCount)
    : null;

  // A different item always starts unzoomed.
  useEffect(() => {
    setZoom(MIN_ZOOM);
  }, [itemKey]);

  const goTo = (target: number | null) => {
    if (target === null || !onIndexChange) return;
    setZoom(MIN_ZOOM);
    onIndexChange(target);
  };
  const step = (delta: number) =>
    goTo(
      isGallery ? stepGalleryIndex(currentIndex, delta, galleryCount) : null,
    );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isGallery || event.altKey || event.ctrlKey || event.metaKey) return;
    if (ownsArrowKeys(event.target)) return;
    const delta = galleryKeyDelta(event.key, isRtl());
    if (delta === null) return;
    event.preventDefault();
    step(delta);
  };

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    touchStart.current =
      isGallery &&
      zoom === MIN_ZOOM &&
      isPageUnzoomed(pageScale()) &&
      event.touches.length === 1 &&
      touch
        ? { x: touch.clientX, y: touch.clientY }
        : null;
  };
  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchStart.current;
    touchStart.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch || !isPageUnzoomed(pageScale())) return;
    const delta = gallerySwipeDelta(
      touch.clientX - start.x,
      touch.clientY - start.y,
      isRtl(),
    );
    if (delta !== null) step(delta);
  };
  const isImage = mediaType === "image";
  const isDocument = mediaType === "document";

  const updateOpen = (nextOpen: boolean) => {
    if (!nextOpen) setZoom(MIN_ZOOM);
    onOpenChange(nextOpen);
  };

  const zoomOut = () =>
    setZoom((current) => Math.max(MIN_ZOOM, current - ZOOM_STEP));
  const zoomIn = () =>
    setZoom((current) => Math.min(MAX_ZOOM, current + ZOOM_STEP));

  return (
    <DialogPrimitive.Root open={open} onOpenChange={updateOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[70] bg-black/95 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-[71] flex flex-col text-white outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          aria-describedby={caption ? descriptionId : undefined}
          onKeyDown={handleKeyDown}
          onClick={stopReactPropagation}
          onDoubleClick={stopReactPropagation}
          onPointerUp={stopReactPropagation}
          onContextMenu={stopReactPropagation}
        >
          <DialogPrimitive.Title className="sr-only">
            {mediaLabel}
          </DialogPrimitive.Title>

          <header className="flex min-h-16 items-center gap-3 border-b border-white/10 bg-black/88 px-3 backdrop-blur-md sm:px-5">
            <DialogPrimitive.Close asChild>
              <button
                type="button"
                className="grid size-10 shrink-0 place-items-center rounded-full text-white/80 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Close ${mediaType}`}
              >
                <X className="size-5" aria-hidden="true" />
              </button>
            </DialogPrimitive.Close>

            <p className="min-w-0 flex-1 truncate text-sm font-medium text-white/90">
              {caption || mediaLabel}
            </p>

            {isGallery && (
              <p
                className="shrink-0 text-sm tabular-nums text-white/70"
                aria-live="polite"
              >
                {t("chat.mediaPosition", "{{current}} / {{total}}", {
                  current: currentIndex + 1,
                  total: displayTotal,
                })}
              </p>
            )}

            <div className="flex items-center gap-0.5">
              {isImage && src && (
                <>
                  <button
                    type="button"
                    onClick={zoomOut}
                    disabled={zoom <= MIN_ZOOM}
                    className="hidden size-10 place-items-center rounded-full text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-30 sm:grid"
                    aria-label={t("chat.zoomOut", "Zoom out")}
                  >
                    <Minus className="size-5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom(MIN_ZOOM)}
                    disabled={zoom === MIN_ZOOM}
                    className="hidden size-10 place-items-center rounded-full text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-30 sm:grid"
                    aria-label={t("chat.resetZoom", "Reset zoom")}
                  >
                    <RotateCcw className="size-4.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={zoomIn}
                    disabled={zoom >= MAX_ZOOM}
                    className="hidden size-10 place-items-center rounded-full text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-30 sm:grid"
                    aria-label={t("chat.zoomIn", "Zoom in")}
                  >
                    <Plus className="size-5" aria-hidden="true" />
                  </button>
                </>
              )}
              {src && (
                <>
                  <a
                    href={src}
                    download
                    className="grid size-10 place-items-center rounded-full text-white/75 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Download ${mediaType}`}
                  >
                    <Download className="size-5" aria-hidden="true" />
                  </a>
                  <a
                    href={src}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="grid size-10 place-items-center rounded-full text-white/75 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Open original ${mediaType}`}
                  >
                    <ExternalLink className="size-5" aria-hidden="true" />
                  </a>
                </>
              )}
            </div>
          </header>

          <div className="relative flex min-h-0 flex-1">
            <div
              className={`flex min-h-0 flex-1 items-center justify-center overflow-auto ${
                isDocument ? "bg-black p-2 sm:p-4" : "p-4 sm:p-8"
              }`}
              onClick={(event) => {
                if (event.target === event.currentTarget) updateOpen(false);
              }}
              onTouchStart={isGallery ? handleTouchStart : undefined}
              onTouchEnd={isGallery ? handleTouchEnd : undefined}
              onTouchCancel={
                isGallery
                  ? () => {
                      touchStart.current = null;
                    }
                  : undefined
              }
            >
              {!src || placeholderKind ? (
                <p
                  key={itemKey}
                  className="rounded-md bg-white/10 px-4 py-3 text-sm text-white/75"
                >
                  {placeholderKind === "downloading"
                    ? t("chat.downloadingMedia", "Downloading…")
                    : placeholderKind === "failed"
                      ? t("chat.downloadFailed", "Download failed")
                      : placeholderKind === "pending"
                        ? t(
                            "chat.mediaNotDownloaded",
                            "Media not yet downloaded",
                          )
                        : mediaType === "video"
                          ? t("chat.videoUnavailable", "Video unavailable")
                          : t("chat.imageUnavailable", "Image unavailable")}
                </p>
              ) : isImage ? (
                <img
                  key={itemKey}
                  src={src}
                  alt={mediaLabel}
                  draggable={false}
                  className="max-h-full max-w-full select-none object-contain shadow-2xl transition-transform duration-200 ease-out"
                  style={{ transform: `scale(${zoom})` }}
                  onDoubleClick={() =>
                    setZoom((current) =>
                      current === MIN_ZOOM ? MIN_ZOOM + ZOOM_STEP : MIN_ZOOM,
                    )
                  }
                />
              ) : isDocument ? (
                <iframe
                  src={src}
                  title={alt}
                  className="h-full w-full max-w-6xl rounded-md border-0 bg-surface shadow-2xl"
                />
              ) : (
                <video
                  key={itemKey}
                  src={src}
                  controls
                  autoPlay
                  playsInline
                  className="max-h-full max-w-full rounded-md bg-black object-contain shadow-2xl"
                  aria-label={mediaLabel}
                />
              )}
            </div>

            {isGallery && (
              <>
                <button
                  type="button"
                  onClick={() => goTo(previousIndex)}
                  aria-disabled={previousIndex === null}
                  className={`${navButtonClassName} start-2 sm:start-4`}
                  aria-label={t("chat.previousMedia", "Previous media")}
                >
                  <ChevronLeft
                    className="size-6 rtl:-scale-x-100"
                    aria-hidden="true"
                  />
                </button>
                <button
                  type="button"
                  onClick={() => goTo(nextIndex)}
                  aria-disabled={nextIndex === null}
                  className={`${navButtonClassName} end-2 sm:end-4`}
                  aria-label={t("chat.nextMedia", "Next media")}
                >
                  <ChevronRight
                    className="size-6 rtl:-scale-x-100"
                    aria-hidden="true"
                  />
                </button>
              </>
            )}
          </div>

          {caption && (
            <p
              id={descriptionId}
              className="border-t border-white/10 bg-black/88 px-5 py-3 text-center text-sm leading-5 text-white/80 backdrop-blur-md"
            >
              {caption}
            </p>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
