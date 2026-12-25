import { Eye, Hand, ShieldAlert, type LucideIcon } from 'lucide-react';
import type { PermissionMode } from './ComposerOptionsSheet';

/** What each access mode lets the agent do, in the words both access menus use. */
export const ACCESS_EXPLANATIONS: Record<PermissionMode, string> = {
	full: 'Edits files and runs commands without asking',
	standard: 'Asks you before it edits files or runs commands',
	readonly: 'Reads and plans, and changes nothing',
};

/** A mark per mode, so the pill tells them apart before its words are read. */
export const ACCESS_ICONS: Record<PermissionMode, LucideIcon> = {
	full: ShieldAlert,
	standard: Hand,
	readonly: Eye,
};
