/**
 * UI-related hooks
 *
 * Hooks for common UI patterns: debouncing, media queries, gestures,
 * keyboard shortcuts, and form state management.
 */

// Debouncing
export { useDebounce } from "./useDebounce";

// Media queries and responsive design
export {
  useIsMobile,
  useIsTablet,
  useIsSmallMobile,
} from "./useMediaQuery";

// Keyboard shortcuts
export {
  useKeyboardShortcuts,
  isMac,
  getPrimaryModifier,
  formatShortcut,
  type KeyboardShortcut,
} from "./useKeyboardShortcuts";

// Click outside detection
export { useClickOutside } from "./useClickOutside";

// Textarea auto-resize
export { useTextareaAutoResize } from "./useTextareaAutoResize";

// On-screen keyboard overlap (iOS Safari does not resize the layout viewport)
export { useKeyboardInset } from "./useKeyboardInset";
