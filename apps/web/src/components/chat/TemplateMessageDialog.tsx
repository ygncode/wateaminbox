import { ArrowLeft, FileText, Loader2, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useChannelAccountTemplates } from "@/hooks/useChannelAccounts";
import type { ChannelTemplate } from "@/lib/api/channel-accounts";
import { sendChannelMessage } from "@/lib/api/channel-conversations";
import {
  EMPTY_TEMPLATE_VALUES,
  isTemplateComplete,
  matchesTemplateQuery,
  type TemplateField,
  type TemplateValues,
  templateFields,
  templateKey,
  templatePreview,
  templateSendPayload,
  templateValueProblem,
} from "./template-message";

interface TemplateMessageDialogProps {
  conversationId: string;
  channelAccountId: string;
  onClose: () => void;
  /** Called once the template has been queued for sending. */
  onSent: () => void;
}

/**
 * Pick an approved template, fill in its variables, and send it.
 *
 * This is the one way to write to a WhatsApp Business customer who has not
 * written in the last 24 hours. The wording is fixed by what Meta approved,
 * so the dialog only collects the variable values and shows the result
 * before it goes out.
 */
export function TemplateMessageDialog({
  conversationId,
  channelAccountId,
  onClose,
  onSent,
}: TemplateMessageDialogProps) {
  const { t } = useTranslation();
  const {
    data: templates,
    isLoading,
    error,
    refetch,
  } = useChannelAccountTemplates(channelAccountId, true);
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [values, setValues] = useState<TemplateValues>(EMPTY_TEMPLATE_VALUES);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const visible = useMemo(
    () =>
      (templates ?? []).filter((template) =>
        matchesTemplateQuery(template, query),
      ),
    [templates, query],
  );
  const selected =
    (templates ?? []).find(
      (template) => templateKey(template) === selectedKey,
    ) ?? null;

  const choose = (template: ChannelTemplate) => {
    setSelectedKey(templateKey(template));
    setValues(EMPTY_TEMPLATE_VALUES);
    setTouched({});
    setSendError(null);
  };

  const send = async () => {
    if (!selected || isSending) return;
    setIsSending(true);
    setSendError(null);
    try {
      await sendChannelMessage(conversationId, {
        messageType: "template",
        template: templateSendPayload(selected, values),
      });
      onSent();
    } catch (caught) {
      setSendError(
        caught instanceof Error && caught.message
          ? caught.message
          : t("chat.templates.sendFailed"),
      );
    } finally {
      setIsSending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isSending && onClose()}>
      <DialogContent className="mx-4 flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:w-full">
        <div className="border-b border-line bg-subtle p-5 sm:p-6">
          <DialogHeader className="text-start">
            <DialogTitle className="text-xl">
              {selected
                ? t("chat.templates.fillTitle")
                : t("chat.templates.title")}
            </DialogTitle>
            <DialogDescription className="leading-6">
              {selected
                ? t("chat.templates.fillHint")
                : t("chat.templates.hint")}
            </DialogDescription>
          </DialogHeader>
          {!selected && (
            <div className="relative mt-4">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted"
                aria-hidden="true"
              />
              <Input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("chat.templates.search")}
                aria-label={t("chat.templates.search")}
                className="ps-9"
              />
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-5 sm:p-6">
          {selected ? (
            <TemplateForm
              template={selected}
              values={values}
              touched={touched}
              error={sendError}
              onChange={(field, value) =>
                setValues((current) => ({
                  ...current,
                  [field.group]: {
                    ...current[field.group],
                    [field.name]: value,
                  },
                }))
              }
              onTouched={(field) =>
                setTouched((current) => ({
                  ...current,
                  [`${field.group}:${field.name}`]: true,
                }))
              }
            />
          ) : isLoading ? (
            <ul
              className="space-y-1.5"
              role="status"
              aria-label={t("chat.templates.loading")}
            >
              {Array.from({ length: 4 }).map((_, index) => (
                <li
                  key={index}
                  className="rounded-xl border border-transparent px-3 py-2.5"
                >
                  <Skeleton className="h-5 w-40" />
                  <Skeleton className="mt-1.5 h-4 w-full" />
                </li>
              ))}
            </ul>
          ) : error ? (
            <div className="space-y-3">
              <p
                role="alert"
                className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
              >
                {(error as Error).message || t("chat.templates.loadFailed")}
              </p>
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                {t("chat.templates.retry")}
              </Button>
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center px-4 py-8 text-center">
              <span className="grid h-11 w-11 place-items-center rounded-full bg-muted text-fg-muted">
                <FileText className="h-5 w-5" aria-hidden="true" />
              </span>
              <p className="mt-3 text-base font-semibold text-fg">
                {(templates ?? []).length === 0
                  ? t("chat.templates.emptyTitle")
                  : t("chat.templates.noMatch", { query: query.trim() })}
              </p>
              {(templates ?? []).length === 0 && (
                <p className="mt-1 text-sm leading-6 text-fg-muted">
                  {t("chat.templates.emptyBody")}
                </p>
              )}
            </div>
          ) : (
            <ul className="space-y-1.5">
              {visible.map((template) => (
                <li key={templateKey(template)}>
                  <button
                    type="button"
                    disabled={!template.sendable}
                    onClick={() => choose(template)}
                    className={
                      template.sendable
                        ? "w-full rounded-xl border border-transparent px-3 py-2.5 text-start transition-colors hover:border-line hover:bg-fg/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        : "w-full cursor-not-allowed rounded-xl border border-transparent px-3 py-2.5 text-start opacity-60"
                    }
                  >
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-fg">
                        {template.name}
                      </span>
                      <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-fg-muted">
                        {template.language}
                      </span>
                    </span>
                    <span
                      className={
                        template.sendable
                          ? "mt-0.5 line-clamp-2 block text-xs leading-5 text-fg-muted"
                          : "mt-0.5 block text-xs leading-5 text-warning"
                      }
                    >
                      {template.sendable
                        ? template.body.text || template.header?.text
                        : t("chat.templates.unsupported")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <DialogFooter className="gap-2 border-t border-line p-5 sm:p-6">
          {selected ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={isSending}
                onClick={() => {
                  setSelectedKey(null);
                  setSendError(null);
                }}
              >
                <ArrowLeft
                  className="me-2 h-4 w-4 rtl:rotate-180"
                  aria-hidden="true"
                />
                {t("chat.templates.back")}
              </Button>
              <Button
                type="button"
                disabled={isSending || !isTemplateComplete(selected, values)}
                onClick={send}
              >
                {isSending ? (
                  <>
                    <Loader2 className="me-2 h-4 w-4 animate-spin" />
                    {t("chat.templates.sending")}
                  </>
                ) : (
                  t("chat.templates.send")
                )}
              </Button>
            </>
          ) : (
            <Button type="button" variant="outline" onClick={onClose}>
              {t("common.cancel")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface TemplateFormProps {
  template: ChannelTemplate;
  values: TemplateValues;
  touched: Record<string, boolean>;
  error: string | null;
  onChange: (field: TemplateField, value: string) => void;
  onTouched: (field: TemplateField) => void;
}

function TemplateForm({
  template,
  values,
  touched,
  error,
  onChange,
  onTouched,
}: TemplateFormProps) {
  const { t } = useTranslation();
  const fields = templateFields(template);

  const label = (field: TemplateField) =>
    field.group === "buttons"
      ? t("chat.templates.buttonField", { button: field.buttonText ?? "" })
      : field.group === "header"
        ? t("chat.templates.headerField", { name: field.name })
        : t("chat.templates.bodyField", { name: field.name });

  return (
    <div className="space-y-5">
      {error && (
        <p
          role="alert"
          className="rounded-xl border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
        >
          {error}
        </p>
      )}

      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.1em] text-fg-subtle">
          {t("chat.templates.preview")}
        </p>
        {/* What the customer will read. Unfilled variables stay visible as
            {{n}} so it is obvious what is still missing. */}
        <div className="mt-2 rounded-xl border border-line bg-subtle p-4">
          <p className="whitespace-pre-wrap break-words text-sm leading-6 text-fg">
            {templatePreview(template, values)}
          </p>
          {template.buttons.length > 0 && (
            <ul className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
              {template.buttons.map((button) => (
                <li
                  key={button.index}
                  className="rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-fg-muted"
                >
                  {button.text}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {fields.length === 0 ? (
        <p className="text-sm text-fg-muted">
          {t("chat.templates.noVariables")}
        </p>
      ) : (
        fields.map((field, index) => {
          const key = `${field.group}:${field.name}`;
          const id = `template-field-${field.group}-${field.name}`;
          const value = values[field.group][field.name] ?? "";
          const problem = templateValueProblem(field, value);
          // An untouched empty field is not yet a mistake.
          const showProblem =
            problem !== null && (touched[key] || problem !== "empty");
          return (
            <div key={key}>
              <label htmlFor={id} className="block text-sm font-medium">
                {label(field)}
              </label>
              <Input
                id={id}
                autoFocus={index === 0}
                value={value}
                onChange={(event) => onChange(field, event.target.value)}
                onBlur={() => onTouched(field)}
                autoComplete="off"
                maxLength={field.group === "buttons" ? 2000 : 1024}
                aria-invalid={showProblem}
                aria-describedby={showProblem ? `${id}-problem` : undefined}
                className="mt-1.5"
              />
              {showProblem && (
                <p id={`${id}-problem`} className="mt-1.5 text-xs text-danger">
                  {t(`chat.templates.problems.${problem}`)}
                </p>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
