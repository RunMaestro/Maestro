/**
 * Registry of Maestro's openable UI surfaces (modals and dashboards).
 *
 * One list, three consumers:
 *   - `maestro-cli open <surface> [--tab <tab>]` validates its argument here
 *     and prints the "you can also reach it by ..." hint from the same entry.
 *   - The main process validates the `open_modal` bridge message against it.
 *   - The renderer maps a surface id to a `ModalId` + optional tab payload.
 *
 * Keeping the discovery hints (`shortcutId`, `commandPalette`, `click`) beside
 * the routing data is the point: an agent that opens a surface for the user
 * should be able to explain, in the same breath, how to open it by hand next
 * time. Adding a modal means adding one entry here, not touching four files.
 */

import { SEASON_REVIEW_CLOSED_MESSAGE, isSeasonReviewOpen } from './seasonReview';

/** A deep-linkable tab inside a surface. */
export interface UiSurfaceTab {
	/** Value passed to `--tab`, matching the renderer's tab id. */
	id: string;
	/** Label as it reads in the app. */
	label: string;
	/** Other `--tab` values that open it, such as the ids of tabs it replaced. */
	aliases?: string[];
	/** Encore Feature that must be on for this tab to exist. */
	encore?: UiSurfaceEncoreFlag;
}

/** Encore Feature flag that must be on for a surface to exist. */
export type UiSurfaceEncoreFlag =
	| 'directorNotes'
	| 'usageStats'
	| 'symphony'
	| 'maestroCue'
	| 'concerto'
	| 'computerHistory'
	| 'quickChat'
	| 'throughputGauge'
	| 'promptLinks'
	| 'crew'
	| 'ompWorkbench'
	| 'dataview';

export interface UiSurface {
	/** CLI name (kebab-case), and the wire value on the `open_modal` message. */
	id: string;
	/** Human label as shown in the app. */
	label: string;
	/** Alternate names accepted by the CLI. */
	aliases?: string[];
	/** `ModalId` the renderer opens. */
	modal: string;
	/** One-line description for `open --list` and CLI help. */
	description: string;
	/** Deep-linkable tabs, when the surface has them. */
	tabs?: UiSurfaceTab[];
	/** Key into `DEFAULT_SHORTCUTS` / `FIXED_SHORTCUTS` for the hotkey hint. */
	shortcutId?: string;
	/** What to type in the command palette (Cmd+K) to reach it. */
	commandPalette?: string;
	/** Where to click to reach it. */
	click?: string;
	/** Encore Feature that gates the surface. */
	encore?: UiSurfaceEncoreFlag;
	/** For a surface that is only offered part of the year: when, and what to say otherwise. */
	season?: { isOpen: (now?: number) => boolean; closedMessage: string };
}

/** False for a seasonal surface out of its season: it is listed nowhere. */
export function isSurfaceInSeason(surface: UiSurface, now?: number): boolean {
	return !surface.season || surface.season.isOpen(now);
}

/** What the window answers an `open_modal` request with, once the surface has mounted. */
export interface OpenSurfaceResult {
	success: boolean;
	/** Why nothing opened. Present only when `success` is false. */
	error?: string;
}

/** Read a renderer reply. Anything malformed is a failure, never a silent success. */
export function normalizeOpenSurfaceResult(raw: unknown): OpenSurfaceResult {
	const reply = (raw ?? {}) as Partial<OpenSurfaceResult>;
	if (reply.success === true) return { success: true };
	return {
		success: false,
		error:
			typeof reply.error === 'string' && reply.error
				? reply.error
				: 'Maestro sent an unreadable reply to the open request',
	};
}

export const CUE_MODAL_TABS: UiSurfaceTab[] = [
	{ id: 'dashboard', label: 'Dashboard' },
	{ id: 'scheduled', label: 'Scheduled Tasks' },
	{ id: 'pipeline', label: 'Pipeline Graph' },
	{ id: 'pipeline-list', label: 'Pipeline List' },
	{ id: 'activity', label: 'Activity Log' },
	{ id: 'backup', label: 'Backup' },
	{ id: 'safety', label: 'Safety' },
];

export type CueSurfaceTabId =
	| 'dashboard'
	| 'scheduled'
	| 'pipeline'
	| 'pipeline-list'
	| 'activity'
	| 'backup'
	| 'safety';

