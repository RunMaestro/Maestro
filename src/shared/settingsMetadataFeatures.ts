/**
 * Integrations, Browser, Encore Features, and System settings metadata.
 *
 * Part of the settingsMetadata.ts domain-file split, mirroring the
 * settingsStore.ts slice decomposition (see settingsAnnotatorSlice.ts
 * for that pattern).
 */

import type { SettingMetadata } from './settingsMetadata';
import { ENCORE_FEATURE_DEFAULTS } from './encoreFeatureDefaults';
import { DEFAULT_CUE_HISTORY_RETENTION_DAYS } from './cue/retention';
import { DEFAULT_QUICK_CHAT_SETTINGS } from './quickChat';
import { DEFAULT_THROUGHPUT_GAUGE_SETTINGS } from './throughputGauge';
import { DEFAULT_OMP_WORKBENCH_SETTINGS } from './ompWorkbench';

export const FEATURES_SETTINGS_METADATA: Record<string, SettingMetadata> = {
	// --- Integrations ---
	wakatimeEnabled: {
		description: 'Enable WakaTime integration for coding activity tracking.',
		type: 'boolean',
		default: false,
		category: 'integrations',
	},
	wakatimeApiKey: {
		description: 'WakaTime API key for activity tracking.',
		type: 'string',
		default: '',
		sensitive: true,
		category: 'integrations',
	},
	wakatimeDetailedTracking: {
		description: 'Send detailed file-level events to WakaTime (not just heartbeats).',
		type: 'boolean',
		default: false,
		category: 'integrations',
	},

	// --- Browser ---
	useSystemBrowser: {
		description:
			'Controls the default browser for clicking links. Ctrl+click shows a context menu to choose the browser.',
		type: 'boolean',
		default: false,
		category: 'editor',
	},
	browserHomeUrl: {
		description:
			'The URL loaded when opening a new browser tab. Blank (about:blank) by default, so a new tab is ready for you to type an address rather than loading a page first.',
		type: 'string',
		default: 'about:blank',
		category: 'editor',
	},
	htmlDoubleClickOpensInBrowser: {
		description:
			'When enabled, double-clicking an HTML file in the file explorer opens it in the Maestro browser instead of the file preview.',
		type: 'boolean',
		default: false,
		category: 'editor',
	},
	browserTabKeepAlive: {
		description:
			"How background browser tabs are handled when inactive. 'off' unloads them (lowest memory, page reloads on return); 'recent' keeps the N most-recently-used tabs alive; 'all' keeps every browser tab in the agent alive.",
		type: 'string',
		default: 'off',
		category: 'editor',
	},
	browserTabKeepAliveLimit: {
		description: "How many recent browser tabs to keep alive when browserTabKeepAlive is 'recent'.",
		type: 'number',
		default: 10,
		category: 'editor',
	},
	designModeCollapsePanels: {
		description:
			'When enabled, turning on Design Mode in a browser tab folds the Left Bar and Right Bar away so the page gets the full width, and turning it off (or leaving the tab) brings back only the bars Design Mode closed.',
		type: 'boolean',
		default: true,
		category: 'editor',
	},

	// --- Encore Features (experimental) ---
	encoreFeatures: {
		description:
			'Feature flags for Encore Features. Object with boolean flags; see ENCORE_FEATURE_DEFAULTS.',
		type: 'object',
		default: { ...ENCORE_FEATURE_DEFAULTS },
		category: 'advanced',
	},
	pianolaAutoFixEnabled: {
		description:
			'Allow bounded automatic repairs for Pianola tasks that need review. Requires Pianola; does not authorize merging.',
		type: 'boolean',
		default: false,
		category: 'advanced',
	},
	pianolaJudgeAnswers: {
		description:
			'Let the agent that judges for Pianola answer low and medium risk questions no rule fits, from a saved decision profile. Off sends all of them to you.',
		type: 'boolean',
		default: true,
		category: 'advanced',
	},
	pianolaAutoWatchNewAgents: {
		description: 'Automatically watch newly created top-level agents when Pianola is enabled.',
		type: 'boolean',
		default: false,
		category: 'advanced',
	},
	directorNotesSettings: {
		description:
			"Director's Notes settings: provider (or auto-select), lookback window, default reading mode, optional ideal end state, and includeComputerHistory (let the AI Overview read Computer History digests; off by default).",
		type: 'object',
		default: {
			provider: 'claude-code',
			autoSelectProvider: true,
			defaultLookbackDays: 7,
			defaultMode: 'rich',
			includeComputerHistory: false,
		},
		category: 'advanced',
	},
	quickChatSettings: {
		description:
			"Quick Chat settings: system-wide hotkey (key array, empty disables it), agent id (empty = the active agent), whether new chats are kept as visible tabs, whether ephemeral chats write History entries, whether the window shows the agent thinking (off, on, sticky), and the model and effort it answers at (`models` and `efforts`, keyed by provider id: `fast`, `agent` for the agent's own, or a value the provider offers; a provider with no entry runs fast).",
		type: 'object',
		default: { ...DEFAULT_QUICK_CHAT_SETTINGS, hotkey: [...DEFAULT_QUICK_CHAT_SETTINGS.hotkey] },
		category: 'advanced',
	},
	throughputGaugeSettings: {
		description:
			'Throughput Gauge settings: scope (all agents or the active agent), metric (combined, in, out), layout (one gauge or all three), style (dial, vu, lcd, sparkline), and the rolling-average window in ms (5000, 10000, 30000, 60000).',
		type: 'object',
		default: { ...DEFAULT_THROUGHPUT_GAUGE_SETTINGS },
		category: 'advanced',
	},
	ompWorkbenchSettings: {
		description:
			'Native Workbench settings: persistent warm RPC/ACP sessions, auto-native harness routing, lean interactive wrapper, live status indicators, editable live todos, working-directory delete path guards, and >100 MB transcript streaming.',
		type: 'object',
		default: { ...DEFAULT_OMP_WORKBENCH_SETTINGS },
		category: 'advanced',
	},
	cueHistoryRetentionDays: {
		description:
			'How many days of individual Maestro Cue runs to keep in the Cue database. Older runs are pruned when the Cue engine starts; their daily totals stay in the Usage Dashboard. Raise it to keep a longer Activity Log, lower it to keep the database small.',
		type: 'number',
		default: DEFAULT_CUE_HISTORY_RETENTION_DAYS,
		category: 'advanced',
	},
	groupCueEntries: {
		description:
			'Collapse repeated Maestro Cue runs in the History panel into one row per trigger, showing the run count, the most recent run time, and a failure count. Expand a row to reach the individual runs. Turn this off to list every Cue run separately.',
		type: 'boolean',
		default: true,
		category: 'advanced',
	},
	coworkingBrowserInteraction: {
		description:
			'Agent ids (ToolType values) for which Coworking browser interaction tools are allowed. Empty array means all off.',
		type: 'array',
		default: [],
		category: 'advanced',
	},
	coworkingBrowserInteractionConfirm: {
		description:
			'Per-agent policy (off | dangerous | all) for requiring per-call user approval of Coworking browser interaction ops. Missing agents default to "dangerous". JavaScript always requires confirmation and typing has a separate opt-in.',
		type: 'object',
		default: {},
		category: 'advanced',
	},
	coworkingBrowserTypingWithoutConfirmation: {
		description:
			'Provider ids allowed to use Coworking browser_type without per-call confirmation when browser interaction is enabled and the policy is not Every action. Empty array means typing always requires confirmation.',
		type: 'array',
		default: [],
		category: 'advanced',
	},
	coworkingBackgroundBrowsers: {
		description:
			'Opt-in: keep hidden background <webview>s alive so a Coworking agent can read and drive its own browser tabs while you are focused on a different agent. Each is a full renderer process.',
		type: 'boolean',
		default: false,
		category: 'advanced',
	},
	coworkingBackgroundBrowsersLimit: {
		description:
			'Maximum number of background Coworking webviews kept alive at once (LRU-evicted, clamped 1-10).',
		type: 'number',
		default: 2,
		category: 'advanced',
	},
	dataviewJsEnabled: {
		description:
			'Run `dataviewjs` blocks and inline `$=` spans in File Preview (Obsidian Compatibility Encore Feature). DataviewJS runs code from your notes, in an isolated sandbox, and only in vault roots you trust.',
		type: 'boolean',
		default: false,
		category: 'advanced',
	},
	dataviewJsTrustedRoots: {
		description:
			'Vault roots (absolute paths) whose DataviewJS scripts run without asking. Manage with `maestro-cli dataview trust` and `untrust`.',
		type: 'array',
		default: [],
		category: 'advanced',
	},

	// --- System ---
	installationId: {
		description: 'Unique installation identifier generated on first run. Do not modify.',
		type: 'string',
		default: null,
		category: 'internal',
	},
	suppressWindowsWarning: {
		description: 'Suppress the Windows experimental support warning dialog.',
		type: 'boolean',
		default: false,
		category: 'internal',
	},
	lastSelectedPromptId: {
		description:
			'ID of the prompt most recently edited in Settings → Maestro Prompts. Restored on reopen.',
		type: 'string',
		default: null,
		category: 'internal',
	},
	profilingStartChoice: {
		description:
			'Last choices in the Start Performance Profiling dialog: how long a capture runs (maxDuration: 30s, 1m, 2m, 5m, or full) and whether the saved profile is sent to an agent (sendTo, agentId). The dialog opens on them. Null until the dialog is first used.',
		type: 'object',
		default: null,
		category: 'internal',
	},
};
