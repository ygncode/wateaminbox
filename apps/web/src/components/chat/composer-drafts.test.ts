import { beforeEach, describe, expect, test } from "bun:test";
import { clearDraftsForTest, readDraft, writeDraft } from "./composer-drafts";

describe("composer drafts", () => {
  beforeEach(clearDraftsForTest);

  test("a draft is kept for its own conversation only", () => {
    writeDraft("w:a", "half a sentence");
    expect(readDraft("w:a")).toBe("half a sentence");
    expect(readDraft("w:b")).toBe("");
  });

  test("sending, which empties the box, forgets the draft", () => {
    writeDraft("w:a", "hello");
    writeDraft("w:a", "");
    expect(readDraft("w:a")).toBe("");
  });

  test("the oldest draft goes first when there are too many", () => {
    for (let index = 0; index < 200; index++) {
      writeDraft(`w:${index}`, "x");
    }
    // Touched again, so it is no longer the oldest.
    writeDraft("w:0", "still here");
    writeDraft("w:new", "y");
    expect(readDraft("w:0")).toBe("still here");
    expect(readDraft("w:1")).toBe("");
    expect(readDraft("w:new")).toBe("y");
  });
});
