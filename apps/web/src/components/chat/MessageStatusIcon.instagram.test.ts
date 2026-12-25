import { describe, expect, test } from "bun:test";
import { createInstance } from "i18next";
import ar from "../../locales/ar.json";
import de from "../../locales/de.json";
import en from "../../locales/en.json";
import es from "../../locales/es.json";
import fr from "../../locales/fr.json";
import id from "../../locales/id.json";
import ms from "../../locales/ms.json";
import ptBR from "../../locales/pt-BR.json";
import zhCN from "../../locales/zh-CN.json";
import { getErrorMessage } from "./MessageStatusIcon";

const locales = { ar, de, en, es, fr, id, ms, "pt-BR": ptBR, "zh-CN": zhCN };

describe("Instagram send failures", () => {
  test("worded Instagram errors resolve to a translated key in every locale", async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      fallbackLng: false,
      resources: Object.fromEntries(
        Object.entries(locales).map(([lang, translation]) => [
          lang,
          { translation },
        ]),
      ),
    });
    const cases = {
      instagram_window_closed: "instagramWindowClosed",
      instagram_recipient_unavailable: "instagramRecipientUnavailable",
      instagram_token_invalid: "instagramTokenInvalid",
      instagram_credential_unavailable: "instagramTokenInvalid",
      instagram_credential_key_unavailable: "instagramTokenInvalid",
      instagram_sending_restricted: "instagramSendingRestricted",
      instagram_permission_denied: "instagramPermissionDenied",
      instagram_media_rejected: "instagramMediaRejected",
      instagram_media_format_unsupported: "instagramMediaRejected",
      instagram_message_type_unsupported: "instagramMediaRejected",
      instagram_media_too_large: "instagramMediaTooLarge",
      instagram_attachment_missing: "instagramAttachmentMissing",
      instagram_attachment_unavailable: "instagramAttachmentMissing",
      instagram_partially_sent: "instagramPartiallySent",
      instagram_conversation_invalid: "instagramConversationUnavailable",
      instagram_conversation_unavailable: "instagramConversationUnavailable",
      instagram_text_too_long: "instagramTextTooLong",
      instagram_request_invalid: "instagramRequestRejected",
      instagram_message_empty: "instagramRequestRejected",
      instagram_feature_unavailable: "instagramFeatureUnavailable",
      instagram_reaction_unsupported: "instagramReactionUnsupported",
      instagram_error_9999: "instagramRequestRejected",
    };
    for (const lang of Object.keys(locales)) {
      const t = i18n.getFixedT(lang);
      for (const [code, key] of Object.entries(cases)) {
        const path = `chat.sendErrors.${key}`;
        expect(i18n.exists(path, { lng: lang })).toBe(true);
        expect(getErrorMessage(t, code)).toBe(t(path));
      }
      expect(getErrorMessage(t, "instagram_window_closed")).not.toBe(
        getErrorMessage(t, "instagram_recipient_unavailable"),
      );
    }
  });
});
