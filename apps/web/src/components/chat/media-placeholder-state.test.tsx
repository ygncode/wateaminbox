import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import {
  isMediaUnavailable,
  resolveMediaPlaceholderState,
  shouldAutoDownload,
  WHATSAPP_MEDIA_RETENTION_MS,
} from "./media-placeholder-state";

const NOW = Date.parse("2026-12-17T00:00:00Z");
const RECENT = new Date(NOW - 2 * 24 * 60 * 60 * 1000);
const OLD = new Date(NOW - WHATSAPP_MEDIA_RETENTION_MS - 60_000);

describe("media placeholder state", () => {
  test("recent media on a connected connection keeps today's behaviour", () => {
    const base = {
      requestInFlight: false,
      messageDate: RECENT,
      connectionStatus: "connected",
      now: NOW,
    };
    expect(
      resolveMediaPlaceholderState({ ...base, downloadStatus: "pending" }),
    ).toBe("pending");
    expect(
      resolveMediaPlaceholderState({ ...base, downloadStatus: "downloading" }),
    ).toBe("downloading");
    expect(
      resolveMediaPlaceholderState({
        ...base,
        downloadStatus: "pending",
        requestInFlight: true,
      }),
    ).toBe("downloading");
    expect(
      resolveMediaPlaceholderState({ ...base, downloadStatus: "failed" }),
    ).toBe("failed");
    expect(shouldAutoDownload("pending", "pending", false)).toBe(true);
    expect(shouldAutoDownload("failed", "failed", false)).toBe(false);
  });

  test("a connection that is not connected makes the media unavailable", () => {
    for (const status of ["disconnected", "error", "pending", null]) {
      const state = resolveMediaPlaceholderState({
        downloadStatus: "pending",
        requestInFlight: false,
        messageDate: RECENT,
        connectionStatus: status,
        now: NOW,
      });
      expect(state).toBe("unavailable");
      expect(shouldAutoDownload(state, "pending", false)).toBe(false);
    }
  });

  test("media older than 30 days is unavailable even on a connected connection", () => {
    expect(isMediaUnavailable(OLD, "connected", NOW)).toBe(true);
    expect(isMediaUnavailable(RECENT, "connected", NOW)).toBe(false);
    // A failed old download does not offer a pointless retry.
    expect(
      resolveMediaPlaceholderState({
        downloadStatus: "failed",
        requestInFlight: false,
        messageDate: OLD.toISOString(),
        connectionStatus: "connected",
        now: NOW,
      }),
    ).toBe("unavailable");
  });

  test("shows a neutral checking state while the connection list loads", () => {
    for (const downloadStatus of ["pending", "failed"] as const) {
      const state = resolveMediaPlaceholderState({
        downloadStatus,
        requestInFlight: false,
        messageDate: RECENT,
        connectionStatus: undefined,
        connectionLoading: true,
        now: NOW,
      });
      expect(state).toBe("checking");
      expect(shouldAutoDownload(state, downloadStatus, true)).toBe(false);
    }
    // Old media is unavailable whatever the connection says.
    expect(
      resolveMediaPlaceholderState({
        downloadStatus: "pending",
        requestInFlight: false,
        messageDate: OLD,
        connectionStatus: undefined,
        connectionLoading: true,
        now: NOW,
      }),
    ).toBe("unavailable");
  });

  test("waits for the connection list before auto-downloading", () => {
    expect(shouldAutoDownload("pending", "pending", true)).toBe(false);
    // Unknown status (list failed) falls back to letting the server decide.
    expect(isMediaUnavailable(RECENT, undefined, NOW)).toBe(false);
  });
});

const realI18next = await import("react-i18next");
mock.module("react-i18next", () => ({
  ...realI18next,
  useTranslation: () => ({ t: (key: string) => key }),
}));
const { MediaPendingPlaceholder } = await import("./MediaPendingPlaceholder");
const { queryKeys } = await import("../../hooks/query-keys");

type ListState =
  | { kind: "data"; status: string }
  | { kind: "loading" }
  | { kind: "error" };

function render(
  list: string | ListState,
  messageDate: Date,
  downloadStatus: "pending" | "failed" = "pending",
  isOwn = false,
) {
  const state: ListState =
    typeof list === "string" ? { kind: "data", status: list } : list;
  // An errored query with no data retries on mount (and shows as loading);
  // turn that off to render the settled error state.
  const client = new QueryClient({
    defaultOptions: { queries: { retryOnMount: false } },
  });
  if (state.kind === "data") {
    client.setQueryData(queryKeys.whatsapp.lists(), [
      { id: "conn-1", name: "Line", status: state.status },
    ]);
  } else if (state.kind === "error") {
    client
      .getQueryCache()
      .build(client, { queryKey: queryKeys.whatsapp.lists() })
      .setState({ status: "error", error: new Error("offline") });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MediaPendingPlaceholder
        type="image"
        downloadStatus={downloadStatus}
        messageId="m-1"
        conversationId="c-1"
        isOwn={isOwn}
        messageDate={messageDate}
        connectionId="conn-1"
      />
    </QueryClientProvider>,
  );
}

describe("MediaPendingPlaceholder", () => {
  const recent = new Date(Date.now() - 60_000);
  const old = new Date(Date.now() - WHATSAPP_MEDIA_RETENTION_MS - 60_000);

  test("says the media is gone when the connection is not connected", () => {
    const html = render("disconnected", recent);
    expect(html).toContain("chat.mediaUnavailableOnWhatsApp");
    expect(html).not.toContain("chat.mediaNotDownloaded");
    expect(html).not.toContain("chat.retryDownload");
  });

  test("says the media is gone when it is older than 30 days", () => {
    const html = render("connected", old, "failed");
    expect(html).toContain("chat.mediaUnavailableOnWhatsApp");
    expect(html).not.toContain("chat.retryDownload");
  });

  test("keeps not-yet-downloaded and retry for recent media on a live connection", () => {
    expect(render("connected", recent)).toContain("chat.mediaNotDownloaded");
    const failed = render("connected", recent, "failed");
    expect(failed).toContain("chat.downloadFailed");
    expect(failed).toContain("chat.retryDownload");
  });

  test("shows a neutral loading state while the connection list loads", () => {
    for (const status of ["pending", "failed"] as const) {
      const html = render({ kind: "loading" }, recent, status);
      expect(html).toContain("common.loading");
      expect(html).not.toContain("chat.mediaNotDownloaded");
      expect(html).not.toContain("chat.downloadFailed");
      expect(html).not.toContain("chat.retryDownload");
      expect(html).not.toContain("chat.mediaUnavailableOnWhatsApp");
    }
  });

  test("falls back to today's states when the connection list fails", () => {
    expect(render({ kind: "error" }, recent)).toContain(
      "chat.mediaNotDownloaded",
    );
    const failed = render({ kind: "error" }, recent, "failed");
    expect(failed).toContain("chat.retryDownload");
  });

  test("own-bubble unavailable state uses bubble tokens and hides the icon", () => {
    const html = render("disconnected", recent, "pending", true);
    expect(html).toContain("chat.mediaUnavailableOnWhatsApp");
    expect(html).toContain("text-bubble-fg");
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("text-white/60");
  });
});
