import type { Channel, ChannelProvider } from "@wateaminbox/shared";
import type { ComponentType } from "react";
import type { ChannelProviderAvailability } from "@/lib/api/channel-accounts";
import {
  EmailMark,
  InstagramMark,
  LineMark,
  MessengerMark,
  TelegramMark,
  WhatsAppMark,
} from "./channel-icons";

/** The provider key of an account or tile served by a channel gateway. */
export const GATEWAY_PROVIDER: ChannelProvider = "external_gateway";

export interface ChannelCatalogEntry {
  /** Stable key; also the value the picker reports on select. */
  key: string;
  name: string;
  channel: Channel;
  provider: ChannelProvider | null;
  Mark: ComponentType<{ className?: string }>;
  /** Tile background, so each provider keeps its own brand colour. */
  tileClassName: string;
  /**
   * `false` for providers the RFC names but no adapter implements yet. They
   * are shown greyed rather than hidden: the roadmap is part of what the page
   * communicates, and a picker that lists only two apps reads as broken.
   */
  implemented: boolean;
  /** Short line under an unimplemented provider. */
  note?: string;
  /**
   * The channel's own name, where it differs from the tile's. Telegram has a
   * tile per way of connecting; prose about a conversation says "Telegram".
   */
  channelName?: string;
  /**
   * An entry that exists only where the deployment runs a gateway for its
   * channel. Unlike a roadmap placeholder it is not shown greyed without
   * one: a channel that already has a real tile should not also advertise
   * a second way of connecting that this deployment does not offer.
   */
  gatewayOnly?: boolean;
  /**
   * Where the operator finds the scanner in the channel's own app, as a
   * translation key, when it is not obvious.
   */
  scanHintKey?: string;
}

/**
 * The provider key of every Meta channel: WhatsApp Business Platform,
 * Messenger and Instagram. One Meta app per deployment serves all three, so
 * they share a provider and are told apart by channel.
 */
export const META_PROVIDER: ChannelProvider = "meta_cloud";

/** Providers that serve several channels, so a tile is matched on both. */
function isMultiChannelProvider(provider: string | null): boolean {
  return provider === GATEWAY_PROVIDER || provider === META_PROVIDER;
}

/**
 * Everything the product can or will connect, in the order the picker shows.
 *
 * WhatsApp (both ways of connecting), Telegram, Messenger and Instagram have
 * adapters; the rest are placeholders for the providers the channel-neutral
 * spine was designed around. Whether an implemented provider can actually be
 * connected *right now* is a workspace question, answered by
 * GET /channel-accounts/providers - not by this list. This is the list an
 * existing account is matched against; the picker shows
 * `resolveChannelCatalog`, where a Meta channel the workspace was not given
 * is a placeholder.
 */
export const CHANNEL_CATALOG: ChannelCatalogEntry[] = [
  {
    // Named for how it connects, not for the app. A workspace links a phone
    // the way WhatsApp Web does, which is a different product decision from
    // the official Business API below - and the difference matters enough
    // (one phone, no template messaging) that the picker should not blur it.
    key: "whatsapp_linked_device",
    name: "WhatsApp Web",
    channel: "whatsapp",
    provider: "whatsapp_linked_device",
    Mark: WhatsAppMark,
    tileClassName: "bg-brand-whatsapp text-white",
    implemented: true,
    channelName: "WhatsApp",
  },
  {
    // The official WhatsApp Business Platform (Cloud API), connected with a
    // phone number ID and a system-user token from the deployment's Meta app.
    key: "whatsapp_cloud_api",
    name: "WhatsApp Business",
    channel: "whatsapp",
    provider: META_PROVIDER,
    Mark: WhatsAppMark,
    tileClassName: "bg-brand-whatsapp-business text-white",
    implemented: true,
    channelName: "WhatsApp",
  },
  {
    // A person's own Telegram account, linked like a phone. It sees what the
    // account sees, groups included, which a bot does not.
    key: "telegram_account",
    name: "Telegram",
    channel: "telegram",
    provider: null,
    Mark: TelegramMark,
    tileClassName: "bg-brand-telegram text-white",
    implemented: false,
    gatewayOnly: true,
    scanHintKey: "connections.gateway.scanHintTelegram",
  },
  {
    // Telegram offers bots and user accounts; this connects a bot, and a bot
    // cannot see ordinary group messages unless privacy mode is turned off.
    // Saying so on the tile is cheaper than explaining an empty group inbox.
    key: "telegram_bot",
    name: "Telegram Bot",
    channel: "telegram",
    provider: "telegram_bot",
    Mark: TelegramMark,
    tileClassName: "bg-brand-telegram text-white",
    implemented: true,
    channelName: "Telegram",
  },
  {
    key: "messenger",
    name: "Messenger",
    channel: "messenger",
    provider: META_PROVIDER,
    Mark: MessengerMark,
    tileClassName: "bg-brand-messenger text-white",
    implemented: true,
  },
  {
    key: "instagram",
    name: "Instagram",
    channel: "instagram",
    provider: META_PROVIDER,
    Mark: InstagramMark,
    tileClassName:
      "bg-gradient-to-br from-brand-instagram-1 via-brand-instagram-2 to-brand-instagram-3 text-white",
    implemented: true,
  },
  {
    key: "line",
    name: "LINE",
    channel: "line",
    provider: null,
    Mark: LineMark,
    tileClassName: "bg-brand-line text-white",
    implemented: false,
    note: "Planned",
  },
  {
    key: "email",
    name: "Email",
    channel: "email",
    provider: null,
    Mark: EmailMark,
    tileClassName: "bg-fg-muted text-white",
    implemented: false,
    note: "Planned",
  },
];

