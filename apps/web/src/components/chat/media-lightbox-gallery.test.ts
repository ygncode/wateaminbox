import { describe, expect, test } from "bun:test";
import type { Message } from "@wateaminbox/shared";
import {
  buildAlbumLightboxItems,
  galleryDisplayTotal,
  galleryItemLabelKey,
  galleryPlaceholderKind,
  isPageUnzoomed,
  galleryKeyDelta,
  gallerySwipeDelta,
  stepGalleryIndex,
} from "./media-lightbox-gallery";

function message(
  id: string,
  overrides: {
    content?: string;
    messageType?: string;
    mediaUrl?: string;
    mediaPending?: boolean;
    mediaDownloadStatus?: string;
  } = {},
): Message {
  return {
    id,
    content: overrides.content ?? "",
    messageType: overrides.messageType ?? "image",
    metadata: {
      ...(overrides.mediaUrl === undefined
        ? {}
        : { mediaUrl: overrides.mediaUrl }),
      ...(overrides.mediaPending ? { mediaPending: true } : {}),
      ...(overrides.mediaDownloadStatus
        ? { mediaDownloadStatus: overrides.mediaDownloadStatus }
        : {}),
    },
  } as unknown as Message;
}

describe("buildAlbumLightboxItems", () => {
  test("keeps album order, media types and unavailable items", () => {
    const items = buildAlbumLightboxItems(
      [
        message("a", { mediaUrl: "https://m/a.jpg" }),
        message("b", { messageType: "video", mediaUrl: "https://m/b.mp4" }),
        message("c"),
      ],
      "Trip",
    );
    const base = {
      caption: "Trip",
      ownCaption: undefined,
      pending: false,
      downloadStatus: null,
    };
    expect(items).toEqual([
      { ...base, id: "a", src: "https://m/a.jpg", mediaType: "image" },
      { ...base, id: "b", src: "https://m/b.mp4", mediaType: "video" },
      { ...base, id: "c", src: undefined, mediaType: "image" },
    ]);
  });

  test("an item's own caption wins over the album caption", () => {
    const items = buildAlbumLightboxItems(
      [
        message("a", { content: "First", mediaUrl: "u" }),
        message("b", { content: "  ", mediaUrl: "v" }),
      ],
      "First",
    );
    expect(items.map((item) => item.caption)).toEqual(["First", "First"]);
    expect(items.map((item) => item.ownCaption)).toEqual(["First", undefined]);
    expect(buildAlbumLightboxItems([message("x")])[0].caption).toBeUndefined();
  });
});

describe("stepGalleryIndex", () => {
  test("moves within bounds and stops at both ends", () => {
    expect(stepGalleryIndex(0, 1, 3)).toBe(1);
    expect(stepGalleryIndex(2, -1, 3)).toBe(1);
    expect(stepGalleryIndex(0, -1, 3)).toBeNull();
    expect(stepGalleryIndex(2, 1, 3)).toBeNull();
    expect(stepGalleryIndex(0, 1, 0)).toBeNull();
  });
});

describe("galleryKeyDelta", () => {
  test("maps arrows and mirrors them in RTL", () => {
    expect(galleryKeyDelta("ArrowRight", false)).toBe(1);
    expect(galleryKeyDelta("ArrowLeft", false)).toBe(-1);
    expect(galleryKeyDelta("ArrowRight", true)).toBe(-1);
    expect(galleryKeyDelta("ArrowLeft", true)).toBe(1);
    expect(galleryKeyDelta("ArrowUp", false)).toBeNull();
    expect(galleryKeyDelta("Enter", false)).toBeNull();
  });
});

describe("gallerySwipeDelta", () => {
  test("left swipe moves forward in LTR, backward in RTL", () => {
    expect(gallerySwipeDelta(-80, 5, false)).toBe(1);
    expect(gallerySwipeDelta(80, 5, false)).toBe(-1);
    expect(gallerySwipeDelta(-80, 5, true)).toBe(-1);
    expect(gallerySwipeDelta(80, 5, true)).toBe(1);
  });

  test("ignores short or mostly vertical gestures", () => {
    expect(gallerySwipeDelta(-20, 0, false)).toBeNull();
    expect(gallerySwipeDelta(-80, 120, false)).toBeNull();
  });
});

describe("galleryPlaceholderKind", () => {
  test("distinguishes pending, downloading, failed and unavailable", () => {
    const [loaded, pending, downloading, failed, missing] =
      buildAlbumLightboxItems([
        message("a", { mediaUrl: "u" }),
        message("b", { mediaPending: true, mediaDownloadStatus: "pending" }),
        message("c", {
          mediaPending: true,
          mediaDownloadStatus: "downloading",
        }),
        message("d", { mediaPending: true, mediaDownloadStatus: "failed" }),
        message("e"),
      ]);
    expect(galleryPlaceholderKind(loaded)).toBeNull();
    expect(galleryPlaceholderKind(pending)).toBe("pending");
    expect(galleryPlaceholderKind(downloading)).toBe("downloading");
    expect(galleryPlaceholderKind(failed)).toBe("failed");
    expect(galleryPlaceholderKind(missing)).toBe("unavailable");
  });
});

describe("galleryDisplayTotal", () => {
  test("shows the announced album size, never fewer than received items", () => {
    expect(galleryDisplayTotal(4, 9)).toBe(9);
    expect(galleryDisplayTotal(4, 2)).toBe(4);
    expect(galleryDisplayTotal(4)).toBe(4);
    expect(galleryDisplayTotal(4, Number.NaN)).toBe(4);
  });
});

describe("galleryItemLabelKey", () => {
  test("labels photos and videos separately", () => {
    expect(galleryItemLabelKey("image")).toBe("chat.albumPhotoLabel");
    expect(galleryItemLabelKey("video")).toBe("chat.albumVideoLabel");
  });
});

describe("isPageUnzoomed", () => {
  test("allows swipes only at (about) 1x page scale", () => {
    expect(isPageUnzoomed(undefined)).toBe(true);
    expect(isPageUnzoomed(1)).toBe(true);
    expect(isPageUnzoomed(1.005)).toBe(true);
    expect(isPageUnzoomed(1.5)).toBe(false);
    expect(isPageUnzoomed(2)).toBe(false);
  });
});
