// Meta channel adapters: WhatsApp Business Platform (Cloud API), Messenger
// and Instagram messaging.
//
// `core/` holds what the three share: webhook signature verification, the
// Graph API client, error classification, media download and the messaging
// window. Each channel then has its own sub-module with its normalizer,
// adapter and transport. Credential storage, tenant database access and
// media storage are injected by the host application.

export * from "./core/index.js";
// One export per channel sub-module.
export * from "./instagram/index.js";
export * from "./messenger/index.js";
export * from "./whatsapp/index.js";
