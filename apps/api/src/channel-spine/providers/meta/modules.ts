import type { MetaGraphClient } from "@wateaminbox/adapter-meta";
import type { Channel } from "@wateaminbox/shared";
import { env } from "../../../lib/env.js";
import { type MetaAppConfig, parseMetaAppConfig } from "./config.js";
import { createInstagramMetaModule } from "./instagram.js";
import { createMessengerMetaModule } from "./messenger.js";
import type { MetaChannelModule } from "./module.js";
import { createMetaGraphClient } from "./shared.js";
import { createWhatsAppMetaModule } from "./whatsapp.js";

type MetaModuleFactory = (
  app: MetaAppConfig,
  graph: MetaGraphClient,
) => MetaChannelModule;

/**
 * EXTENSION POINT: one factory per Meta channel. Each lives in its own file
 * next to this one. A channel replaces only its own slot line below, so two
 * channels added on separate branches merge without a conflict.
 */
const META_MODULE_FACTORIES: readonly MetaModuleFactory[] = [
  // instagram:
  createInstagramMetaModule,
  // messenger:
  createMessengerMetaModule,
  // whatsapp:
  createWhatsAppMetaModule,
];

/**
 * The Meta app this deployment is configured with, or null when it is not.
 * Read once at startup; a malformed configuration stops the process.
 */
export const metaApp: MetaAppConfig | null = parseMetaAppConfig(env);

/** The Graph client every Meta channel shares, or null when unconfigured. */
export const metaGraph: MetaGraphClient | null = metaApp
  ? createMetaGraphClient(metaApp)
  : null;

/**
 * The Meta channels this deployment serves, by channel.
 *
 * Empty when no Meta app is configured (the default, and every install that
 * has not opted in): nothing is registered, so the provider is reported
 * unavailable and every route that asks for it fails closed.
 */
export const metaChannelModules: ReadonlyMap<Channel, MetaChannelModule> =
  buildMetaChannelModules();

function buildMetaChannelModules(): Map<Channel, MetaChannelModule> {
  const modules = new Map<Channel, MetaChannelModule>();
  if (!metaApp || !metaGraph) return modules;
  const graph = metaGraph;
  for (const factory of META_MODULE_FACTORIES) {
    const module = factory(metaApp, graph);
    if (modules.has(module.channel)) {
      throw new Error(`Meta channel registered twice: ${module.channel}`);
    }
    modules.set(module.channel, module);
  }
  return modules;
}

export function metaChannelModuleFor(
  channel: string,
): MetaChannelModule | undefined {
  return metaChannelModules.get(channel as Channel);
}

/** The module that reads a webhook `object`, if this deployment has one. */
export function metaChannelModuleForWebhookObject(
  object: string,
): MetaChannelModule | undefined {
  for (const module of metaChannelModules.values()) {
    if (module.webhookObject === object) return module;
  }
  return undefined;
}
