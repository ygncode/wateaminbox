import { describe, expect, test } from "bun:test";
import type { ChannelProviderAvailability } from "@/lib/api/channel-accounts";
import {
  CHANNEL_CATALOG,
  catalogEntryForAccount,
  channelDisplayName,
  channelUnavailableReason,
  resolveChannelCatalog,
} from "./channel-catalog";

const entry = (key: string) => {
  const found = CHANNEL_CATALOG.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`No catalog entry: ${key}`);
  return found;
};

const AVAILABLE: ChannelProviderAvailability[] = [
  {
    channel: "whatsapp",
    provider: "whatsapp_linked_device",
    available: true,
    unavailableReason: null,
  },
  {
    channel: "telegram",
    provider: "telegram_bot",
    available: true,
    unavailableReason: null,
  },
];

describe("channel catalog", () => {
  test("offers every channel the spine models, with the built adapters live", () => {
    // EXTENSION POINT: a new Meta channel replaces only its own slot line,
    // so branches adding different channels merge without a conflict.
    const live = [
      "whatsapp_linked_device",
      "whatsapp_cloud_api",
      "telegram_bot",
      // messenger:
      // (slot: "messenger",)
      // instagram:
      // (slot: "instagram",)
    ];
    expect(
      CHANNEL_CATALOG.filter((candidate) => candidate.implemented).map(
        (candidate) => candidate.key,
      ),
    ).toEqual(live);
    // A placeholder must never claim a provider, or the picker would try to
    // start a connect flow that does not exist.
    expect(
      CHANNEL_CATALOG.filter((candidate) => !candidate.implemented).every(
        (candidate) => candidate.provider === null,
      ),
    ).toBe(true);
  });

  test("matches a connected account to its brand, by provider then channel", () => {
    expect(catalogEntryForAccount("telegram", "telegram_bot")?.name).toBe(
      "Telegram Bot",
    );
    expect(
      catalogEntryForAccount("whatsapp", "whatsapp_linked_device")?.name,
    ).toBe("WhatsApp Web");
    // WhatsApp holds two entries, one per way of connecting; an account
    // lands on its own.
    expect(catalogEntryForAccount("whatsapp", "meta_cloud")?.name).toBe(
      "WhatsApp Business",
    );
    // An adapter this build does not list still renders under its channel,
    // on an entry that can actually be connected: an account that exists
    // was connected through something real, never through a coming-soon tile.
    expect(catalogEntryForAccount("whatsapp", "twilio")?.name).toBe(
      "WhatsApp Web",
    );
    // The Meta provider serves several channels, so the channel decides.
    expect(catalogEntryForAccount("telegram", "meta_cloud")?.channel).toBe(
      "telegram",
    );
    expect(channelDisplayName("whatsapp")).toBe("WhatsApp");
    expect(catalogEntryForAccount("sms", "twilio")).toBeUndefined();
  });
});

describe("channelUnavailableReason", () => {
  test("clears a provider the workspace reports as available", () => {
    expect(
      channelUnavailableReason(entry("telegram_bot"), AVAILABLE, false),
    ).toBeNull();
  });

  test("surfaces the server's own reason rather than a generic one", () => {
    expect(
      channelUnavailableReason(
        entry("telegram_bot"),
        [
          AVAILABLE[0]!,
          {
            channel: "telegram",
            provider: "telegram_bot",
            available: false,
            unavailableReason: "Channel storage indexes are not ready",
          },
        ],
        false,
      ),
    ).toBe("Channel storage indexes are not ready");
  });

  test("fails closed while loading, on a missing list, and on a silent list", () => {
    expect(
      channelUnavailableReason(entry("telegram_bot"), AVAILABLE, true),
    ).toBe("Checking availability");
    expect(
      channelUnavailableReason(entry("telegram_bot"), undefined, false),
    ).toBe("Unavailable for this workspace");
    expect(
      channelUnavailableReason(entry("telegram_bot"), [AVAILABLE[0]!], false),
    ).toBe("Unavailable for this workspace");
  });

  test("never clears a provider that has no adapter, however available it looks", () => {
    expect(
      channelUnavailableReason(
        entry("email"),
        [
          ...AVAILABLE,
          {
            channel: "email",
            provider: "meta_cloud",
            available: true,
            unavailableReason: null,
          },
        ],
        false,
      ),
    ).toBe("Planned");
  });
});

describe("Meta channels", () => {
  const WHATSAPP_CLOUD: ChannelProviderAvailability = {
    channel: "whatsapp",
    provider: "meta_cloud",
    available: true,
    unavailableReason: null,
  };

  test("a Meta tile is matched on its channel, not only its provider", () => {
    expect(
      channelUnavailableReason(
        entry("whatsapp_cloud_api"),
        [...AVAILABLE, WHATSAPP_CLOUD],
        false,
      ),
    ).toBeNull();
    // Another Meta channel being ready says nothing about this one.
    expect(
      channelUnavailableReason(
        entry("whatsapp_cloud_api"),
        [...AVAILABLE, { ...WHATSAPP_CLOUD, channel: "messenger" }],
        false,
      ),
    ).toBe("Not set up on this server");
  });

  test("says the server is not set up when no Meta app is configured", () => {
    expect(
      channelUnavailableReason(entry("whatsapp_cloud_api"), AVAILABLE, false),
    ).toBe("Not set up on this server");
    expect(
      channelUnavailableReason(
        entry("whatsapp_cloud_api"),
        [
          {
            ...WHATSAPP_CLOUD,
            available: false,
            unavailableReason: "This channel is not enabled for this workspace",
          },
        ],
        false,
      ),
    ).toBe("This channel is not enabled for this workspace");
  });
});

