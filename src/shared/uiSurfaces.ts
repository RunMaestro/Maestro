/**
 * Registry of Maestro's openable UI surfaces (modals and dashboards).
 *
 * One list, three consumers:
 *   - `maestro-cli open <surface> [--tab <tab>] [--group <id>] [--agent <id>]`
 *     validates its arguments here and prints the "you can also reach it by
 *     ..." hint from the same entry.
 *   - The main process validates the `open_modal` bridge message against it.
 *   - The renderer maps a surface id to a `ModalId` + optional tab payload.
 *
 * Keeping the discovery hints (`shortcutId`, `commandPalette`, `click`) beside
 * the routing data is the point: an agent that opens a surface for the user
 * should be able to explain, in the same breath, how to open it by hand next
 * time. Adding a modal means adding one entry here, not touching four files.
 */

import { LOG_SOURCES } from './logSources';
import {
	AGENT_SETTINGS_TAB_IDS,
	AGENT_SETTINGS_TAB_LABELS,
	GROUP_SETTINGS_TAB_IDS,
	GROUP_SETTINGS_TAB_LABELS,
} from './agentSettingsTabs';
import { resolveEncoreFeatures } from './encoreFeatureDefaults';
import {
	MODELS_SETTINGS_SUB_TAB_PATHS,
	modelsSettingsPlaceLabel,
	parseModelsSettingsSubTab,
} from './local-models/settings-location';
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
	/** Deep-linkable tabs inside this tab, passed as `--sub-tab`. */
	subTabs?: UiSurfaceTab[];
}

/** What `maestro-cli open` asks the app to open: a surface, and where inside it. */
export interface OpenUiSurfaceRequest {
	surface: string;
	tab?: string;
	subTab?: string;
	/** The agent group to open the surface on. Only a surface with `groupClick` takes one. */
	group?: string;
	/** The agent whose surface this is. Only a surface with `agentClick` takes one. */
	agent?: string;
	/** Extra surface-specific values (the Crew persona, for one). */
	params?: Record<string, string>;
}

/** Where inside a surface an open request lands, once validated. */
export interface UiSurfaceTarget {
	tab?: UiSurfaceTab;
	subTab?: UiSurfaceTab;
	/** A group id, passed through as given: the registry knows no groups. */
	group?: string;
	/** An agent id, passed through as given: the registry knows no agents. */
	agent?: string;
}

/** Encore Feature flag that must be on for a surface to exist. */
export type UiSurfaceEncoreFlag =
	| 'directorNotes'
	| 'usageStats'
	| 'symphony'
	| 'maestroCue'
	| 'concerto'
	| 'aCappella'
	| 'computerHistory'
	| 'quickChat'
	| 'throughputGauge'
	| 'promptLinks'
	| 'crew'
	| 'ompWorkbench'
	| 'sketchBook'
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
	/**
	 * What its card is called in the DOM (`data-modal-id`, which `Modal` fills from
	 * its `resizeKey`), for saying which surface is on top. Absent: the surface's
	 * own `id`.
	 */
	modalIds?: readonly string[];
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
	/**
	 * Present when the surface can open on ONE agent group (`--group`): where to
	 * click to get that by hand. Absent, `--group` is refused for the surface.
	 */
	groupClick?: string;
	/**
	 * The surface exists only for one group, so it cannot open without `--group`.
	 * Implies {@link groupClick}.
	 */
	groupRequired?: boolean;
	/**
	 * Present when the surface is ONE agent's (`--agent`): where to click to get
	 * it by hand. Such a surface cannot open without an agent, and the caller
	 * names it: a hotkey acts on the agent the user is looking at, which a CLI
	 * caller cannot see. Absent, `--agent` is refused for the surface.
	 */
	agentClick?: string;
	/**
	 * The surface opens on one agent when `--agent` names one, and on every
	 * agent without it. Only meaningful with {@link agentClick}.
	 */
	agentOptional?: boolean;
	/** Encore Feature that gates the surface. */
	encore?: UiSurfaceEncoreFlag;
	/**
	 * Of the clients of the desktop's socket, only `maestro-cli` may open it: a
	 * browser client is refused, as it is by the surface's own commands.
	 */
	cliOnly?: boolean;
	/** For a surface that is only offered part of the year: when, and what to say otherwise. */
	season?: { isOpen: (now?: number) => boolean; closedMessage: string };
}

/** False for a seasonal surface out of its season: it is listed nowhere. */
export function isSurfaceInSeason(surface: UiSurface, now?: number): boolean {
	return !surface.season || surface.season.isOpen(now);
}

