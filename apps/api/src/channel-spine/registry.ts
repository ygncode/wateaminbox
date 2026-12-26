import {
  TelegramBotAdapter,
  TelegramBotApiTransport,
} from "@wateaminbox/adapter-telegram";
import {
  ChannelCredentialKeyError,
  resolveTelegramWebhookSecret,
} from "../services/channel-credential.service.js";
import { ChannelAdapterRegistry } from "./application/adapter-registry.js";
import { channelGateways } from "./providers/external-gateway/gateways.js";
import { metaChannelModules } from "./providers/meta/modules.js";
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
// One adapter per configured gateway. With no gateway configured this
// registers nothing, so the provider key stays unknown to the registry and
// every route that asks for it fails closed.
for (const gateway of channelGateways.values()) {
  channelAdapterRegistry.register(gateway.adapter);
}
// One adapter per Meta channel, all under the `meta_cloud` provider. With no
// Meta app configured this registers nothing, as with gateways above.
for (const module of metaChannelModules.values()) {
  channelAdapterRegistry.register(module.adapter);
}
