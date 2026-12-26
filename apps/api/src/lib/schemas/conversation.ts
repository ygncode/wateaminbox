/**
 * Conversation validation schemas
 *
 * Schemas for conversation-related API endpoints.
 */
import { z } from "zod";
import { urlStringSchema } from "./string-contracts.js";

/** Validated inbox filters; paging and tags retain their existing route policy. */
export const listConversationsQuerySchema = z.object({
  channelAccountId: z.string().guid().optional(),
  unreadOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true"),
});

/**
 * Query params for listing messages in a conversation
 */
export const listConversationMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().guid().optional(),
});

export type ListConversationMessagesQuery = z.infer<
  typeof listConversationMessagesQuerySchema
>;

/** Values for a template's variables, by variable name. Bounded both ways. */
const templateParametersSchema = z
  .record(z.string().regex(/^[A-Za-z0-9_]{1,64}$/), z.string().max(2000))
  .refine((value) => Object.keys(value).length <= 32, {
    message: "Too many template parameters",
  });

/**
 * Send a message in a conversation
 */
export const sendConversationMessageSchema = z.object({
  content: z.string().optional(),
  messageType: z
    .enum([
      "text",
      "image",
      "video",
      "audio",
      "document",
      "sticker",
      "location",
      "contact",
      // A pre-approved provider template (WhatsApp Business Platform). The
      // text is the provider's; the request only names it and fills it in.
      "template",
    ])
    .default("text"),
  mediaUrl: urlStringSchema.optional(),
  template: z
    .object({
      name: z.string().regex(/^[a-z0-9_]{1,512}$/),
      language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2,4})?$/),
      header: templateParametersSchema.optional(),
      body: templateParametersSchema.optional(),
      buttons: templateParametersSchema.optional(),
    })
    .optional(),
  replyToMessageId: z.string().guid().optional(),
  mentionedJids: z
    .array(
      z
        .string()
        .regex(/^\d{5,20}(?::\d+)?@(s\.whatsapp\.net|lid|hosted\.lid)$/),
    )
    .max(100)
    .optional(),
});

export type SendConversationMessageInput = z.infer<
  typeof sendConversationMessageSchema
>;

/**
 * Close outcomes for resolving a conversation case. `other` additionally
 * requires non-empty `notes` (enforced below and by a DB check constraint).
 * `no_reply_needed`/`spam`/`duplicate` are valid response-SLA exclusions;
 * `handled`/`other` never silently turn an unanswered episode compliant -
 * that's enforced in analytics, not here (see episode-outcome.ts).
 */
export const resolutionOutcomeSchema = z.enum([
  "handled",
  "no_reply_needed",
  "spam",
  "duplicate",
  "other",
]);

export const resolveConversationSchema = z
  .object({
    outcome: resolutionOutcomeSchema,
    notes: z.string().trim().max(2000).optional(),
  })
  .refine((input) => input.outcome !== "other" || !!input.notes?.length, {
    message: "Notes are required when the outcome is 'other'",
    path: ["notes"],
  });

export type ResolveConversationInput = z.infer<
  typeof resolveConversationSchema
>;

/**
 * Manually opens (no prior case) or reopens (a prior, resolved case
 * exists) a conversation - the service determines which and, for a
 * genuine reopen, REQUIRES a non-empty `reason` (see
 * conversation-case.service.ts's `reopenAsNewCase`). It stays optional
 * here at the schema level since a first-ever manual Open needs no
 * justification.
 */
export const openConversationSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export type OpenConversationInput = z.infer<typeof openConversationSchema>;

/**
 * Query params for resolution trend analytics
 */
export const resolutionTrendQuerySchema = z.object({
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

export type ResolutionTrendQuery = z.infer<typeof resolutionTrendQuerySchema>;

/**
 * Unified inbox query. Paging is by an opaque cursor from the previous page;
 * every filter is applied server-side to customer rows and channel threads.
 */
export const listInboxQuerySchema = z.object({
  limit: z
    .string()
    .optional()
    .transform((value) => (value ? Number.parseInt(value, 10) : 100))
    .pipe(z.number().int().min(1).max(100)),
  /** Continue down the inbox after this cursor (a page's nextCursor). */
  cursor: z.string().max(200).optional(),
  /** Page back up before this cursor (a page's prevCursor). */
  before: z.string().max(200).optional(),
  search: z.string().max(200).optional(),
  accountId: z.string().guid().optional(),
  tagIds: z
    .string()
    .optional()
    .transform((value) =>
      value
        ? value
            .split(",")
            .map((tagId) => tagId.trim())
            .filter(Boolean)
        : undefined,
    )
    .pipe(z.array(z.string().guid()).max(50).optional()),
  includeGroups: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value !== "false"),
  // Only group conversations on channel accounts (not WhatsApp linked
  // devices, whose groups have their own listing). The Groups view uses it
  // so groups on every channel sit in one place.
  channelGroupsOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true"),
  filter: z.enum(["all", "assignedToMe", "unassigned", "unread"]).optional(),
  conversationStatus: z.enum(["open", "pending", "resolved", "all"]).optional(),
});
