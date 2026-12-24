import { describe, expect, test } from "bun:test";
import { metaAccountScope, parseMetaAppConfig } from "./config";

const valid = {
  META_APP_ID: "1234567890123456",
  META_APP_SECRET: "0123456789abcdef0123456789abcdef",
  META_WEBHOOK_VERIFY_TOKEN: "a-long-random-verify-token",
  META_GRAPH_API_VERSION: "",
};

describe("Meta app configuration", () => {
  test("is off when nothing is set", () => {
    expect(
      parseMetaAppConfig({
        META_APP_ID: "",
        META_APP_SECRET: " ",
        META_WEBHOOK_VERIFY_TOKEN: "",
        META_GRAPH_API_VERSION: "",
      }),
    ).toBeNull();
    // A version alone configures nothing.
    expect(
      parseMetaAppConfig({
        META_APP_ID: "",
        META_APP_SECRET: "",
        META_WEBHOOK_VERIFY_TOKEN: "",
        META_GRAPH_API_VERSION: "v24.0",
      }),
    ).toBeNull();
  });

  test("reads a complete configuration and pins a Graph version", () => {
    expect(parseMetaAppConfig(valid)).toEqual({
      appId: valid.META_APP_ID,
      appSecret: valid.META_APP_SECRET,
      verifyToken: valid.META_WEBHOOK_VERIFY_TOKEN,
      graphVersion: "v24.0",
    });
    expect(
      parseMetaAppConfig({ ...valid, META_GRAPH_API_VERSION: "v23.0" })
        ?.graphVersion,
    ).toBe("v23.0");
  });

  test("refuses to start half-configured rather than looking switched off", () => {
    for (const key of [
      "META_APP_ID",
      "META_APP_SECRET",
      "META_WEBHOOK_VERIFY_TOKEN",
    ] as const) {
      expect(() => parseMetaAppConfig({ ...valid, [key]: "" })).toThrow(
        "must be set together",
      );
    }
  });

  test("refuses values that cannot be what they claim", () => {
    expect(() =>
      parseMetaAppConfig({ ...valid, META_APP_ID: "my-app" }),
    ).toThrow("META_APP_ID");
    expect(() =>
      parseMetaAppConfig({ ...valid, META_APP_SECRET: "too-short" }),
    ).toThrow("META_APP_SECRET");
    expect(() =>
      parseMetaAppConfig({ ...valid, META_WEBHOOK_VERIFY_TOKEN: "short" }),
    ).toThrow("META_WEBHOOK_VERIFY_TOKEN");
    expect(() =>
      parseMetaAppConfig({
        ...valid,
        META_WEBHOOK_VERIFY_TOKEN: "has a space in the token",
      }),
    ).toThrow("META_WEBHOOK_VERIFY_TOKEN");
    expect(() =>
      parseMetaAppConfig({ ...valid, META_GRAPH_API_VERSION: "latest" }),
    ).toThrow("META_GRAPH_API_VERSION");
  });

  test("an error never repeats the secret it complains about", () => {
    try {
      parseMetaAppConfig({ ...valid, META_APP_SECRET: "not-hex-secret-value" });
    } catch (error) {
      expect(String(error)).not.toContain("not-hex-secret-value");
    }
  });

  test("scopes accounts per channel", () => {
    expect(metaAccountScope("whatsapp")).toBe("meta:whatsapp");
    expect(metaAccountScope("messenger")).toBe("meta:messenger");
  });
});
