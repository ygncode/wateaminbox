/**
 * Contact-related hooks
 *
 * This barrel file exports all contact sub-hooks for organized imports.
 * The main useContact.ts re-exports from here for backward compatibility.
 */

// Contact details hooks
export {
  useContact,
  useUpdateContact,
  useCreateContact,
  useBlockContact,
  type ContactDetail,
} from "./useContactDetails";

// Private notes hooks
export {
  usePrivateNotes,
  useCreatePrivateNote,
  useUpdatePrivateNote,
  useDeletePrivateNote,
} from "./useContactPrivateNotes";

// Shared notes hooks
export {
  useSharedNotes,
  useCreateSharedNote,
  useUpdateSharedNote,
  useDeleteSharedNote,
} from "./useContactSharedNotes";

// Tags hooks
export {
  useAddContactTag,
  useRemoveContactTag,
  useTags,
  useCreateTag,
} from "./useContactTags";

// Assignment hooks
export {
  useAssignContact,
  useUnassignContact,
  useAssignmentHistory,
} from "./useContactAssignment";
