import { describe, expect, test } from "bun:test";
import { metaIngressBaseUrl } from "./channel-ingress-url.js";

describe("Meta webhook base URL", () => {
  const base = {
    APP_URL: "https://app.example.test/",
    CHANNEL_INGRESS_PUBLIC_URL: "",
    META_WEBHOOK_PUBLIC_URL: "",
  };

  test("falls back to the shared ingress URL, then to the app URL", () => {
    expect(metaIngressBaseUrl(base)).toBe("https://app.example.test");
    expect(
      metaIngressBaseUrl({
        ...base,
        CHANNEL_INGRESS_PUBLIC_URL: "https://hooks.example.test/",
      }),
    ).toBe("https://hooks.example.test");
  });

  test("its own override moves Meta without moving Telegram's prefix", () => {
    // Review finding 23: an operator who changed CHANNEL_INGRESS_PUBLIC_URL
    // for Meta got every connected Telegram bot flagged as taken over.
    expect(
      metaIngressBaseUrl({
        ...base,
        CHANNEL_INGRESS_PUBLIC_URL: "https://hooks.example.test",
        META_WEBHOOK_PUBLIC_URL: "https://meta.example.test/",
      }),
    ).toBe("https://meta.example.test");
  });
});
