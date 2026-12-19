import { describe, expect, test } from "bun:test";
import type { Message } from "@wateaminbox/shared";
import {
  buildAlbumLightboxItems,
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
  } = {},
): Message {
  return {
    id,
    content: overrides.content ?? "",
    messageType: overrides.messageType ?? "image",
    metadata:
      overrides.mediaUrl === undefined ? {} : { mediaUrl: overrides.mediaUrl },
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
    expect(items).toEqual([
      { id: "a", src: "https://m/a.jpg", mediaType: "image", caption: "Trip" },
      { id: "b", src: "https://m/b.mp4", mediaType: "video", caption: "Trip" },
      { id: "c", src: undefined, mediaType: "image", caption: "Trip" },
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
