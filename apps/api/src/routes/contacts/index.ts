/**
 * Contact Routes Index
 *
 * Consolidates all contact-related routes into a single module:
 * - /contacts - Main CRUD operations
 * - /contacts/:id/notes/* - Notes (shared & private)
 * - /contacts/:id/tags - Tag management
 * - /contacts/:id/assign - Assignment management
 * - /contacts/import/* - CSV import
 */

import { db } from "@wateaminbox/database";
import {
  getContactDisplayName,
  getContactName,
  getUserDisplayName,
  toDbDate,
} from "@wateaminbox/shared";
import { Hono } from "hono";
import {
  applySuppression,
  revokeSuppression,
} from "../../channel-spine/application/contact-policy.js";
import {
  getContactPhoneNumber,
  type RawContactFromDb,
  transformContacts,
} from "../../lib/data-transformers.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { created, successData, successPaginated } from "../../lib/response.js";
import { createPaginationMeta } from "../../lib/route-helpers.js";
import {
  createContactSchema,
  listContactsQuerySchema,
  updateContactSchema,
} from "../../lib/schemas/index.js";
import {
  getAuthorizedAvatarUrlOrNull,
  getAuthorizedMediaUrlOrNull,
} from "../../lib/storage.js";
import { resolveContactChannelAvatars } from "../../services/conversation-display-name.service.js";
import { zValidator } from "../../lib/validator.js";
import { authMiddleware } from "../../middleware/auth.js";
import { getRouteContext } from "../../middleware/context.js";
import { requireContactVisibility } from "../../middleware/resource-visibility.js";
import { tenantMiddleware } from "../../middleware/tenant.js";
import { createAuditLog, getClientIp } from "../../services/audit.service.js";
import { resolveWorkflowContactId } from "../../services/channel-workflow.service.js";
import { enqueueConnectionCommand } from "../../services/command-outbox.service.js";
import {
  type FindOrCreateContactByPhoneResult,
  findOrCreateContactByPhone,
  getContactsWithLastMessage,
  OutboundContactError,
} from "../../services/contact.service.js";
import {
  isContactMergeEnabled,
  resolveCanonicalContactId,
} from "../../services/contact-merge.service.js";
import { broadcastToContactViewers } from "../../services/message-broadcast.service.js";
import { assignmentRoutes } from "./assignment.js";
import { customerChatsRoutes } from "./chats.js";
import { firstChatAcknowledgmentRoutes } from "./first-chat-acknowledgment.js";
import { importRoutes } from "./import.js";
import { customerLifecycleRoutes } from "./lifecycle.js";
import { mergeRoutes } from "./merge.js";
// Import sub-routes
import { notesRoutes } from "./notes.js";
import { tagsRoutes } from "./tags.js";
import { timelineRoutes } from "./timeline.js";

export const contactRoutes = new Hono();

// Expose durations only, never identifiers or SQL, so browser Timing can
// distinguish API work (including auth) from gateway/network/transfer latency.
contactRoutes.use("/*", async (c, next) => {
  const startedAt = performance.now();
  await next();
  c.header(
    "Server-Timing",
    `contacts_api;dur=${(performance.now() - startedAt).toFixed(1)}`,
    { append: true },
  );
});

// All contact routes require authentication and tenant context
contactRoutes.use("/*", authMiddleware);
contactRoutes.use("/*", tenantMiddleware());

// Mount sub-routes
// Note: Import routes need to be mounted before /:id routes to avoid conflicts
contactRoutes.route("/", importRoutes);
contactRoutes.route("/", notesRoutes);
contactRoutes.route("/", tagsRoutes);
contactRoutes.route("/", assignmentRoutes);
contactRoutes.route("/", mergeRoutes);
contactRoutes.route("/", customerChatsRoutes);
contactRoutes.route("/", timelineRoutes);
contactRoutes.route("/", customerLifecycleRoutes);
contactRoutes.route("/", firstChatAcknowledgmentRoutes);

// Direct contact resources must honor assignment visibility.
contactRoutes.use("/:id", requireContactVisibility());

/**
 * GET /contacts - List all contacts
 * Query params: search, tagIds, limit, offset, includeGroups, assignedToMe, unassigned, unreadOnly
 */
