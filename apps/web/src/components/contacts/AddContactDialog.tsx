import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { zodResolver } from "@hookform/resolvers/zod";
import { AlertCircle, Check, Loader2, UserPlus } from "lucide-react";
import { useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { channelDisplayName } from "@/components/connections/channel-catalog";
import { queryKeys } from "@/hooks/query-keys";
import { useChannelAccounts } from "@/hooks/useChannelAccounts";
import { useCreateContact } from "@/hooks/useContact";
import { useWhatsAppConnections } from "@/hooks/useWhatsAppConnections";
import {
  type AddContactFormData,
  addContactSchema,
} from "@/lib/schemas/contact";
import {
  type ContactLookupKind,
  getChannelAccountCapabilities,
} from "@/lib/api/channel-accounts";
import { formatPhoneLikeText } from "@/lib/utils";
import {
  ChannelContactForm,
  type ChannelContactTarget,
} from "./ChannelContactForm";
import { useTranslation } from "react-i18next";

export interface AddContactDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** The target that means "a WhatsApp number", as opposed to a channel account. */
const WHATSAPP_TARGET = "whatsapp";
const LOOKUP_KINDS: readonly ContactLookupKind[] = ["handle", "phone"];

/**
 * Add a contact on any connected channel.
 *
 * WhatsApp takes a phone number. Every other channel says for itself whether
 * a conversation with someone new can be started and how that person is
 * found, so the dialog offers whichever accounts can do it and shows the
 * fields that account's channel asks for.
 */
export function AddContactDialog({
  open,
  onOpenChange,
}: AddContactDialogProps) {
  const { t } = useTranslation();

  const [serverError, setServerError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const navigate = useNavigate();
  const createContact = useCreateContact();
  const { connections } = useWhatsAppConnections();
  const activeConnections = connections.filter(
    (connection) => connection.status === "connected",
  );
  const soleConnectionId =
    activeConnections.length === 1 ? activeConnections[0].id : undefined;

  // Channel accounts that can start a conversation with someone new. Asked of
  // each account's own capabilities rather than assumed from its channel.
  const { data: channelAccounts = [] } = useChannelAccounts();
  const candidates = useMemo(
    () =>
      channelAccounts.filter(
        (account) => account.status === "connected" && !account.archivedAt,
      ),
    [channelAccounts],
  );
  const capabilityQueries = useQueries({
    queries: candidates.map((account) => ({
      queryKey: queryKeys.channelAccountCapabilities.detail(account.id),
      queryFn: () => getChannelAccountCapabilities(account.id),
      enabled: open,
      staleTime: 30_000,
    })),
  });
  const channelTargets = candidates.flatMap((account, index) => {
    const capabilities = capabilityQueries[index]?.data;
    const offered = capabilities?.constraints?.contactLookup;
    const lookupKinds = LOOKUP_KINDS.filter(
      (kind) => Array.isArray(offered) && offered.includes(kind),
    );
    if (!capabilities?.outboundInitiation || lookupKinds.length === 0) {
      return [];
    }
    const channelName = channelDisplayName(account.channel);
    return [
      {
        accountId: account.id,
        channelName,
        lookupKinds,
        label: account.displayName?.trim()
          ? `${channelName} · ${account.displayName.trim()}`
          : channelName,
      } satisfies ChannelContactTarget & { label: string },
    ];
  });
  const hasWhatsApp = activeConnections.length > 0;
  const [chosenTarget, setChosenTarget] = useState<string | null>(null);
  // With no WhatsApp number the first capable channel is the only choice.
  const targetId =
    chosenTarget ??
    (hasWhatsApp ? WHATSAPP_TARGET : (channelTargets[0]?.accountId ?? null));
  const channelTarget = channelTargets.find(
    (target) => target.accountId === targetId,
  );
  const targetCount = channelTargets.length + (hasWhatsApp ? 1 : 0);

  const {
    register,
    control,
    handleSubmit,
    reset,
    setValue,
    formState: { errors },
  } = useForm<AddContactFormData>({
    resolver: zodResolver(addContactSchema),
    defaultValues: {
      connectionId: undefined,
      phoneNumber: "",
      customName: "",
      notes: "",
    },
  });

  useEffect(() => {
    if (soleConnectionId) setValue("connectionId", soleConnectionId);
  }, [soleConnectionId, setValue]);

  const resetForm = () => {
    reset();
    setServerError(null);
    setSuccess(false);
  };

  const handleClose = () => {
    resetForm();
    setChosenTarget(null);
    onOpenChange(false);
  };

  const onSubmit = async (data: AddContactFormData) => {
    setServerError(null);

    try {
      const contact = await createContact.mutateAsync({
        phoneNumber: data.phoneNumber,
        connectionId: data.connectionId || activeConnections[0]?.id,
        customName: data.customName || undefined,
        notesShared: data.notes || undefined,
      });

      setSuccess(true);

      // Navigate to the new contact after a short delay
      setTimeout(() => {
        handleClose();
        navigate(`/chat/${contact.id}`);
      }, 1000);
    } catch (err) {
      if (err instanceof Error) {
        // Handle conflict error (contact already exists) - show as toast
        if (err.message.includes("already exists")) {
          toast.error(
            t(
              "contacts.duplicatePhone",
              "A contact with this phone number already exists",
            ),
          );
        } else {
          setServerError(err.message);
        }
      } else {
        setServerError(t("contacts.createFailed"));
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <UserPlus className="h-5 w-5 text-accent" />
            {t("contacts.addNewTitle", "Add New Contact")}
          </DialogTitle>
          <DialogDescription>
            {channelTarget
              ? t("contacts.channelHint", {
                  channel: channelTarget.channelName,
                })
              : t(
                  "contacts.addNewHint",
                  "Enter a phone number to add a new contact. Include the country code (e.g., +1 for US).",
                )}
          </DialogDescription>
        </DialogHeader>

        {!success && targetCount > 1 && (
          <div className="space-y-2 pt-2">
            <Label htmlFor="add-contact-channel">
              {t("contacts.channelLabel")}
            </Label>
            <Select
              value={targetId ?? ""}
              onValueChange={(next) => {
                setServerError(null);
                setChosenTarget(next);
              }}
            >
              <SelectTrigger id="add-contact-channel">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {hasWhatsApp && (
                  <SelectItem value={WHATSAPP_TARGET}>WhatsApp</SelectItem>
                )}
                {channelTargets.map((target) => (
                  <SelectItem key={target.accountId} value={target.accountId}>
                    {target.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {success ? (
          <div className="flex flex-col items-center justify-center py-8">
            <div className="w-16 h-16 rounded-full bg-accent-soft flex items-center justify-center mb-4">
              <Check className="h-8 w-8 text-accent" />
            </div>
            <p className="text-lg font-medium text-fg">
              {t("contacts.created", "Contact Created!")}
            </p>
            <p className="text-sm text-fg-muted mt-1">
              {t("contacts.redirecting", "Redirecting to conversation...")}
            </p>
          </div>
        ) : channelTarget ? (
          <ChannelContactForm
            key={channelTarget.accountId}
            target={channelTarget}
            onCancel={handleClose}
            onAdded={(conversationId) => {
              setSuccess(true);
              setTimeout(() => {
                handleClose();
                navigate(`/chat/${conversationId}`);
              }, 1000);
            }}
          />
        ) : (
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4 py-4">
            {/* Server error message */}
            {serverError && (
              <div className="flex items-center gap-2 p-3 text-sm text-danger bg-danger-soft rounded-lg">
                <AlertCircle className="h-4 w-4 flex-shrink-0" />
                <span>{serverError}</span>
              </div>
            )}

            {activeConnections.length > 1 && (
              <div className="space-y-2">
                <Label htmlFor="connectionId">
                  {t("contacts.whatsappAccount")}{" "}
                  <span className="text-danger">*</span>
                </Label>
                <Controller
                  name="connectionId"
                  control={control}
                  render={({ field }) => (
                    <Select
                      value={field.value ?? ""}
                      onValueChange={field.onChange}
                      name={field.name}
                      required
                    >
                      <SelectTrigger
                        id="connectionId"
                        ref={field.ref}
                        onBlur={field.onBlur}
                        aria-invalid={!!errors.connectionId}
                      >
                        <SelectValue
                          placeholder={t(
                            "connections.selectAccount",
                            "Select an account",
                          )}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {activeConnections.map((connection) => (
                          <SelectItem key={connection.id} value={connection.id}>
                            {formatPhoneLikeText(
                              connection.name ||
                                connection.phoneNumber ||
                                connection.id,
                            )}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
            )}

            {/* Phone Number Input */}
            <div className="space-y-2">
              <Label htmlFor="phoneNumber">
                {t("contacts.phoneNumber")}{" "}
                <span className="text-danger">*</span>
              </Label>
              <Input
                id="phoneNumber"
                type="tel"
                inputMode="tel"
                placeholder="+1234567890…"
                className="font-mono"
                autoComplete="tel"
                autoFocus
                data-testid="add-contact-phone"
                aria-invalid={errors.phoneNumber ? "true" : "false"}
                aria-describedby={
                  errors.phoneNumber ? "phoneNumber-error" : "phoneNumber-hint"
                }
                {...register("phoneNumber")}
              />
              {errors.phoneNumber ? (
                <p
                  id="phoneNumber-error"
                  className="text-xs text-danger"
                  role="alert"
                >
                  {errors.phoneNumber.message}
                </p>
              ) : (
                <p id="phoneNumber-hint" className="text-xs text-fg-subtle">
                  {t(
                    "contacts.countryCodeHint",
                    "Include country code (e.g., +1 for US, +44 for UK, +95 for Myanmar)",
                  )}
                </p>
              )}
            </div>

            {/* Custom Name Input */}
            <div className="space-y-2">
              <Label htmlFor="customName">
                {t("contacts.nameOptional", "Name (Optional)")}
              </Label>
              <Input
                id="customName"
                type="text"
                placeholder={t("contacts.namePlaceholder", "John Doe")}
                autoComplete="name"
                data-testid="add-contact-name"
                aria-invalid={errors.customName ? "true" : "false"}
                aria-describedby={
                  errors.customName ? "customName-error" : undefined
                }
                {...register("customName")}
              />
              {errors.customName && (
                <p
                  id="customName-error"
                  className="text-xs text-danger"
                  role="alert"
                >
                  {errors.customName.message}
                </p>
              )}
            </div>

            {/* Notes Input */}
            <div className="space-y-2">
              <Label htmlFor="notes">
                {t("contacts.notesOptional", "Notes (Optional)")}
              </Label>
              <Textarea
                id="notes"
                placeholder={t(
                  "contacts.notesPlaceholder",
                  "Add notes about this contact…",
                )}
                rows={3}
                autoComplete="off"
                data-testid="add-contact-notes"
                aria-invalid={errors.notes ? "true" : "false"}
                aria-describedby={errors.notes ? "notes-error" : "notes-hint"}
                {...register("notes")}
              />
              {errors.notes ? (
                <p
                  id="notes-error"
                  className="text-xs text-danger"
                  role="alert"
                >
                  {errors.notes.message}
                </p>
              ) : (
                <p id="notes-hint" className="text-xs text-fg-subtle">
                  {t(
                    "contacts.notesVisibleHint",
                    "These notes will be visible to all team members",
                  )}
                </p>
              )}
            </div>

            {/* Action Buttons */}
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={handleClose}
                disabled={createContact.isPending}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={
                  createContact.isPending || activeConnections.length === 0
                }
                className="bg-primary hover:bg-primary-hover"
                data-testid="add-contact-submit"
              >
                {createContact.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 me-2 animate-spin" />
                    {t("common.creating")}
                  </>
                ) : (
                  <>
                    <UserPlus className="h-4 w-4 me-2" />
                    {t("contacts.addContact", "Add Contact")}
                  </>
                )}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
