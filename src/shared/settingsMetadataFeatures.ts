/**
 * Integrations, Browser, Encore Features, and System settings metadata.
 *
 * Part of the settingsMetadata.ts domain-file split, mirroring the
 * settingsStore.ts slice decomposition (see settingsAnnotatorSlice.ts
 * for that pattern).
 */

import type { SettingMetadata } from './settingsMetadata';
import { ENCORE_FEATURE_DEFAULTS } from './encoreFeatureDefaults';
import { DEFAULT_CUE_SAVE_BATTERY } from './cue/battery-hold';
import { DEFAULT_CUE_INJECTION_SECOND_OPINION } from './cue/injection-second-opinion';
import { DEFAULT_CUE_HISTORY_RETENTION_DAYS } from './cue/retention';
import { DEFAULT_DOWNLOAD_BASE } from './local-models/download-base';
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
			"How background browser tabs are handled when inactive. 'idle' keeps recently used tabs alive across tab and agent switches and automatically unloads them after browserTabKeepAliveIdleMinutes of inactivity; 'off' unloads immediately; 'recent' keeps the N most-recently-used tabs alive; 'all' keeps every browser tab in the agent alive.",
		type: 'string',
		default: 'idle',
		category: 'editor',
	},
	browserTabKeepAliveLimit: {
		description:
			"Maximum number of background browser tabs kept alive when browserTabKeepAlive is 'recent' or 'idle'.",
		type: 'number',
		default: 10,
		category: 'editor',
	},
	browserTabKeepAliveIdleMinutes: {
		description:
			"Minutes of inactivity before an unused background browser tab is automatically unloaded when browserTabKeepAlive is 'idle'.",
		type: 'number',
		default: 15,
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
	localModelEndpoints: {
		description:
			'Local Models endpoints: model servers you run (Ollama, LM Studio, any OpenAI-compatible URL). Each entry is { id, name, kind, baseUrl, apiKeyEnvVar?, forwardsToCloud?, enabled }. API keys are never stored here: apiKeyEnvVar names a variable in Settings -> Environment. forwardsToCloud marks a local proxy whose models run in a cloud.',
		type: 'array',
		default: [],
		category: 'integrations',
	},
	defaultTokenProxyMode: {
		description:
			'Maestro proxy default for every local agent with gateway support: off, passthrough, compress, or compress-early. An agent follows it while its routing is what the default gives it; an agent set otherwise (its own mode, its own gateway, a group setting) is an override and keeps its setting. Changing it moves every following agent, from Settings > Models > Gateway or from here; a change made while Maestro is closed is applied when it next starts. New agents start on it. SSH remote agents, agents on a model source and providers without gateway support stay direct.',
		type: 'string',
		default: 'off',
		category: 'integrations',
	},
	tokenProxyHoldout: {
		description:
			'Holdout test for the Maestro token proxy: half of new conversations on a compress mode go to the provider unshortened, and `maestro-cli models proxy status` compares what the provider counted for each half. A conversation keeps its half until it ends, also after this is turned off. Needs usage statistics.',
		type: 'boolean',
		default: false,
		category: 'integrations',
	},
	tokenProxyDefaultApplied: {
		description:
			'The Maestro proxy default the agents last followed (auto-managed). When defaultTokenProxyMode differs from it, the agents still on this one are moved to the new default.',
		type: 'string',
		default: null,
		category: 'internal',
	},
	localModelsDownloadBase: {
		description:
			'Where Local Models downloads model files from, and where Add from Hugging Face looks a repo up. Default https://huggingface.co. Point it at a mirror that serves the same /<repo>/resolve/<revision>/<file> and /api/models/<repo> paths when a network blocks Hugging Face. Every download is still checked against the catalog hash.',
		type: 'string',
		default: DEFAULT_DOWNLOAD_BASE,
		category: 'integrations',
	},
	localModelAssignments: {
		description:
			"Local Models task assignments: which source each housekeeping task (tab naming, summaries, AI command mode, git drafts, semantic search, Cue gate, screens, dictation, spoken notices, voice routing, token proxy) runs on. Keyed by task id; each value is { type: 'off' }, { type: 'agent-model' } or { type: 'housekeeping-model' } (inherits that slot of modelMap), { type: 'local', modelId }, { type: 'endpoint', endpointId, model }, or { type: 'system-one' } (the System One engine in force answers the task's typed questions; only a task that declares them accepts it). A task with no entry uses its default.",
		type: 'object',
		default: {},
		category: 'integrations',
	},
	acappella: {
		description:
			'Everything A Cappella (voice) persists, as one object: providers.{stt,tts,brain,realtime} and pipeline (what runs each slot), voice.{voiceId,rate,volume}, speech.speakBackgroundCompletions, audio.inputDeviceId, controls.* (wake word, stop word, send phrases and the conversation timing), ui.* (the Voice HUD), and ice.* (how a paired device connects). Read or write one field by its path, for example acappella.controls.turnSettleMs; a write is checked against the bounds the Voice settings panels use, and an unset field reads as its default. Cloud keys are not here: they are in the OS keychain (maestro-cli voice credentials). A provider or voice written here reaches a running session through maestro-cli voice providers set and voice voices set, which also tell the app.',
		type: 'object',
		default: {},
		category: 'integrations',
	},
	harnessTierDefaults: {
		description:
			"Tier defaults: where each harness launches a model tier for an agent that does not set the tier itself. Keyed by harness id (claude-code, codex, opencode, ...), then by tier (low, medium, high); each value is { type: 'provider-model', model } (a model on the harness's own provider), { type: 'provider' } (the provider, on the agent's own model), or { type: 'source', endpointId, model, contextTokens? } (a model source). A tier with no entry uses the built-in table. An agent's own tier target wins over this.",
		type: 'object',
		default: {},
		category: 'integrations',
	},
	semanticIndexCue: {
		description:
			'Include Cue runs in the semantic index. Off by default: Cue runs are most of History by volume and mostly repeat. Only has an effect while the Semantic search task (localModelAssignments) is assigned a source. Turning it off drops Cue runs from the index at the next pass.',
		type: 'boolean',
		default: false,
		category: 'integrations',
	},
	localModelsHoldOnBattery: {
		description:
			'Hold background local model work while this computer runs on battery: Computer History digests on a local model, and semantic indexing. On by default. The work waits and continues when power returns. A task you started always runs, and work that another computer does is never held.',
		type: 'boolean',
		default: true,
		category: 'integrations',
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
	sketchBook: {
		description:
			'Sketch Book settings. cloudScreenConsent holds the consent to screen guest text on a cloud System One engine: { jev?: {grantedAt}, openjev?: {host, grantedAt} } (grantedAt in ms; OpenJev consent is bound to its host). Granted only with a confirmation: use "maestro-cli sketch screening-consent grant|revoke --engine jev|openjev".',
		type: 'object',
		default: {},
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
	cueSaveBattery: {
		description:
			"Hold Maestro Cue agent work that starts by itself while this computer runs on battery: heartbeat, scheduled and GitHub subscriptions wait for power, then each runs once, spread out. Shell commands, notices, one-time tasks, file and webhook triggers, chains, and anything you start by hand always run. Off by default. A subscription's `on_battery: run | hold` in cue.yaml overrides it.",
		type: 'boolean',
		default: DEFAULT_CUE_SAVE_BATTERY,
		category: 'advanced',
	},
	groupCueEntries: {
		description:
			'Collapse repeated Maestro Cue runs in the History panel into one row per trigger, showing the run count, the most recent run time, and a failure count. Expand a row to reach the individual runs. Turn this off to list every Cue run separately.',
		type: 'boolean',
		default: true,
		category: 'advanced',
	},
	cueInjectionSecondOpinion: {
		description:
			"Before Maestro Cue's prompt-injection screen stops a run on a local classifier's score, ask the System One engine about the same text. Only a definite answer that nothing is wrong clears it. Off by default, because the flagged text then goes to that engine. A cloud engine is sent only text of a public GitHub repository, never webhook or workspace text.",
		type: 'boolean',
		default: DEFAULT_CUE_INJECTION_SECOND_OPINION,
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