export const UI_SURFACES: UiSurface[] = [
	{
		id: 'notification-center',
		shortcutId: 'openNotificationCenter',
		label: 'Notification Center',
		aliases: ['inbox'],
		modal: 'notificationCenter',
		description: 'Persistent notification history and unread entries.',
		commandPalette: 'Open Notification Center',
		click: 'the bell in the Left Bar header (Settings → Notifications → Notification center)',
	},
	{
		id: 'prompt-links',
		label: 'Prompt Links',
		aliases: ['prompt-link', 'run-links'],
		modal: 'promptLinks',
		description: 'Create, copy, and revoke maestro://run links that send a prompt to an agent.',
		shortcutId: 'openPromptLinks',
		commandPalette: 'Prompt Links',
		click: 'Prompt Links in the Left Bar hamburger menu, or Create Prompt Link in an AI tab menu',
		encore: 'promptLinks',
	},
	{
		id: 'crew',
		label: 'Crew HQ',
		aliases: ['crew-hq', 'flashmob', 'dossier', 'roster', 'crew-stage'],
		modal: 'crewHq',
		description:
			'Live Crew FlashMob stage, UML handoff diagrams, audited agent dossiers, and team controls.',
		tabs: [
			{ id: 'stage', label: 'Live Stage' },
			{ id: 'roster', label: 'Team & Dossiers' },
			{ id: 'models', label: 'Model Efficacy' },
			{ id: 'watercooler', label: 'Management & Watercooler' },
		],
		shortcutId: 'openCrew',
		commandPalette: 'Crew: Open Crew HQ',
		click: 'Crew HQ in the Left Bar hamburger menu or Left Bar footer',
		encore: 'crew',
	},
	{
		id: 'concerto',
		label: 'Concerto',
		aliases: ['concerto-stage', 'stage', 'movement'],
		modal: 'concertoStage',
		description: 'The Concerto stage: agent-composed interactive views in one resizable window.',
		shortcutId: 'toggleConcerto',
		commandPalette: 'Show Concerto Stage',
		click: 'Concerto in the Left Bar hamburger menu',
		encore: 'concerto',
	},
	{
		id: 'cue',
		label: 'Maestro Cue',
		aliases: ['maestro-cue', 'cue-modal'],
		modal: 'cueModal',
		description: 'Event-driven automation: pipelines, scheduled tasks, run history.',
		tabs: CUE_MODAL_TABS,
		shortcutId: 'openCue',
		commandPalette: 'Maestro Cue',
		click: 'the lightning-bolt icon in the Left Bar footer',
		encore: 'maestroCue',
	},
	{
		id: 'settings',
		label: 'Settings',
		modal: 'settings',
		description: 'Application settings, themes, shortcuts, and Maestro Prompts.',
		tabs: [
			{ id: 'general', label: 'General' },
			{ id: 'display', label: 'Display' },
			{ id: 'environment', label: 'Environment' },
			{ id: 'shortcuts', label: 'Shortcuts' },
			{ id: 'theme', label: 'Theme' },
			{ id: 'notifications', label: 'Notifications' },
			{ id: 'aicommands', label: 'AI Commands' },
			{ id: 'prompts', label: 'Maestro Prompts' },
			{ id: 'encore', label: 'Plugins' },
			{ id: 'ssh', label: 'SSH Hosts' },
			{ id: 'about', label: 'About' },
		],
		shortcutId: 'settings',
		commandPalette: 'Settings',
		click: 'the gear icon in the Left Bar footer',
	},
	{
		id: 'usage-dashboard',
		label: 'Usage Dashboard',
		aliases: ['usage', 'stats', 'dashboard'],
		modal: 'usageDashboard',
		description: 'Token, cost, and activity analytics across every agent.',
		tabs: [
			{ id: 'overview', label: 'Overview' },
			{ id: 'agent-overview', label: 'Agent Overview' },
			{ id: 'agents', label: 'Agents' },
			{ id: 'groups', label: 'Groups' },
			{ id: 'tokens', label: 'Tokens' },
			{ id: 'activity', label: 'Activity' },
			{ id: 'autorun', label: 'Auto Run' },
			{ id: 'cue', label: 'Cue', encore: 'maestroCue' },
			{ id: 'shortcuts', label: 'Shortcuts' },
			{
				id: 'provider-usage',
				label: 'Provider Usage',
				aliases: ['anthropic-usage', 'antigravity-usage', 'codex-usage', 'openai-usage'],
			},
		],
		shortcutId: 'usageDashboard',
		commandPalette: 'Usage Dashboard',
		click: 'the chart icon in the Left Bar footer',
		encore: 'usageStats',
	},
	{
		id: 'director-notes',
		label: "Director's Notes",
		aliases: ['notes', 'directors-notes'],
		modal: 'directorNotes',
		description: 'Cross-agent history browser and AI synopsis of recent work.',
		shortcutId: 'directorNotes',
		commandPalette: "Director's Notes",
		encore: 'directorNotes',
	},
	{
		id: 'computer-history',
		label: 'Computer History',
		aliases: ['history-viewer', 'screen-history'],
		modal: 'computerHistory',
		description:
			'Browse and search what Computer History recorded: app timeline, typed text, selections, digests, and which apps are recorded.',
		shortcutId: 'computerHistory',
		commandPalette: 'Computer History',
		click: 'the hamburger menu > Computer History',
		encore: 'computerHistory',
	},
	{
		id: 'search',
		label: 'Search',
		// `recall` was the feature's name while it was an Encore Feature.
		aliases: ['recall', 'search-all', 'global-search'],
		modal: 'recall',
		description:
			'Search the conversations of every agent at once, filter by group, agent, provider, host, speaker and date, and jump to a message.',
		shortcutId: 'recall',
		commandPalette: 'Search',
		click: 'the hamburger menu > Search, or Search (all agents) in the tab bar search menu',
	},
	{
		id: 'tasks',
		label: 'Tasks',
		aliases: ['task-browser', 'todos'],
		modal: 'taskBrowser',
		description:
			"Browse every Obsidian-style task in the active agent's vault, filter by status, due date, text, path and tag, and tick tasks off.",
		shortcutId: 'taskBrowser',
		commandPalette: 'Tasks',
		click: 'the hamburger menu > Tasks',
		encore: 'dataview',
	},
	{
		id: 'omp-background-jobs',
		label: 'Background Jobs & Workers',
		aliases: ['bgjobs', 'jobs', 'workers'],
		modal: 'ompBackgroundJobs',
		description:
			'Browse running and recent background jobs and delegated subagents across warm sessions, inspect live output tails, and cancel jobs or stop active turns.',
		shortcutId: 'ompBackgroundJobs',
		commandPalette: 'Background Jobs & Workers',
		click:
			'the hamburger menu > Background Jobs & Workers, or the jobs counter in the Native Workbench status bar',
		encore: 'ompWorkbench',
	},
	{
		id: 'omp-stack-switcher',
		label: 'Roles, Modes & Agents',
		aliases: ['omp-stack', 'omp-roles', 'omp-agents', 'stack'],
		modal: 'ompStackSwitcher',
		description:
			'Switch warm sessions across configured model roles, modes, effort/thinking levels, and custom specialist agents.',
		shortcutId: 'ompStackSwitcher',
		commandPalette: 'Roles, Modes & Agents',
		click: 'the model pill in the Native Workbench status bar, or /stack in a supported tab',
		encore: 'ompWorkbench',
	},
	{
		id: 'omp-session-tree',
		label: 'Session Tree',
		aliases: ['omp-tree', 'tree', 'branches'],
		modal: 'ompSessionTree',
		description:
			'Inspect the live session branch tree, navigate to earlier nodes, or fork a branch in place.',
		shortcutId: 'ompSessionTree',
		commandPalette: 'Session Tree',
		click: 'the tree button in the Native Workbench status bar, or /tree in a supported tab',
		encore: 'ompWorkbench',
	},
	{
		id: 'omp-scratchpad-launcher',
		label: 'New Scratchpad Thread',
		aliases: ['scratchpad', 'scratchpad-launcher'],
		modal: 'ompScratchpadLauncher',
		description:
			'Pick a folder with zero typing (current folder, ~/Software repos, recent folders, ~, or /tmp) to open an isolated scratchpad thread.',
		shortcutId: 'newScratchpadThread',
		commandPalette: 'New Scratchpad Thread',
		click: 'the hamburger menu > New Scratchpad Thread',
		encore: 'ompWorkbench',
	},
	{
		id: 'symphony',
		label: 'Maestro Symphony',
		modal: 'symphony',
		description: 'Contribute to open-source projects by donating AI tokens.',
		shortcutId: 'openSymphony',
		commandPalette: 'Symphony',
		encore: 'symphony',
	},
	{
		id: 'shortcuts',
		label: 'Keyboard Shortcuts',
		aliases: ['keys', 'help'],
		modal: 'shortcutsHelp',
		description: 'Every keyboard shortcut, searchable.',
		shortcutId: 'help',
		commandPalette: 'Shortcuts',
	},
	{
		id: 'agent-sessions',
		label: 'Agent Sessions',
		aliases: ['sessions'],
		modal: 'agentSessions',
		description: 'Browse and resume past provider sessions for the active agent.',
		shortcutId: 'agentSessions',
		commandPalette: 'Agent Sessions',
	},
	{
		id: 'batch-runner',
		label: 'Batch Runner',
		aliases: ['batch'],
		modal: 'batchRunner',
		description: 'Run one prompt or playbook across many agents.',
		shortcutId: 'openBatchRunner',
		commandPalette: 'Batch Runner',
	},
	{
		id: 'queue-browser',
		label: 'Execution Queue',
		aliases: ['queue'],
		modal: 'queueBrowser',
		description: 'Inspect and reorder queued messages for the active agent.',
		shortcutId: 'executionQueue',
		commandPalette: 'Execution Queue',
	},
	{
		id: 'draft-messages',
		label: 'Draft Messages',
		aliases: ['drafts', 'send-all-drafts'],
		modal: 'draftMessages',
		description: 'Review, edit, send or delete the unsent drafts across every agent.',
		shortcutId: 'sendAllDrafts',
		commandPalette: 'Review All Draft Messages',
		click: 'Main menu > Draft Messages',
	},
	{
		id: 'prompt-composer',
		label: 'Prompt Composer',
		aliases: ['composer'],
		modal: 'promptComposer',
		description: 'Full-screen editor for composing a long prompt.',
		shortcutId: 'openPromptComposer',
		commandPalette: 'Prompt Composer',
	},
	{
		id: 'memory-viewer',
		label: 'Memory Viewer',
		aliases: ['memory'],
		modal: 'memoryViewer',
		description:
			"The active agent's persistent memory files (Claude Code and Qwen Code per project, Codex per account, Hermes per profile).",
		shortcutId: 'openMemoryViewer',
		commandPalette: 'Memory',
	},
	{
		id: 'marketplace',
		label: 'Playbook Exchange',
		aliases: ['playbooks'],
		modal: 'marketplace',
		description: 'Browse and import Auto Run playbooks from GitHub.',
		commandPalette: 'Marketplace',
		click: 'the Auto Run tab in the Right Bar, then the marketplace icon',
	},
	{
		id: 'process-monitor',
		label: 'Process Monitor',
		aliases: ['processes'],
		modal: 'processMonitor',
		description: 'Live view of every process Maestro has spawned.',
		shortcutId: 'processMonitor',
		commandPalette: 'Process Monitor',
	},
	{
		id: 'switch-account',
		label: 'Switch Account',
		aliases: ['account-switcher', 'accounts'],
		modal: 'accountSwitcher',
		description:
			'Move the active agent onto another signed-in provider account, with live quota per account.',
		shortcutId: 'switchAccount',
		commandPalette: 'Switch Provider Account',
		// No hamburger menu entry on purpose: a per-agent convenience lives on
		// Command K, the outage card, and the login prompt, not in the menu of places to go.
		click: '"Switch account" on a quota outage card or a login prompt',
	},
	{
		id: 'logs',
		label: 'System Log Viewer',
		aliases: ['log-viewer', 'system-logs'],
		modal: 'logViewer',
		description: "Maestro's own application logs.",
		shortcutId: 'systemLogs',
		commandPalette: 'System Logs',
	},
	{
		id: 'snoozed-tabs',
		label: 'Snoozed Tabs',
		aliases: ['snoozed'],
		modal: 'snoozedTabs',
		description: 'Tabs hidden until a chosen time, with the option to wake them now.',
		commandPalette: 'Snoozed Tabs',
	},
	{
		id: 'quick-actions',
		label: 'Quick Actions',
		aliases: ['command-palette', 'palette'],
		modal: 'quickAction',
		description: 'The command palette itself.',
		shortcutId: 'quickAction',
	},
	{
		// Its own floating window on the desktop, a modal in a browser (see
		// services/openQuickChat). Its hotkey is system-wide and lives in
		// the Quick Chat settings rather than DEFAULT_SHORTCUTS, so no shortcutId.
		id: 'quick-chat',
		label: 'Quick Chat',
		aliases: ['quickchat'],
		modal: 'quickChat',
		description:
			'The floating chat window with one agent, also summoned from any app by its system-wide hotkey.',
		commandPalette: 'Open Quick Chat',
		click: 'Quick Chat in the Left Bar hamburger menu',
		encore: 'quickChat',
	},
	{
		// Not a modal: the gauge is a floating card owned by its own store, shown
		// through that store (see openUiSurface) so it never takes focus.
		id: 'throughput-gauge',
		label: 'Throughput Gauge',
		aliases: ['gauge', 'tokens-per-second', 'tps'],
		modal: 'throughputGauge',
		description: 'The floating gauge of live tokens per second across your agents.',
		shortcutId: 'toggleThroughputGauge',
		commandPalette: 'Show Throughput Gauge',
		click: 'Throughput Gauge in the Left Bar hamburger menu',
		encore: 'throughputGauge',
	},
	{
		id: 'feedback',
		label: 'Send Feedback',
		aliases: ['send-feedback', 'bug-report'],
		modal: 'feedback',
		description: 'Report a bug or suggest a feature; files a GitHub issue via gh.',
		commandPalette: 'Send Feedback',
		click: 'the Feedback button at the bottom of the Left Bar',
	},
	{
		id: 'updates',
		label: 'Check for Updates or Rollback',
		aliases: ['update', 'update-check', 'rollback'],
		modal: 'updateCheck',
		description: 'Install a newer release, or roll back to an earlier one.',
		commandPalette: 'Check for Updates or Rollback',
		click: 'the Maestro menu → Check for Updates or Rollback',
	},
	{
		id: 'did-you-know',
		label: 'Did You Know?',
		aliases: ['discovery'],
		modal: 'didYouKnow',
		description: 'Discover a Maestro feature with a random tip.',
		shortcutId: 'didYouKnow',
		commandPalette: 'Did You Know?',
		click: 'Did You Know? in the Left Bar hamburger menu',
	},
	{
		id: 'agent-modals',
		label: 'Agent Modals',
		aliases: ['agent-modal', 'agent-reports'],
		modal: 'agentModals',
		description: 'Reports and forms from your agents: open, set aside, and ended in the last day.',
		shortcutId: 'agentModals',
		commandPalette: 'Agent Modals',
		click:
			'Agent Modals in the Left Bar hamburger menu, or the robot icon at the top of the Left Bar',
	},
	{
		id: 'auto-run-programme',
		label: 'Auto Run Programme',
		aliases: ['programme', 'program', 'autorun-programme'],
		modal: 'autoRunProgramme',
		description: 'The newest finished Auto Run, printed as a theatre programme.',
		shortcutId: 'autoRunProgramme',
		commandPalette: 'Show last Auto Run programme',
		// No hamburger menu entry on purpose (the maintainer's call): the
		// programme is reached from the run it prints, not from the places menu.
		click: "View programme on the finished notice or on the run's History entry",
	},
	{
		id: 'about',
		label: 'About Maestro',
		modal: 'about',
		description: 'Version, build info, and lifetime stats.',
		commandPalette: 'About',
		click: 'the Maestro menu → About Maestro',
	},
	{
		id: 'federation-conflicts',
		label: 'Federation Settings Conflicts',
		aliases: ['settings-conflicts', 'hosted-settings-conflicts'],
		modal: 'federationSettingsConflicts',
		description:
			"Settings a hosted agent's host and this machine both changed: take the host, keep yours, or merge.",
		commandPalette: 'Review Federation Settings Conflicts',
		click: 'the conflict toast, or Federation Settings Conflicts in the Left Bar hamburger menu',
	},
	{
		id: 'add-hosted-agent',
		label: 'Add Hosted Agent',
		aliases: ['hosted-agents'],
		modal: 'addHostedAgent',
		description:
			'Show an agent a Federation host runs in your Left Bar. A host agent stays out of the Left Bar until you add it.',
		commandPalette: 'Add Hosted Agent...',
		click: 'Add Hosted Agent in the Left Bar hamburger menu',
	},
	{
		id: 'link-station',
		label: 'Link Station',
		modal: 'linkStation',
		description: "Show a reachable Federation host's agents together in the Left Bar.",
		shortcutId: 'linkFederationStation',
		commandPalette: 'Link Station...',
		click: 'Link Station in the Left Bar hamburger menu',
	},
	{
		id: 'remote-desktop-access',
		label: 'Remote Desktop Access',
		aliases: ['remote-access', 'pairing'],
		modal: 'remoteDesktopAccess',
		description:
			'Let another Maestro control this computer, and manage the devices paired with it.',
		shortcutId: 'remoteDesktopAccess',
		commandPalette: 'Remote Desktop Access',
		click: 'the LIVE button in the Left Bar → Remote Desktop Access → Pair',
	},
	{
		id: 'season-review',
		label: 'Season in Review',
		aliases: ['season-in-review', 'year-in-review'],
		modal: 'seasonReview',
		description: 'A short film of your year with your agents, made on this computer.',
		shortcutId: 'seasonReview',
		commandPalette: 'Season in Review',
		click: 'Season in Review in the Left Bar hamburger menu',
		encore: 'usageStats',
		season: { isOpen: isSeasonReviewOpen, closedMessage: SEASON_REVIEW_CLOSED_MESSAGE },
	},
];

