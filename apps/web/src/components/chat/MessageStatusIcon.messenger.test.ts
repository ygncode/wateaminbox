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

describe("Messenger send failures", () => {
  test("worded Messenger errors resolve to a translated key in every locale", async () => {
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
      messenger_window_closed: "messengerWindowClosed",
      messenger_recipient_unavailable: "messengerRecipientUnavailable",
      messenger_token_invalid: "messengerTokenInvalid",
      messenger_sending_restricted: "messengerSendingRestricted",
      messenger_permission_denied: "messengerPermissionDenied",
      messenger_media_rejected: "messengerMediaRejected",
      messenger_media_too_large: "messengerMediaTooLarge",
      messenger_attachment_missing: "messengerAttachmentMissing",
      messenger_attachment_failed_after_caption:
        "messengerAttachmentFailedAfterCaption",
      messenger_conversation_unavailable: "messengerConversationUnavailable",
      messenger_text_too_long: "messengerTextTooLong",
      messenger_error_9999: "messengerRequestRejected",
    };
    for (const lang of Object.keys(locales)) {
      const t = i18n.getFixedT(lang);
      for (const [code, key] of Object.entries(cases)) {
        const path = `chat.sendErrors.${key}`;
        expect(i18n.exists(path, { lng: lang })).toBe(true);
        expect(getErrorMessage(t, code)).toBe(t(path));
      }
      expect(getErrorMessage(t, "messenger_window_closed")).not.toBe(
        getErrorMessage(t, "messenger_recipient_unavailable"),
      );
    }
  });
});