/**
 * The places inside Settings > Models, from the one list the tab itself draws:
 * each panel (`gateway`) and each Library section (`library/speech`).
 */
export const MODELS_SETTINGS_SUB_TABS: UiSurfaceTab[] = MODELS_SETTINGS_SUB_TAB_PATHS.map((id) => {
	const place = parseModelsSettingsSubTab(id)!;
	return { id, label: modelsSettingsPlaceLabel(place.panel, place.librarySection) };
});

/** The tabs of the agent settings form, from the one list the form itself draws. */
export const AGENT_SETTINGS_SURFACE_TABS: UiSurfaceTab[] = AGENT_SETTINGS_TAB_IDS.map((id) => ({
	id,
	label: AGENT_SETTINGS_TAB_LABELS[id],
}));

/** The tabs of Group Settings: the agent form's, plus Lifecycle. */
export const GROUP_SETTINGS_SURFACE_TABS: UiSurfaceTab[] = GROUP_SETTINGS_TAB_IDS.map((id) => ({
	id,
	label: GROUP_SETTINGS_TAB_LABELS[id],
}));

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
	{ id: 'battery', label: 'Battery' },
	{ id: 'backup', label: 'Backup' },
	{ id: 'safety', label: 'Safety' },
];

export type CueSurfaceTabId =
	| 'dashboard'
	| 'scheduled'
	| 'pipeline'
	| 'pipeline-list'
	| 'activity'
	| 'battery'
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
		modalIds: ['modal-prompt-links'],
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
		modalIds: ['crew-hq'],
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
		modalIds: ['concerto-stage'],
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
		id: 'voice-setup',
		label: 'Voice Setup',
		aliases: ['voice-models', 'acappella-setup', 'a-cappella-setup'],
		modal: 'voiceSetup',
		modalIds: ['voiceSetupModal'],
		description:
			'Download the speech recognition and speech synthesis models voice runs on, with every size and licence listed before anything is fetched.',
		shortcutId: 'openVoiceSetup',
		commandPalette: 'Set Up Voice Models',
		click: 'Settings -> Plugins -> A Cappella',
		encore: 'aCappella',
	},
	{
		id: 'settings',
		label: 'Settings',
		modal: 'settings',
		description: 'Application settings, themes, shortcuts, and Maestro Prompts.',
		tabs: [
			{ id: 'general', label: 'General' },
			{ id: 'conversations', label: 'Conversations' },
			{ id: 'automation', label: 'Automation' },
			{ id: 'display', label: 'Display' },
			{ id: 'environment', label: 'Environment' },
			{ id: 'shortcuts', label: 'Shortcuts' },
			{ id: 'theme', label: 'Theme' },
			{ id: 'notifications', label: 'Notifications' },
			{ id: 'aicommands', label: 'AI Commands' },
			{ id: 'prompts', label: 'Maestro Prompts' },
			{
				id: 'models',
				label: 'Models',
				aliases: ['local-models'],
				subTabs: MODELS_SETTINGS_SUB_TABS,
			},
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
			{ id: 'models', label: 'Models' },
			{
				id: 'provider-usage',
				label: 'Providers',
				aliases: [
					'provider usage',
					'anthropic-usage',
					'antigravity-usage',
					'codex-usage',
					'openai-usage',
				],
			},
			{ id: 'activity', label: 'Activity' },
			{ id: 'autorun', label: 'Auto Run' },
			{ id: 'cue', label: 'Cue', encore: 'maestroCue' },
			{ id: 'refusals', label: 'Refusals' },
			{ id: 'shortcuts', label: 'Shortcuts' },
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
		modalIds: ['computer-history-viewer'],
		description:
			'Browse and search what Computer History recorded: app timeline, typed text, selections, digests, and which apps are recorded.',
		shortcutId: 'computerHistory',
		commandPalette: 'Computer History',
		click: 'the hamburger menu > Computer History',
		encore: 'computerHistory',
	},
	{
		id: 'delegation-graph',
		label: 'Delegation Graph',
		aliases: ['delegation', 'delegations', 'peer-graph', 'peers-graph'],
		modal: 'delegationGraph',
		description:
			'Which agent can consult or delegate to which, drawn as a graph. Opens in View; Edit draws, changes and removes an edge. --group opens it on one group, --agent on one agent.',
		shortcutId: 'openDelegationGraph',
		commandPalette: 'Delegation Graph',
		// No hamburger menu entry on purpose: the menu keeps the everyday surfaces.
		groupClick: 'right-click the group in the Left Bar > Delegation Graph',
		agentClick: 'right-click the agent in the Left Bar > View Delegation Graph',
		agentOptional: true,
	},
	{
		id: 'continuity-preview',
		label: 'Continuity Preview',
		aliases: ['continuity', 'preview-continuity'],
		modal: 'continuityPreview',
		description:
			"What a continuation of the agent's open AI tab would have to keep. Read only. --agent opens it for another agent; `tab continuity` prints the same text.",
		commandPalette: 'Context: Preview Continuity',
		agentClick: 'hover an AI tab of the agent > Preview Continuity',
		agentOptional: true,
	},
	{
		id: 'group-settings',
		label: 'Group Settings',
		aliases: ['group-defaults'],
		modal: 'groupSettings',
		description:
			"One group's defaults for new agents, its pill label, Publish to existing agents, and its Lifecycle prompts (Onboarding and Offboarding). Needs --group. Read and write the same settings with group-settings and update-group-settings; run a Lifecycle prompt with run-group-lifecycle.",
		tabs: GROUP_SETTINGS_SURFACE_TABS,
		shortcutId: 'openGroupSettings',
		commandPalette: 'Group Settings',
		groupClick: 'right-click the group in the Left Bar > Group Settings',
		groupRequired: true,
	},
	{
		id: 'agent-settings',
		label: 'Edit Agent',
		aliases: ['edit-agent'],
		modal: 'editAgent',
		modalIds: ['edit-agent'],
		description:
			"One agent's settings form: General, Harness, Models, Environment, Peers and SSH. Needs --agent. Read and write the same fields with show agent and update-agent.",
		tabs: AGENT_SETTINGS_SURFACE_TABS,
		shortcutId: 'agentSettings',
		commandPalette: 'Edit Agent',
		agentClick: 'right-click the agent in the Left Bar > Edit Agent',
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
		modalIds: ['shortcuts-help'],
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
		modalIds: ['execution-queue'],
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
		modalIds: ['prompt-composer-compact', 'prompt-composer-fullscreen'],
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
		modalIds: ['account-switcher'],
		description:
			'Move the active agent onto another signed-in provider account, with live quota per account.',
		shortcutId: 'switchAccount',
		commandPalette: 'Switch Provider Account',
		// No hamburger menu entry on purpose: a per-agent convenience lives on
		// Command K, the outage card, and the login prompt, not in the menu of places to go.
		click: '"Switch account" on a quota outage card or a login prompt',
	},
	{
		id: 'sign-in-everywhere',
		label: 'Sign in Everywhere',
		aliases: ['host-sign-in', 'sign-in'],
		modal: 'signInEverywhere',
		description:
			'Which SSH hosts each provider account is signed in on, with one login after another for the rest.',
		shortcutId: 'signInEverywhere',
		cliOnly: true,
		// No hamburger menu entry on purpose: a rare setup task, kept on Command K.
		commandPalette: 'Sign in Everywhere',
	},
	{
		id: 'logs',
		label: 'System Log Viewer',
		aliases: ['log-viewer', 'system-logs'],
		modal: 'logViewer',
		description: "Maestro's own application log, and the logs of the processes it supervises.",
		tabs: LOG_SOURCES.map(({ id, label }) => ({ id, label })),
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
		id: 'tab-cleanup',
		label: 'Tab Cleanup Suggestions',
		aliases: ['tab-cleanup-suggestions', 'cleanup'],
		modal: 'tabCleanup',
		modalIds: ['modal-tab-cleanup'],
		description:
			'Tabs a local model suggests closing, snoozing, or waking. Nothing changes until you tick a row and press Apply.',
		shortcutId: 'tabCleanupSuggestions',
		commandPalette: 'Tab Cleanup Suggestions',
	},
	{
		id: 'sketch-books',
		label: 'Sketch Books',
		aliases: ['sketches', 'sketch-book-list'],
		modal: 'sketchBooks',
		modalIds: ['sketchBooksModal'],
		description:
			"Every Sketch Book across all agents, or one agent's with --agent: search, open in a tab, rename, or delete. A closed sketch comes back from here.",
		shortcutId: 'showSketchBooks',
		commandPalette: 'Sketch Books',
		click: 'Sketch Books in the Left Bar hamburger menu',
		agentClick: "See All Sketch Books in the tab bar search menu, then search the agent's name",
		agentOptional: true,
		encore: 'sketchBook',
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
		// The same modal in its agents mode: every agent, with the ones at work
		// listed first. "Show running agents" by voice lands here.
		id: 'agent-switcher',
		label: 'Agent Switcher',
		aliases: ['switch-agent', 'agents'],
		modal: 'quickAction',
		description: 'Jump to any agent, with the agents at work listed first.',
		shortcutId: 'agentSwitcher',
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
		// No hamburger menu entry on purpose: the robot icon shows up when one waits.
		commandPalette: 'Agent Modals',
		click: 'the robot icon at the top of the Left Bar, while one waits',
	},
	{
		id: 'auto-run-programme',
		label: 'Auto Run Programme',
		aliases: ['programme', 'program', 'autorun-programme'],
		modal: 'autoRunProgramme',
		modalIds: ['autoRunProgramme'],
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
		modalIds: ['about-theatre'],
		description: 'Version, build info, and lifetime stats.',
		commandPalette: 'About',
		click: 'the Maestro menu → About Maestro',
	},
	{
		id: 'federation-conflicts',
		label: 'Federation Settings Conflicts',
		aliases: ['settings-conflicts', 'hosted-settings-conflicts'],
		modal: 'federationSettingsConflicts',
		modalIds: ['federationSettingsConflicts'],
		description:
			"Settings a hosted agent's host and this machine both changed: take the host, keep yours, or merge.",
		commandPalette: 'Review Federation Settings Conflicts',
		click: 'the conflict toast',
	},
	{
		id: 'add-hosted-agent',
		label: 'Add Hosted Agent',
		aliases: ['hosted-agents'],
		// New Agent, opened on the first host with agents to add and its list.
		modal: 'newInstance',
		description:
			'Show an agent a Federation host runs in your Left Bar: New Agent, with "Runs on" set to the host. A host agent stays out of the Left Bar until you add it.',
		commandPalette: 'Add Hosted Agent...',
		click: 'a host in the "Runs on" menu of New Agent',
	},
	{
		id: 'link-station',
		label: 'Link Station',
		modal: 'linkStation',
		modalIds: ['linkStation'],
		description: "Show a reachable Federation host's agents together in the Left Bar.",
		shortcutId: 'linkFederationStation',
		commandPalette: 'Link Station...',
	},
	{
		id: 'remote-control',
		label: 'Remote Control Web Interface',
		aliases: ['web-interface', 'live'],
		modal: 'remoteControl',
		description:
			'Turn the web interface on or off, scan its QR code, and set its tunnel, address, HTTPS and port.',
		shortcutId: 'remoteControl',
		commandPalette: 'Remote Control Web Interface',
		click: 'the radio icon in the Left Bar, or Remote Control in its hamburger menu',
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
		click: 'the radio icon in the Left Bar → Remote Desktop Access → Pair',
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

/** The surface a card on screen is, by its `data-modal-id`, or undefined for a modal nobody can open by name. */
export function uiSurfaceForModalId(modalId: string): UiSurface | undefined {
	return UI_SURFACES.find((surface) => (surface.modalIds ?? [surface.id]).includes(modalId));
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

function matchUiSurfaceTab(tabs: UiSurfaceTab[] | undefined, name: string): UiSurfaceTab | null {
	const needle = name.trim().toLowerCase();
	if (needle.length === 0) return null;
	return (
		(tabs ?? []).find(
			(entry) =>
				entry.id.toLowerCase() === needle ||
				entry.label.toLowerCase() === needle ||
				(entry.aliases ?? []).some((alias) => alias.toLowerCase() === needle)
		) ?? null
	);
}

/**
 * Resolve a `--tab` value against a surface. Matches the tab id first, then
 * the label case-insensitively so `--tab "Scheduled Tasks"` works too, then
 * any alias so a renamed tab keeps its old deep link.
 */
export function resolveUiSurfaceTab(surface: UiSurface, tab: string): UiSurfaceTab | null {
	return matchUiSurfaceTab(surface.tabs, tab);
}

/** Resolve a `--sub-tab` value against the tab it sits inside, by the same rules as `--tab`. */
export function resolveUiSurfaceSubTab(tab: UiSurfaceTab, subTab: string): UiSurfaceTab | null {
	return matchUiSurfaceTab(tab.subTabs, subTab);
}

/** Every valid `--sub-tab` value for a tab, or an empty array when it has none. */
export function surfaceSubTabIds(tab: UiSurfaceTab): string[] {
	return (tab.subTabs ?? []).map((entry) => entry.id);
}

/**
 * Validate the `tab`, `subTab`, `group` and `agent` of an open request against
 * a surface. One function for the CLI and the main-process handler, so the two
 * cannot disagree about what a valid deep link is. `subTab` without `tab` is
 * refused: a sub-tab only means something inside a tab. `group` is refused on
 * a surface that does not open on a group, and `agent` on one that is not an
 * agent's; whether the group or the agent EXISTS is the caller's question,
 * since the registry knows neither.
 */
export function resolveUiSurfaceTarget(
	surface: UiSurface,
	request: { tab?: string; subTab?: string; group?: string; agent?: string }
): UiSurfaceTarget | { error: string } {
	const { group, agent } = request;
	if (group !== undefined && !surface.groupClick) {
		return { error: `${surface.label} does not open on one group, so --group does not apply.` };
	}
	if (group === undefined && surface.groupRequired) {
		return { error: `${surface.label} opens on one group: pass --group <id>.` };
	}
	if (agent !== undefined && !surface.agentClick) {
		return { error: `${surface.label} is not one agent's, so --agent does not apply.` };
	}
	if (agent === undefined && surface.agentClick && !surface.agentOptional) {
		return { error: `${surface.label} opens on one agent: pass --agent <id>.` };
	}
	const target = resolveUiSurfaceTabTarget(surface, request);
	if ('error' in target) return target;
	return {
		...target,
		...(group !== undefined ? { group } : {}),
		...(agent !== undefined ? { agent } : {}),
	};
}

function resolveUiSurfaceTabTarget(
	surface: UiSurface,
	request: { tab?: string; subTab?: string }
): { tab?: UiSurfaceTab; subTab?: UiSurfaceTab } | { error: string } {
	const { tab: tabName, subTab: subTabName } = request;
	if (tabName === undefined) {
		return subTabName === undefined
			? {}
			: { error: '--sub-tab needs --tab: a sub-tab is a tab inside a tab.' };
	}
	const tab = resolveUiSurfaceTab(surface, tabName);
	if (!tab) {
		const valid = surfaceTabIds(surface);
		return {
			error:
				valid.length > 0
					? `Unknown tab "${tabName}" for ${surface.label}. Valid tabs: ${valid.join(', ')}`
					: `${surface.label} has no tabs, so --tab does not apply.`,
		};
	}
	if (subTabName === undefined) return { tab };
	const subTab = resolveUiSurfaceSubTab(tab, subTabName);
	if (!subTab) {
		const valid = surfaceSubTabIds(tab);
		return {
			error:
				valid.length > 0
					? `Unknown sub-tab "${subTabName}" for ${surface.label} > ${tab.label}. Valid sub-tabs: ${valid.join(', ')}`
					: `${surface.label} > ${tab.label} has no sub-tabs, so --sub-tab does not apply.`,
		};
	}
	return { tab, subTab };
}

/** Refuse a surface or tab while its Encore Feature is off. */
export function uiSurfaceRefusal(
	surface: UiSurface,
	tab: UiSurfaceTab | null | undefined,
	encoreFeatures: unknown
): string | null {
	if (surface.season && !isSurfaceInSeason(surface)) return surface.season.closedMessage;
	const flags = resolveEncoreFeatures(encoreFeatures);
	if (surface.encore && !flags[surface.encore])
		return `${surface.label} is turned off. Turn it on in Settings → Plugins.`;
	if (tab?.encore && !flags[tab.encore])
		return `The ${tab.label} tab of ${surface.label} is turned off. Turn it on in Settings → Plugins.`;
	return null;
}

/** Surface-only gate for callers without a tab. */
export function surfaceEncoreRefusal(surface: UiSurface, encoreFeatures: unknown): string | null {
	return uiSurfaceRefusal(surface, undefined, encoreFeatures);
}

/**
 * Build the "you can also get there by ..." sentence for a surface. The CLI
 * prints this after opening so the agent relaying the result can teach the
 * user the manual paths. `shortcut` is the already-formatted hotkey (the
 * caller owns platform detection); omit it when the surface has none. A target
 * with a `group` adds the surface's own way to open on one group, and a target
 * with an `agent` the way to open it on an agent other than the selected one.
 */
export function describeSurfaceAccess(
	surface: UiSurface,
	shortcut?: string,
	target?: UiSurfaceTarget
): string {
	const paths: string[] = [];
	if (shortcut) paths.push(`press ${shortcut}`);
	if (surface.commandPalette) {
		paths.push(`open the command palette and search "${surface.commandPalette}"`);
	}
	if (surface.click) paths.push(`click ${surface.click}`);
	if (paths.length === 0) return '';
	const where = [target?.tab?.label, target?.subTab?.label].filter(Boolean).join(' > ');
	const inside = where ? `, then pick ${where}` : '';
	const forGroup =
		target?.group !== undefined && surface.groupClick
			? ` For one group: ${surface.groupClick}.`
			: '';
	const forAgent =
		target?.agent !== undefined && surface.agentClick
			? ` For any agent: ${surface.agentClick}.`
			: '';
	return `You can also reach ${surface.label} yourself: ${paths.join(', or ')}${inside}.${forGroup}${forAgent}`;
}
