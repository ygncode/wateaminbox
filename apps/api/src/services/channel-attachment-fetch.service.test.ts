import { describe, expect, test } from "bun:test";
import {
  lineFetchReference,
  storedContentType,
} from "./channel-attachment-fetch.service";

describe("stored attachment content type", () => {
  test("prefers the downloaded type over a provider-declared type", () => {
    expect(storedContentType("image/jpeg", "text/html")).toBe("image/jpeg");
  });

  test("rejects active or scriptable types", () => {
    expect(storedContentType("text/html", "image/svg+xml")).toBe(
      "application/octet-stream",
    );
    expect(storedContentType("image/svg")).toBe("application/octet-stream");
    expect(storedContentType("application/javascript")).toBe(
      "application/octet-stream",
    );
  });

  test("keeps ordinary media types", () => {
    expect(storedContentType("video/mp4; codecs=avc1")).toBe("video/mp4");
    expect(storedContentType("application/pdf")).toBe("application/pdf");
  });
});

describe("what a LINE fetch reads off the imported message", () => {
  test("passes on the delivery time and whether the message was sealed", () => {
    expect(
      lineFetchReference({
        line: { sealed: false, contentType: "IMAGE", deliveredTime: 1_700 },
      }),
    ).toEqual({ deliveredTime: 1_700, sealed: false });
    expect(
      lineFetchReference({ line: { sealed: true, deliveredTime: 1_700 } }),
    ).toEqual({ deliveredTime: 1_700, sealed: true });
  });

  test("an unknown sealing is left unknown, so the envelope is looked up", () => {
    // `sealed: false` skips the history request. Guessing it would send a
    // sealed image down the path that cannot open it.
    expect(lineFetchReference({ line: { deliveredTime: 5 } })).toEqual({
      deliveredTime: 5,
    });
    expect(lineFetchReference({ line: { sealed: "no" } })).toEqual({
      deliveredTime: 0,
    });
  });

  test("metadata that is missing or malformed yields no delivery time", () => {
    expect(lineFetchReference(null)).toEqual({ deliveredTime: 0 });
    expect(lineFetchReference({ line: "x" })).toEqual({ deliveredTime: 0 });
    expect(lineFetchReference({ line: { deliveredTime: -3 } })).toEqual({
      deliveredTime: 0,
    });
  });
});