contactRoutes.get(
  "/",
  zValidator("query", listContactsQuerySchema),
  async (c) => {
    const { tenantDb, user, companyId, permissions } = getRouteContext(c);
    const query = c.req.valid("query");

    const databaseStartedAt = performance.now();
    // Use optimized service function that fetches contacts with last message in a single query
    // This replaces the N+1 pattern where we fetched contacts first, then queried each contact's last message
    const { contacts, total } = await getContactsWithLastMessage(
      tenantDb,
      companyId,
      {
        search: query.search,
        limit: query.limit,
        offset: query.offset,
        includeGroups: query.includeGroups,
        connectionId: query.connectionId,
        channelAccountId: query.channelAccountId,
        tagIds: query.tagIds,
        assignedToMe: query.assignedToMe,
        unassigned: query.unassigned,
        userId: user.id,
        restrictToAssigned: !permissions.can_view_all_chats,
        conversationStatus: query.conversationStatus,
        unreadOnly: query.unreadOnly,
      },
    );

    const databaseDuration = performance.now() - databaseStartedAt;
    const avatarsStartedAt = performance.now();
    const authorizedContacts = await Promise.all(
      contacts.map(async (contact) => ({
        ...contact,
        profile_picture_url: await getAuthorizedAvatarUrlOrNull(
          contact.profile_picture_url,
          companyId,
        ),
      })),
    );
    c.header(
      "Server-Timing",
      `contacts_db;dur=${databaseDuration.toFixed(1)}, avatars;dur=${(performance.now() - avatarsStartedAt).toFixed(1)}`,
    );
    // Type assertion needed because ContactWithLastMessage has slightly looser types than RawContactFromDb
    // (e.g., jid can be null in the service but the transformer expects it to be string)
    return successPaginated(
      c,
      transformContacts(authorizedContacts as unknown as RawContactFromDb[]),
      createPaginationMeta(total, contacts.length, {
        limit: query.limit,
        offset: query.offset,
      }),
    );
  },
);

/**
 * GET /contacts/:id - Get a specific contact
 */
contactRoutes.get("/:id", async (c) => {
  const { tenantDb, companyId } = getRouteContext(c);
  const requestedId = c.req.param("id")!;
  const workflowContactId =
    (await resolveWorkflowContactId(tenantDb, requestedId)) ?? requestedId;
  // Contact-profile reads follow merge aliases to the surviving customer.
  // Conversation routes deliberately do not, so an old chat URL keeps
  // resolving to its own conversation after its customer row was merged.
  const contactId =
    (await resolveCanonicalContactId(tenantDb, workflowContactId)) ??
    workflowContactId;

  const contact = await tenantDb
    .selectFrom("contacts")
    .selectAll()
    .where("id", "=", contactId)
    .executeTakeFirst();

  if (!contact) {
    return notFound(c, "Contact");
  }

  const conversation = await tenantDb
    .selectFrom("conversations as conversation")
    .leftJoin(
      "channel_accounts as account",
      "account.id",
      "conversation.channel_account_id",
    )
    .select([
      "conversation.id as conversation_id",
      "account.channel as channel",
      "account.provider as provider",
    ])
    .where("conversation.legacy_contact_id", "=", contact.id)
    .where("conversation.archived_at", "is", null)
    .executeTakeFirst();

  const connection = contact.whatsapp_connection_id
    ? await tenantDb
        .selectFrom("whatsapp_connections")
        .select(["id", "name", "phone_number", "status"])
        .where("id", "=", contact.whatsapp_connection_id)
        .executeTakeFirst()
    : null;

  // Get assignment info - first get the assignment, then fetch user names separately
  const assignmentRecord = await tenantDb
    .selectFrom("contact_assignments")
    .select(["assigned_to", "assigned_by", "assigned_at"])
    .where("contact_id", "=", contactId)
    .where("unassigned_at", "is", null)
    .executeTakeFirst();

  // Fetch user names from public schema if we have an assignment
  let assignment:
    | {
        assigned_to: string;
        assigned_by: string;
        assigned_at: Date;
        assigned_to_name: string | null;
        assigned_to_email: string | null;
        assigned_by_name: string | null;
        assigned_by_email: string | null;
      }
    | undefined;

  if (assignmentRecord) {
    const userIds = [
      assignmentRecord.assigned_to,
      assignmentRecord.assigned_by,
    ].filter(Boolean);
    const users =
      userIds.length > 0
        ? await db
            .selectFrom("users")
            .select(["id", "name", "email"])
            .where("id", "in", userIds)
            .execute()
        : [];

    const userMap = new Map(users.map((u) => [u.id, u]));
    const assignedToUser = userMap.get(assignmentRecord.assigned_to);
    const assignedByUser = userMap.get(assignmentRecord.assigned_by);

    assignment = {
      assigned_to: assignmentRecord.assigned_to,
      assigned_by: assignmentRecord.assigned_by,
      assigned_at: assignmentRecord.assigned_at,
      assigned_to_name: assignedToUser?.name ?? null,
      assigned_to_email: assignedToUser?.email ?? null,
      assigned_by_name: assignedByUser?.name ?? null,
      assigned_by_email: assignedByUser?.email ?? null,
    };
  }

  // Build assignment object with user names
  let assignmentWithNames = null;
  if (assignment) {
    assignmentWithNames = {
      assignedTo: assignment.assigned_to,
      assignedToName: getUserDisplayName(
        assignment.assigned_to_name,
        assignment.assigned_to_email,
        assignment.assigned_to,
      ),
      assignedBy: assignment.assigned_by,
      assignedByName: getUserDisplayName(
        assignment.assigned_by_name,
        assignment.assigned_by_email,
        assignment.assigned_by,
      ),
      assignedAt: assignment.assigned_at,
    };
  }

  // Get tags
  const tags = await tenantDb
    .selectFrom("contact_tags")
    .innerJoin("tags", "tags.id", "contact_tags.tag_id")
    .select(["tags.id", "tags.name", "tags.color"])
    .where("contact_tags.contact_id", "=", contactId)
    .execute();

  return successData(c, {
    id: contact.id,
    jid: contact.jid,
    phoneNumber: getContactPhoneNumber({
      is_group: contact.is_group,
      phone_number: contact.phone_number,
      jid: contact.jid || "",
    }),
    pushName: contact.push_name,
    username: contact.username,
    customName: contact.custom_name,
    displayName: getContactDisplayName(contact),
    name: getContactName(contact),
    isGroup: contact.is_group,
    isBlocked: contact.is_blocked,
    isOnline: contact.is_online,
    lastSeen: contact.last_seen,
    profilePictureUrl: await contactPictureUrl(tenantDb, companyId, contact),
    notesShared: contact.notes_shared,
    createdAt: contact.created_at,
    updatedAt: contact.updated_at,
    connection: connection
      ? {
          id: connection.id,
          name: connection.name,
          phoneNumber: connection.phone_number,
          status: connection.status,
        }
      : null,
    conversationId: conversation?.conversation_id ?? null,
    channel:
      conversation?.channel ??
      (contact.whatsapp_connection_id ? "whatsapp" : null),
    provider:
      conversation?.provider ??
      (contact.whatsapp_connection_id ? "whatsapp_linked_device" : null),
    assignment: assignmentWithNames,
    tags,
    // Whether this workspace may execute a merge at all. The client hides the
    // action rather than offering one the API would refuse; it is not a
    // permission check, which the route still applies on its own.
    mergeEnabled: await isContactMergeEnabled(tenantDb, companyId),
  });
});