describe("inbox account marks", () => {
  test("every account the scope selector can list resolves to a brand mark", () => {
    // The selector previously listed accounts as bare text, so a WhatsApp
    // number and a Telegram bot were indistinguishable. Each row needs an
    // entry to draw, and the two live adapters must always have one.
    expect(
      catalogEntryForAccount("whatsapp", "whatsapp_linked_device"),
    ).toBeDefined();
    expect(catalogEntryForAccount("telegram", "telegram_bot")).toBeDefined();
    for (const entry of CHANNEL_CATALOG) {
      expect(typeof entry.Mark).toBe("function");
      expect(entry.tileClassName.length).toBeGreaterThan(0);
    }
  });
});

describe("channel gateways", () => {
  const LINE_GATEWAY: ChannelProviderAvailability = {
    channel: "line",
    provider: "external_gateway",
    available: true,
    unavailableReason: null,
  };

  test("the catalog is untouched when the server lists no gateway", () => {
    const plain = resolveChannelCatalog(AVAILABLE);
    expect(resolveChannelCatalog(undefined)).toBe(plain);
    // Everything except the tiles that only exist where a gateway does.
    expect(plain).toEqual(
      CHANNEL_CATALOG.filter((candidate) => !candidate.gatewayOnly),
    );
    expect(
      plain.some((candidate) => candidate.key === "telegram_account"),
    ).toBe(false);
    expect(plain.some((candidate) => candidate.key === "line")).toBe(true);
  });

  test("a Telegram gateway adds a second Telegram tile beside the bot", () => {
    const telegramGateway = { ...LINE_GATEWAY, channel: "telegram" as const };
    const resolved = resolveChannelCatalog([...AVAILABLE, telegramGateway]);
    const personal = resolved.find(
      (candidate) => candidate.key === "telegram_account",
    );
    expect(personal).toMatchObject({
      name: "Telegram",
      provider: "external_gateway",
      implemented: true,
    });
    expect(
      channelUnavailableReason(
        personal!,
        [...AVAILABLE, telegramGateway],
        false,
      ),
    ).toBeNull();
    // The bot tile is still there, still a bot, and its availability is its
    // own: both records are on the telegram channel.
    const bot = resolved.find((candidate) => candidate.key === "telegram_bot")!;
    expect(bot.provider).toBe("telegram_bot");
    expect(
      channelUnavailableReason(
        bot,
        [
          { ...AVAILABLE[1], available: false, unavailableReason: "No bots" },
          telegramGateway,
        ],
        false,
      ),
    ).toBe("No bots");
    // A LINE gateway alone does not bring the Telegram tile with it.
    expect(
      resolveChannelCatalog([LINE_GATEWAY]).some(
        (candidate) => candidate.key === "telegram_account",
      ),
    ).toBe(false);
  });

  test("accounts and prose on a channel with two tiles get the right name", () => {
    expect(catalogEntryForAccount("telegram", "external_gateway")?.key).toBe(
      "telegram_account",
    );
    expect(catalogEntryForAccount("telegram", "telegram_bot")?.key).toBe(
      "telegram_bot",
    );
    // A conversation is "on Telegram" whichever way the account connected.
    expect(channelDisplayName("telegram")).toBe("Telegram");
    expect(channelDisplayName("line")).toBe("LINE");
  });

  test("a gateway turns its channel's placeholder into a real tile, and only that one", () => {
    const resolved = resolveChannelCatalog([...AVAILABLE, LINE_GATEWAY]);
    const line = resolved.find((candidate) => candidate.key === "line");
    expect(line).toMatchObject({
      provider: "external_gateway",
      implemented: true,
    });
    expect(channelUnavailableReason(line!, [LINE_GATEWAY], false)).toBeNull();
    // Every other placeholder stays a placeholder.
    expect(
      resolved
        .filter((candidate) => candidate.key !== "line")
        .filter((candidate) => candidate.provider === "external_gateway"),
    ).toEqual([]);
    // The shared catalog itself is never mutated.
    expect(entry("line").provider).toBeNull();
  });

  test("a gateway for one channel never unlocks another", () => {
    const resolved = resolveChannelCatalog([
      LINE_GATEWAY,
      { ...LINE_GATEWAY, channel: "messenger" },
    ]);
    const line = resolved.find((candidate) => candidate.key === "line")!;
    // Both tiles share one provider key, so availability has to be matched
    // on the channel too: Messenger being ready says nothing about LINE.
    expect(
      channelUnavailableReason(
        line,
        [
          { ...LINE_GATEWAY, channel: "messenger" },
          {
            ...LINE_GATEWAY,
            available: false,
            unavailableReason: "This channel is not enabled for this workspace",
          },
        ],
        false,
      ),
    ).toBe("This channel is not enabled for this workspace");
  });

  test("a built-in adapter is never replaced by a gateway on the same channel", () => {
    const resolved = resolveChannelCatalog([
      ...AVAILABLE,
      { ...LINE_GATEWAY, channel: "telegram" },
    ]);
    expect(
      resolved.find((candidate) => candidate.key === "telegram_bot")?.provider,
    ).toBe("telegram_bot");
  });

  test("a connected gateway account renders under its channel's brand", () => {
    expect(catalogEntryForAccount("line", "external_gateway")?.name).toBe(
      "LINE",
    );
  });
});
