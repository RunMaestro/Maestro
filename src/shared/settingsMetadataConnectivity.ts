/**
 * Notifications, Updates & Crash Reporting, Web Interface, and SSH settings metadata.
 *
 * Part of the settingsMetadata.ts domain-file split, mirroring the
 * settingsStore.ts slice decomposition (see settingsAnnotatorSlice.ts
 * for that pattern).
 */

import type { SettingMetadata } from './settingsMetadata';
import { taskAssignmentLocation } from './local-models/settings-location';
import { HARNESS_RULE_UPDATES_DEFAULT, HARNESS_RULE_UPDATES_SETTING } from './harness-rules/status';

export const CONNECTIVITY_SETTINGS_METADATA: Record<string, SettingMetadata> = {
	// --- Notifications ---
	osNotificationsEnabled: {
		description: 'Show OS-level notifications when tasks complete or errors occur.',
		type: 'boolean',
		default: true,
		category: 'notifications',
	},
	audioFeedbackEnabled: {
		description: 'Play audio feedback when tasks complete.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	audioFeedbackCommand: {
		description:
			'Shell command run when a task completes; the summary is piped to stdin. Runs in a shell (pipes/chains work). Maestro context is exposed via env vars: MAESTRO_NOTIFY_AGENT, MAESTRO_NOTIFY_TAB, MAESTRO_NOTIFY_GROUP, MAESTRO_NOTIFY_TASK. Examples: say on macOS, espeak on Linux.',
		type: 'string',
		default: 'say',
		category: 'notifications',
	},
	toastDuration: {
		description: 'How long toast notifications remain visible, in seconds.',
		type: 'number',
		default: 20,
		category: 'notifications',
	},
	notificationCenterEnabled: {
		description:
			'Keep every toast in the notification center inbox, with a bell in the Left Bar header. Off records nothing and hides the bell. Every toast also goes to the System Log Viewer either way, filterable to Toast only.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	toastDurationBeforeOff: {
		description:
			'Toast duration in effect before toasts were last switched off from the bell popover or command palette; restored when they are switched back on.',
		type: 'number',
		default: 20,
		category: 'internal',
	},
	notificationCenterLarge: {
		description: 'Use a wider, taller inbox while keeping it within the window.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	notificationCenterDetails: {
		description: 'Read full source names, titles, and messages inside the inbox.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	notificationCenterKeyboardNavigation: {
		description: 'Focus the inbox when it opens and navigate entries with arrow keys.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	notificationHistoryQueuedReplies: {
		description:
			'Keep every completed queued reply in notification history. By default, only the final reply is recorded.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	notificationHistoryAutoRunTasks: {
		description:
			'Keep each completed Auto Run task in notification history. By default, run outcomes, warnings, and errors are recorded.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	idleNotificationEnabled: {
		description:
			'Run a custom command when all agents and Auto Runs finish and Maestro becomes idle.',
		type: 'boolean',
		default: false,
		category: 'notifications',
	},
	idleNotificationCommand: {
		description:
			'Shell command to execute when Maestro becomes idle (no agents or Auto Runs running).',
		type: 'string',
		default: 'say Maestro is idle',
		category: 'notifications',
	},
	spokenNotices: {
		description: `Speak one line aloud when an agent finishes a turn, with a local voice. Options: off (default), unfocused (only while no Maestro window has focus), always. The line is "<agent name> finished" unless the Spoken notices task in ${taskAssignmentLocation('spoken-notices')} is assigned a model, which adds a short summary. Never speaks while a voice session is live.`,
		type: 'string',
		default: 'off',
		category: 'notifications',
	},

	// --- Updates & Crash Reporting ---
	checkForUpdatesOnStartup: {
		description:
			'Automatically check for Maestro updates on launch and once per day while running. Also sends an anonymous check-in (a random install ID, app version, OS, and theme) so we can count active installs. Turning this off disables both.',
		type: 'boolean',
		default: true,
		category: 'updates',
	},
	autoInstallUpdates: {
		description:
			'Install a downloaded update and restart Maestro on its own, once nothing would be lost: interactive turns and Cue runs finish first, Auto Runs projected to finish within autoInstallUpdatesMaxWaitHours finish first, and longer Auto Runs resume after the restart with their elapsed time and stats row. Needs checkForUpdatesOnStartup.',
		type: 'boolean',
		default: false,
		category: 'updates',
	},
	harnessRulesFailureCue: {
		description:
			'For the machine that publishes Claude dialog fixes (harness rules): the name of the Cue subscription that runs the publisher cycle. When a Claude TUI turn or the canary fails and no newer rules pack cures it, Maestro fires that subscription at once (at most every 15 minutes) instead of waiting for its schedule. Empty does nothing.',
		type: 'string',
		default: '',
		category: 'updates',
	},
	autoInstallUpdatesMaxWaitHours: {
		description:
			'With autoInstallUpdates on: the longest an Auto Run may still need for the update to wait for it to finish. A run projected to take longer is saved and resumed after the restart instead. 0 never waits for a run that can resume.',
		type: 'number',
		default: 6,
		category: 'updates',
	},
	autoResumeOnLimit: {
		description:
			'Automatically resume agents that paused on a token, API, or credit limit once the provider window reopens.',
		type: 'boolean',
		default: true,
		category: 'advanced',
	},
	autoResumeCheckIntervalHours: {
		description: 'How often to probe for credit/limit availability before resuming paused agents.',
		type: 'number',
		default: 2,
		category: 'advanced',
	},
	autoResumeGiveUpDays: {
		description:
			'Stop auto-resuming a paused agent after this many days of repeated limits. Probing is cheap, so this is intentionally long.',
		type: 'number',
		default: 7,
		category: 'advanced',
	},
	enableBetaUpdates: {
		description: 'Opt in to beta release channel for early access to new features.',
		type: 'boolean',
		default: false,
		category: 'updates',
	},
	[HARNESS_RULE_UPDATES_SETTING]: {
		description:
			"Download signed fixes for Claude Code's startup dialogs from runmaestro.ai, so a Claude Code update that changes a dialog does not break TUI-mode agents until the next Maestro release. Nothing about you is sent. Checks run only while a Claude Code agent uses TUI (maestro-p) mode.",
		type: 'boolean',
		default: HARNESS_RULE_UPDATES_DEFAULT,
		category: 'updates',
	},
	crashReportingEnabled: {
		description: 'Send anonymous crash reports to help improve Maestro (via Sentry).',
		type: 'boolean',
		default: true,
		category: 'updates',
	},
	userJourneyEnabled: {
		description:
			'Record the User Journey: the files you open, save, create, rename, or delete and the pages you browse inside Maestro, per agent, so agents can read them with `maestro-cli timeline` and `journey`. Metadata only, kept on this machine. Off stops recording; entries already recorded stay until they age out.',
		type: 'boolean',
		default: true,
		category: 'updates',
	},

	// --- Web Interface ---
	webAuthEnabled: {
		description: 'Require authentication token for the web/mobile interface.',
		type: 'boolean',
		default: false,
		category: 'web',
	},
	webAuthToken: {
		description: 'Authentication token for the web/mobile interface.',
		type: 'string',
		default: null,
		sensitive: true,
		category: 'web',
	},
	persistentWebLink: {
		description:
			'Keep the same web link across app restarts and updates: same token, same port, and Live Mode back on if it was on.',
		type: 'boolean',
		default: false,
		category: 'web',
	},
	webInterfaceWasLive: {
		description:
			'Whether Live Mode was on when Maestro last ran. With a persistent web link, launch turns it back on.',
		type: 'boolean',
		default: false,
		category: 'internal',
	},
	webInterfaceLastPort: {
		description:
			'The port Live Mode last bound. With a persistent web link and no custom port, it is bound again.',
		type: 'number',
		default: null,
		category: 'internal',
	},
	webInterfaceAutoStart: {
		description: 'Turn on the full web interface automatically when Maestro starts.',
		type: 'boolean',
		default: false,
		category: 'web',
	},
	webInterfaceUseCustomPort: {
		description: 'Use a custom port for the web interface instead of auto-assigned.',
		type: 'boolean',
		default: false,
		category: 'web',
	},
	webInterfaceCustomPort: {
		description: 'Custom port number for the web interface when webInterfaceUseCustomPort is true.',
		type: 'number',
		default: 8080,
		category: 'web',
	},

	// --- SSH ---
	sshRemotes: {
		description: 'Configured SSH remote hosts for remote agent execution.',
		type: 'array',
		default: [],
		category: 'ssh',
	},
	defaultSshRemoteId: {
		description: 'ID of the default SSH remote to use for new agents.',
		type: 'string',
		default: null,
		category: 'ssh',
	},
	sshRemoteIgnorePatterns: {
		description: 'Glob patterns to exclude from file indexing on SSH remotes.',
		type: 'array',
		default: ['.git', '.*cache*'],
		category: 'ssh',
	},
	sshRemoteHonorGitignore: {
		description: 'Honor .gitignore files when indexing files on SSH remotes.',
		type: 'boolean',
		default: false,
		category: 'ssh',
	},
	federationHostedAgents: {
		description:
			'Hosted agents, off by default: on, Maestro connects to each SSH remote to find its Maestro host and runs hosted agents there; off, it opens no connection to a remote on its own.',
		type: 'boolean',
		default: false,
		category: 'ssh',
	},
	federationAutoMove: {
		description:
			'Automatic hosting, off by default: on, Maestro installs, upgrades, and starts the Maestro host on a remote by itself and moves SSH agents onto it; off, it changes nothing on a remote unless you use Move to Host or Start Host.',
		type: 'boolean',
		default: false,
		category: 'ssh',
	},
};