/**
 * POST /contacts - Create a new contact manually by phone number
 */
contactRoutes.post("/", zValidator("json", createContactSchema), async (c) => {
  const { tenantDb } = getRouteContext(c);
  const body = c.req.valid("json");

  let result: FindOrCreateContactByPhoneResult;
  try {
    result = await findOrCreateContactByPhone(tenantDb, {
      phoneNumber: body.phoneNumber,
      connectionId: body.connectionId,
      customName: body.customName,
      notesShared: body.notesShared,
    });
  } catch (error) {
    if (error instanceof OutboundContactError) {
      return badRequest(c, error.message);
    }
    throw error;
  }

  // This route is create-only: reusing an existing contact stays a 409 so the
  // web client keeps its current behaviour.
  if (!result.created) {
    return c.json(
      {
        error: "Contact already exists",
        existingContact: {
          id: result.contact.id,
          phoneNumber: result.contact.phone_number,
          displayName: getContactDisplayName(result.contact),
        },
      },
      409,
    );
  }

  const newContact = result.contact;
  return created(c, {
    id: newContact.id,
    jid: newContact.jid,
    phoneNumber: newContact.phone_number,
    customName: newContact.custom_name,
    displayName: getContactDisplayName(newContact),
    notesShared: newContact.notes_shared,
    isGroup: newContact.is_group,
    createdAt: newContact.created_at,
    updatedAt: newContact.updated_at,
  });
});

/**
 * PATCH /contacts/:id - Update a contact
 * Supports: customName, notesShared, isBlocked
 *
 * When isBlocked changes:
 * - Updates the is_blocked field in the database
 * - Creates an audit log entry (contact.blocked or contact.unblocked)
 * - Broadcasts a realtime event for real-time updates
 */
