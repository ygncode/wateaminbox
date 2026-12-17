import { AlertCircle, Loader2, UserPlus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  addChannelContact,
  type ContactLookupKind,
} from "@/lib/api/channel-accounts";

export interface ChannelContactTarget {
  accountId: string;
  /** The channel's brand name, for the words on screen. */
  channelName: string;
  /** How this channel lets a person be found, in the order to offer them. */
  lookupKinds: ContactLookupKind[];
}

interface ChannelContactFormProps {
  target: ChannelContactTarget;
  onCancel: () => void;
  /** Called with the conversation to open once the person is found. */
  onAdded: (conversationId: string) => void;
}

function errorDetails(error: unknown): { message: string; code?: string } {
  const record = (error ?? {}) as { message?: unknown; code?: unknown };
  return {
    message: typeof record.message === "string" ? record.message : "",
    code: typeof record.code === "string" ? record.code : undefined,
  };
}

/**
 * Start a conversation with someone new on a channel other than WhatsApp.
 *
 * WhatsApp finds people by phone number and nothing else. Other channels
 * have their own ways, so which fields appear is decided by what the
 * channel says it supports, not by this form.
 */
export function ChannelContactForm({
  target,
  onCancel,
  onAdded,
}: ChannelContactFormProps) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<ContactLookupKind>(
    target.lookupKinds[0] ?? "handle",
  );
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const kindLabel = (candidate: ContactLookupKind) =>
    candidate === "phone"
      ? t("contacts.lookupPhone")
      : t("contacts.lookupHandle", { channel: target.channelName });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || isSubmitting) return;
    setError(null);
    setIsSubmitting(true);
    try {
      const added = await addChannelContact(target.accountId, {
        kind,
        value: trimmed,
      });
      onAdded(added.conversationId);
    } catch (caught) {
      const { message, code } = errorDetails(caught);
      setError(
        code === "CONTACT_NOT_FOUND"
          ? t("contacts.lookupNotFound", { channel: target.channelName })
          : message || t("contacts.createFailed"),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4 py-4">
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg bg-danger-soft p-3 text-sm text-danger"
        >
          <AlertCircle className="h-4 w-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {target.lookupKinds.length > 1 && (
        <div className="space-y-2">
          <Label htmlFor="channel-contact-kind">{t("contacts.lookupBy")}</Label>
          <Select
            value={kind}
            onValueChange={(next) => {
              setKind(next as ContactLookupKind);
              setValue("");
              setError(null);
            }}
          >
            <SelectTrigger id="channel-contact-kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {target.lookupKinds.map((candidate) => (
                <SelectItem key={candidate} value={candidate}>
                  {kindLabel(candidate)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="channel-contact-value">
          {kindLabel(kind)} <span className="text-danger">*</span>
        </Label>
        <Input
          id="channel-contact-value"
          key={kind}
          type={kind === "phone" ? "tel" : "text"}
          inputMode={kind === "phone" ? "tel" : "text"}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          maxLength={64}
          placeholder={kind === "phone" ? "+1234567890…" : undefined}
          className={kind === "phone" ? "font-mono" : undefined}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-describedby={
            kind === "phone" ? "channel-contact-hint" : undefined
          }
          data-testid="add-channel-contact-value"
        />
        {/* The dialog already says what a lookup does; only the phone
            field has something more to add. */}
        {kind === "phone" && (
          <p id="channel-contact-hint" className="text-xs text-fg-subtle">
            {t(
              "contacts.countryCodeHint",
              "Include country code (e.g., +1 for US, +44 for UK, +95 for Myanmar)",
            )}
          </p>
        )}
      </div>

      <div className="flex justify-end gap-2 pt-2">
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={isSubmitting}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="submit"
          disabled={isSubmitting || !value.trim()}
          className="bg-primary hover:bg-primary-hover"
          data-testid="add-channel-contact-submit"
        >
          {isSubmitting ? (
            <Loader2 className="me-2 h-4 w-4 animate-spin" />
          ) : (
            <UserPlus className="me-2 h-4 w-4" />
          )}
          {t("contacts.openConversation")}
        </Button>
      </div>
    </form>
  );
}
