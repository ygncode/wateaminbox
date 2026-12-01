/**
 * Personal LINE account adapter (unofficial client protocol, via linejs).
 *
 * This package holds provider knowledge only: how a LINE message becomes a
 * normalized event, how a session logs in and listens, and what the account
 * can do. Credential storage, tenant database access and media storage stay
 * with the host and are injected.
 *
 * It is not the official Messaging API (`line_messaging`). It signs in as a
 * secondary device of a personal account, which LINE's terms do not permit;
 * the provider is therefore disabled unless a workspace is flagged for it.
 */
export * from "./adapter.js";
export * from "./normalize.js";
export * from "./session.js";
export * from "./transport.js";