contactRoutes.patch(
  "/:id",
  zValidator("json", updateContactSchema),
  async (c) => {
    const { tenantDb, user, companyId } = getRouteContext(c);
    const contactId = c.req.param("id");
    const body = c.req.valid("json");

    // First, check if the contact exists and get current block status
    const existingContact = await tenantDb
      .selectFrom("contacts")
      .select([
        "id",
        "jid",
        "custom_name",
        "push_name",
        "phone_number",
        "is_blocked",
        "is_group",
        "whatsapp_connection_id",
      ])
      .where("id", "=", contactId)
      .executeTakeFirst();

    if (!existingContact) {
      return notFound(c, "Contact");
    }

    const updateData: Record<string, unknown> = {
      updated_at: toDbDate(),
    };

    if (body.customName !== undefined) {
      updateData.custom_name = body.customName;
    }

    if (body.notesShared !== undefined) {
      updateData.notes_shared = body.notesShared;
    }

    // Handle block status change
    const blockStatusChanged =
      body.isBlocked !== undefined &&
      body.isBlocked !== existingContact.is_blocked;

    if (blockStatusChanged) {
      // Groups cannot be blocked
      if (existingContact.is_group) {
        return badRequest(c, "Cannot block group contacts");
      }
      updateData.is_blocked = body.isBlocked;
    }

    let blockConnectionId: string | null = null;
    if (blockStatusChanged) {
      if (!existingContact.jid || !existingContact.whatsapp_connection_id) {
        return badRequest(
          c,
          "Contact is not associated with a WhatsApp connection",
        );
      }
      const connection = await tenantDb
        .selectFrom("whatsapp_connections")
        .select("id")
        .where("id", "=", existingContact.whatsapp_connection_id)
        .where("status", "=", "connected")
        .executeTakeFirst();
      if (!connection)
        return badRequest(c, "Contact's connection is not active");
      blockConnectionId = connection.id;
    }

    const updated = await tenantDb.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable("contacts")
        .set(updateData)
        .where("id", "=", contactId)
        .returning([
          "id",
          "custom_name",
          "notes_shared",
          "is_blocked",
          "updated_at",
        ])
        .executeTakeFirst();

      if (blockStatusChanged) {
        // Dual-write the channel-neutral customer suppression (phase 1 of the
        // contact-blocking plan). Nothing enforces it yet beyond what
        // is_blocked already does; it exists so enforcement can switch over
        // without a second backfill.
        if (body.isBlocked) {
          await applySuppression(trx, {
            contactId,
            scope: "block",
            reason: "manual",
            actorUserId: user.id,
          });
        } else {
          await revokeSuppression(trx, {
            contactId,
            scope: "block",
            actorUserId: user.id,
          });
        }
      }

      if (blockStatusChanged && blockConnectionId && existingContact.jid) {
        await enqueueConnectionCommand(
          trx,
          companyId,
          blockConnectionId,
          (publisher) =>
            body.isBlocked
              ? publisher.blockContact(existingContact.jid!)
              : publisher.unblockContact(existingContact.jid!),
        );
      }
      return row;
    });

    if (!updated) {
      return notFound(c, "Contact");
    }

    // If block status changed, create audit log and broadcast event
    if (blockStatusChanged) {
      const contactDisplayName = getContactDisplayName(
        existingContact,
        "Unknown Contact",
      );

      // Create audit log
      await createAuditLog({
        companyId,
        userId: user.id,
        action: body.isBlocked ? "contact.blocked" : "contact.unblocked",
        entityType: "contact",
        entityId: contactId,
        details: {
          contactName: contactDisplayName,
          contactJid: existingContact.jid,
        },
        ipAddress: getClientIp(c),
      });

      await broadcastToContactViewers(companyId, contactId, "contact:updated", {
        event: body.isBlocked ? "blocked" : "unblocked",
        contactId,
        contactName: contactDisplayName,
        isBlocked: body.isBlocked,
      });
    }

    return successData(c, {
      id: updated.id,
      customName: updated.custom_name,
      notesShared: updated.notes_shared,
      isBlocked: updated.is_blocked,
      updatedAt: updated.updated_at,
    });
  },
);

/**
 * A customer's picture: their own, or failing that the one they have on a
 * channel they talk to this workspace on.
 */
async function contactPictureUrl(
  tenantDb: Parameters<typeof resolveContactChannelAvatars>[0],
  companyId: string,
  contact: {
    id: string;
    is_group: boolean | null;
    profile_picture_url: string | null;
  },
): Promise<string | null> {
  if (!contact.profile_picture_url && !contact.is_group) {
    const fallback = (
      await resolveContactChannelAvatars(tenantDb, [contact.id])
    ).get(contact.id);
    if (fallback) return getAuthorizedMediaUrlOrNull(fallback, companyId);
  }
  return getAuthorizedAvatarUrlOrNull(contact.profile_picture_url, companyId);
}