/** Every valid `--tab` value for a surface, or an empty array when it has none. */
export function surfaceTabIds(surface: UiSurface): string[] {
	return (surface.tabs ?? []).map((tab) => tab.id);
}

/**
 * Resolve a CLI name (id or alias, case-insensitive) to a surface.
 * Returns `null` when nothing matches - callers print the valid list.
 */
export function resolveUiSurface(name: string): UiSurface | null {
	const needle = name.trim().toLowerCase();
	if (needle.length === 0) return null;
	return (
		UI_SURFACES.find(
			(surface) =>
				surface.id === needle || (surface.aliases ?? []).some((alias) => alias === needle)
		) ?? null
	);
}

/**
 * Resolve a `--tab` value against a surface. Matches the tab id, an alias, or
 * the label, case-insensitively, so `--tab "Scheduled Tasks"` works too.
 */
export function resolveUiSurfaceTab(surface: UiSurface, tab: string): UiSurfaceTab | null {
	const needle = tab.trim().toLowerCase();
	if (needle.length === 0) return null;
	return (
		(surface.tabs ?? []).find(
			(entry) =>
				entry.id.toLowerCase() === needle ||
				entry.label.toLowerCase() === needle ||
				(entry.aliases ?? []).includes(needle)
		) ?? null
	);
}

