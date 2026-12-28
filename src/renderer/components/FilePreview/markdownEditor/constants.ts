/**
 * Above this many characters the editor skips completion. Matches the Giant
 * preview tier (`GIANT_TIER_BYTES`) so multi-megabyte files do not pay for a
 * syntax-tree walk on every keystroke. Kept in a zero-dependency constants
 * module so `FilePreview` does not eagerly import CodeMirror 6.
 */
export const CODE_COMPLETION_MAX_CHARS = 8 * 1024 * 1024;
