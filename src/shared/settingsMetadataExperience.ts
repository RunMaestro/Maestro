/**
 * Context Management, Document Graph, Accessibility & Performance, and Onboarding settings metadata.
 *
 * Part of the settingsMetadata.ts domain-file split, mirroring the
 * settingsStore.ts slice decomposition (see settingsAnnotatorSlice.ts
 * for that pattern).
 */

import type { SettingMetadata } from './settingsMetadata';

export const EXPERIENCE_SETTINGS_METADATA: Record<string, SettingMetadata> = {
	relayArchiveHours: {
		description:
			'Hide explicitly completed Relay conversation tabs after this many inactive hours; 0 disables. Drafts, unread, starred, selected and active work stay open.',
		type: 'number',
		default: 24,
		category: 'integrations',
	},
	// --- Context Management ---
	contextManagementSettings: {
		description: 'Context grooming settings: auto-groom, max tokens, warning thresholds.',
		type: 'object',
		default: {},
		category: 'context',
	},

	// --- Document Graph ---
	documentGraphShowExternalLinks: {
		description: 'Show external link nodes in the document graph visualization.',
		type: 'boolean',
		default: false,
		category: 'document-graph',
	},
	documentGraphConfirmClose: {
		description:
			'Ask for confirmation before closing the document graph. A graph opened from another surface (such as the Memories viewer) never asks, since closing returns there.',
		type: 'boolean',
		default: true,
		category: 'document-graph',
	},
	documentGraphMaxNodes: {
		description: 'Maximum number of nodes displayed in the document graph. Range: 50-1000.',
		type: 'number',
		default: 50,
		category: 'document-graph',
	},
	documentGraphPreviewCharLimit: {
		description:
			'Character limit for node preview text in the document graph. Range: 0-500, where 0 draws each node as a filename pill with no preview text.',
		type: 'number',
		default: 100,
		category: 'document-graph',
	},
	documentGraphLayoutType: {
		description:
			'Layout algorithm for the document graph. Values: mindmap, radial, hierarchical, force.',
		type: 'string',
		default: 'hierarchical',
		category: 'document-graph',
	},

	// --- Accessibility & Performance ---
	preventSleepEnabled: {
		description: 'Prevent the system from sleeping while Maestro is running.',
		type: 'boolean',
		default: false,
		category: 'accessibility',
	},
	preventDisplaySleepEnabled: {
		description:
			'Also keep the display awake while work is in flight, blocking the screen saver, the screen lock, and idle logout. On macOS this pauses background maintenance. Requires preventSleepEnabled.',
		type: 'boolean',
		default: false,
		category: 'accessibility',
	},
	disableGpuAcceleration: {
		description: 'Disable GPU hardware acceleration. May fix rendering issues on some systems.',
		type: 'boolean',
		default: false,
		category: 'accessibility',
	},

	// --- Onboarding ---
	tourCompleted: {
		description: 'Whether the user has completed the onboarding tour.',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
	firstAutoRunCompleted: {
		description: 'Whether the user has completed their first Auto Run.',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
	didYouKnowEnabled: {
		description:
			"Show a 'Did You Know?' feature tip when the app launches, once the user has an agent and about an hour of hands-on time.",
		type: 'boolean',
		default: true,
		category: 'onboarding',
	},
	didYouKnowSeenTipIds: {
		description: "Ids of the 'Did You Know?' tips already shown to this user.",
		type: 'array',
		default: [],
		category: 'onboarding',
	},
	didYouKnowSeed: {
		description: "Per-user shuffle seed for the 'Did You Know?' tip rotation. 0 means unassigned.",
		type: 'number',
		default: 0,
		category: 'onboarding',
	},
	ungroupedCollapsed: {
		description: 'Whether the "Ungrouped" section in the left bar is collapsed.',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
	showHiddenGroups: {
		description:
			'Whether hidden agent groups are revealed (faded) in the left bar instead of suppressed.',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
	groupChatsExpanded: {
		description: 'Whether the "Group Chats" section in the left bar is expanded.',
		type: 'boolean',
		default: true,
		category: 'onboarding',
	},
	groupChatSortAlphabetical: {
		description:
			'Sort group chats alphabetically (true) instead of by most recent activity (false).',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
	starredSessionsCollapsed: {
		description: 'Whether the "Starred Sessions" section in the left bar is collapsed.',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
	bookmarksCollapsed: {
		description: 'Whether the "Bookmarks" section in the left bar is collapsed.',
		type: 'boolean',
		default: false,
		category: 'onboarding',
	},
};
