// Meta channel adapters: WhatsApp Business Platform (Cloud API), Messenger
// and Instagram messaging.
//
// `core/` holds what the three share: webhook signature verification, the
// Graph API client, error classification, media download and the messaging
// window. Each channel then has its own sub-module with its normalizer,
// adapter and transport. Credential storage, tenant database access and
// media storage are injected by the host application.

export * from "./core/index.js";
// EXTENSION POINT: one export per channel sub-module. A channel replaces
// only its own slot line, so branches adding different channels merge clean.
// instagram:
// (slot: export * from "./instagram/index.js";)
// messenger:
// (slot: export * from "./messenger/index.js";)
// whatsapp:
export * from "./whatsapp/index.js";
