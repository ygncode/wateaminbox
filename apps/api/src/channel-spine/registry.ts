import {
  LinePersonalAdapter,
  LineSessionTransport,
} from "@wateaminbox/adapter-line-personal";
import {
  TelegramBotAdapter,
  TelegramBotApiTransport,
} from "@wateaminbox/adapter-telegram";
import {
  ChannelCredentialKeyError,
  resolveTelegramWebhookSecret,
} from "../services/channel-credential.service.js";
import { ChannelAdapterRegistry } from "./application/adapter-registry.js";
import { lineTransportPorts } from "./providers/line-personal/transport-ports.js";
import { telegramTransportPorts } from "./providers/telegram-bot/ports.js";
import { WhatsAppLinkedDeviceAdapter } from "./providers/whatsapp-linked-device/adapter.js";
import { LinkedDeviceNatsTransport } from "./providers/whatsapp-linked-device/transport.js";

/** Composition root: provider imports are intentionally confined to this layer. */
export const channelAdapterRegistry = new ChannelAdapterRegistry();
channelAdapterRegistry.register(
  new WhatsAppLinkedDeviceAdapter(new LinkedDeviceNatsTransport()),
);
channelAdapterRegistry.register(
  new TelegramBotAdapter({
    resolveWebhookSecret: resolveTelegramWebhookSecret,
    isCredentialUnavailable: (error) =>
      error instanceof ChannelCredentialKeyError,
    outboundTransport: new TelegramBotApiTransport(telegramTransportPorts),
  }),
);
channelAdapterRegistry.register(
  new LinePersonalAdapter({
    outboundTransport: new LineSessionTransport(lineTransportPorts),
  }),
);