/**
 * The catalog as this workspace can actually be served it.
 *
 * A channel gateway is deployment configuration, not something this build
 * knows about: the server lists one per channel it has a gateway for. When it
 * does, that channel's placeholder tile becomes a real one. Without a gateway
 * those tiles stay as they are, so a channel is never offered on the strength
 * of this list alone.
 *
 * The Meta channels work the other way round. The adapters exist, but the
 * server lists one only for a workspace that has been given the provider on
 * a deployment that has a Meta app. Without that record the tile is a
 * roadmap placeholder like any other: a workspace that cannot use the
 * channel has nothing to act on, so it is not shown a disabled row. This
 * also covers the list still loading, so the tiles never appear and then
 * drop away.
 */
export function resolveChannelCatalog(
  availability: ChannelProviderAvailability[] | undefined,
): ChannelCatalogEntry[] {
  const gatewayChannels = new Set<string>();
  const metaChannels = new Set<string>();
  for (const record of availability ?? []) {
    if (record.provider === GATEWAY_PROVIDER) {
      gatewayChannels.add(record.channel);
    } else if (record.provider === META_PROVIDER) {
      metaChannels.add(record.channel);
    }
  }
  if (gatewayChannels.size === 0 && metaChannels.size === 0) {
    return PLAIN_CATALOG;
  }
  return buildCatalog(gatewayChannels, metaChannels);
}

function buildCatalog(
  gatewayChannels: ReadonlySet<string>,
  metaChannels: ReadonlySet<string>,
): ChannelCatalogEntry[] {
  return CHANNEL_CATALOG.filter(
    (entry) => !entry.gatewayOnly || gatewayChannels.has(entry.channel),
  ).map((entry) => {
    if (entry.provider === null && gatewayChannels.has(entry.channel)) {
      return {
        ...entry,
        provider: GATEWAY_PROVIDER,
        implemented: true,
        note: undefined,
      };
    }
    if (entry.provider === META_PROVIDER && !metaChannels.has(entry.channel)) {
      // No provider either: a placeholder must not be able to start a
      // connect flow.
      return { ...entry, provider: null, implemented: false, note: "Planned" };
    }
    return entry;
  });
}

/** The catalog of a workspace served neither a gateway nor a Meta channel. */
const PLAIN_CATALOG = buildCatalog(new Set(), new Set());

/**
 * The catalog entry that owns a connected account, for list rendering.
 *
 * Exact provider first. Falling back to the channel is for an adapter this
 * build does not list yet, and a channel can hold more than one entry - a
 * WhatsApp account may be linked-device or the Business API - so the fallback
 * prefers an entry that is actually implemented rather than whichever happens
 * to come first. An account that exists was connected through something real.
 */
export function catalogEntryForAccount(
  channel: string,
  provider: string,
): ChannelCatalogEntry | undefined {
  if (provider === GATEWAY_PROVIDER) {
    // No entry names the gateway provider outright: a gateway serves
    // whichever channel the deployment gives it. The account's entry is the
    // one its channel keeps open for a gateway.
    const gatewayEntry = CHANNEL_CATALOG.find(
      (entry) => entry.channel === channel && entry.provider === null,
    );
    if (gatewayEntry) return gatewayEntry;
  }
  const byProvider = CHANNEL_CATALOG.find(
    (entry) =>
      entry.provider === provider &&
      // The Meta provider serves three channels; the tile is the channel's.
      (provider !== META_PROVIDER || entry.channel === channel),
  );
  if (byProvider) return byProvider;
  const sameChannel = CHANNEL_CATALOG.filter(
    (entry) => entry.channel === channel,
  );
  return sameChannel.find((entry) => entry.implemented) ?? sameChannel[0];
}

/**
 * Why a provider cannot be picked, or `null` when it can.
 *
 * Kept free of React so the rule that decides what the grid offers is
 * testable on its own: it is the difference between a picker that explains
 * itself and one that accepts a click and then fails at submit.
 *
 * Fails closed. An availability list that is still loading, missing, or
 * silent about a provider never yields "available".
 */
export function channelUnavailableReason(
  entry: ChannelCatalogEntry,
  availability: ChannelProviderAvailability[] | undefined,
  isLoading: boolean,
): string | null {
  if (!entry.implemented) return entry.note ?? "Not available yet";
  if (isLoading) return "Checking availability";
  const record = availability?.find(
    (candidate) =>
      candidate.provider === entry.provider &&
      // Several channels can each have a gateway, and they all share one
      // provider key, so a gateway tile is matched on its channel as well.
      // The Meta channels share a provider key the same way.
      (!isMultiChannelProvider(entry.provider) ||
        candidate.channel === entry.channel),
  );
  if (!record) return "Unavailable for this workspace";
  if (record.available) return null;
  return record.unavailableReason ?? "Unavailable for this workspace";
}

/** Human name for a channel, for prose the user reads. */
export function channelDisplayName(channel: string): string {
  const entry = CHANNEL_CATALOG.find(
    (candidate) => candidate.channel === channel,
  );
  return entry?.channelName ?? entry?.name ?? channel;
}
