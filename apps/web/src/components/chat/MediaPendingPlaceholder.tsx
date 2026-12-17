import type { MediaDownloadStatus } from "@wateaminbox/shared";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useRequestMediaDownload } from "../../hooks/useMessages";
import { useWhatsAppConnectionsList } from "../../hooks/whatsapp/useWhatsAppConnectionsList";
import {
  resolveMediaPlaceholderState,
  shouldAutoDownload,
} from "./media-placeholder-state";
import { MediaTypeIcons } from "./MessageIcons";

interface MediaPendingPlaceholderProps {
  type: "image" | "video" | "audio" | "document" | "sticker";
  caption?: string;
  downloadStatus?: MediaDownloadStatus;
  messageId: string;
  conversationId: string;
  isOwn: boolean;
  /** When WhatsApp sent the message; media past its retention is gone. */
  messageDate?: Date | string | null;
  /** Connection that would download the media (metadata.mediaConnectionId). */
  connectionId?: string | null;
}

/**
 * Live status of the connection that owns pending media. `undefined` while it
 * cannot be known (no id, list loading or failed), `null` when the connection
 * is no longer listed (archived or deleted).
 */
function useMediaConnectionStatus(connectionId: string | null | undefined): {
  status: string | null | undefined;
  loading: boolean;
} {
  const { data, isPending, isError } = useWhatsAppConnectionsList();
  if (!connectionId) return { status: undefined, loading: false };
  // `isPending`, not `isLoading`: a paused query (offline) has no data and is
  // not fetching, and must not fall through to "status unknown".
  if (isPending && !isError) return { status: undefined, loading: true };
  if (isError || !data) return { status: undefined, loading: false };
  const connection = data.find((entry) => entry.id === connectionId);
  return { status: connection ? connection.status : null, loading: false };
}

/**
 * Placeholder for media that has not been downloaded yet. Recent media on a
 * connected connection downloads automatically when scrolled into view; media
 * WhatsApp can no longer provide (connection not connected, or older than its
 * retention) says so instead and never asks the server.
 */
export function MediaPendingPlaceholder({
  type,
  caption,
  downloadStatus,
  messageId,
  conversationId,
  isOwn,
  messageDate,
  connectionId,
}: MediaPendingPlaceholderProps) {
  const { t } = useTranslation();
  const placeholderRef = useRef<HTMLDivElement>(null);
  const hasTriggeredDownload = useRef(false);
  const requestDownload = useRequestMediaDownload();

  const connection = useMediaConnectionStatus(connectionId);
  const state = resolveMediaPlaceholderState({
    downloadStatus,
    requestInFlight: requestDownload.isPending,
    messageDate,
    connectionStatus: connection.status,
    connectionLoading: connection.loading,
  });
  const autoDownload = shouldAutoDownload(
    state,
    downloadStatus,
    connection.loading,
  );

  // Auto-download when placeholder enters viewport
  useEffect(() => {
    const element = placeholderRef.current;
    if (!element) return;
    // Only recent media on a connected connection that has not been
    // requested, completed or failed yet.
    if (!autoDownload) return;
    // Don't trigger if we already requested download for this message
    if (hasTriggeredDownload.current) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const [entry] = entries;
        if (entry.isIntersecting && !hasTriggeredDownload.current) {
          hasTriggeredDownload.current = true;
          requestDownload.mutate({
            messageId,
            conversationId,
          });
        }
      },
      {
        threshold: 0.5, // Trigger when 50% visible
        rootMargin: "100px", // Start loading slightly before fully visible
      },
    );

    observer.observe(element);
    return () => observer.disconnect();
  }, [autoDownload, requestDownload, messageId, conversationId]);

  const isDownloading = state === "downloading";
  const hasFailed = state === "failed";
  const isUnavailable = state === "unavailable";
  const isChecking = state === "checking";

  const handleRetryDownload = useCallback(() => {
    hasTriggeredDownload.current = true;
    requestDownload.mutate({
      messageId,
      conversationId,
    });
  }, [requestDownload, messageId, conversationId]);

  return (
    <div className="max-w-xs" ref={placeholderRef}>
      <div
        className={`flex flex-col items-center justify-center gap-2 p-6 rounded-lg ${
          isOwn ? "bg-accent/30" : "bg-muted"
        }`}
      >
        {isDownloading ? (
          // Loading spinner
          <>
            <svg
              className={`animate-spin h-8 w-8 ${
                isOwn ? "text-white/60" : "text-fg-subtle"
              }`}
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
            <span
              className={`text-xs ${isOwn ? "text-white/60" : "text-fg-muted"}`}
            >
              {t("chat.downloadingMedia")}
            </span>
          </>
        ) : hasFailed ? (
          // Failed state with retry button
          <>
            <div className={"text-danger"}>
              <svg
                className="h-8 w-8"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </div>
            <span className={`text-xs ${"text-danger"}`}>
              {t("chat.downloadFailed")}
            </span>
            <button
              onClick={handleRetryDownload}
              className={`text-xs px-2 py-1 rounded ${
                isOwn
                  ? "bg-white/20 hover:bg-white/30 text-white"
                  : "bg-muted-strong hover:bg-muted text-fg"
              }`}
            >
              {t("chat.retryDownload")}
            </button>
          </>
        ) : isChecking ? (
          // Connection status still loading: neutral, nothing to act on yet.
          <>
            <div
              aria-hidden="true"
              className={`animate-pulse ${
                isOwn ? "text-bubble-fg/70" : "text-fg-subtle"
              }`}
            >
              {MediaTypeIcons[type]}
            </div>
            <span
              role="status"
              className={`text-xs ${isOwn ? "text-bubble-fg" : "text-fg-muted"}`}
            >
              {t("common.loading")}
            </span>
          </>
        ) : isUnavailable ? (
          // WhatsApp can no longer provide this file: nothing to retry.
          <>
            <div
              aria-hidden="true"
              className={isOwn ? "text-bubble-fg/70" : "text-fg-subtle"}
            >
              {MediaTypeIcons[type]}
            </div>
            <span
              className={`text-xs text-center ${isOwn ? "text-bubble-fg" : "text-fg-muted"}`}
            >
              {t("chat.mediaUnavailableOnWhatsApp")}
            </span>
          </>
        ) : (
          // Pending state
          <>
            <div className={isOwn ? "text-white/60" : "text-fg-subtle"}>
              {MediaTypeIcons[type]}
            </div>
            <span
              className={`text-xs ${isOwn ? "text-white/60" : "text-fg-muted"}`}
            >
              {t("chat.mediaNotDownloaded")}
            </span>
          </>
        )}
      </div>
      {caption && (
        <p className="mt-1 whitespace-pre-wrap break-words">{caption}</p>
      )}
    </div>
  );
}
