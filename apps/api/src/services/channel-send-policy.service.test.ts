import { describe, expect, test } from "bun:test";
import type { ResolvedCapabilities } from "@wateaminbox/shared";
import {
  messageTypeRefusal,
  messagingWindowRefusal,
} from "./channel-send-policy.service.js";

const capabilities = (
  messageTypes: ResolvedCapabilities["messageTypes"],
  extra: Partial<ResolvedCapabilities> = {},
) => ({ messageTypes, constraints: {}, ...extra }) as ResolvedCapabilities;

describe("channel send policy", () => {
  test("refuses a message type the channel does not list as enabled", () => {
    const instagram = capabilities([
      { type: "text", enabled: true },
      { type: "image", enabled: true },
      { type: "video", enabled: false, unavailableReasonCode: "not_now" },
    ]);
    expect(messageTypeRefusal(instagram, "meta_cloud", "text")).toBeNull();
    expect(messageTypeRefusal(instagram, "meta_cloud", "document")).toEqual({
      status: 400,
      body: {
        error: "Message type is not supported by this channel",
        code: "MESSAGE_TYPE_UNSUPPORTED",
        reason: null,
      },
    });
    expect(
      messageTypeRefusal(instagram, "telegram_bot", "video")?.body.reason,
    ).toBe("not_now");
  });

  test("leaves the linked WhatsApp device's contact route as it was", () => {
    // Its adapter predates the capability contract and does not list every
    // type that route has always accepted.
    expect(
      messageTypeRefusal(
        capabilities([{ type: "text", enabled: true }]),
        "whatsapp_linked_device",
        "reaction",
      ),
    ).toBeNull();
  });

  test("a closed window is named before the message type is", () => {
    const closed = capabilities(
      [{ type: "text", enabled: false, unavailableReasonCode: "closed" }],
      { constraints: { messagingWindowOpen: false }, templates: false },
    );
    expect(messagingWindowRefusal(closed, "text")).toMatchObject({
      status: 409,
      body: { code: "MESSAGING_WINDOW_CLOSED", templatesAvailable: false },
    });
    expect(messagingWindowRefusal(closed, "template")).toBeNull();
  });
});
