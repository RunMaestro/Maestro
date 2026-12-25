import type { PermissionMode } from './ComposerOptionsSheet';

/** What each access mode lets the agent do, in the words both access menus use. */
export const ACCESS_EXPLANATIONS: Record<PermissionMode, string> = {
	full: 'Edits files and runs commands without asking',
	standard: 'Asks you before it edits files or runs commands',
	readonly: 'Reads and plans, and changes nothing',
};
