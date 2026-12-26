import { CheckCircle2, Copy, ExternalLink, Loader2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  useConnectMetaAccount,
  useMetaChannelSetup,
} from "@/hooks/useChannelAccounts";
import { cn } from "@/lib/utils";
import type { ChannelCatalogEntry } from "./channel-catalog";
import type { MetaConnectDefinition } from "./meta-connect-fields";

interface MetaConnectDialogProps {
  entry: ChannelCatalogEntry;
  definition: MetaConnectDefinition;
  onClose: () => void;
}

/**
 * Connects an account on a Meta channel with credentials the operator pastes.
 *
 * One dialog for WhatsApp Business, Messenger and Instagram: what differs
 * between them is the list of fields and the wording, both of which come
 * from the channel's definition. The server validates everything again and
 * is the only side that talks to Meta.
 */
export function MetaConnectDialog({
  entry,
  definition,
  onClose,
}: MetaConnectDialogProps) {
  const { t } = useTranslation();
  const connect = useConnectMetaAccount();
  const { data: setup } = useMetaChannelSetup(true);
  const [values, setValues] = useState<Record<string, string>>({});
  const [displayName, setDisplayName] = useState("");
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [connectedName, setConnectedName] = useState<string | null>(null);
  const prefix = `connections.meta.${definition.i18nKey}`;

  const trimmed = (name: string) => (values[name] ?? "").trim();
  const isValid = (name: string, pattern: RegExp) =>
    pattern.test(trimmed(name));
  const allValid = definition.fields.every((field) =>
    isValid(field.name, field.pattern),
  );

  const copy = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success(t("connections.meta.copied")));
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="mx-4 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg overflow-y-auto rounded-2xl p-0 sm:w-full">
        <div className="border-b border-line bg-subtle p-5 sm:p-6">
          <DialogHeader className="text-start">
            <div
              className={cn(
                "mb-2 grid h-11 w-11 place-items-center rounded-xl",
                entry.tileClassName,
              )}
            >
              {connectedName ? (
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
              ) : (
                <entry.Mark className="h-6 w-6" />
              )}
            </div>
            <DialogTitle className="text-xl">
              {connectedName
                ? t("connections.meta.connectedTitle", { name: entry.name })
                : t("connections.meta.connectTitle", { name: entry.name })}
            </DialogTitle>
            <DialogDescription className="leading-6">
              {connectedName
                ? t("connections.meta.connectedBody", {
                    account: connectedName,
                  })
                : t(`${prefix}.connectHint`)}
            </DialogDescription>
          </DialogHeader>
        </div>

        {connectedName ? (
          <DialogFooter className="gap-2 p-5 sm:p-6">
            <Button onClick={onClose} className="bg-primary">
              {t("connections.meta.done")}
            </Button>
          </DialogFooter>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setTouched(
                Object.fromEntries(
                  definition.fields.map((field) => [field.name, true]),
                ),
              );
              if (!allValid) return;
              connect.mutate(
                {
                  channel: definition.channel,
                  fields: Object.fromEntries(
                    definition.fields.map((field) => [
                      field.name,
                      field.checkbox
                        ? String(trimmed(field.name) === "true")
                        : trimmed(field.name),
                    ]),
                  ),
                  displayName: displayName.trim() || undefined,
                },
                {
                  onSuccess: (account) =>
                    setConnectedName(account.displayName?.trim() || entry.name),
                },
              );
            }}
          >
            <div className="space-y-5 p-5 sm:p-6">
              {connect.error && (
                <p
                  role="alert"
                  className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
                >
                  {(connect.error as Error).message ||
                    t("connections.meta.connectFailed")}
                </p>
              )}

              {/* The server's half of the setup. Without the callback URL in
                  the Meta app nothing is ever delivered, and an account that
                  connects but stays silent reads as a product fault. */}
              {setup && (
                <div className="rounded-xl border border-line bg-subtle p-4 text-sm">
                  <p className="font-semibold text-fg">
                    {t("connections.meta.setupTitle")}
                  </p>
                  <p className="mt-1 leading-6 text-fg-muted">
                    {t("connections.meta.setupBody", { appId: setup.appId })}
                  </p>
                  <div className="mt-3 flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-lg border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-fg">
                      {setup.webhookCallbackUrl}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copy(setup.webhookCallbackUrl)}
                      aria-label={t("connections.meta.copyCallbackUrl")}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              )}

              {definition.fields.map((field, index) => {
                const id = `meta-connect-${field.name}`;
                const value = values[field.name] ?? "";
                if (field.checkbox) {
                  return (
                    <div key={field.name} className="flex items-start gap-3">
                      <Checkbox
                        id={id}
                        checked={value === "true"}
                        onCheckedChange={(checked) =>
                          setValues((current) => ({
                            ...current,
                            [field.name]: checked === true ? "true" : "false",
                          }))
                        }
                        aria-describedby={`${id}-hint`}
                        className="mt-0.5"
                      />
                      <div className="min-w-0">
                        <label
                          htmlFor={id}
                          className="block text-sm font-medium"
                        >
                          {t(field.labelKey)}
                        </label>
                        <p
                          id={`${id}-hint`}
                          className="mt-1 text-xs leading-5 text-fg-muted"
                        >
                          {t(field.hintKey)}
                        </p>
                      </div>
                    </div>
                  );
                }
                const showError =
                  touched[field.name] &&
                  value.trim().length > 0 &&
                  !isValid(field.name, field.pattern);
                return (
                  <div key={field.name}>
                    <label htmlFor={id} className="block text-sm font-medium">
                      {t(field.labelKey)}
                    </label>
                    <Input
                      id={id}
                      autoFocus={index === 0}
                      type={field.secret ? "password" : "text"}
                      inputMode={field.secret ? undefined : "numeric"}
                      autoComplete="off"
                      spellCheck={false}
                      value={value}
                      onChange={(event) =>
                        setValues((current) => ({
                          ...current,
                          [field.name]: event.target.value,
                        }))
                      }
                      onBlur={() =>
                        setTouched((current) => ({
                          ...current,
                          [field.name]: true,
                        }))
                      }
                      placeholder={field.placeholder}
                      aria-invalid={showError}
                      aria-describedby={`${id}-hint`}
                      className="mt-1.5"
                    />
                    <p
                      id={`${id}-hint`}
                      className={
                        showError
                          ? "mt-1.5 text-xs text-danger"
                          : "mt-1.5 text-xs text-fg-muted"
                      }
                    >
                      {showError ? t(field.invalidKey) : t(field.hintKey)}
                    </p>
                  </div>
                );
              })}

              <div>
                <label
                  htmlFor="meta-connect-display-name"
                  className="block text-sm font-medium"
                >
                  {t("connections.meta.name")}{" "}
                  <span className="font-normal text-fg-muted">
                    {t("connections.optional")}
                  </span>
                </label>
                <Input
                  id="meta-connect-display-name"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder={t("connections.meta.namePlaceholder")}
                  maxLength={100}
                  className="mt-1.5"
                />
              </div>

              <p className="text-xs leading-5 text-fg-muted">
                {t("connections.meta.tokenStorage")}
              </p>

              <a
                href={definition.helpUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-accent hover:underline"
              >
                {t(`${prefix}.helpLink`)}
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>

            <DialogFooter className="gap-2 border-t border-line p-5 sm:p-6">
              <Button type="button" variant="outline" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={connect.isPending || !allValid}
                className="bg-primary hover:bg-primary-hover"
              >
                {connect.isPending ? (
                  <>
                    <Loader2 className="me-2 h-4 w-4 animate-spin" />
                    {t("connections.meta.connecting")}
                  </>
                ) : (
                  t("connections.meta.connect")
                )}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
