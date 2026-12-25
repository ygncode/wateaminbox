import type { Channel } from "@wateaminbox/shared";

/** One input of a Meta channel's connect form. */
export interface MetaConnectField {
  /** The request body key the server's connect schema expects. */
  name: string;
  /** Translation keys under `connections.meta`. */
  labelKey: string;
  hintKey: string;
  placeholder?: string;
  /** Rendered as a password input and never echoed back. */
  secret?: boolean;
  /**
   * An opt-in rendered as a checkbox, off by default. Its value is sent as
   * `"true"` or `"false"`; `pattern` and `invalidKey` are not consulted.
   */
  checkbox?: boolean;
  /** Mirrors the server's check so a typo fails before a network call. */
  pattern: RegExp;
  /** Shown when `pattern` does not match. */
  invalidKey: string;
}

export interface MetaConnectDefinition {
  channel: Channel;
  /** Translation key prefix: `connections.meta.<i18nKey>.*`. */
  i18nKey: string;
  fields: MetaConnectField[];
  /** Where the operator finds the values, opened in a new tab. */
  helpUrl: string;
}

const NUMERIC_ID = /^\d{5,32}$/;
/** A Graph access token: long, and made of a small alphabet. */
const ACCESS_TOKEN = /^[A-Za-z0-9_|.-]{20,1024}$/;

/**
 * The connect form of each Meta channel, by catalog entry key.
 *
 * EXTENSION POINT: one entry per channel, keyed by its catalog entry key.
 * The shared `MetaConnectDialog` renders whatever is listed here; a channel
 * adds its fields and its `connections.meta.<i18nKey>` strings and nothing
 * else. A channel replaces only its own slot line, so branches adding
 * different channels merge without a conflict.
 */
export const META_CONNECT_DEFINITIONS: Record<string, MetaConnectDefinition> = {
  // instagram:
  instagram: {
    channel: "instagram",
    i18nKey: "instagram",
    helpUrl:
      "https://developers.facebook.com/docs/messenger-platform/instagram/get-started",
    fields: [
      {
        name: "pageId",
        labelKey: "connections.meta.instagram.pageId",
        hintKey: "connections.meta.instagram.pageIdHint",
        placeholder: "104567890123456",
        pattern: NUMERIC_ID,
        invalidKey: "connections.meta.idInvalid",
      },
      {
        name: "accessToken",
        labelKey: "connections.meta.accessToken",
        hintKey: "connections.meta.instagram.accessTokenHint",
        secret: true,
        pattern: ACCESS_TOKEN,
        invalidKey: "connections.meta.tokenInvalid",
      },
      {
        name: "humanAgent",
        labelKey: "connections.meta.instagram.humanAgent",
        hintKey: "connections.meta.instagram.humanAgentHint",
        checkbox: true,
        pattern: /^(true|false)?$/,
        invalidKey: "connections.meta.idInvalid",
      },
    ],
  },
  // messenger:
  messenger: {
    channel: "messenger",
    i18nKey: "messenger",
    helpUrl:
      "https://developers.facebook.com/docs/messenger-platform/get-started",
    fields: [
      {
        name: "pageId",
        labelKey: "connections.meta.messenger.pageId",
        hintKey: "connections.meta.messenger.pageIdHint",
        placeholder: "104567890123456",
        pattern: NUMERIC_ID,
        invalidKey: "connections.meta.idInvalid",
      },
      {
        name: "accessToken",
        labelKey: "connections.meta.accessToken",
        hintKey: "connections.meta.messenger.accessTokenHint",
        secret: true,
        pattern: ACCESS_TOKEN,
        invalidKey: "connections.meta.tokenInvalid",
      },
      {
        name: "humanAgent",
        labelKey: "connections.meta.messenger.humanAgent",
        hintKey: "connections.meta.messenger.humanAgentHint",
        checkbox: true,
        pattern: /^(true|false)?$/,
        invalidKey: "connections.meta.idInvalid",
      },
    ],
  },
  // whatsapp_cloud_api:
  whatsapp_cloud_api: {
    channel: "whatsapp",
    i18nKey: "whatsapp",
    helpUrl:
      "https://developers.facebook.com/docs/whatsapp/cloud-api/get-started",
    fields: [
      {
        name: "wabaId",
        labelKey: "connections.meta.whatsapp.wabaId",
        hintKey: "connections.meta.whatsapp.wabaIdHint",
        placeholder: "102290129340398",
        pattern: NUMERIC_ID,
        invalidKey: "connections.meta.idInvalid",
      },
      {
        name: "phoneNumberId",
        labelKey: "connections.meta.whatsapp.phoneNumberId",
        hintKey: "connections.meta.whatsapp.phoneNumberIdHint",
        placeholder: "106540352242922",
        pattern: NUMERIC_ID,
        invalidKey: "connections.meta.idInvalid",
      },
      {
        name: "accessToken",
        labelKey: "connections.meta.accessToken",
        hintKey: "connections.meta.whatsapp.accessTokenHint",
        secret: true,
        pattern: ACCESS_TOKEN,
        invalidKey: "connections.meta.tokenInvalid",
      },
    ],
  },
};

export function metaConnectDefinition(
  entryKey: string,
): MetaConnectDefinition | undefined {
  return META_CONNECT_DEFINITIONS[entryKey];
}