/**
 * Why a surface (or one of its tabs) cannot open right now, or `null` when it
 * can. A surface or tab behind a switched-off Encore Feature does not exist for
 * the user, so opening it is refused - never silently, never by flipping the
 * setting. The message goes back to the caller only: an in-app toast would
 * advertise the disabled feature to someone who turned it off.
 */
export function uiSurfaceRefusal(
	surface: UiSurface,
	tab: UiSurfaceTab | null | undefined,
	encoreFeatures: Partial<Record<UiSurfaceEncoreFlag, boolean>>
): string | null {
	if (surface.season && !isSurfaceInSeason(surface)) return surface.season.closedMessage;
	if (surface.encore && encoreFeatures[surface.encore] !== true) {
		return `${surface.label} is turned off. Turn it on in Settings → Plugins.`;
	}
	if (tab?.encore && encoreFeatures[tab.encore] !== true) {
		return `The ${tab.label} tab of ${surface.label} is turned off. Turn it on in Settings → Plugins.`;
	}
	return null;
}

/**
 * Build the "you can also get there by ..." sentence for a surface. The CLI
 * prints this after opening so the agent relaying the result can teach the
 * user the manual paths. `shortcut` is the already-formatted hotkey (the
 * caller owns platform detection); omit it when the surface has none.
 */
export function describeSurfaceAccess(surface: UiSurface, shortcut?: string): string {
	const paths: string[] = [];
	if (shortcut) paths.push(`press ${shortcut}`);
	if (surface.commandPalette) {
		paths.push(`open the command palette and search "${surface.commandPalette}"`);
	}
	if (surface.click) paths.push(`click ${surface.click}`);
	if (paths.length === 0) return '';
	return `You can also reach ${surface.label} yourself: ${paths.join(', or ')}.`;
}
