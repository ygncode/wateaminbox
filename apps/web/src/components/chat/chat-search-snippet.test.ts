import { describe, expect, it } from "bun:test";
import { buildSearchSnippet } from "./chat-search-snippet";

const text = (segments: { text: string }[]) =>
  segments.map((segment) => segment.text).join("");
const hits = (segments: { text: string; match: boolean }[]) =>
  segments.filter((segment) => segment.match).map((segment) => segment.text);

describe("buildSearchSnippet", () => {
  it("marks every case-insensitive hit and keeps the original casing", () => {
    const segments = buildSearchSnippet(
      "Invoice sent. INVOICE paid.",
      "invoice",
    );
    expect(hits(segments)).toEqual(["Invoice", "INVOICE"]);
    expect(text(segments)).toBe("Invoice sent. INVOICE paid.");
  });

  it("starts shortly before a hit that sits deep in a long message", () => {
    const content = `${"lorem ipsum ".repeat(40)}the refund is ready`;
    const segments = buildSearchSnippet(content, "refund");
    expect(segments[0]?.match).toBe(false);
    // The lead-in starts on a whole word.
    expect(segments[0]?.text).toBe("…ipsum lorem ipsum the ");
    expect(hits(segments)).toEqual(["refund"]);
    expect(text(segments).length).toBeLessThanOrEqual(142);
  });

  it("matches non-Latin text and collapses line breaks", () => {
    const segments = buildSearchSnippet("နေကောင်းလား\nဆရာ", "ကောင်း");
    expect(hits(segments)).toEqual(["ကောင်း"]);
    expect(text(segments)).toBe("နေကောင်းလား ဆရာ");
  });

  it("treats the query literally", () => {
    expect(hits(buildSearchSnippet("save 100% (a+b)", "100% (a+b)"))).toEqual([
      "100% (a+b)",
    ]);
  });

  it("falls back to the server headline for a stemmed match", () => {
    const segments = buildSearchSnippet(
      "we refunded it",
      "refund",
      "we <mark>refunded</mark> it",
    );
    // "refund" is a literal substring here, so the literal hit wins.
    expect(hits(segments)).toEqual(["refund"]);

    const stemmed = buildSearchSnippet(
      "they were running late",
      "run",
      "they were <mark>running</mark> late",
    );
    expect(hits(stemmed)).toEqual(["run"]);

    const headlineOnly = buildSearchSnippet(
      "the mice ran",
      "mouse",
      "the <mark>mice</mark> ran",
    );
    expect(headlineOnly).toEqual([
      { text: "the ", match: false },
      { text: "mice", match: true },
      { text: " ran", match: false },
    ]);
  });

  it("never interprets markup in the message itself", () => {
    const segments = buildSearchSnippet("<b>hello</b> <mark>x</mark>", "zzz");
    expect(segments).toEqual([
      { text: "<b>hello</b> <mark>x</mark>", match: false },
    ]);
  });

  it("returns the start of the message when nothing can be marked", () => {
    expect(buildSearchSnippet("plain text", "zzz")).toEqual([
      { text: "plain text", match: false },
    ]);
    expect(buildSearchSnippet(null, "zzz")).toEqual([]);
  });
});
