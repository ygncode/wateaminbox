// Meta channel adapters: WhatsApp Business Platform (Cloud API), Messenger
// and Instagram messaging.
//
// `core/` holds what the three share: webhook signature verification, the
// Graph API client, error classification, media download and the messaging
// window. Each channel then has its own sub-module with its normalizer,
// adapter and transport. Credential storage, tenant database access and
// media storage are injected by the host application.

export * from "./core/index.js";
// --- channel sub-modules: one line per channel, keep alphabetical ---
export * from "./whatsapp/index.js";
