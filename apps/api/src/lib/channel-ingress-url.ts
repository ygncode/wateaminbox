import { env } from "./env.js";

/**
 * The base a provider calls back on.
 *
 * Separate from `APP_URL` because the two answer different questions: a
 * webhook needs a publicly routable HTTPS address, while `APP_URL` is where a
 * person opens the app - in local development a tunnel and localhost
 * respectively. Sending invite or OAuth links to the tunnel would be wrong,
 * and pointing a webhook at localhost simply never arrives.
 */
export function channelIngressBaseUrl(): string {
  return (env.CHANNEL_INGRESS_PUBLIC_URL || env.APP_URL).replace(/\/$/, "");
}

/**
 * The base Meta calls back on.
 *
 * `META_WEBHOOK_PUBLIC_URL` moves only Meta's callback. Changing
 * `CHANNEL_INGRESS_PUBLIC_URL` instead would also change the prefix every
 * Telegram bot's webhook is registered under, and the Telegram webhook watch
 * would then flag each connected bot as taken over.
 */
export function metaIngressBaseUrl(
  source: Pick<
    typeof env,
    "META_WEBHOOK_PUBLIC_URL" | "CHANNEL_INGRESS_PUBLIC_URL" | "APP_URL"
  > = env,
): string {
  return (
    source.META_WEBHOOK_PUBLIC_URL ||
    source.CHANNEL_INGRESS_PUBLIC_URL ||
    source.APP_URL
  ).replace(/\/$/, "");
}

/** Every Telegram webhook this server registers starts with this. */
export function telegramIngressUrlPrefix(): string {
  return `${channelIngressBaseUrl()}/api/channel-ingress/telegram_bot/`;
}

/**
 * The base a channel gateway delivers events to.
 *
 * A gateway is this deployment's own process on the private network, so it
 * usually reaches the API directly and never through the public address.
 * Falls back to the public base for a gateway that does live outside.
 */
export function gatewayIngressBaseUrl(): string {
  return (env.CHANNEL_GATEWAY_INGRESS_URL || channelIngressBaseUrl()).replace(
    /\/$/,
    "",
  );
}
