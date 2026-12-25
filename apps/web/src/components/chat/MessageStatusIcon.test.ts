import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import en from "@/locales/en.json";
import { getErrorMessage, getSendRefusalMessage } from "./MessageStatusIcon";

const lookup = (key: string): string | undefined => {
  let node: unknown = en;
  for (const part of key.split(".")) {
    node = (node as Record<string, unknown> | undefined)?.[part];
  }
  return typeof node === "string" ? node : undefined;
};
const t = ((key: string, fallback?: string) =>
  lookup(key) ?? fallback ?? key) as unknown as TFunction;

class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// Review 1, finding 21.
describe("send failure wording", () => {
  test("a refusal is translated by its code, not shown in the server's English", () => {
    const closed = new Refusal(
      "MESSAGING_WINDOW_CLOSED",
      "This customer has not written recently enough for a free-form message. Send a template instead.",
    );
    expect(getSendRefusalMessage(t, closed, { templates: true })).toBe(
      lookup("chat.sendErrors.windowClosed")!,
    );
    // Messenger has no templates, so it is not told to send one.
    const neutral = getSendRefusalMessage(t, closed, { templates: false });
    expect(neutral).toBe(lookup("chat.sendErrors.windowClosedNoTemplate")!);
    expect(neutral.toLowerCase()).not.toContain("template");
    expect(
      getSendRefusalMessage(
        t,
        new Refusal("ATTACHMENT_TYPE_UNSUPPORTED", "server text"),
      ),
    ).toBe(lookup("chat.sendErrors.mediaTypeUnsupported")!);
    expect(
      getSendRefusalMessage(t, new Refusal("ATTACHMENT_TOO_LARGE", "x")),
    ).toBe(lookup("chat.sendErrors.attachmentTooLarge")!);
  });

  test("anything else keeps the server's own message", () => {
    expect(getSendRefusalMessage(t, new Refusal("OTHER", "Not allowed"))).toBe(
      "Not allowed",
    );
    expect(getSendRefusalMessage(t, "nonsense")).toBe(
      lookup("chat.sendErrors.unknown")!,
    );
  });

  test("a problem with the business's own number is not blamed on the customer", () => {
    const own = getErrorMessage(t, "whatsapp_phone_not_registered");
    expect(own).toBe(lookup("chat.sendErrors.businessNumberNotRegistered")!);
    expect(own).not.toBe(getErrorMessage(t, "whatsapp_recipient_unreachable"));
    expect(getErrorMessage(t, "whatsapp_spam_rate_limited")).toBe(
      lookup("chat.sendErrors.accountRestricted")!,
    );
    expect(getErrorMessage(t, "whatsapp_media_type_unsupported")).toBe(
      lookup("chat.sendErrors.mediaTypeUnsupported")!,
    );
  });
});
