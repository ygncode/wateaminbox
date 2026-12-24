/**
 * API Module Index
 * Re-exports all API functions and types for backward compatibility
 *
 * Usage: import { ... } from "@/lib/api"
 */

// Re-export analytics functions
export {
  getResponseTimeStats,
  getResponseTimeTrend,
  getSlaBreaches,
  getTeamResponseTimeStats,
} from "./analytics.js";
// Re-export auth functions
export {
  changeCurrentUserPassword,
  getCurrentUser,
  getGoogleSignInStatus,
  googleSignInUrl,
  login,
  logout,
  register,
  resendVerification,
  resetPassword,
  updateCurrentUserProfile,
  verifyEmail,
} from "./auth.js";
// Re-export client utilities
export {
  ApiRequestError,
  api,
  attemptTokenRefresh,
  clearAuthTokens,
  clearCompanyId,
  fetchBlobWithAuth,
  getAccessToken,
  getCompanyId,
  initializeAuth,
  setCompanyId,
  type TokenRefreshOutcome,
} from "./client.js";
// Re-export companies functions
export { getUserCompanies, prewarmUserCompanies } from "./companies.js";
// Re-export SLA policy functions
export {
  createSlaPolicy,
  getCurrentSlaPolicy,
  getSlaPolicyHistory,
} from "./sla-policy.js";
// Re-export contacts functions
export {
  downloadImportTemplate,
  importContacts,
  previewContactImport,
} from "./contacts.js";
// Re-export conversations functions
export { markConversationAsRead } from "./conversations.js";
// Re-export messages functions
export { uploadMedia } from "./messages.js";

// Re-export notifications functions
export {
  getNotificationPreferences,
  getPushStatus,
  getUnreadNotificationCount,
  muteContactApi,
  subscribeToPush,
  unmuteContactApi,
  unsubscribeAllPush,
  unsubscribeFromPush,
  updateNotificationPreferences,
} from "./notifications.js";

// Re-export scheduled-messages functions
export {
  cancelScheduledMessage,
  createScheduledMessage,
  getScheduledMessages,
  type ScheduleMessageInput,
} from "./scheduled-messages.js";

// Re-export bulk broadcast job functions
export {
  cancelBulkJob,
  createBulkJob,
  getBulkJob,
  getBulkJobRecipients,
  getBulkJobs,
  previewBulkJob,
  rescheduleBulkJob,
  type CreateBulkJobInput,
  type PreviewBulkJobInput,
} from "./bulk-jobs.js";
// Re-export types
export * from "./types.js";
// Re-export whatsapp functions
export {
  connectWhatsApp,
  disconnectWhatsApp,
  getWhatsAppStatus,
} from "./whatsapp.js";
