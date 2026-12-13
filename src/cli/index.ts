#!/usr/bin/env node
// Maestro CLI
// Command-line interface for Maestro

import { Argument, Command, InvalidArgumentError, Option } from 'commander';
import { asThinkingMode, type ThinkingMode } from '../shared/types';
import { BROWSER_VIEWPORT_PRESETS } from '../shared/browserViewport';
import { parseCliBool, parseCliPort, parseCliSeconds, isInheritValue } from './utils/parse';
import {
	collect,
	registerReviewCommands,
	registerSubcommands,
	SQLITE_ENABLE_EDITING_DESC,
	withAgentOption,
	withDataDir,
	withFocusFlags,
	withJson,
	withRangeOption,
	withSqlitePageOptions,
	withSqliteRowKeyOptions,
} from './utils/register';
import { listGroups } from './commands/list-groups';
import { listAgents } from './commands/list-agents';
import { listPlaybooks } from './commands/list-playbooks';
import { showPlaybook } from './commands/show-playbook';
import { showAgent } from './commands/show-agent';
import { cleanPlaybooks } from './commands/clean-playbooks';
import { send } from './commands/send';
import { dispatch } from './commands/dispatch';
import { ask } from './commands/ask';
import {
	queueHold,
	queueList,
	queueEdit,
	queueMerge,
	queueMove,
	queueRemove,
	queueResume,
	queueSendNow,
	queueSteer,
} from './commands/queue';
import {
	snoozeDismiss,
	snoozeHistory,
	snoozeList,
	snoozeReschedule,
	snoozeTabCommand,
	snoozeWake,
} from './commands/snooze';
import { accountList, accountSwitch } from './commands/account';
import { windowList, windowMoveAgent, windowMoveGroup } from './commands/window';
import {
	throughputGaugeFlagChoices,
	throughputGaugeHide,
	throughputGaugeResetPeak,
	throughputGaugeSet,
	throughputGaugeShow,
	throughputGaugeStatus,
	throughputGaugeToggle,
} from './commands/throughput-gauge';
import { sessionList, sessionShow } from './commands/session';
import { journey } from './commands/journey';
import { timeline, timelineShow } from './commands/timeline';
import { listSessions } from './commands/list-sessions';
import { openFile } from './commands/open-file';
import { openVisualization } from './commands/open-visualization';
import { imageList, imageSave } from './commands/image';
import { openGraph } from './commands/open-graph';
import {
	openBrowser,
	closeBrowser,
	browserPick,
	browserPicks,
	browserViewport,
} from './commands/open-browser';
import { openModal } from './commands/open-modal';
import { openTerminal } from './commands/open-terminal';
import { refreshFiles } from './commands/refresh-files';
import { filesRoot } from './commands/files-root';
import { refreshAutoRun } from './commands/refresh-auto-run';
import { status } from './commands/status';
import { version } from './commands/version';
import { installCommand } from './commands/install-command';
import {
	groupChatList,
	groupChatSend,
	groupChatStart,
	groupChatSteer,
	groupChatEdit,
	groupChatStatus,
	groupChatStop,
	groupChatArchive,
	groupChatAdd,
	groupChatWorkflow,
	groupChatUnread,
} from './commands/group-chat';
import { doctor } from './commands/doctor';
import { completions } from './commands/completions';
import { reference } from './commands/reference';
import { autoRun } from './commands/auto-run';
import { cueTrigger } from './commands/cue-trigger';
import { cueList } from './commands/cue-list';
import { cueStatus } from './commands/cue-status';
import { cueEnable, cueDisable, cueActivity } from './commands/cue-control';
import { marketplaceList, marketplaceShow, marketplaceImport } from './commands/marketplace';
import { cueSchedule } from './commands/cue-schedule';
import { cueModel } from './commands/cue-model';
import {
	cuePipelineAdd,
	cuePipelineExport,
	cuePipelineGet,
	cuePipelineList,
	cuePipelineRemove,
	cuePipelineRename,
	cuePipelineReplace,
} from './commands/cue-pipeline';
import {
	cueEngineStart,
	cueEngineCheck,
	cueEngineStop,
	cueEngineStatus,
	cueEngineInspect,
	cueEngineEnable,
	cueEngineDisable,
} from './commands/cue-engine';
import {
	cuePolicyAudit,
	cuePolicyEscalations,
	cuePolicyList,
	cuePolicyPreset,
	cuePolicyResolve,
	cuePolicyRevoke,
	cuePolicyWaive,
	cuePolicyWaivers,
} from './commands/cue-policy';
import { cueSusFactorAllow, cueSusFactorDismiss, cueSusFactorList } from './commands/cue-susfactor';
import { cueSettingsGet, cueSettingsSet } from './commands/cue-settings';
import { cueRunList, cueRunStop, cueRunStopAll } from './commands/cue-run';
import {
	cueBackupCreate,
	cueBackupDelete,
	cueBackupDiff,
	cueBackupInspect,
	cueBackupList,
	cueBackupRestore,
} from './commands/cue-backup';
import { cueConfigShow, cueConfigValidate } from './commands/cue-config';
import { addInlinePolicyOptions } from './services/cue-policy-cli';
import { bundleExport, bundleImport, bundleInspect, bundleValidate } from './commands/bundle';
import { hostEndpoint, hostStart, hostStatus, hostStop } from './commands/host';
import {
	remoteHostInstall,
	remoteHostStart,
	remoteHostStatus,
	remoteHostStop,
	remoteHostUninstall,
} from './commands/remote-host';
import { lift } from './commands/lift';
import { unlift, unliftAll } from './commands/unlift';
import { ExitCode } from './exit-codes';
import {
	federationAdd,
	federationAgents,
	federationAuto,
	federationAutoRun,
	federationConflicts,
	federationPeers,
	federationReconnect,
	federationResolve,
	federationStation,
} from './commands/federation';
import { createAgent, CREATE_AGENT_TYPES } from './commands/create-agent';
import { duplicateAgent } from './commands/duplicate-agent';
import { liveStatus, liveOn, liveOff, liveTunnel } from './commands/live';
import { createGroup } from './commands/create-group';
import { removeGroup } from './commands/remove-group';
import { createWorktree } from './commands/create-worktree';
import { removeAgent } from './commands/remove-agent';
import { updateAgent } from './commands/update-agent';
import { listSshRemotes } from './commands/list-ssh-remotes';
import { listModels } from './commands/list-models';
import { rollback } from './commands/rollback';
import { listTerminals } from './commands/list-terminals';
import { sendTerminal } from './commands/send-terminal';
import { readTerminal, DEFAULT_TAIL_LINES } from './commands/read-terminal';
import { createSshRemote } from './commands/create-ssh-remote';
import { removeSshRemote } from './commands/remove-ssh-remote';
import { testSshRemote } from './commands/test-ssh-remote';
import { sshRemoteStatus } from './commands/ssh-remote-status';
import { logs } from './commands/logs';
import { claudeCanary } from './commands/claude-canary';
import { harnessRules, type HarnessRulesAction } from './commands/harness-rules';
import { setHarnessRulesDir } from '../shared/harness-rules/handoff';
import { updateSshRemote } from './commands/update-ssh-remote';
import { directorNotesHistory } from './commands/director-notes-history';
import { directorNotesSynopsis } from './commands/director-notes-synopsis';
import { settingsList } from './commands/settings-list';
import { settingsGet, settingsMediaStatus } from './commands/settings-get';
import { settingsSet } from './commands/settings-set';
import {
	displayFont,
	displayFontList,
	displayFontSize,
	displayFontsCatalog,
	displayPreset,
	displayZoom,
} from './commands/display-font';
import { displayHeading } from './commands/display-heading';
import { settingsReset } from './commands/settings-reset';
import {
	settingsAgentList,
	settingsAgentGet,
	settingsAgentSet,
	settingsAgentReset,
} from './commands/settings-agent';
import { promptsGet, promptsList } from './commands/prompts-get';
import { gistCreate } from './commands/gist';
import { notifyToast } from './commands/notify-toast';
import { notifyFlash } from './commands/notify-flash';
import { notificationInbox } from './commands/notification-inbox';
import { profilingStart, profilingStop, profilingStatus } from './commands/profiling';
import { quickChat } from './commands/quick-chat';
import { maestroRun } from './commands/maestro-run';
import {
	dataviewEval,
	dataviewIndexRebuild,
	dataviewTrust,
	dataviewTrusted,
	dataviewUntrust,
	dataviewIndexStatus,
	dataviewQuery,
} from './commands/dataview';
import { registerCrewCommands } from './commands/crew/register';
import {
	sqliteBlob,
	sqliteCount,
	sqliteDelete,
	sqliteHistory,
	sqliteLog,
	sqliteInfo,
	sqliteInsert,
	sqliteQuery,
	sqliteRows,
	sqliteSchema,
	sqliteSet,
	sqliteTables,
	sqliteTransaction,
	sqliteUndo,
} from './commands/sqlite';
import { cadenzaOpen, cadenzaUpdate, cadenzaClose } from './commands/cadenza';
import {
	movementBegin,
	movementAdd,
	movementUpdate,
	movementMove,
	movementRemove,
	movementClear,
	movementProgress,
	movementState,
	movementInspect,
	movementInteract,
} from './commands/movement';
import { supportPackage } from './commands/support-package';
import {
	feedbackAccounts,
	feedbackAuth,
	feedbackDiagnose,
	feedbackLogin,
	feedbackSearch,
	feedbackSubmit,
	feedbackSubscribe,
} from './commands/feedback';
import {
	stats,
	statsActivity,
	statsAgents,
	statsCue,
	statsDelegation,
	statsExport,
	statsIndexing,
	statsPlanUsage,
	statsQuery,
	statsTokens,
	statsProjectTokens,
} from './commands/stats';
import { renameAgent } from './commands/rename-agent';
import { renameGroup } from './commands/rename-group';
import { updateGroup } from './commands/update-group';
import {
	stopAutoRun,
	resumeAutoRun,
	skipAutoRun,
	abortAutoRun,
	resetAutoRunTasks,
	autoRunStatus,
	autoRunFolder,
} from './commands/auto-run-control';
import {
	steerAutoRunCancel,
	steerAutoRunDismiss,
	steerAutoRunList,
	steerAutoRunSend,
} from './commands/steer-auto-run';
import {
	diffReviewAdd,
	diffReviewClear,
	diffReviewEdit,
	diffReviewList,
	diffReviewRemove,
	diffReviewSend,
	fileReviewAdd,
	fileReviewClear,
	fileReviewEdit,
	fileReviewList,
	fileReviewRemove,
	fileReviewSend,
} from './commands/diff-review';
import { promptLinkCreate, promptLinkList, promptLinkRevoke } from './commands/prompt-link';
import { recallOpen, recallSearch } from './commands/recall';
import { removePlaybook } from './commands/remove-playbook';
import { focusAgent, switchMode } from './commands/agent-control';
import { interrupt } from './commands/interrupt';
import {
	tabNew,
	tabClose,
	tabRename,
	tabStar,
	tabMove,
	tabUnread,
	tabSaveToHistory,
	tabThinking,
	tabReadOnly,
	tabModel,
	tabEffort,
	tabEnterToSend,
	tabShow,
	tabClosed,
	tabReopen,
	tabPinsList,
	tabPinsAdd,
	tabPinsRemove,
	tabPinsRename,
	tabPinsShow,
	tabCompact,
	tabMerge,
	tabTransfer,
} from './commands/tab';
import { setBookmark } from './commands/bookmark';
import { setTheme } from './commands/set-theme';
import { gloss } from './commands/gloss';
import { themeShow, themeExport, themeImport, themeSet } from './commands/theme';
import { encoreList, encoreSet } from './commands/encore';
import {
	computerHistoryApps,
	computerHistoryClear,
	computerHistoryConfig,
	computerHistoryDigests,
	computerHistoryEnableAccessibility,
	computerHistoryList,
	computerHistoryPause,
	computerHistoryQuery,
	computerHistoryResume,
	computerHistoryRulesAdd,
	computerHistoryRulesList,
	computerHistoryRulesMode,
	computerHistoryRulesRemove,
	computerHistoryStatus,
} from './commands/computer-history';
import { setVerbosity } from './output/verbosity';
import { pianolaWatchScope } from './commands/pianola-scope-watch';
import {
	pianolaWatch,
	pianolaRules,
	pianolaAddRule,
	pianolaLog,
	pianolaResolveDecision,
} from './commands/pianola';
import { pianolaMemory } from './commands/pianola-memory';
import { pianolaLearn } from './commands/pianola-learn';
import { pianolaProfile, pianolaSetProfile } from './commands/pianola-profile';
import {
	pianolaPlanSet,
	pianolaPlanRevise,
	pianolaPlanSkip,
	pianolaPlanList,
	pianolaPlanShow,
	pianolaOrchestrate,
	pianolaValidate,
} from './commands/pianola-orchestrate';
import { pianolaProgramLoop } from './commands/pianola-program-loop';
import {
	pianolaProgramApply,
	pianolaProgramList,
	pianolaProgramShow,
	pianolaProgramStatus,
	pianolaEscalate,
	pianolaNeedsMe,
	pianolaResolve,
	pianolaDismiss,
	pianolaBrief,
} from './commands/pianola-portfolio';
import {
	pianolaSuperviseWatch,
	pianolaSuperviseScope,
	pianolaSuperviseOrchestrate,
	pianolaSuperviseProgram,
	pianolaSuperviseList,
	pianolaSuperviseRemove,
	pianolaSuperviseSetEnabled,
} from './commands/pianola-supervise';
import {
	pluginInit,
	pluginValidate,
	pluginSign,
	pluginPack,
	pluginRuntime,
} from './commands/plugin';
import {
	agentRunAppendEvent,
	agentRunList,
	agentRunRecord,
	agentRunShow,
	campaignList,
	campaignRecord,
	campaignShow,
} from './commands/agent-run';
import { mcpServe } from './commands/mcp';
import {
	allowWhileEncoreOff,
	encoreCommand,
	readEncoreFlagsForHelp,
	requireEncoreForOptions,
} from './utils/encore-gate';
import { logger } from '../main/utils/logger';

import { registerLiteCommands } from './commands/lite';
import { registerGitCommands } from './commands/git';
// Injected at build time by scripts/build-cli.mjs via esbuild `define`.
// The typeof guard keeps non-esbuild execution paths (ts-node, plain tsc output) from
// throwing a ReferenceError; in those paths the constant is never substituted.
declare const __MAESTRO_CLI_VERSION__: string;
const cliVersion: string =
	typeof __MAESTRO_CLI_VERSION__ !== 'undefined' ? __MAESTRO_CLI_VERSION__ : '0.0.0-dev';

// stdout carries command output (often JSON that scripts parse), so the
// main-process logger shared with modules like the WakaTime manager must keep
// its diagnostics on stderr. See #1698.
logger.routeConsoleToStderr();

const program = new Command();

// A switched-off Encore Feature's verbs are registered hidden (absent from
// --help, `reference` and `completions`) and refuse to run; see encoreCommand.
const encoreFlags = readEncoreFlagsForHelp();

program.name('maestro-cli').description('Command-line interface for Maestro').version(cliVersion);

// Global verbosity flags. `--verbose` has no short alias on purpose: several
// subcommands already use `-v` for their own verbose option, and a global `-v`
// would shadow them. The preAction hook below copies the parsed values into the
// shared verbosity module before any command action runs.
program
	.option('-q, --quiet', 'Suppress incidental success output (errors still print)')
	.option('--verbose', 'Print extra detail where available');

registerLiteCommands(program);
registerGitCommands(program);

program.hook('preAction', (thisCommand) => {
	const opts = thisCommand.opts();
	setVerbosity({ quiet: Boolean(opts.quiet), verbose: Boolean(opts.verbose) });
});
// AgentRun and campaign commands - neutral ledger/read-model spine for external
// agent work. Pianola remains the authoritative orchestrator; these commands
// record and inspect runs/campaigns without replacing `pianola plan`.
registerSubcommands(
	program.command('agent-run').description('Record and inspect agent runs'),
	[
		{
			name: 'record',
			description: 'Record or update an agent run from a JSON file',
			options: [{ flags: '--file <json>', description: 'Agent run JSON file', required: true }],
			action: agentRunRecord,
		},
		{
			name: 'append-event <run-id>',
			description: 'Append an event to an agent run',
			options: [
				{ flags: '--type <type>', description: 'Event type', required: true },
				['--status <status>', 'Update the run status with this event'],
				['--message <text>', 'Human-readable event message'],
			],
			action: (runId, options) => agentRunAppendEvent(runId, options),
		},
		{
			name: 'list',
			description: 'List recent agent runs',
			options: [
				['--status <status>', 'Filter by run status'],
				['--campaign <id>', 'Filter by campaign id'],
				['--limit <n>', 'Maximum number of runs to show'],
			],
			action: agentRunList,
		},
		{
			name: 'show <run-id>',
			description: 'Show an agent run and its events',
			action: (runId, options) => agentRunShow(runId, options),
		},
	],
	{ json: true }
);

registerSubcommands(
	program.command('campaign').description('Record and inspect agent campaigns'),
	[
		{
			name: 'record',
			description: 'Record or update a campaign from a JSON file',
			options: [{ flags: '--file <json>', description: 'Campaign JSON file', required: true }],
			action: campaignRecord,
		},
		{
			name: 'list',
			description: 'List campaigns',
			options: [
				['--status <status>', 'Filter by campaign status'],
				['--limit <n>', 'Maximum number of campaigns to show'],
			],
			action: campaignList,
		},
		{
			name: 'show <id>',
			description: 'Show a campaign',
			action: (campaignId, options) => campaignShow(campaignId, options),
		},
	],
	{ json: true }
);

// List commands
registerSubcommands(
	program.command('list').description('List resources'),
	[
		{
			name: 'groups',
			description: 'List all session groups',
			json: 'Output as JSON lines (for scripting)',
			action: listGroups,
		},
		{
			name: 'agents',
			description: 'List all agents',
			options: [
				['-g, --group <id>', 'Filter by group ID'],
				['--peer <name>', "List the agents on one Federation peer (an SSH remote's name)"],
				[
					'--all-peers',
					'List local agents, then the agents on every SSH remote that runs a Federation host',
				],
				['--visible-only', 'Only agents whose group is not hidden from the Left Bar'],
				['--hidden-only', 'Only agents in a hidden group'],
			],
			json: 'Output as JSON lines (for scripting)',
			action: listAgents,
		},
		{
			name: 'playbooks',
			description: 'List playbooks (optionally filter by agent)',
			options: [['-a, --agent <id>', 'Agent ID (shows all if not specified)']],
			json: 'Output as JSON lines (for scripting)',
			action: listPlaybooks,
		},
		{
			name: 'sessions <agent-id>',
			description: 'List agent sessions (most recent first)',
			options: [
				['-l, --limit <count>', 'Maximum number of sessions to show (default: 25)'],
				['-k, --skip <count>', 'Number of sessions to skip for pagination (default: 0)'],
				['-s, --search <keyword>', 'Filter sessions by keyword in name or first message'],
			],
			action: listSessions,
		},
		{
			name: 'ssh-remotes',
			description: 'List all configured SSH remotes',
			json: 'Output as JSON lines (for scripting)',
			action: listSshRemotes,
		},
		{
			name: 'models <provider>',
			description:
				'List the models a provider offers (e.g. opencode, claude-code), as the model pickers see them',
			options: [
				['--refresh', 'Re-run discovery past the cache and update every open model picker'],
				['--ssh-remote <id>', 'Discover on this SSH remote instead of this machine'],
			],
			action: listModels,
		},
		{
			name: 'terminals',
			description:
				'List open terminal tabs in the desktop app (all agents unless --agent is given)',
			options: [['-a, --agent <id>', 'Only list terminals belonging to this agent']],
			action: listTerminals,
		},
	],
	{ json: true }
);

// Show command
registerSubcommands(
	program.command('show').description('Show details of a resource'),
	[
		{
			name: 'agent <id>',
			description: 'Show agent details including history and usage stats',
			action: showAgent,
		},
		{
			name: 'playbook <id>',
			description: 'Show detailed information about a playbook',
			action: showPlaybook,
		},
	],
	{ json: true }
);

/** Shared per-run model/effort override flags for headless & Auto Run runners. */
const withRunModelOverrides = (cmd: Command, includeIgnoreHints = true): Command => {
	cmd
		.option(
			'--model <model>',
			"Model to use for this run only, overriding the agent's configured default"
		)
		.option(
			'--effort <effort>',
			"Reasoning effort for this run only, overriding the agent's configured default"
		);
	if (includeIgnoreHints) {
		cmd.option(
			'--ignore-model-hints',
			'Ignore MAESTRO:MODEL markers in the documents and run every task at --model/--effort (or the agent default)'
		);
	}
	return cmd;
};

/** Shared execution flags for `playbook` and `run-doc`. */
const withBatchRunFlags = (cmd: Command): Command =>
	withRunModelOverrides(
		cmd
			.option('--dry-run', 'Show what would be executed without running')
			.option('--no-history', 'Do not write history entries')
			.option('--json', 'Output as JSON lines (for scripting)')
			.option('--debug', 'Show detailed debug output for troubleshooting')
			.option('--verbose', 'Show full prompt sent to agent on each iteration')
			.option('--no-synopsis', 'Skip synopsis generation after each task (reduces overhead)')
			.option('--wait', 'Wait for agent to become available if busy')
	);

// Playbook command (lazy-loaded to keep CLI startup lean)
withBatchRunFlags(program.command('playbook <playbook-id>').description('Run a playbook')).action(
	async (playbookId: string, options: Record<string, unknown>) => {
		const { runPlaybook } = await import('./commands/run-playbook');
		return runPlaybook(playbookId, options);
	}
);

// Goal-Driven Auto Run command (lazy-loaded)
withRunModelOverrides(
	program
		.command('goal-run <agent-id> <goal>')
		.description('Launch a Goal-Driven Auto Run: pursue a free-text goal until done')
		.option('--exit-criteria <text>', 'What "done" looks like and when to declare a deadlock')
		.option('--max-iterations <n>', 'Cap iterations (default: infinite)')
		.option('--no-history', 'Do not write history entries')
		.option('--json', 'Output as JSON lines (for scripting)')
		.option('--verbose', 'Show full prompt sent to agent on each iteration')
		.option(
			'--visible',
			'Run inside the Maestro desktop app (visible Auto Run) instead of headlessly'
		)
		.option('--wait', 'With --visible, wait for the agent to become available if busy'),
	false
).action(async (agentId: string, goal: string, options: Record<string, unknown>) => {
	const { goalRun } = await import('./commands/goal-run');
	return goalRun(agentId, goal, options);
});

// Run-doc command - run raw Auto Run documents headlessly without saving a
// playbook first. Self-contained (spawns the agent itself); unlike
// `auto-run --launch` it does not route through the desktop renderer, so it
// works whether or not the Maestro window is open.
withBatchRunFlags(
	program
		.command('run-doc <docs...>')
		.description('Run one or more Auto Run documents headlessly (no saved playbook required)')
		.requiredOption(
			'-a, --agent <id>',
			'Target agent by ID or name (use "maestro-cli list agents" to find agents)'
		)
		.option('-p, --prompt <text>', 'Custom prompt for the run (defaults to the Auto Run prompt)')
		.option('--loop', 'Enable looping')
		.option('--max-loops <n>', 'Maximum loop count (implies --loop)')
		.option('--reset-on-completion', 'Enable reset-on-completion for all documents')
).action(async (docs: string[], options: Record<string, unknown>) => {
	const { runDoc } = await import('./commands/run-doc');
	return runDoc(docs, options as never);
});

// Clean command
const clean = program.command('clean').description('Clean up orphaned resources');

clean
	.command('playbooks')
	.description('Remove playbooks for deleted sessions')
	.option('--dry-run', 'Show what would be removed without actually removing')
	.option('--force', 'Remove even when the agent list is empty')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cleanPlaybooks);

// Send command - run an agent locally and return its response synchronously.
// For desktop-handoff workflows, use `maestro-cli dispatch` instead.
program
	.command('send <agent-id> <message>')
	.description('Send a message to an agent and get a JSON response')
	.option(
		'-s, --session <id>',
		'Resume a PROVIDER session id (the sessionId a previous send returned, or one from `list sessions`), not a Maestro tab id. Runs headless beside the desktop; to deliver into a live tab use `dispatch --tab <tab-id> --queue`'
	)
	.option('-r, --read-only', 'Run in read-only/plan mode (agent cannot modify files)')
	.option('-t, --tab', 'Open/focus the session tab in Maestro desktop')
	.option('--require-plugin-tools', 'Fail if a desktop-backed run with plugin tools is unavailable')
	.option(
		'--require-tool-receipt <tool-id>',
		'Require a host-observed delivery receipt from this plugin tool ID'
	)
	.option(
		'--no-system-prompt',
		'Skip the Maestro system prompt (agent identity, git branch, history path, conductor profile). Default is to include it for parity with the desktop app.'
	)
	.option(
		'--no-history',
		'Do not write a History entry for this turn (written by default, desktop app running or not)'
	)
	.option('--no-synopsis', 'Skip the synopsis turn; the History entry carries the response instead')
	.option(
		'--model <id>',
		'peer:agent only: the model for this one turn, your own choice (the host tab and other conductors keep theirs)'
	)
	.option('--effort <level>', 'peer:agent only: the effort for this one turn, your own choice')
	.action(send);

// Dispatch command - hand a prompt to the desktop and return tab/session ID.
// Splits the desktop-handoff half of `send --live` into a dedicated verb so
// callers can address the same tab again without owning a persistent channel.
program
	.command('dispatch <agent-id> <message>')
	.option(
		'--dispatch-id <uuid>',
		'For dispatch and --queue: reconcile the same dispatch after an unknown acknowledgment; never generate another send for it'
	)
	.description(
		'Dispatch a prompt to an agent in the Maestro desktop app and return its tab/session ID. Inside an Auto Run task, a dispatch that names no tab goes to a new hidden tab, and the run waits for it and hands its result to the next turn (autoRunTracked in the reply).'
	)
	.option(
		'--new-tab',
		'Create a fresh AI tab and deliver the prompt into it. The tab is hidden by default: it is named from the prompt but draws no chip until the user opens it from the completion toast or the delegation pill. It runs now, even while another tab of the agent is working.'
	)
	.option(
		'--visible',
		'With --new-tab: give the new tab a chip in the tab strip instead of creating it hidden (it still opens in the background unless --focus)'
	)
	.option(
		'--background',
		'Leave the view where it is (default with --new-tab; suppresses the agent switch otherwise)'
	)
	.option(
		'-t, --tab <id>',
		'Target an existing tab by its tab id (mutually exclusive with --new-tab)'
	)
	.option(
		'-f, --force',
		'Write into a tab that is itself mid-turn (interleaves two answers); requires allowConcurrentSend. An idle tab of a busy agent needs no --force. Cannot be combined with --new-tab.'
	)
	.option(
		'--focus',
		'Switch to and focus the target agent/tab when dispatching (by default dispatch runs in the background without stealing focus)'
	)
	.option(
		'--queue',
		'If the target tab is busy, queue the prompt into the execution queue (FIFO) instead of rejecting it; an idle target tab dispatches immediately, even while another tab of the agent is working. Cannot be combined with --new-tab or --force. Returns the queue position.'
	)
	.option('--wait', 'Alias for --queue')
	.option(
		'--routing <mode>',
		"How the message's @mentions run, like the composer's routing strip: parallel (both answer, this agent waits for the reply), consult-first (the mentioned agent answers first), handoff (this agent's answer is sent on), or only (just the mentioned agents answer). Overrides what the wording implies. Requires an @mention of another agent in the message; read it back with `queue list`."
	)
	.option(
		'--held',
		"Queue the prompt PAUSED, even when the agent is idle, like the Send menu's Queue Held. It keeps its place until `queue resume <item-id>`. Implies --queue; returns the item id."
	)
	.option(
		'--notify-on-complete <agent-id>',
		'Wake this agent with a real turn in its live tab when THIS dispatch finishes. Correlated to the dispatched tab, fires exactly once, and waits for a multi-task Auto Run to finish rather than firing per task. Requires --new-tab or --tab.'
	)
	.option(
		'--callback-tab <id>',
		'Specific tab of the --notify-on-complete agent to wake (default: the calling tab when an agent notifies itself, else a new tab)'
	)
	.option(
		'--callback-prompt <text>',
		'Override the callback prompt body. {{DISPATCH_STATUS}}, {{DISPATCH_TAB_ID}}, {{DISPATCH_TARGET_ID}}, {{DISPATCH_OUTPUT}}, {{DISPATCH_DURATION}}, {{DISPATCH_TASKS_COMPLETED}}, {{DISPATCH_TASKS_TOTAL}}, {{DISPATCH_PROMPT}} and {{DISPATCH_CALLBACK_ID}} are substituted.'
	)
	.option(
		'--callback-timeout <seconds>',
		'Give up and fire a timeout callback after this long (default 3600, max 86400). Inside an Auto Run task it also bounds how long the run waits for this dispatch'
	)
	.action(dispatch);

// Ask command - the agent-to-agent question. `dispatch` hands WORK to an agent
// and lands in a real tab; `ask` asks a QUESTION and rides the cross-agent
// consult path (hidden tab on the target, fresh context, no focus, no unread),
// returning the answer here instead of interrupting whatever conversation the
// human has open with that agent.
program
	.command('ask <agent-id> <question>')
	.description(
		"Ask another agent a question and print its answer (background consult - never touches the target's open conversation)"
	)
	.option(
		'--from <agent-id>',
		'Your own agent id. Names the consult on the target, keeps continuity across repeat asks, forwards your working directory so it can read your project, and lets Stop cancel the consult. Defaults to the agent this runs under inside Maestro'
	)
	.option(
		'--with-context',
		'Forward your current transcript as context. Off by default: ask sends a self-contained question in a fresh context'
	)
	.option(
		'--btw',
		"Ask a side question (`/btw`) instead: answered from a throwaway fork of the agent's tab conversation, runs even while that tab is busy, and is never written to it. Claude Code agents only; the answer also shows on that tab's /btw card"
	)
	.option(
		'--tab <tab-id>',
		'With --btw: the AI tab whose conversation to fork (default: its active tab)'
	)
	.option('--timeout <seconds>', 'How long to wait for the answer (default 600, min 10, max 3600)')
	.option('--json', 'Output the answer as JSON')
	.action(ask);

// Queue commands - inspect and manage the desktop execution queue populated by
// `dispatch --queue`. Read-only `list`, a `remove` verb for scriptable
// cleanup/debugging, `hold` / `resume` (the card's Hold / Resume), `merge` (the
// card's Merge button), and `steer` (the Steer button). The queue lives
// authoritatively in the desktop renderer.
const queue = program
	.command('queue')
	.description('Inspect and manage the desktop execution queue (from dispatch --queue)');

withAgentOption(
	queue
		.command('list')
		.description('List queued execution items as JSON (all agents, or one with --agent)'),
	'Only list items for this agent (default: every agent with queued items)'
).action(queueList);

registerSubcommands(
	queue,
	[
		{
			name: 'remove <item-id>',
			description: 'Remove a queued item by its id (from dispatch --queue output or queue list)',
			action: queueRemove,
		},
		{
			name: 'hold <item-id>',
			description:
				'Hold a queued item, like the Hold button on its queued card: it keeps its place but does not run until resumed',
			action: queueHold,
		},
		{
			name: 'resume <item-id>',
			description:
				'Resume a held queued item, like the Resume button on its queued card: it runs when its turn comes',
			action: queueResume,
		},
		{
			name: 'merge <item-id>',
			description:
				"Merge a queued message into the message above it on the same tab, like the Merge button on its queued card: the two are sent as one message, in the upper one's place",
			action: queueMerge,
		},
		{
			name: 'edit <item-id>',
			description:
				'Rewrite a queued message in place, like the Edit button on its queued card. It keeps its place, hold, and images. --model / --effort replace its own pair (one left out means the default); with neither it keeps them.',
			options: [
				['-t, --text <text>', 'The new message text (required)'],
				['--model <model>', 'Model the message runs with'],
				['--effort <effort>', 'Effort the message runs with'],
			],
			action: queueEdit,
		},
		{
			name: 'move <item-id>',
			description:
				"Move a queued item to another place, like dragging its queued card. --to counts from 0 (the first item that waits); with --tab it counts only that tab's items, as the tab's queue list draws them.",
			options: [
				['--to <position>', 'Where the item goes, 0 being the first (required)'],
				['--tab <tab-id>', "Count positions among this tab's items only"],
			],
			action: queueMove,
		},
		{
			name: 'send-now <item-id>',
			description:
				"Run a queued item now instead of in its turn, like the Force Send button on its queued card. It never runs over a turn on its own tab; beside another tab's turn it runs in parallel only when Forced Parallel Execution is on.",
			action: queueSendNow,
		},
		{
			name: 'steer <item-id>',
			description:
				'Steer a queued message into the turn already running on its tab, like the Steer button on the queued card (Claude agents on the interactive token source, or Codex agents on the app-server transport). The item leaves the queue once the agent has it and returns if the agent never takes it.',
			action: queueSteer,
		},
	],
	{
		beforeOptions: (cmd) =>
			withAgentOption(cmd, 'Agent whose queue the item belongs to (required)'),
	}
);

// Window commands - the CLI half of the Left Bar's "Move to Window" menus (on an
// agent and on a group) and the matching Cmd+K commands. Answered by the primary
// window through the same code path as a click.
const WINDOW_TO_OPT: [string, string] = [
	'--to <window>',
	'"new", "main", a window number, a window id, or a window name',
];
registerSubcommands(
	program
		.command('window')
		.description('List Maestro windows, and move agents or whole groups between them'),
	[
		{
			name: 'list',
			description: 'List open windows and the agents each one holds',
			action: windowList,
		},
		{
			name: 'move-agent <agent-id>',
			description: 'Move an agent (with its worktrees) to another window',
			options: [WINDOW_TO_OPT],
			action: windowMoveAgent,
		},
		{
			name: 'move-group <group-id>',
			description:
				'Move every agent in a group (with subgroups when nesting is on) to another window',
			options: [WINDOW_TO_OPT],
			action: windowMoveGroup,
		},
	],
	{ json: 'Output as JSON' }
);

// Provider accounts - the CLI half of the Switch Account modal. `list` shows the
// login accounts an agent can run as; `switch` moves the agent onto one without
// logging in again.
registerSubcommands(
	program
		.command('account')
		.description("List an agent's provider accounts, or switch the agent to another"),
	[
		{
			name: 'list',
			description: 'List the provider accounts an agent can run as, with who is signed in',
			options: [
				{ flags: '-a, --agent <id>', description: 'Agent to list accounts for', required: true },
			],
			action: accountList,
		},
		{
			name: 'switch',
			description:
				'Run an agent as another provider account (no login; open conversations carry over)',
			options: [
				{ flags: '-a, --agent <id>', description: 'Agent to switch', required: true },
				{
					flags: '--to <accountKey>',
					description: 'Account directory to switch to (see `account list`)',
					required: true,
				},
			],
			action: accountSwitch,
		},
	],
	{ json: 'Output as JSON' }
);

// Snooze commands - the CLI half of the Snooze dialog (Opt+Cmd+S), the Snoozed
// Tabs list, and its history log. `<when>` takes the same expressions the dialog
// does ("2h", "tomorrow", "next fri 3pm", "aug 5"), parsed locally so a typo
// fails before a round trip.
const SNOOZE_WAKE_QUIET_DESC = 'Accepted and ignored: a wake restores the tab without focusing it';
registerSubcommands(
	program.command('snooze').description('Park a tab until later, and manage what is parked'),
	[
		{
			name: 'tab <tab-id> <when>',
			description: 'Snooze a tab or tiled group until <when> (e.g. 2h, tomorrow, "next fri 3pm")',
			options: [
				[
					'-a, --agent <id>',
					'Agent that owns the tab. Required for a file, terminal, browser, or group tab, which are not in the AI tab list',
				],
				['-n, --note <text>', 'Note-to-self surfaced in the wake notification'],
				[
					'-p, --wake-prompt <text>',
					'Prompt sent to the agent the moment the tab comes back (AI tabs and groups only)',
				],
			],
			configure: (cmd) =>
				withFocusFlags(
					cmd,
					'Park it without flashing the "Snoozed until ..." confirmation',
					'Show the confirmation flash (the default)'
				),
			json: 'Output the stored snooze as JSON',
			action: snoozeTabCommand,
		},
		{
			name: 'list',
			description: 'List snoozed tabs across every agent, soonest wake first',
			options: [['-a, --agent <id>', 'Only list snoozes held by this agent']],
			action: snoozeList,
		},
		{
			name: 'wake <snooze-id>',
			description: 'Bring a snoozed tab back right now (accepts a unique id prefix)',
			configure: (cmd) => withFocusFlags(cmd, SNOOZE_WAKE_QUIET_DESC),
			action: snoozeWake,
		},
		{
			name: 'dismiss <snooze-id>',
			description: "Drop a snooze and its tab - it won't come back",
			configure: (cmd) =>
				withFocusFlags(
					cmd,
					'Dismiss it without raising the "Snooze dismissed" toast',
					'Raise the toast (the default)'
				),
			action: snoozeDismiss,
		},
		{
			name: 'reschedule <snooze-id> <when>',
			description: 'Move a snooze to a new time, optionally rewriting its note or wake prompt',
			options: [
				['-n, --note <text>', 'Replace the note (pass an empty string to clear it)'],
				['-p, --wake-prompt <text>', 'Replace the wake prompt (empty string clears it)'],
			],
			action: snoozeReschedule,
		},
		{
			name: 'history',
			description: 'Snoozes that have already resolved - woken, unsnoozed, or dismissed',
			options: [['--limit <n>', 'Only show the newest <n> entries']],
			action: snoozeHistory,
		},
	],
	{ json: 'Output as JSON' }
);

// `unsnooze` is the verb people reach for, and it is what the Snoozed Tabs list
// calls the button, so it is spelled out here rather than left as `snooze wake`.
withJson(
	withFocusFlags(
		program
			.command('unsnooze <snooze-id>')
			.description('Bring a snoozed tab back right now (alias for "snooze wake")'),
		SNOOZE_WAKE_QUIET_DESC
	),
	'Output as JSON'
).action(snoozeWake);

// Throughput Gauge commands - the CLI half of the floating tokens/sec gauge (an
// Encore Feature): show and hide, the gear's five settings, Reset peak, and a
// status read. Every verb answers with the gauge's status after it ran.
const gaugeFlagHelp = (label: string, field: Parameters<typeof throughputGaugeFlagChoices>[0]) =>
	`${label}: ${throughputGaugeFlagChoices(field).join(' | ')}`;

registerSubcommands(
	encoreCommand(program, 'throughput-gauge', 'throughputGauge', encoreFlags).description(
		'Show, hide, configure, or read the Throughput Gauge (tokens per second)'
	),
	[
		{
			name: 'show',
			description: 'Put the gauge on screen (does not move focus)',
			action: throughputGaugeShow,
		},
		{ name: 'hide', description: 'Take the gauge off screen', action: throughputGaugeHide },
		{
			name: 'toggle',
			description:
				'Flip the gauge on or off screen, like the hotkey (scripts should prefer show / hide)',
			action: throughputGaugeToggle,
		},
		{
			name: 'set',
			description: 'Change one or more gauge settings, like the gear on the gauge',
			options: [
				['--scope <scope>', gaugeFlagHelp('Whose output to count', 'scope')],
				['--metric <metric>', gaugeFlagHelp('Which reading to show', 'metric')],
				['--layout <layout>', gaugeFlagHelp('One gauge or all three', 'layout')],
				['--style <style>', gaugeFlagHelp('How the reading is drawn', 'style')],
				['--window <seconds>', gaugeFlagHelp('Rolling-average window in seconds', 'windowMs')],
			],
			action: throughputGaugeSet,
		},
		{
			name: 'reset-peak',
			description: 'Start the peak mark again from the current reading',
			action: throughputGaugeResetPeak,
		},
		{
			name: 'status',
			description: 'Read visibility, settings, live rates, and peaks',
			json: 'Output as JSON (enabled, visible, settings, rates, peak, windowMs)',
			action: throughputGaugeStatus,
		},
	],
	{ json: 'Output the gauge status as JSON' }
);

// Session inspection commands - read-only access to desktop conversation state.
// Lets external pollers (Maestro-Discord, Cue follow-ups) pick up where Maestro
// left off without owning a persistent channel - pair with `dispatch` to write
// and `session show` to follow up.
registerSubcommands(
	program
		.command('session')
		.description('Inspect open desktop tabs and their conversation history'),
	[
		{
			name: 'list',
			description: 'List open desktop AI tabs and their tab/session IDs',
			options: [
				['--include-hidden', 'Also list hidden tabs (consults) the tab bar does not show'],
				['--hidden', 'List only hidden tabs (consults and other tabs the tab bar does not show)'],
				[
					'--all',
					'List every tab, visible, hidden, and orphaned (no tab-strip slot), with a visibility field',
				],
				[
					'--type <kind>',
					'Which tabs: ai (default), file, browser, terminal, or all. Non-AI tabs are listed under "tabs" in JSON',
					'ai',
				],
			],
			action: sessionList,
		},
		{
			name: 'show <tab-id>',
			description: 'Print conversation history for a desktop tab',
			options: [
				[
					'--since <timestamp>',
					'Only return messages after this timestamp (ISO-8601 or epoch ms/sec)',
				],
				['--tail <n>', 'Only return the last N messages (applied after --since)'],
			],
			json: 'Output as JSON (for scripting); default is a formatted transcript',
			action: sessionShow,
		},
	],
	{ json: true }
);

// Timeline - one time-ordered list of what happened around an agent, merged
// from its history, the User Journey, git, and (when on) Computer History. The
// first stop for "where did we leave off": the tip of the iceberg, ending with
// the commands that read more. `timeline show` opens one turn in full.
const timelineCommand = program
	.command('timeline')
	.description('Show what happened, oldest first: agent turns, user actions in Maestro, commits')
	.option('-a, --agent <id>', 'Agent ID or name (default: every agent)')
	.option('--since <time>', 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1d)')
	.option('--until <time>', 'End (default now)')
	.option('--sources <list>', 'Comma list of sources (default history,journey,git)')
	.option('--tail <n>', 'Only the newest N events (default 30)')
	.option('--per-source <n>', 'Only the newest N events of each source (default 15)')
	.option('--grep <text>', 'Only events whose line matches (regex, case-insensitive)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(timeline);

timelineCommand
	.command('show <entry>')
	.description('Show one agent turn in full (its reply, tab, and timing) by an [entry <id>] handle')
	.option('-a, --agent <id>', 'Agent ID or name (default: search every agent)')
	.option('--json', 'Output as JSON (for scripting)')
	// `timeline` declares --agent and --json too, and commander hands a shared
	// flag to the parent, so read both levels.
	.action((entry: string, _options, command: Command) =>
		timelineShow(entry, command.optsWithGlobals())
	);

// User Journey - what the USER did inside Maestro (files opened, saved, renamed,
// pages browsed), per agent. Read-only, straight off disk; the desktop records it.
program
	.command('journey')
	.description('Show what the user did in Maestro: files opened/saved/renamed, pages browsed')
	.option('-a, --agent <id>', 'Agent ID or name (default: every agent)')
	.option('--since <timestamp>', 'Only entries at or after this time (ISO-8601 or epoch ms/sec)')
	.option('--tail <n>', 'Only the newest N entries per agent (applied after the other filters)')
	.option('--kind <kinds>', 'Comma list of kinds, e.g. file.save,browser.navigate')
	.option('--json', 'Output as JSON (for scripting)')
	.action(journey);

// Group chat commands - start and drive multi-agent group chats in the desktop app.
// `start` is how a script hands a job to a moderator (the release commands use it);
// participants join by @mention, exactly as when a user types them. Never moves the view.
registerSubcommands(
	program
		.command('group-chat')
		.description('Start, message, and inspect group chats in the desktop app'),
	[
		{
			name: 'start <name>',
			description: 'Create a group chat and send its moderator the opening message',
			options: [
				{
					flags: '-p, --participant <agent>',
					description: 'Participant agent ID or name (repeatable; at least one)',
					repeatable: true,
				},
				[
					'--moderator <agent-type>',
					"Moderator agent type (e.g. claude-code); defaults to the first participant's type",
				],
				[
					'--moderator-ssh-remote <id>',
					'Run the moderator on this SSH remote (ID or unique prefix) instead of this machine',
				],
				['-m, --message <text>', 'Opening message for the moderator (defaults to the name)'],
				['--message-file <path>', 'Read the opening message from a file'],
			],
			action: groupChatStart,
		},
		{
			name: 'send <chat> [message]',
			description: 'Send a message to a group chat (ID, ID prefix, or name); refused while busy',
			options: [['--message-file <path>', 'Read the message from a file']],
			action: groupChatSend,
		},
		{
			name: 'steer <chat> [message]',
			description:
				'Type a message into the round running in a group chat instead of waiting for it to end',
			options: [
				['--message-file <path>', 'Read the message from a file'],
				['--item <queued-id>', 'Steer a message already in the chat queue (ids are in status)'],
				['--read-only', 'Only steer new text when the running round is read-only'],
			],
			action: groupChatSteer,
		},
		{
			name: 'edit <chat> [message]',
			description: 'Replace the text of a message waiting in a group chat queue (keeps its images)',
			options: [
				['--item <queued-id>', 'The queued message to edit (ids are in status)'],
				['--message-file <path>', 'Read the new text from a file'],
			],
			action: groupChatEdit,
		},
		{
			name: 'status <chat>',
			description: "Show a group chat's state, participants, and latest messages",
			options: [['--tail <n>', 'How many recent messages to print (default 5; 0 for none)']],
			action: groupChatStatus,
		},
		{
			name: 'list',
			description: 'List group chats and whether each is busy',
			options: [['--all', 'Include archived chats']],
			action: groupChatList,
		},
		{
			name: 'stop <chat>',
			description: "Stop a group chat's moderator and participants",
			action: groupChatStop,
		},
		{
			name: 'workflow <chat>',
			description:
				"Show a group chat's staged workflow run; --approve starts its plan, --cancel ends it",
			options: [
				['--approve', 'Approve the plan waiting for approval (sends the moderator "go")'],
				['--cancel', 'Cancel the workflow that is running or waiting for approval'],
			],
			action: groupChatWorkflow,
		},
		{
			name: 'add <chat> <agent>',
			description:
				'Add an agent (ID, ID prefix, or name) to a group chat without an @mention; linked by ID',
			action: groupChatAdd,
		},
		{
			name: 'archive <chat>',
			description:
				'Archive a group chat (stops its moderator and participants); --restore brings it back',
			options: [['--restore', 'Unarchive the chat instead']],
			action: groupChatArchive,
		},
		{
			name: 'unread <chat>',
			description: 'Mark a group chat unread (the red dot on its Left Bar row)',
			action: (chat: string, options: { json?: boolean }) => groupChatUnread(chat, true, options),
		},
		{
			name: 'read <chat>',
			description: "Clear a group chat's unread dot",
			action: (chat: string, options: { json?: boolean }) => groupChatUnread(chat, false, options),
		},
	],
	{ json: true }
);

// Open file command - open a file in the Maestro desktop app.
//
// Also the verb that PLAYS media: the renderer's open path recognizes a
// playable local audio or video file and hands it to the floating player
// instead of making a tab, so there is no separate `play` command and nothing
// should be shelling out to the OS player.
program
	.command('open-file <file-path>')
	.description(
		'Open a file as a preview tab in the Maestro desktop app (audio and video play in the floating media player instead; an http(s) URL to an MP4 or audio file streams in the player; a folder is revealed in the Files panel)'
	)
	.option(
		'-a, --agent <id>',
		"Target agent (defaults to the agent owning this shell or terminal tab, else the file path's owning agent)"
	)
	.option(
		'--background',
		'Open the preview tab without changing anything currently rendered, on any agent'
	)
	.option('--focus', 'Switch to the file after opening it (default)')
	.option('--no-switch', "Don't switch to the target agent, but still activate the tab there")
	.option(
		'--queue',
		'Audio/video only: add to the media player queue and show the player without starting playback'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(openFile);

// Open a Codex `visualize` fragment as a standalone page in the system browser,
// as the "Open in browser" button on its inline frame does.
program
	.command('open-visualization <path>')
	.description(
		"Open a Codex visualize fragment in the system browser as a standalone page (Codex's own shell around the sandboxed frame), as the inline frame's Open in browser button does"
	)
	.option(
		'-a, --agent <id>',
		"Agent whose CODEX_HOME supplies the visualize plugin (defaults to the agent owning this shell, else the path's owning agent, else ~/.codex)"
	)
	.option('--title <title>', 'Page title (default: from the file name, as render.py titles it)')
	.option(
		'-o, --output <file>',
		'Write the page here instead of the default temp file (~ expanded)'
	)
	.option('--no-open', 'Only write the page; do not open a browser')
	.option('--json', 'Output as JSON (for scripting)')
	.action(openVisualization);

// Open graph command - render a Document Graph over specific documents.
//
// Its own verb rather than a `open <surface>` entry: `open_modal` carries only
// a surface name and a tab, and a graph needs a file set.
program
	.command('open-graph [paths...]')
	.description('Open the Document Graph over specific markdown files or a directory')
	.option(
		'-a, --agent <id>',
		"Target agent (defaults to the agent owning this shell or terminal tab, else the path's owning agent)"
	)
	.option('--focus <path>', 'Center the graph on this document (default: the most-linked one)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(openGraph);

// Open browser command - open a URL in a browser tab in the Maestro desktop app
program
	.command('open-browser <url>')
	.description('Open a URL as a browser tab in the Maestro desktop app')
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option(
		'--background',
		'Create the tab without focusing it or switching agents (use for agent research, then close-browser when done)'
	)
	.option('--focus', 'Switch to the browser tab after opening it (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(openBrowser);

// Open modal command - bring up a Maestro surface (Cue, Settings, Usage
// Dashboard, ...) in the running desktop app, optionally on a given tab. Prints
// the hotkey / command-palette / click paths too, so an agent that opens a
// surface for the user can also teach them how to reach it by hand.
program
	.command('open [surface]')
	.description('Open a Maestro modal or dashboard (use --list to see every surface)')
	.option('-t, --tab <tab>', 'Deep-link to a tab within the surface')
	.option('--persona <id>', 'Deep-link to a persona dossier (crew surface only)')
	.option('--list', 'List every openable surface, its tabs, and its shortcut')
	.option('--json', 'Output as JSON (for scripting)')
	.action(openModal);

// Image commands - reach the screenshots a user pasted into the chat.
//
// The agent can see a pasted image but has no path to it, so saving one used to
// be a right-click only the human could perform. `image list` names them and
// `image save` writes the bytes to disk.
registerSubcommands(
	program.command('image').description('List and save images pasted into a Maestro chat'),
	[
		{
			name: 'list',
			description: "List images pasted into an agent's conversation, newest first",
			options: [['--limit <n>', 'Maximum images to show (default: 20)']],
			action: imageList,
		},
		{
			name: 'save [target]',
			description: 'Save a pasted image to disk (target: index, handle, or "latest")',
			options: [
				[
					'-o, --output <path>',
					'File or directory to write (default: a generated name in the cwd)',
				],
				['--all', 'Save every image in scope instead of just the newest'],
				['--force', 'Overwrite an existing file named by --output'],
			],
			action: imageSave,
		},
	],
	{
		beforeOptions: (cmd) =>
			cmd
				.option('-a, --agent <id>', 'Only this agent (defaults to every agent)')
				.option('-t, --tab <tab-id>', 'Only this AI tab'),
		json: true,
	}
);

// Close browser command - close a browser tab opened via open-browser
program
	.command('close-browser <tab-id>')
	.description('Close a browser tab in the Maestro desktop app (owning agent resolved by tab ID)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(closeBrowser);

// Browser pick command - Design Mode by selector or by region: stage an element
// of a browser tab (selector, trimmed HTML, computed styles, cropped screenshot),
// or a region of it (--rect: its screenshot and the outermost elements in it), as
// a chip in the owning agent's composer, through the same code a click or a drag
// in Design Mode runs. Exactly one of --selector and --rect. With --queue it is
// queued as its own message instead, as the pick card's Queue button does.
program
	.command('browser-pick <tab>')
	.description(
		"Add an element or a region of a browser tab to the agent's message, as Design Mode does (tab: id from open-browser, or browser:N)"
	)
	.option('-s, --selector <css>', 'CSS selector of the element (the first match is used)')
	.option('--rect <x,y,w,h>', 'Pick a region: x,y,width,height in viewport CSS px')
	.option('--note <text>', 'Note added under the pick, as typed in the pick card')
	.option('-a, --agent <id>', 'Agent that owns the tab (defaults to active)')
	.option(
		'--ai-tab <tab-id>',
		"AI tab the pick goes to (exact or unique prefix; default: the agent's active AI tab)"
	)
	.option('--background', 'Add it without switching the view to the AI tab')
	.option('--focus', 'Switch to the AI tab the pick lands in (default)')
	.option('--queue', 'Queue it as its own message instead of a chip')
	.option('--json', 'Output as JSON (for scripting)')
	.action(browserPick);

// Browser picks command - the Design Mode chips waiting in an agent's composer:
// list them, each with the block it adds to the message at send, edit one's
// note as the chip's note box does, or take one off by id, as the chip's X does.
program
	.command('browser-picks')
	.description(
		"List the Design Mode chips waiting in an agent's composer, edit one's note, or remove one"
	)
	.option('-a, --agent <id>', 'Agent whose composer holds the chips (defaults to active)')
	.option(
		'--ai-tab <tab-id>',
		"AI tab whose chips to act on (exact or unique prefix; default: the agent's active AI tab)"
	)
	.option('--edit <pickId>', "Replace this chip's note (with --note)")
	.option('--note <text>', 'The new note for --edit (an empty string clears it)')
	.option('--remove <pickId>', 'Remove this chip (id from the list, or from browser-pick)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(browserPicks);

// Browser viewport command - the width a browser tab shows its page at (Fit,
// Desktop 1440, Laptop 1280, Tablet 768, Phone 390), as the toolbar's viewport
// control sets it. Gives the preset to set it; always reports the one the tab
// shows afterwards and the one it showed before. Never moves the view.
program
	.command('browser-viewport <tab> [preset]')
	.description(
		`Set or read the width a browser tab shows its page at (preset: ${BROWSER_VIEWPORT_PRESETS.join(', ')}; omit to read). tab: id from open-browser, or browser:N`
	)
	.option('-a, --agent <id>', 'Agent that owns the tab (defaults to active)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(browserViewport);

// Open terminal command - open a new terminal tab in the Maestro desktop app
program
	.command('open-terminal')
	.description('Open a new terminal tab in the Maestro desktop app')
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option('--cwd <path>', "Working directory for the terminal (must be within the agent's cwd)")
	.option('--shell <shell>', 'Shell binary to use (default: zsh)')
	.option('--name <name>', 'Display name for the tab')
	.option(
		'--command <command>',
		'Command to run in the terminal (kept as the startup command, so it re-runs if the tab restarts)'
	)
	.option('--background', 'Create the tab without moving the view (agent and tab stay put)')
	.option('--input-required', 'Notify the user that this terminal needs human input')
	.option('--focus', 'Switch to the terminal tab after opening it (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(openTerminal);

// Send terminal command - run something in a terminal tab that already exists
program
	.command('send-terminal [command]')
	.description('Run a command in an existing Maestro terminal tab')
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option(
		'--tab <id-or-name>',
		"Terminal tab ID or display name (defaults to the agent's active terminal)"
	)
	.option('--control <letter>', 'Send a control character instead of a command (e.g. C for Ctrl-C)')
	.option('--no-enter', 'Type the command without pressing Enter')
	.option('--json', 'Output as JSON (for scripting)')
	.action(sendTerminal);

// Read-terminal command - read the scrollback of an existing Maestro terminal tab
program
	.command('read-terminal')
	.description("Read a Maestro terminal tab's output")
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option(
		'--tab <id-or-name>',
		"Terminal tab ID or display name (defaults to the agent's active terminal)"
	)
	.option('--tail <n>', `Return only the last N lines (default: ${DEFAULT_TAIL_LINES})`)
	.option('--json', 'Output as JSON (for scripting)')
	.action(readTerminal);

// Refresh files command - refresh the file tree in the Maestro desktop app
program
	.command('refresh-files')
	.description('Refresh the file tree in the Maestro desktop app (never moves the view)')
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option(
		'--background',
		'Accepted and ignored: this refresh never moves the view or shows a notice'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(refreshFiles);

// Files root command - choose which directory an agent's Files panel shows
// (mirrors the switcher beside the path in the Files panel)
program
	.command('files-root [directory]')
	.description(
		"Show or set which directory an agent's Files panel lists: its working directory or one of its Additional Directories (view only; never moves the view)"
	)
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option('--main', 'Show the working directory again')
	.option(
		'--background',
		'Accepted and ignored: this switch never moves the view or shows a notice'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(filesRoot);

// Refresh auto-run command - refresh Auto Run documents in the Maestro desktop app
program
	.command('refresh-auto-run')
	.description('Refresh Auto Run documents in the Maestro desktop app')
	.option('-a, --agent <id>', 'Target agent by ID (defaults to active)')
	.option('--background', 'Refresh without switching to the target agent (default)')
	.option('--focus', 'Switch to the target agent while refreshing')
	.option('--json', 'Output as JSON (for scripting)')
	.action(refreshAutoRun);

// Auto-run command - configure and optionally launch an auto-run session
program
	.command('auto-run <docs...>')
	.description('Configure and optionally launch an auto-run with documents')
	.option('-a, --agent <id>', 'Target agent by ID (use "maestro-cli list agents" to find IDs)')
	.option('-p, --prompt <text>', 'Custom prompt for the auto-run')
	.option('--loop', 'Enable looping')
	.option('--max-loops <n>', 'Maximum loop count (implies --loop)')
	.option('--save-as <name>', "Save as a playbook with this name (don't launch)")
	.option('--launch', 'Start the auto-run immediately (default: just configure)')
	.option('--reset-on-completion', 'Enable reset-on-completion for all documents')
	.option(
		'--worktree',
		'Run the auto-run inside a git worktree (requires --launch, --branch, --worktree-path)'
	)
	.option('--branch <name>', 'Branch name for the worktree (created if it does not exist)')
	.option(
		'--base-branch <name>',
		'Ref the new branch should be based on when it does not yet exist (e.g. "rc" or "main"). Defaults to the main repo HEAD.'
	)
	.option(
		'--worktree-path <path>',
		'Filesystem path for the worktree (must be a sibling of the repo)'
	)
	.option('--create-pr', 'Open a GitHub PR when the auto-run completes successfully')
	.option(
		'--pr-target-branch <branch>',
		'Target branch for the PR (defaults to the repo default branch)'
	)
	.option(
		'--model <model>',
		"Model to use for this run only, overriding the agent's configured default"
	)
	.option(
		'--effort <effort>',
		"Reasoning effort for this run only, overriding the agent's configured default"
	)
	.option(
		'--ignore-model-hints',
		'Ignore MAESTRO:MODEL markers in the documents and run every task at --model/--effort (or the agent default)'
	)
	.action(autoRun);

// Auto Run control commands - stop a run and recover from an error pause. These
// complement `auto-run` (which launches) for full lifecycle control.
registerSubcommands(
	program,
	[
		{
			name: 'stop-auto-run',
			description: 'Stop the active Auto Run for an agent (on a run already stopping, end it now)',
			action: (options) => stopAutoRun(options.agent, options),
		},
		{
			name: 'resume-auto-run',
			description: 'Resume an Auto Run that paused on an error',
			action: (options) => resumeAutoRun(options.agent, options),
		},
		{
			name: 'skip-auto-run',
			description: 'Skip the current document of an error-paused Auto Run and continue',
			action: (options) => skipAutoRun(options.agent, options),
		},
		{
			name: 'abort-auto-run',
			description: 'Abort an error-paused Auto Run (on a run already stopping, end it now)',
			action: (options) => abortAutoRun(options.agent, options),
		},
		{
			name: 'reset-auto-run-tasks <filename>',
			description: 'Reset all completed [x] tasks back to [ ] in an Auto Run document',
			action: (filename, options) => resetAutoRunTasks(options.agent, filename, options),
		},
		{
			name: 'auto-run-status',
			description: 'Show whether an Auto Run is active and its document/task progress',
			action: (options) => autoRunStatus(options.agent, options),
		},
		{
			name: 'auto-run-folder <path>',
			description:
				"Point an agent at a different Auto Run folder (relative paths resolve against this shell's cwd)",
			action: (folder, options) => autoRunFolder(options.agent, folder, options),
		},
	],
	{
		beforeOptions: (cmd) => withAgentOption(cmd, 'Target agent ID', { required: true }),
		json: true,
	}
);

// Steering commands - the CLI half of the Thought Stream's Steer Auto Run bar.
// A note parks until the run dispatches its next task, then opens that task's
// prompt. Named for Auto Run because "steering" also means typing into a live
// chat turn, which is a different mechanism with no CLI verb here.
registerSubcommands(
	program
		.command('steer-auto-run')
		.description('Course-correct a running Auto Run without stopping it'),
	[
		{
			name: 'send <note>',
			description: 'Send a steering note; it is delivered at the start of the next task',
			configure: (cmd) => {
				withAgentOption(cmd, 'Agent whose Auto Run to steer', { required: true });
				withFocusFlags(
					cmd,
					'Queue it without flashing the "Steering note queued" confirmation',
					'Show the confirmation flash (the default)'
				);
			},
			json: 'Output the stored note as JSON',
			action: steerAutoRunSend,
		},
		{
			name: 'list',
			description: 'Show the notes still waiting, and each delivered note with its task reply',
			configure: (cmd) => {
				withAgentOption(cmd, 'Agent whose steering notes to read', { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: reading the notes changes nothing on screen');
			},
			json: 'Output as JSON, including each full reply',
			action: steerAutoRunList,
		},
		{
			name: 'cancel <note-id>',
			description: 'Take back a note no task has read yet (accepts a unique id prefix)',
			configure: (cmd) => {
				withAgentOption(cmd, 'Agent that holds the note', { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: cancelling a note raises no notice');
			},
			json: 'Output the cancelled note as JSON',
			action: steerAutoRunCancel,
		},
		{
			name: 'dismiss <delivery-id>',
			description:
				'Clear a delivered note and its task reply from the record (accepts a unique id prefix)',
			configure: (cmd) => {
				withAgentOption(cmd, 'Agent that holds the delivered note', { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: dismissing a note raises no notice');
			},
			json: 'Output the dismissed delivery as JSON',
			action: steerAutoRunDismiss,
		},
	]
);

// Git Diff & File review comments - the CLI halves of the Git Diff and File Preview Review trays.
registerReviewCommands(program, {
	name: 'diff-review',
	description: "Pin review comments to lines of an agent's git diff and send them as one review",
	agentDesc: 'Agent whose diff is being reviewed',
	fileScoped: false,
	descriptions: {
		list: 'Show the pending comments, flagging any whose lines changed since',
		add: 'Pin a comment to path:lines of the current diff (lines: 12 or 12-14)',
		clear: 'Discard every pending comment',
		send: 'Send every current comment to the agent as one queued prompt',
	},
	handlers: {
		list: diffReviewList,
		add: diffReviewAdd,
		edit: diffReviewEdit,
		remove: diffReviewRemove,
		clear: diffReviewClear,
		send: diffReviewSend,
	},
});

registerReviewCommands(program, {
	name: 'file-review',
	description: 'Pin review comments to lines of a file and send them to an agent as one review',
	agentDesc: 'Agent the review goes to',
	fileScoped: true,
	descriptions: {
		list: 'Show the pending comments on a file, flagging any whose lines changed since',
		add: 'Pin a comment to lines of a file (lines: 12 or 12-14), quoting them from disk',
		clear: 'Discard every pending comment on a file',
		send: 'Send every current comment on a file to the agent as one queued prompt',
	},
	handlers: {
		list: fileReviewList,
		add: fileReviewAdd,
		edit: fileReviewEdit,
		remove: fileReviewRemove,
		clear: fileReviewClear,
		send: fileReviewSend,
	},
});

// Prompt Links - `maestro://run/<token>` URLs that open a new tab in one agent
// and send one stored prompt. The URL carries only a random token; creating a
// link needs the Prompt Links Encore Feature. Same service as the Prompt Links
// window (Opt+Cmd+Shift+L).
registerSubcommands(
	program
		.command('prompt-link')
		.description(
			'Create, list, and revoke one-shot maestro://run links (the window: `open prompt-links`)'
		),
	[
		{
			name: 'create <agent> [prompt]',
			description: 'Create a link that runs PROMPT in a new tab of AGENT; prints the URL once',
			options: [
				['--prompt-file <path>', 'Read the prompt from a file instead of the argument'],
				['--uses <n>', 'How many times the link may run: a number, or "unlimited" (default: 1)'],
				['--expires <duration>', 'Expire after 12h, 7d, 30d, ... or "never" (default: never)'],
				['--label <text>', 'A name to recognize the link by in lists and toasts'],
				[
					'--open <mode>',
					'Where the tab opens when the link fires: background (default) or foreground',
				],
			],
			configure: (cmd) =>
				withFocusFlags(cmd, 'Accepted and ignored: creating a link changes nothing on screen'),
			json: 'Output the URL and link as JSON',
			action: promptLinkCreate,
		},
		{
			name: 'list',
			description: 'List active prompt links (never their URLs: only a hash is stored)',
			options: [['--all', 'Include used, expired, and revoked links']],
			configure: (cmd) =>
				withFocusFlags(cmd, 'Accepted and ignored: listing changes nothing on screen'),
			json: 'Output as JSON',
			action: promptLinkList,
		},
		{
			name: 'revoke <id>',
			description: 'Revoke a prompt link so it never runs again (accepts a unique id prefix)',
			configure: (cmd) =>
				withFocusFlags(cmd, 'Accepted and ignored: revoking changes nothing on screen'),
			json: 'Output the revoked link as JSON',
			action: promptLinkRevoke,
		},
	]
);

// Recall - search the messages of every agent and jump the desktop to one
// (Encore-gated, off by default). The corpus lives in the desktop renderer, so
// both verbs run the same service as the Recall modal over the bridge.
registerSubcommands(
	encoreCommand(program, 'recall', 'recall', encoreFlags).description(
		"Recall: search every agent's messages and jump to one (the modal: `open recall`)"
	),
	[
		{
			name: 'search <query...>',
			description:
				"Search every agent's messages, newest first; each hit ends with the ids `recall open` takes",
			options: [
				['--regex', 'Treat the query as a regular expression'],
				['--case-sensitive', 'Match case exactly'],
				{
					flags: '--agent <id>',
					description: 'Only this agent (id, name, or unique prefix; comma list or repeat)',
					repeatable: true,
				},
				{
					flags: '--filter <dimension=value>',
					description:
						'Only hits with this facet, as the rail sets it: group, provider, host, speaker (you, agent, thinking, tool, error, other) or when (today, week, month, older); comma list or repeat',
					repeatable: true,
				},
				{
					flags: '--exclude <dimension=value>',
					description:
						'Drop hits with this facet (same dimensions as --filter); comma list or repeat',
					repeatable: true,
				},
				['--limit <n>', 'Most hits to return (default 50, at most 500)'],
			],
			action: (query: string[], options) => recallSearch(query, options),
		},
		{
			name: 'open <agentId> <tabId> <logId>',
			description: 'Jump the desktop to one message, reopening its tab first when it was closed',
			options: [
				['--query <text>', "Seed the tab's Find bar so every match stays highlighted"],
				['--regex', 'The --query is a regular expression'],
			],
			action: (agentId: string, tabId: string, logId: string, options) =>
				recallOpen(agentId, tabId, logId, options),
		},
	],
	{ json: true }
);

// Playbook Exchange - browse and install community playbooks
registerSubcommands(
	program
		.command('marketplace')
		.description('Browse and import Playbook Exchange playbooks (the modal: `open marketplace`)'),
	[
		{
			name: 'list',
			description: 'List playbooks in the official + local catalog',
			options: [
				['-c, --category <name>', 'Only this category'],
				['-s, --search <text>', 'Match id, title, description, or tags'],
				['--refresh', 'Bypass the catalog cache'],
			],
			action: marketplaceList,
		},
		{
			name: 'show <playbook-id>',
			description: "Show a playbook's details, documents, and README",
			action: marketplaceShow,
		},
		{
			name: 'import <playbook-id>',
			description: "Install a playbook into an agent's Auto Run folder",
			options: [
				{ flags: '-a, --agent <id>', description: 'Target agent ID', required: true },
				['-f, --folder <name>', 'Folder name under the Auto Run folder (default: from the title)'],
			],
			action: marketplaceImport,
		},
	],
	{ json: true }
);

// Remove playbook command - delete a saved playbook from an agent
program
	.command('remove-playbook <agent-id> <playbook-id>')
	.description('Remove a saved playbook from an agent (find IDs via "list playbooks -a <agent>")')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, playbookId, options) => removePlaybook(agentId, playbookId, options));

// Cue commands - interact with Maestro Cue automation
const cue = encoreCommand(program, 'cue', 'maestroCue', encoreFlags).description(
	'Interact with Maestro Cue automation'
);

const CUE_DESKTOP_DATA_DIR_DESC =
	'Maestro data directory whose desktop app is targeted (must already exist)';

registerSubcommands(
	cue,
	[
		{
			name: 'trigger <subscription-name>',
			description:
				'Manually trigger a Cue subscription by name (pipeline siblings with identical trigger settings fire too)',
			options: [
				['-p, --prompt <text>', 'Override the subscription prompt with custom text'],
				['--json', 'Output as JSON (for scripting)'],
				['--source-agent-id <id>', 'Agent ID to pass as source context for write-back'],
			],
			json: false,
			dataDir: true,
			wrap: addInlinePolicyOptions,
			action: cueTrigger,
		},
		{ name: 'list', description: 'List all Cue subscriptions across agents', action: cueList },
		{
			name: 'status',
			description: 'Show whether the Cue engine is running, stopped, or blocked by a lease',
			dataDir: false,
			action: cueStatus,
		},
		{
			name: 'model <subscription-name>',
			description:
				'Show or set the model tier, exact model, and effort a Cue subscription runs at (no setting flag = show)',
			options: [
				['-a, --agent <id-or-name>', 'Scope to one agent (required when the name exists on two)'],
				['--tier <level>', 'Model tier: low, medium, high (mapped per provider)'],
				['--model <id>', 'Exact model id (instead of --tier)'],
				['--effort <level>', 'Effort: low, medium, high (mapped per provider)'],
				['--clear-model', "Remove the tier / model and use the agent's own model"],
				['--clear-effort', "Remove the effort and use the agent's own effort"],
			],
			action: cueModel,
		},
		{
			name: 'enable <subscription>',
			description: 'Turn a Cue subscription on (name, or the full id from `cue list --json`)',
			options: [['-a, --agent <id>', 'Disambiguate a name several agents share']],
			action: cueEnable,
		},
		{
			name: 'disable <subscription>',
			description: 'Turn a Cue subscription off without deleting it',
			options: [['-a, --agent <id>', 'Disambiguate a name several agents share']],
			action: cueDisable,
		},
		{
			name: 'activity',
			description: 'Show recent Cue runs, newest first',
			options: [
				['-a, --agent <id>', 'Only runs for this agent'],
				['-n, --limit <n>', 'How many runs to show (default 20)'],
			],
			dataDir:
				'Data directory whose app or host is asked, and whose cue.db is read when neither answers (default: MAESTRO_USER_DATA or the platform default)',
			action: cueActivity,
		},
	],
	{ json: true, dataDir: true, trailingOrder: 'json-first' }
);

// Cue schedule - author / inspect / edit / cancel Scheduled Tasks (the
// clock-driven subscriptions: time.once, time.scheduled, time.heartbeat).
// Primary agent surface for "in 20 minutes do X", "remind me at 4pm…", and
// "every weekday at 9am…" - writes directly to the agent's `.maestro/cue.yaml`
// so it works without the desktop app running. The same tasks are listed and
// editable in the app under Maestro Cue → Scheduled Tasks. See
// `cue-schedule.ts` for the full flag matrix.
addInlinePolicyOptions(
	cue
		.command('schedule')
		.description('Create a scheduled task (or --list / --cancel / --reschedule / --pause)')
		.option('--in <duration>', 'One-shot: fire after a relative delay (e.g. 30s, 20m, 2h, 1d)')
		.option(
			'--at <timestamp>',
			'One-shot: fire at ISO-8601 timestamp or "YYYY-MM-DD HH:MM" (local)'
		)
		.option('--daily-at <times>', 'Repeating: comma-separated HH:MM times (e.g. 09:00,17:30)')
		.option('--days <days>', 'Limit --daily-at to these days (e.g. mon,tue,wed,thu,fri)')
		.option('--every <duration>', 'Repeating: fire on an interval (e.g. 30m, 2h, 1d)')
		.option('--list', 'List scheduled tasks across agents')
		.option('--kind <kind>', 'Filter --list by kind: once, daily, interval, all (default: all)')
		.option('--cancel <name>', 'Cancel a scheduled task by name')
		.option('--reschedule <name>', 'Change when an existing task fires (pass the timing flag too)')
		.option('--pause <name>', 'Disable a task without deleting it')
		.option('--resume <name>', 'Re-enable a paused task')
		.option('-a, --agent <id-or-name>', 'Target agent (required when creating; scopes other modes)')
		.option(
			'-p, --prompt <text>',
			'Prompt to send when the task fires. With --auto-run: extra instructions for the run'
		)
		.option(
			'--auto-run <documents...>',
			"Launch an Auto Run of these .md documents (inside the agent's Auto Run folder) instead of sending a prompt. Kept on a failed launch"
		)
		.option('--reset-on-completion', 'With --auto-run: uncheck every task when the run finishes')
		.option('--loop', 'With --auto-run: re-run the documents once every task is checked off')
		.option('--max-loops <n>', 'With --auto-run: loop ceiling (implies --loop)')
		.option(
			'--per-document',
			'With --auto-run: one agent turn per document instead of one per task'
		)
		.option('--ignore-model-hints', "With --auto-run: ignore the documents' MAESTRO:MODEL hints")
		.option('--no-auto-resume', 'With --auto-run: stay paused after an agent error')
		.option(
			'--auto-resume-after <minutes>',
			'With --auto-run: minutes between auto-resume attempts'
		)
		.option('--max-auto-resumes <n>', 'With --auto-run: auto-resume attempt ceiling')
		.option(
			'--worktree-branch <name>',
			'With --auto-run: create a worktree on this branch when the run fires, and run there'
		)
		.option(
			'--worktree-agent <id-or-name>',
			'With --auto-run: run in this already-open worktree agent'
		)
		.option(
			'--worktree-path <path>',
			'With --auto-run: run in the worktree already on disk at this path'
		)
		.option(
			'--base-branch <ref>',
			'With a worktree flag: ref a new branch is cut from, and the pull request target'
		)
		.option('--create-pr', 'With a worktree flag: open a pull request when the run finishes')
		.option(
			'--tab <tab-id>',
			'Deliver the prompt into this existing AI tab of --agent (waits behind a busy turn, marks the tab unread, never moves the view; a closed tab falls back to a new tab + toast)'
		)
		.option(
			'--here',
			'Like --tab, for the AI tab this command runs from (an agent scheduling its own follow-up); --agent defaults to that agent'
		)
		.option('--notify', 'Show a toast notification when the task fires')
		.option('--sticky', 'Make the notify toast sticky (requires --notify)')
		.option('-m, --message <text>', 'Body for the notify toast (defaults to label/prompt)')
		.option('-n, --name <name>', 'Custom subscription name (auto-generated when omitted)')
		.option('-l, --label <text>', 'Human-readable label (defaults to truncated prompt)')
		.option('--pipeline <name>', 'Pipeline name (default: Tasks)')
		.option('--grace-minutes <n>', 'Override the default 360-minute grace window')
		.option(
			'--tier <level>',
			'Model tier for the prompt run: low, medium, high (mapped per provider)'
		)
		.option(
			'--model <id>',
			'Exact model id for the prompt run (instead of --tier). With --auto-run: model for this run only'
		)
		.option(
			'--effort <level>',
			'Effort for the prompt run: low, medium, high (mapped per provider). With --auto-run: reasoning effort for this run only'
		)
		.option(
			'--keep-on-failure',
			'Keep the subscription on a failed/timed-out run (default: self-destructs on both success and failure)'
		)
		.option('--data-dir <path>', 'Maestro data directory to use (overrides MAESTRO_USER_DATA)')
		.option('--json', 'Output as JSON (for scripting)')
).action(cueSchedule);

// Cue pipeline subcommands - manage entries in cue-pipeline-layout.json.
// Designed for batch scaffolding (e.g. PowerShell scripts that bootstrap
// a fleet of project agents with a templated pipeline). All mutations go
// through the daemon so they don't race with the desktop app's own writes.
const PIPELINE_FROM_OPT = {
	flags: '--from <file>',
	description: 'JSON file with one pipeline entry (matches `get` output)',
	required: true,
};
registerSubcommands(
	cue
		.command('pipeline')
		.description('Manage Cue pipeline layout entries (cue-pipeline-layout.json)'),
	[
		{ name: 'list', description: 'List all pipelines in the layout file', action: cuePipelineList },
		{
			name: 'get <name>',
			description: 'Print one pipeline entry as JSON to stdout',
			json: 'Output as JSON (default; flag kept for parity)',
			action: cuePipelineGet,
		},
		{
			name: 'export <name>',
			description: 'Alias for `get`: print one pipeline entry as JSON to stdout',
			json: 'Output as JSON (default; flag kept for parity)',
			action: cuePipelineExport,
		},
		{
			name: 'add <name>',
			description: 'Add a new pipeline entry from a JSON file',
			options: [
				PIPELINE_FROM_OPT,
				['--force', 'Replace any existing pipeline with the same name/id'],
			],
			action: cuePipelineAdd,
		},
		{
			name: 'replace <name>',
			description: 'Replace an existing pipeline entry from a JSON file',
			options: [PIPELINE_FROM_OPT],
			action: cuePipelineReplace,
		},
		{
			name: 'remove <name>',
			description: 'Remove a pipeline entry by name or id',
			options: [['--force', 'Suppress the no-op error when the pipeline is already absent']],
			action: cuePipelineRemove,
		},
		{
			name: 'rename <old-name> <new-name>',
			description:
				'Rename a Cue pipeline across every participating .maestro/cue.yaml and layout file',
			dataDir: true,
			action: cuePipelineRename,
		},
	],
	{ json: true }
);

// Cue engine subcommands - run Maestro Cue unattended, without the desktop
// app, and inspect/control that runner. See `cue-engine.ts` for what the
// standalone engine can and cannot do relative to the desktop app's own
// instance, and `cue-engine-lock.ts` for the cross-process guard that keeps
// this from double-firing triggers alongside a desktop app left open.
const cueEngine = cue
	.command('engine')
	.description('Run Maestro Cue unattended (no desktop app) and control that runner');

addInlinePolicyOptions(
	withDataDir(
		cueEngine
			.command('start')
			.description(
				'Start the Cue engine in this process and block until Ctrl+C / stopped. Agents inherit the whole environment unless MAESTRO_SERVER_MODE=1 (set by the server unit and image), which passes only the server allowlist plus MAESTRO_SERVER_ENV_ALLOW and declared secrets'
			)
			.option('--json', 'Print machine-readable start/failure status')
	)
		.addOption(
			new Option(
				'--log-format <format>',
				'Log line format: text, or one JSON object per line on stderr'
			)
				.choices(['text', 'json'])
				.default('text')
		)
		.option(
			'--require-ready',
			'Refuse to start (exit 1, nothing armed) when the readiness check finds any gap; see "cue engine check"'
		)
		.option(
			'--status-port <port>',
			'Serve /healthz, /readyz and /status on 127.0.0.1 at this port (documented port: 7433). Off unless given',
			(value) => {
				try {
					return parseCliPort(value, '--status-port');
				} catch (err) {
					throw new InvalidArgumentError((err as Error).message);
				}
			}
		)
		.option(
			'--drain-timeout <seconds>',
			'On SIGTERM/SIGINT, let runs in flight finish for this long before stopping them; a second signal stops at once',
			(value) => {
				try {
					return parseCliSeconds(value, '--drain-timeout');
				} catch (err) {
					throw new InvalidArgumentError((err as Error).message);
				}
			},
			90
		)
		.option(
			'--notify-webhook <url>',
			'POST a JSON notice for every notify action and every expired agent login to this http(s) URL'
		)
).action((opts) => cueEngineStart({ ...opts, version: cliVersion }));

registerSubcommands(
	cueEngine,
	[
		{
			name: 'check',
			description:
				'Check that every agent, secret, workspace, cue.yaml and tool the engine needs is present, and that there is something to run; list every gap (exit 1 when not ready)',
			action: cueEngineCheck,
		},
		{
			// Stopping takes a footprint away, so it still runs with Cue switched off.
			name: 'stop',
			description: 'Stop a running standalone engine (refuses to signal a desktop-owned one)',
			configure: (cmd) => {
				withJson(cmd);
				withDataDir(cmd);
				cmd.option(
					'--wait-ms <ms>',
					'How long to wait for the lock to clear after signaling',
					(v) => parseInt(v, 10)
				);
			},
			json: false,
			dataDir: false,
			wrap: allowWhileEncoreOff,
			action: (opts) => cueEngineStop(opts),
		},
		{
			name: 'status',
			description: 'Report whether an engine is running and its last known heartbeat',
			action: cueEngineStatus,
		},
		{
			name: 'inspect',
			description: 'List every agent with a readable .maestro/cue.yaml and its subscription counts',
			action: cueEngineInspect,
		},
	],
	{ json: true, dataDir: true, trailingOrder: 'json-first' }
);

registerSubcommands(
	cueEngine,
	[
		{
			name: 'enable',
			description: 'Start the Cue engine inside the running Maestro desktop app',
			action: cueEngineEnable,
		},
		{
			name: 'disable',
			description: 'Stop the Cue engine inside the running Maestro desktop app',
			wrap: allowWhileEncoreOff,
			action: cueEngineDisable,
		},
	],
	{ dataDir: CUE_DESKTOP_DATA_DIR_DESC, json: true }
);

// Cue boundary policy & waiver ledger management (PR-1C)
registerSubcommands(
	cue
		.command('policy')
		.description(
			'Inspect and manage Maestro Cue boundary rules, presets, waivers, escalations, and audit receipts'
		),
	[
		{
			name: 'list',
			description: 'List canonical Cue boundary policy rules (optionally filtered by tier)',
			options: [['--tier <tier>', 'Filter by policy tier: 0, 1, 2, or 3']],
			action: cuePolicyList,
		},
		{
			name: 'preset [action] [preset]',
			description:
				'Get or set the host Cue boundary preset (get | set <strict|balanced|power-user|custom>)',
			action: (action, presetValue, opts) => cuePolicyPreset(action, presetValue, opts),
		},
		{
			name: 'waivers',
			description: 'List active (or all) Cue policy waivers',
			options: [
				['--active', 'Show active waivers only (default)'],
				['--all', 'Include expired, consumed, and revoked waivers'],
				['--policy <id>', 'Filter by policy ID'],
				['--project <path>', 'Filter by project root path'],
			],
			action: cuePolicyWaivers,
		},
		{
			name: 'waive <policy-id>',
			description: 'Grant a scoped waiver for an overridable Tier 1/2/3 Cue policy rule',
			options: [
				{
					flags: '--scope <scope>',
					description: 'Waiver scope: once, duration, subscription, pipeline, project, or global',
					required: true,
				},
				[
					'--ttl <duration>',
					'Duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)',
				],
				['--subscription <name>', 'Bind waiver to a specific subscription name'],
				['--pipeline <name>', 'Bind waiver to a specific pipeline name'],
				['--project <path>', 'Bind waiver to a project root path'],
				['--override-value <json>', 'Optional numeric or JSON override value for guardrail rules'],
				[
					'--reason <text>',
					'Reason recorded in the audit receipt (required >= 8 chars for Tier 3)',
				],
				['--confirm-phrase <exact>', 'Exact typed confirmation phrase required for Tier 3 rules'],
				[
					'--policy-key-file <path>',
					'Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable',
				],
			],
			action: cuePolicyWaive,
		},
		{
			name: 'revoke [waiver-id]',
			description: 'Revoke one Cue policy waiver by ID or all active waivers with --all',
			options: [
				['--all', 'Revoke all active waivers (optionally scoped by --project or --tier)'],
				['--project <path>', 'With --all: only revoke waivers scoped to this project root'],
				['--tier <tier>', 'With --all: only revoke waivers of tier 1, 2, or 3'],
				['--reason <text>', 'Reason recorded in the audit receipt'],
			],
			action: cuePolicyRevoke,
		},
		{
			name: 'escalations',
			description: 'List pending runtime Cue policy escalations awaiting resolution',
			action: cuePolicyEscalations,
		},
		{
			name: 'resolve <escalation-id>',
			description:
				'Approve or abort a parked Cue policy escalation using its single-use correlation token',
			options: [
				['--approve', 'Approve the escalation and resume the parked run'],
				['--abort', 'Abort the escalation without running'],
				{
					flags: '--token <tok>',
					description: 'Single-use correlation token from `cue policy escalations`',
					required: true,
				},
				['--scope <scope>', 'Waiver scope when approving (default: once)'],
				[
					'--ttl <duration>',
					'Waiver duration when approving with --scope duration (e.g. 15m, 1h, 24h, 7d)',
				],
				['--override-value <json>', 'Optional JSON override value when approving'],
				[
					'--reason <text>',
					'Reason recorded in the audit receipt (required >= 8 chars for Tier 3)',
				],
				[
					'--confirm-phrase <exact>',
					'Exact typed confirmation phrase required for Tier 3 approvals',
				],
				[
					'--policy-key-file <path>',
					'Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable',
				],
			],
			action: cuePolicyResolve,
		},
		{
			name: 'audit',
			description: 'Query the hash-chained Cue policy audit trail',
			options: [
				['-n, --limit <n>', 'Maximum audit events to return (default: 50)'],
				['--policy <id>', 'Filter by policy ID'],
				['--kind <kind>', 'Filter by audit event kind'],
				['--since <iso>', 'Only events at or after this ISO-8601 timestamp or epoch ms'],
			],
			action: cuePolicyAudit,
		},
	],
	{ dataDir: true, json: true }
);

// Cue 0DIN SusFactor quarantine management (PR-1C)
registerSubcommands(
	cue
		.command('susfactor')
		.description('Inspect, allow, and dismiss quarantined 0DIN SusFactor prompt-injection blocks'),
	[
		{
			name: 'list',
			description: 'List quarantined SusFactor blocks',
			options: [
				['--session <id>', 'Filter by session/agent ID'],
				['--subscription <name>', 'Filter by subscription name'],
				['--all', 'Include previously allowed blocks'],
				['-n, --limit <n>', 'Maximum blocks to return'],
			],
			action: cueSusFactorList,
		},
		{
			name: 'allow <subscription-id> <content-hash>',
			description: 'Allow a quarantined SusFactor item (writes a Tier 2 policy receipt)',
			options: [
				['--reason <text>', 'Optional reason recorded in the policy receipt'],
				['--dispatch', 'Re-dispatch the quarantined item immediately if supported'],
			],
			action: cueSusFactorAllow,
		},
		{
			name: 'dismiss <subscription-id> <content-hash>',
			description: 'Dismiss a quarantined SusFactor item without running it',
			options: [['--reason <text>', 'Optional reason recorded in the audit trail']],
			action: cueSusFactorDismiss,
		},
	],
	{ dataDir: true, json: true }
);

// Cue global settings management (PR-4)
registerSubcommands(
	cue
		.command('settings')
		.description('Read and update global Maestro Cue settings across participating cue.yaml files'),
	[
		{ name: 'get', description: 'Show merged global Cue settings', action: cueSettingsGet },
		{
			name: 'set',
			description: 'Update global Cue settings (policy-gated via CuePolicyService)',
			options: [
				['--timeout-minutes <n>', 'Run timeout in minutes'],
				['--timeout-on-fail <mode>', 'Fan-in timeout behavior: break or continue'],
				['--max-concurrent <n>', 'Max concurrent runs per session'],
				['--queue-size <n>', 'Per-session queue capacity (0 = no buffering)'],
				['--max-global-concurrent <n>', 'Max concurrent Cue runs across all agents'],
				['--max-chain-depth <n>', 'Max chain propagation hops from root trigger'],
				['--max-chain-runs <n>', 'Max total runs spawned per chain root'],
				['--max-runs-per-hour <n>', 'Sliding-window runs per hour cap per subscription'],
				['--circuit-breaker-failures <n>', 'Consecutive failures before tripping circuit breaker'],
				[
					'--circuit-breaker-cooldown-minutes <n>',
					'Cooldown in minutes after circuit breaker trips',
				],
				['--max-cost-usd-per-day <usd>', 'Rolling 24h USD spend cap across Cue runs'],
				['--max-tokens-per-day <n>', 'Rolling 24h token cap fallback when USD is omitted'],
				['--susfactor-enabled <bool>', 'Enable or disable 0DIN SusFactor scanning (true|false)'],
				['--susfactor-threshold <n>', 'SusFactor block threshold (0..1)'],
				['--susfactor-fail-mode <mode>', 'SusFactor fail mode: open, closed, or escalate'],
				['--susfactor-max-chars <n>', 'Max characters scored and injected for external bodies'],
			],
			wrap: addInlinePolicyOptions,
			action: cueSettingsSet,
		},
	],
	{ dataDir: true, json: true }
);

// Cue live run management (PR-4)
registerSubcommands(
	cue
		.command('run')
		.description('List and stop active Cue runs in the running Maestro desktop engine'),
	[
		{ name: 'list', description: 'List currently active Cue runs', action: cueRunList },
		{
			name: 'stop <run-id>',
			description: 'Stop a specific active Cue run by ID',
			wrap: allowWhileEncoreOff,
			action: cueRunStop,
		},
		{
			name: 'stop-all',
			description: 'Stop all currently active Cue runs',
			wrap: allowWhileEncoreOff,
			action: cueRunStopAll,
		},
	],
	{ dataDir: CUE_DESKTOP_DATA_DIR_DESC, json: true }
);

// Cue backup snapshot management (PR-4, Electron-free cue-backup-manager)
registerSubcommands(
	cue
		.command('backup')
		.description('Create, list, inspect, diff, restore, and delete Cue configuration backups'),
	[
		{
			name: 'create',
			description: 'Create a new zip backup of every workspace .maestro/cue.yaml and prompts',
			action: cueBackupCreate,
		},
		{
			name: 'list',
			description: 'List Cue backups in the data directory, newest first',
			action: cueBackupList,
		},
		{
			name: 'inspect <id>',
			description: 'Inspect a backup manifest (accepts filename, unique prefix, or path)',
			action: cueBackupInspect,
		},
		{
			name: 'diff <id>',
			description: 'Compare every file in a backup against its live counterpart on disk',
			action: cueBackupDiff,
		},
		{
			name: 'restore <id>',
			description: 'Restore a single file (--file <rel>) or all files (--all) from a backup',
			options: [
				['--file <rel>', 'Relative path inside .maestro/ to restore (e.g. cue.yaml)'],
				['--workspace <id>', 'Workspace ID when --file appears in multiple workspaces'],
				['--all', 'Restore every file in the backup (default when --file is omitted)'],
			],
			action: cueBackupRestore,
		},
		{
			name: 'delete <id>',
			description: 'Delete a backup zip from the cue-backups directory',
			action: cueBackupDelete,
		},
	],
	{ dataDir: true, json: true, wrap: allowWhileEncoreOff }
);

// Cue YAML config inspection and validation (PR-4)
registerSubcommands(
	cue
		.command('config')
		.description('Show and validate .maestro/cue.yaml files against schema and boundary policies'),
	[
		{
			name: 'show [agent-or-path]',
			description: 'Print the raw .maestro/cue.yaml for an agent or project directory',
			options: [['-a, --agent <id-or-name>', 'Agent ID or name whose cue.yaml to display']],
			action: cueConfigShow,
		},
		{
			name: 'validate [path-or-agent]',
			description: 'Validate a .maestro/cue.yaml file against Cue schema and boundary policies',
			options: [['-a, --agent <id-or-name>', 'Agent ID or name whose cue.yaml to validate']],
			action: cueConfigValidate,
		},
	],
	{ dataDir: true, json: true }
);

// Bundle commands - pack a Cue pipeline or one agent into a portable zip, and
// import one. With the app running (and no --data-dir), export and import go
// through it, the same as the Export Agent and Import Agent modals; otherwise they read and
// write the data directory directly.
registerSubcommands(
	program
		.command('bundle')
		.description('Export, validate, inspect, and import portable Cue pipeline and agent bundles'),
	[
		{
			name: 'export',
			description:
				'Export one Cue pipeline or one agent to a deterministic bundle zip. Refuses, writing nothing, when an exported cue.yaml would fail bundle validate',
			options: [
				['-a, --agent <id-or-name>', 'Export this agent (exclusive with --pipeline)'],
				['-p, --pipeline <name>', 'Export this Cue pipeline (exclusive with --agent)'],
				['-o, --output <path>', 'Zip to write (default: ./<name>.maestro-bundle.zip)'],
				['--allow-inline-secrets', 'Export subscriptions that hold a literal webhook.secret'],
				['--data-dir <path>', "Read Maestro's data from this directory instead of the default"],
				['--created-at <iso>', 'Record this ISO-8601 time as the bundle creation time'],
				['--no-claude-skills', 'Leave out Claude Code skills (.claude/skills)'],
				['--no-claude-mcp', 'Leave out .mcp.json (exported with secrets as ${VAR} references)'],
				[
					'--no-claude-memory',
					'Leave out CLAUDE.md and Claude auto memory (exported with secret-looking tokens redacted)',
				],
				['--no-cue', "Leave out the agent's Cue subscriptions (--agent only)"],
				[
					'--exact',
					'Exact copy: also carry secret values, binary paths, SSH and other providers settings, and local folders, so an import on this machine restores the agent as it was. Do not share the file',
				],
			],
			action: (options) => bundleExport(cliVersion, options),
		},
		{
			name: 'validate <bundle>',
			description:
				'Check a bundle zip: file hashes both ways, cue.yaml, references, secrets, and engine version',
			options: [
				[
					'--check-env',
					'Also check that this machine supplies each required secret (systemd credential, /run/secrets file, or environment variable); missing or unusable ones are warnings',
				],
			],
			action: (bundlePath, options) => bundleValidate(cliVersion, bundlePath, options),
		},
		{
			name: 'inspect <bundle>',
			description: 'Describe a bundle from its manifest and README without unpacking the rest',
			action: bundleInspect,
		},
		{
			name: 'import <bundle>',
			description:
				'Import a bundle into the running app, or with it closed into a data directory, plus local workspace folders. Prints the plan, shell commands included, before the first write',
			options: [
				{
					flags: '-w, --workspace <key=path>',
					description:
						'Map a bundle workspace to its own local folder (repeatable, one per workspace)',
					repeatable: true,
				},
				{
					flags: '--agent-path <tool=path>',
					description:
						'Set the binary a provider runs, e.g. claude-code=/usr/local/bin/claude (repeatable)',
					repeatable: true,
				},
				['--data-dir <path>', 'Import into this Maestro data directory instead of the default'],
				['--dry-run', 'Report everything the import would do, including conflicts; write nothing'],
				['--force', 'Overwrite conflicting agents, subscriptions, playbooks, files, and paths'],
				['-g, --group <id>', 'Put the agents the import creates in this Left Bar group'],
				[
					'--use-local',
					"Apply an exact copy's machine data (secret values, binary paths, SSH, folders; off by default)",
				],
				[
					'--no-local',
					"Ignore an exact copy's machine data (secret values, binary paths, SSH, folders; default)",
				],
				[
					'--allow-shell',
					'Allow importing subscriptions that run shell commands (refused by default)',
				],
				[
					'--reject-shell-commands',
					'Refuse the import, before anything is written, if any subscription runs a shell command (default)',
				],
				[
					'--allow-mcp',
					'Allow importing or merging .mcp.json MCP server definitions (refused by default)',
				],
				[
					'--allow-executables',
					'Allow importing skill scripts with executable (0755) permissions (refused by default)',
				],
				[
					'--start-active',
					'Keep imported Cue triggers enabled instead of pausing them on import (paused by default)',
				],
			],
			json: 'Output as JSON (for scripting): one document, after the import',
			wrap: addInlinePolicyOptions,
			action: (bundlePath, options) => bundleImport(cliVersion, bundlePath, options),
		},
	],
	{ json: true }
);

// Director's Notes commands
registerSubcommands(
	encoreCommand(program, 'director-notes', 'directorNotes', encoreFlags).description(
		"Director's Notes: unified history and AI synopsis"
	),
	[
		{
			name: 'history',
			description: 'Show unified history across all agents',
			options: [
				['--filter <type>', 'Filter by entry type: auto, user, cue, agent'],
				['-l, --limit <n>', 'Maximum entries to show (default: 100)'],
				[
					'-s, --search <text>',
					'Only entries whose summary, response, tab name, agent name, or sender match <text>',
				],
			],
			action: directorNotesHistory,
		},
		{
			name: 'synopsis',
			description: 'Generate AI synopsis of recent activity (requires running Maestro app)',
			action: directorNotesSynopsis,
		},
	],
	{
		beforeOptions: (cmd) =>
			cmd
				.option('-d, --days <n>', 'Lookback period in days (default: from app settings)')
				.option('-f, --format <type>', 'Output format: json, markdown, text (default: text)'),
		json: 'Output as JSON (shorthand for --format json)',
	}
);

// Status command - check if Maestro desktop app is running and reachable
program
	.command('status')
	.description('Check if the Maestro desktop app is running and reachable')
	.action(status);

// Version command - report the running app's version + build commit hash (the
// hash shown in the About modal), plus the CLI's own version.
program
	.command('version')
	.description("Show the running Maestro app's version and build commit hash")
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => version(cliVersion, options));

// Doctor command - diagnose connection, version skew, handler support, SSH config
program
	.command('doctor')
	.description('Diagnose CLI connectivity, version skew, and configuration')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => doctor(cliVersion, options));

// Host commands - run Maestro's runtime detached (no desktop) and control that process
const HOST_DATA_DIR_DESC = 'Maestro data directory (default: resolved like the desktop app)';
registerSubcommands(
	program
		.command('host')
		.description('Run the Maestro runtime detached, with no desktop app, and control it'),
	[
		{
			name: 'start',
			description: 'Start a detached host that serves this data directory over the bridge',
			options: [
				['--port <port>', 'Port to listen on (default: any free port)'],
				[
					'--foreground',
					'Serve in this process instead of detaching (what the detached child runs)',
				],
				[
					'--stop-grace <seconds>',
					'On SIGTERM/SIGINT, wait this long for work in flight before stopping (default 30; 0 stops at once)',
				],
				[
					'--no-prevent-sleep',
					'macOS: let the Mac sleep even while work is in flight (default: caffeinate holds it awake)',
				],
			],
			action: (options) => hostStart(options, cliVersion),
		},
		{
			name: 'status',
			description: 'Report the host: pid, uptime, lock holder, Cue state, and work in flight',
			action: (options) => hostStatus(options),
		},
		{
			// Federation pairing P1 (#1716): a laptop reads this over SSH. It prints nothing `cat` of the
			// owner-only discovery file would not.
			name: 'endpoint',
			description:
				"Print this data directory's host endpoint (port, token, CLI secret) for Federation over SSH",
			json: 'Output as JSON, with the token and the CLI secret',
			action: (options) => hostEndpoint(options),
		},
		{
			name: 'stop',
			description:
				'Stop the host (refuses while a turn, Auto Run or Cue run is in flight, unless --wait or --force)',
			options: [
				[
					'--wait [seconds]',
					'Wait for work in flight to finish (default 300s), then stop; never forces',
				],
				['--force', 'Stop even with work in flight; a run records how it ended first'],
			],
			action: (options) => hostStop(options),
		},
	],
	{
		beforeOptions: (cmd) =>
			withDataDir(cmd, HOST_DATA_DIR_DESC).option('--dev', 'Use the development data directory'),
		json: true,
	}
);

// Remote host commands - the `maestro-cli host` on an SSH remote (Federation, #1716)
const REMOTE_HOST_EACH_TIMEOUT: [string, string] = [
	'--timeout <seconds>',
	'Give up on each SSH call after this many seconds (default 60)',
];
registerSubcommands(
	program
		.command('remote-host')
		.description(
			'Install, check, start, stop, and remove the maestro-cli host on an SSH remote (Federation)'
		),
	[
		{
			name: 'status <ssh-remote>',
			description:
				'Report whether Maestro is installed on the remote, whether its host runs, and the version skew',
			options: [
				['--timeout <seconds>', 'Give up on the SSH call after this many seconds (default 60)'],
			],
			action: (ref: string, options) => remoteHostStatus(ref, options, cliVersion),
		},
		{
			name: 'install <ssh-remote>',
			description:
				"Copy this maestro-cli to the remote (with Node.js and SQLite for the remote's platform), or upgrade an older one",
			options: [
				['--start', 'Start the host on the remote once the CLI is in place'],
				['--force', 'Install even over a maestro-cli that Maestro did not install there'],
				['--restart', 'Replace a running host on an older version: stop it, upgrade, start it'],
				[
					'--no-service',
					'Do not register the host with the remote service manager (systemd user unit, launchd agent)',
				],
				['--timeout <seconds>', 'Give up on the install after this many seconds (default 600)'],
			],
			action: (ref: string, options) => remoteHostInstall(ref, options, cliVersion),
		},
		{
			name: 'start <ssh-remote>',
			description:
				'Start the host on the remote (as the SSH user) when none runs, then report status',
			options: [REMOTE_HOST_EACH_TIMEOUT],
			action: (ref: string, options) => remoteHostStart(ref, options, cliVersion),
		},
		{
			name: 'stop <ssh-remote>',
			description:
				'Stop the host on the remote and disable its boot service, so it does not come back after a reboot; the install and its data stay',
			options: [
				['--force', 'Stop even though agents live on the host (their data stays on the remote)'],
				REMOTE_HOST_EACH_TIMEOUT,
			],
			action: (ref: string, options) => remoteHostStop(ref, options),
		},
		{
			name: 'uninstall <ssh-remote>',
			description:
				"Stop the host, then remove its boot service and Maestro's own install under ~/.maestro; a maestro-cli Maestro did not install is left alone",
			options: [
				['--force', 'Remove even though agents live on the host (their data stays on the remote)'],
				[
					'--purge-data',
					"Also remove the host's data directory; refused while the host holds an agent",
				],
				REMOTE_HOST_EACH_TIMEOUT,
			],
			action: (ref: string, options) => remoteHostUninstall(ref, options),
		},
	],
	{ json: true }
);

// Lift - move an SSH remote agent onto the maestro-cli host on its remote (Federation, #1716)
program
	.command('lift <agent>')
	.description(
		'Move an SSH remote agent, with its tabs, transcripts, provider sessions and queue, onto the host on its remote'
	)
	.option('--dry-run', 'Print what would move and what stays, then stop')
	.option('--with-env', 'Send secret env vars too (non-secret ones always move)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agent: string, options) => lift(agent, options));

// Unlift - move a hosted agent back from its host: an SSH agent again (Move Back from Host)
program
	.command('unlift [agent]')
	.description(
		"Move a hosted agent back from its host: an SSH agent again, with the host's tabs and transcripts; automatic moves then leave it alone"
	)
	.option('--all', 'Move every agent that is on a host back, one at a time, and report each one')
	.option('--offline', "Do not reach the host: restore from this machine's copy only")
	.option('--keep-host-copy', 'Leave the agent on the host too (it then has two owners)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agent: string | undefined, options) => {
		if (options.all && agent) {
			console.error('Pass an agent or --all, not both');
			process.exitCode = ExitCode.InvalidUsage;
			return;
		}
		if (options.all) return unliftAll(options);
		if (!agent) {
			console.error('Name the agent to move back, or pass --all');
			process.exitCode = ExitCode.InvalidUsage;
			return;
		}
		return unlift(agent, options);
	});

// Federation peer mirror - the peers the desktop mirrors in its Left Bar (FED-SSH-05)
const federation = program
	.command('federation')
	.description('List and reconnect the Federation peers the desktop app mirrors in its Left Bar');

federation
	.command('peers')
	.description('List the peers the desktop mirrors, with connection state and agent count')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => federationPeers(options));

const federationStationCommand = federation
	.command('station')
	.description("Manage the desktop's linked station groups");

federationStationCommand
	.command('list')
	.description('List linked stations with their SSH remote IDs and connection and collapse state')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => federationStation({ action: 'stations' }, options));

for (const [verb, description] of [
	['link', "Show a reachable host's agents in a station group"],
	['unlink', 'Remove a station group and its automatically added rows from this desktop'],
	['collapse', "Collapse a station's group in the Left Bar"],
	['expand', "Expand a station's group in the Left Bar"],
] as const) {
	federationStationCommand
		.command(`${verb} <remote-id>`)
		.description(description)
		.option('--json', 'Output linked stations as JSON (for scripting)')
		.action((remoteId: string, options) =>
			federationStation({ action: `${verb}-station`, remoteId }, options)
		);
}

const federationAutoCommand = federation
	.command('auto')
	.description(
		'Show what automatic Federation did, waits on, or needs from you, per SSH remote and SSH agent (exit 1 when something needs you)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => federationAuto(options));

federationAutoCommand
	.command('run')
	.description(
		'Run an automatic Federation pass now: start stopped hosts, install where SSH agents need one, and move agents that pass every check'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => federationAutoRun(options));

federation
	.command('agents')
	.description('List every agent the mirrored hosts run, and which ones the Left Bar shows')
	.option('--peer <peer>', 'Only this peer')
	.option('--not-added', 'Only the agents the Left Bar does not show yet')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => federationAgents(options));

federation
	.command('add <agent>')
	.description(
		"Add a host's agent (peer:agent) to the Left Bar, the same as Add Hosted Agent. Remove it with remove-agent; the host keeps it"
	)
	.option('-g, --group <group>', 'Local group id or name for the row (default: ungrouped)')
	.option('--background', 'Add it without selecting it (Left Bar selection stays put)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agent: string, options) => federationAdd(agent, options));

federation
	.command('reconnect <peer>')
	.description('Force the desktop to reconnect to a peer and reload its agent list')
	.option('--json', 'Output as JSON (for scripting)')
	.action((peer: string, options) => federationReconnect(peer, options));

federation
	.command('conflicts')
	.description(
		"List hosted agents' settings that this machine and the host both changed (exit 1 while any wait)"
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => federationConflicts(options));

federation
	.command('resolve <agent> <field>')
	.description(
		"Settle a settings conflict using its listed target: take the host's value, keep this machine's, or send a merged text"
	)
	.option('--take <side>', 'host or local')
	.option('--value <text>', 'A merged text to use instead (free-text fields only)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agent: string, field: string, options) => federationResolve(agent, field, options));
// Install-command - print the install line for a provider CLI (the error dialog's Install action)
program
	.command('install-command <provider>')
	.description(
		'Print the command that installs a provider CLI (e.g. codex) on this platform, for an agent whose CLI is missing'
	)
	.option(
		'--platform <platform>',
		'Target platform: darwin, linux, or win32 (default: this machine)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((provider: string, options) => installCommand(provider, options));

// Rollback - Check for Updates -> Roll Back: list earlier releases, or download one
program
	.command('rollback [version]')
	.description(
		'List earlier Maestro releases you can roll back to, or download one (e.g. 1.0.3) so the next restart installs it'
	)
	.option(
		'--prerelease',
		'Include beta and RC releases (default: the "Include pre-release updates" setting)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((version: string | undefined, options) => rollback(version, options));

// Completions command - emit a shell completion script (introspects the program)
program
	.command('completions <shell>')
	.description('Print a shell completion script (bash, zsh, or fish)')
	.action((shell: string) => completions(program, shell));

// Reference command - emit the full command reference (introspects the program)
program
	.command('reference')
	.description('Print the full command reference (Markdown, or --format json)')
	.option('--format <format>', 'Output format: md (default) or json')
	.option('--all', 'Include the commands of Encore Features that are switched off')
	.action((options) => reference(program, options));

// Create agent command - create a new agent in the Maestro desktop app
program
	.command('create-agent <name>')
	.description('Create a new agent in the Maestro desktop app')
	.requiredOption('-d, --cwd <path>', 'Working directory for the agent')
	.option('-t, --type <type>', `Agent type (${CREATE_AGENT_TYPES.join(', ')})`, 'claude-code')
	.option('--kind <kind>', 'Session kind: agent (default) | conversation (Studio quick thread)')
	.option('-g, --group <id>', 'Group ID to assign the agent to')
	.option('--nudge <message>', 'Nudge message appended to every user message')
	.option('--new-session-message <message>', 'Message prefixed to first message in new sessions')
	.option('--custom-path <path>', 'Custom binary path for the agent')
	.option('--custom-args <args>', 'Custom CLI arguments for the agent')
	.option('--env <KEY=VALUE>', 'Environment variable (repeatable)', collect, [])
	.option('--model <model>', 'Model override (e.g., sonnet, opus)')
	.option('--effort <level>', 'Effort/reasoning level override')
	.option('--context-window <size>', 'Context window size in tokens')
	.option('--provider-path <path>', 'Custom provider path')
	.option(
		'--codex-transport <transport>',
		'Codex transport: app-server (default, streams reasoning and enables steering) | exec (Codex only)'
	)
	.option('--ssh-remote <id-or-name>', 'SSH remote (ID or name) for remote execution')
	.option(
		'--ssh-cwd <path>',
		'Working directory on the SSH remote (the agent runs there; defaults to --cwd)'
	)
	.option(
		'--sync-history-to-remote <bool>',
		'Sync history entries to .maestro/history/ on the remote host (true/false; requires --ssh-remote)'
	)
	.option(
		'--auto-run-folder <path>',
		'Path to the agent Auto Run / playbooks folder (overrides the default <cwd>/.maestro/playbooks)'
	)
	.option('--background', 'Create the agent without selecting it (Left Bar selection stays put)')
	.option('--focus', 'Select the new agent after creating it (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(createAgent);

// Duplicate agent command - the Left Bar's "Duplicate...", with the same carry-over rules
program
	.command('duplicate-agent <agent>')
	.description(
		'Duplicate an agent with the same settings the Left Bar "Duplicate..." copies (read back with show-agent)'
	)
	.option('-n, --name <name>', 'Name for the copy (default: "<source name> (Copy)")')
	.option('-g, --group <id>', "Group ID or prefix for the copy (default: the source agent's group)")
	.option(
		'-d, --cwd <path>',
		"Working directory for the copy (default: the source agent's; a remote path for an SSH agent)"
	)
	.option('--background', 'Create the copy without selecting it (Left Bar selection stays put)')
	.option('--focus', 'Select the copy after creating it (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(duplicateAgent);

// Folders, standard icons and label colors belong to Groups+: their options are
// left out of --help while it is off, and passing one then is refused.
const GROUPS_PLUS_OPTION_KEYS = [
	'icon',
	'color',
	'parent',
	'clearIcon',
	'clearColor',
	'clearParent',
] as const;
const groupsPlusOption = (flags: string, description: string): Option =>
	new Option(flags, description).hideHelp(!encoreFlags.groupsPlus);

// Create group command - create a new group in the Maestro desktop app
program
	.command('create-group <name>')
	.description('Create a new group in the Maestro desktop app')
	.option('-e, --emoji <emoji>', 'Emoji icon for the group')
	.addOption(
		groupsPlusOption(
			'--icon <icon-id>',
			'Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji'
		)
	)
	.addOption(groupsPlusOption('--color <color>', 'Label color as #RRGGBB, or a plugin color ID'))
	.addOption(groupsPlusOption('--parent <group-id>', 'Create inside this root group'))
	.option('--json', 'Output as JSON (for scripting)')
	.hook('preAction', (_command, action) =>
		requireEncoreForOptions('groupsPlus', action.opts(), GROUPS_PLUS_OPTION_KEYS)
	)
	.action(createGroup);

// Remove group command - delete a group from the Maestro desktop app. Agents
// inside are ungrouped, not deleted. Refuses a non-empty group without --force.
program
	.command('remove-group <group-id>')
	.description(
		'Remove a group from the Maestro desktop app (agents inside are ungrouped, not deleted)'
	)
	.option('-f, --force', 'Delete even if the group still has agents (ungroups them)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(removeGroup);

// Rename group command - change a group's name in the desktop app
program
	.command('rename-group <group-id> <new-name>')
	.description('Rename a group in the Maestro desktop app')
	.option('--json', 'Output as JSON (for scripting)')
	.action((groupId, newName, options) => renameGroup(groupId, newName, options));

// Update group command - change a group's name, appearance, or parent. Covers
// everything the Left Bar's group editor does; rename-group stays for
// backward compatibility.
program
	.command('update-group <group-id>')
	.description(
		"Update a group's name, icon, color, parent, Left Bar visibility, or collapsed state in the Maestro desktop app"
	)
	.option('-n, --name <name>', 'New group name')
	.option('-e, --emoji <emoji>', 'Emoji icon for the group. Mutually exclusive with --icon')
	.addOption(
		groupsPlusOption(
			'--icon <icon-id>',
			'Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji'
		)
	)
	.addOption(groupsPlusOption('--color <color>', 'Label color as #RRGGBB, or a plugin color ID'))
	.addOption(groupsPlusOption('--parent <group-id>', 'Move the group inside this root group'))
	.option('--clear-emoji', 'Reset the emoji to the default folder')
	.addOption(groupsPlusOption('--clear-icon', 'Remove the icon'))
	.addOption(groupsPlusOption('--clear-color', 'Remove the label color'))
	.addOption(groupsPlusOption('--clear-parent', 'Promote the group to the top level'))
	.option(
		'--hide',
		'Park the group out of the Left Bar. Its agents stay reachable through search and the switcher'
	)
	.option('--show', 'Bring a hidden group back into the Left Bar')
	.option('--collapse', 'Fold the group in the Left Bar so its agents are tucked away')
	.option('--expand', 'Unfold a collapsed group in the Left Bar')
	.option('--json', 'Output as JSON (for scripting)')
	.hook('preAction', (_command, action) =>
		requireEncoreForOptions('groupsPlus', action.opts(), GROUPS_PLUS_OPTION_KEYS)
	)
	.action((groupId, options) => updateGroup(groupId, options));

// Create-worktree command - create a new agent in a git worktree off a parent
// agent, without an Auto Run playbook. The parent agent must already exist in
// the running desktop app.
program
	.command('create-worktree')
	.description('Create a new agent in a git worktree branched off an existing parent agent')
	.requiredOption(
		'-a, --agent <id>',
		'Parent agent ID the worktree branches from (use "maestro-cli list agents" to find IDs)'
	)
	.requiredOption(
		'-b, --branch <name>',
		'Branch name for the worktree (created if it does not exist)'
	)
	.option(
		'--base-branch <name>',
		'Ref the new branch is based on when it does not yet exist (e.g. "rc" or "main"). Defaults to the parent repo HEAD.'
	)
	.option(
		'-m, --message <text>',
		'Optional initial prompt to dispatch to the new agent after creation'
	)
	.option('--background', 'Create the agent without selecting it (Left Bar selection stays put)')
	.option('--focus', 'Select the new worktree agent after creating it (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(createWorktree);

// Remove agent command - remove an agent from the Maestro desktop app
program
	.command('remove-agent <agent-id>')
	.description(
		"Remove an agent from the Maestro desktop app, or, given peer:agent, from that peer's host"
	)
	.option('--force', 'Remove it even while it runs a turn (the turn stops and its answer is lost)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(removeAgent);

// Update agent command - mutate an existing agent's group and/or working
// directory in place. Pass `--group none` to ungroup. Cwd updates are
// refused while the agent process is alive (PTY cwd is fixed at spawn time).
program
	.command('update-agent <agent-id>')
	.description("Update an existing agent's group, working directory, and per-agent settings")
	.option(
		'-g, --group <id>',
		'Move the agent to this group (use "none" to ungroup; supports partial IDs)'
	)
	.option(
		'-d, --cwd <path>',
		"Change the agent's working directory (resolved to absolute; agent must be stopped)"
	)
	.option(
		'--ssh-remote <id-or-name>',
		'Set the SSH remote (ID or name) for remote execution (use "none" to revert to local; agent must be stopped)'
	)
	.option('--ssh-cwd <path>', 'Working directory override on the SSH remote')
	.option(
		'--sync-history-to-remote <bool>',
		'Sync history entries to .maestro/history/ on the remote host (true/false)'
	)
	// Editable per-agent settings (the Edit Agent modal). Pass an empty string to
	// clear a text field (e.g. --nudge "").
	.option('--nudge <message>', 'Nudge message appended to every message (empty string clears)')
	.option(
		'--new-session-message <message>',
		'Message prefixed to the first message of new sessions (empty string clears)'
	)
	.option('--custom-path <path>', 'Override the agent binary path (empty string clears)')
	.option('--custom-args <args>', 'Custom CLI arguments for the agent (empty string clears)')
	.option(
		'--env <KEY=VALUE>',
		'Set an environment variable (repeatable; replaces the env map)',
		collect,
		[]
	)
	.option('--clear-env', 'Clear all per-agent environment variables')
	.option('--model <model>', 'Model override (e.g. sonnet, opus; empty string clears)')
	.option('--effort <level>', 'Effort/reasoning level override (empty string clears)')
	.option('--context-window <size>', 'Context window size in tokens (0 or "none" clears)')
	.option(
		'--token-source <mode>',
		'Claude token source: api | tui | dynamic (Claude Code agents only)'
	)
	.option('--maestro-p-path <path>', 'Override the maestro-p binary path (empty string clears)')
	.option(
		'--codex-transport <transport>',
		'Codex transport: app-server (default, streams reasoning and enables steering) | exec (Codex only)'
	)
	.option('--bookmark <bool>', 'Bookmark the agent in the Left Bar (true/false)')
	.option(
		'--kind <kind>',
		'Session kind: agent | conversation (use "agent" to promote a thread to a long-lasting agent)'
	)
	.option('--archive', 'Archive a Studio thread (stops running work, keeps history restorable)')
	.option('--unarchive', 'Restore an archived Studio thread')
	.option(
		'--provider <type>',
		'Switch to another provider; tabs keep their transcripts and start fresh conversations there'
	)
	.option(
		'--convert',
		'With --provider: also convert owned conversations and selected project knowledge (opt-in; implied by the translation options below)'
	)
	.option('--force', 'Alias for --accept-translation-limitations')
	.option('--dry-run', 'Plan provider migration without native writes (requires --provider)')
	.option(
		'--accept-translation-limitations',
		'Accept the reported unverified or partial conversion limitations'
	)
	.option('--migration <action>', 'Migration operation: plan | apply | status | recover | rollback')
	.option(
		'--migration-plan <id>',
		'Use the reviewed plan or inspect/recover a specific operation ID'
	)
	.option(
		'--translation-resource <path>',
		'Select one user-level resource (repeatable; no account-global import)',
		collect,
		[]
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(updateAgent);

// Rename agent command - change an agent's display name in the desktop app
program
	.command('rename-agent <agent-id> <new-name>')
	.description('Rename an agent in the Maestro desktop app')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, newName, options) => renameAgent(agentId, newName, options));

// Bookmark commands - pin/unpin an agent in the Left Bar's Bookmarks section.
// Mirrors the "Add Bookmark" context-menu item and Cmd+Shift+B. These are
// explicit set operations, not a toggle, so re-running is idempotent.
program
	.command('bookmark <agent-id>')
	.description("Bookmark an agent (pins it to the Left Bar's Bookmarks section)")
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, options) => setBookmark(agentId, true, options));

program
	.command('unbookmark <agent-id>')
	.description("Remove an agent's bookmark")
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, options) => setBookmark(agentId, false, options));

// Focus agent command - select/focus an agent (and optionally a tab) in the UI
program
	.command('focus-agent <agent-id>')
	.description('Focus (select) an agent in the Maestro desktop UI')
	.option('--tab <tab-id>', 'Also focus this tab within the agent')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, options) => focusAgent(agentId, options));

// Switch mode command - toggle an agent between AI and terminal mode
program
	.command('switch-mode <agent-id> <mode>')
	.description('Switch an agent between "ai" and "terminal" mode')
	.option(
		'--background',
		'Refuse the switch if the agent is the one on screen, rather than changing what the user is looking at'
	)
	.option('--focus', 'Switch even when the agent is the one on screen (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, mode, options) => switchMode(agentId, mode, options));

// Interrupt command - the Stop pill: stop an agent's running turn, or one tab's
program
	.command('interrupt <agent-id>')
	.description(
		"Stop an agent's running turn (every busy tab, like the Stop pill), or one tab's with --tab"
	)
	.option('--tab <tab-id>', 'Stop only this tab (exact id, unique prefix, or "active")')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, options) => interrupt(agentId, options));

// Live mode commands - the Left Bar LIVE pill and its Remote Control row: open
// the web interface to other devices on the network (and, with the tunnel, to
// the internet), or close it. Explicit on/off, no toggle.
registerSubcommands(
	program
		.command('live')
		.description(
			'Read or switch Live mode (the web interface other devices on the network can open)'
		),
	[
		{
			name: 'status',
			description: 'Show whether Live mode is on, its web interface URL, and Remote Control',
			action: (options) => liveStatus(options),
		},
		{
			name: 'on',
			description:
				'Turn Live mode on, as the LIVE pill does (no-op when already on; answers with the status)',
			options: [
				['--tunnel', 'Also start Remote Control (the Cloudflare tunnel; needs cloudflared)'],
				['--background', 'Accepted for uniformity; Live mode moves no view'],
			],
			action: (options) => liveOn(options),
		},
		{
			name: 'off',
			description:
				'Turn Live mode off and stop Remote Control, as the LIVE pill does (no-op when already off)',
			options: [['--background', 'Accepted for uniformity; Live mode moves no view']],
			action: (options) => liveOff(options),
		},
		{
			name: 'tunnel <state>',
			description:
				'Start (on) or stop (off) Remote Control, the Cloudflare tunnel to the web interface. "on" needs Live mode on.',
			action: (state, options) => liveTunnel(state, options),
		},
	],
	{ json: true }
);

// Tab commands - manage an agent's AI tabs in the desktop app. Every verb that
// takes <tab-id> also accepts the literal "active" (with -a to say whose).
const tab = program.command('tab').description("Manage an agent's tabs in the desktop app");

/**
 * Options every tab-targeted verb shares: --agent disambiguates the "active"
 * tab id, --json switches to machine output. Registered once so a new verb
 * can't quietly ship without them.
 */
const tabTargetOptions = (cmd: Command): Command =>
	withJson(withAgentOption(cmd, 'Whose active tab, when <tab-id> is "active"'));

/**
 * Read a boolean tab argument, or exit with the same message every verb uses.
 * `parseCliBool` throws; the tab verbs are the only place that wants that
 * turned into a plain exit before the desktop is ever contacted.
 */
function tabBoolArg(value: string, label: string): boolean {
	try {
		return parseCliBool(value, label);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return process.exit(1);
	}
}

withJson(
	withFocusFlags(
		withAgentOption(
			tab
				.command('new')
				.description('Open a new tab for an agent (optionally seeded with a prompt)'),
			'Target agent ID',
			{ required: true }
		).option('-p, --prompt <text>', 'Seed the new AI tab with this prompt'),
		'Create the tab without moving the view (agent and tab stay put)',
		'Switch to the new tab after creating it (default)'
	)
).action((options) => tabNew(options));

registerSubcommands(
	tab,
	[
		{
			name: 'close <tab-id>',
			description: 'Close a tab (owning agent is resolved automatically)',
			action: (tabId, options) => tabClose(tabId, options),
		},
		{
			name: 'rename <tab-id> <new-name>',
			description: 'Rename a tab',
			action: (tabId, newName, options) => tabRename(tabId, newName, options),
		},
		{
			name: 'star <tab-id>',
			description: 'Star a tab',
			action: (tabId, options) => tabStar(tabId, true, options),
		},
		{
			name: 'unstar <tab-id>',
			description: 'Unstar a tab',
			action: (tabId, options) => tabStar(tabId, false, options),
		},
		{
			name: 'unread <tab-id>',
			description: 'Mark a tab unread (flags it for the human in the tab bar)',
			action: (tabId, options) => tabUnread(tabId, true, options),
		},
		{
			name: 'read <tab-id>',
			description: "Clear a tab's unread marker",
			action: (tabId, options) => tabUnread(tabId, false, options),
		},
		{
			name: 'save-to-history <tab-id> <bool>',
			description: "Enable/disable synopsizing this tab's completions into History (true/false)",
			action: (tabId, bool, options) =>
				tabSaveToHistory(tabId, tabBoolArg(bool, 'save-to-history'), options),
		},
		{
			name: 'show <tab-id>',
			description: "Show one tab's settings (model, effort, thinking, access, history)",
			action: (tabId, options) => tabShow(tabId, options),
		},
		{
			name: 'thinking <tab-id> <mode>',
			description: 'Set the thinking display: off, on, sticky, or cycle',
			action: (tabId, mode, options) => {
				const v = String(mode).trim().toLowerCase();
				if (v !== 'cycle' && asThinkingMode(v) === undefined) {
					console.error(`Invalid mode "${mode}". Use off, on, sticky, or cycle.`);
					process.exit(1);
				}
				return tabThinking(tabId, v as ThinkingMode | 'cycle', options);
			},
		},
		{
			name: 'read-only <tab-id> <bool>',
			description: 'Put the tab in read-only/plan mode so the agent cannot modify files',
			action: (tabId, bool, options) => tabReadOnly(tabId, tabBoolArg(bool, 'read-only'), options),
		},
		{
			name: 'model <tab-id> <model>',
			description: 'Override the model for this tab ("inherit" clears the override)',
			action: (tabId, model, options) =>
				tabModel(tabId, isInheritValue(model) ? null : model, options),
		},
		{
			name: 'effort <tab-id> <level>',
			description: 'Override the effort/reasoning level for this tab ("inherit" clears it)',
			action: (tabId, level, options) =>
				tabEffort(tabId, isInheritValue(level) ? null : level, options),
		},
		{
			name: 'enter-to-send <tab-id> <bool>',
			description: 'Per-tab send key: true = Enter, false = Cmd+Enter, "inherit" = global setting',
			action: (tabId, bool, options) =>
				tabEnterToSend(
					tabId,
					isInheritValue(bool) ? null : tabBoolArg(bool, 'enter-to-send'),
					options
				),
		},
		{
			name: 'move <tab-id> <position>',
			description: 'Move a tab to a position in its agent\'s tab bar (0-based, or "first"/"last")',
			action: (tabId, position, options) => tabMove(tabId, position, options),
		},
	],
	{ beforeOptions: tabTargetOptions }
);

registerSubcommands(
	tab,
	[
		{
			name: 'closed',
			description: 'List the closed tabs an agent can reopen, newest first (index 0 = Cmd+Shift+T)',
			options: [
				['--all', "Every agent's closed tabs, grouped by agent (agents with none are left out)"],
			],
			action: (options) => tabClosed(options),
		},
		{
			name: 'reopen',
			description: 'Reopen a closed tab (default: the newest, as Cmd+Shift+T) and print its tab id',
			options: [
				['--index <n>', 'Position from "tab closed" (0 = newest)'],
				['--tab <tab-id>', 'The id the tab had when it was closed (exact or unique prefix)'],
			],
			configure: (cmd) =>
				withFocusFlags(
					cmd,
					'Restore the tab without moving the view (agent and tab stay put)',
					'Switch to the restored tab (default)'
				),
			action: (options) => tabReopen(options),
		},
	],
	{
		beforeOptions: (cmd) =>
			withAgentOption(cmd, 'Whose closed tabs (default: the agent selected in the desktop)'),
		json: true,
	}
);

// Message pins: the pin button on a message and the pin panel.
registerSubcommands(
	tab
		.command('pins')
		.description("Read and change an AI tab's pinned messages (default: list them)"),
	[
		{
			name: 'list',
			commandOptions: { isDefault: true },
			description: "List a tab's pinned messages in transcript order",
			action: (options) => tabPinsList(options),
		},
		{
			name: 'add [message-id]',
			description: 'Pin a message by transcript entry id, or the newest one with --last',
			options: [['--last <who>', 'Pin the newest message of this kind: user or agent']],
			action: (messageId, options) => tabPinsAdd(messageId, options),
		},
		{
			name: 'remove <pin-id>',
			description: 'Unpin a message (pin id: exact or unique prefix)',
			action: (pinId, options) => tabPinsRemove(pinId, options),
		},
		{
			name: 'rename <pin-id> [label...]',
			description: "Rename a pin; no label restores the message's own first line",
			action: (pinId, label, options) => tabPinsRename(pinId, label, options),
		},
		{
			name: 'show',
			description: 'Open the pin panel over the tab (selects the agent and the tab)',
			action: (options) => tabPinsShow(options),
		},
	],
	{
		beforeOptions: (cmd) =>
			withJson(
				withAgentOption(
					cmd.option(
						'-t, --tab <tab-id>',
						'The AI tab (exact, unique prefix, or "active"; default: active)'
					),
					'Whose active tab, when the tab is "active"'
				)
			),
	}
);

registerSubcommands(
	tab,
	[
		{
			name: 'compact [tab-id]',
			description:
				'Context: Compact - summarize a tab into a new tab beside it (default: the active tab) and print its id',
			configure: (cmd) =>
				withFocusFlags(
					cmd,
					'Keep the source tab selected (no view change, no toast)',
					'Switch to the compacted tab (default)'
				),
			action: (tabId, options) => tabCompact(tabId, options),
		},
		{
			name: 'merge [tab-id]',
			description:
				"Context: Merge Into - send a tab's transcript, verbatim, into another agent's tab (default: the active tab)",
			options: [
				{
					flags: '--into <agent>',
					description: 'The agent whose tab receives the context',
					required: true,
				},
				['--target-tab <tab-id>', "The tab that receives it (default: that agent's active tab)"],
			],
			configure: (cmd) =>
				withFocusFlags(
					cmd,
					'Stay put; the context waits on the target tab and sends when that tab is opened',
					'Jump to the target tab, which sends the context (default)'
				),
			action: (tabId, options) => tabMerge(tabId, options),
		},
		{
			name: 'transfer [tab-id]',
			description:
				"Context: Send to Agent - open a new tab in another agent carrying this tab's transcript, verbatim",
			options: [
				{ flags: '--to <agent>', description: 'The agent that gets the new tab', required: true },
			],
			configure: (cmd) =>
				withFocusFlags(
					cmd,
					'Add the tab without selecting it or the agent',
					'Jump to the new tab (default)'
				),
			action: (tabId, options) => tabTransfer(tabId, options),
		},
	],
	{ beforeOptions: tabTargetOptions }
);

// Federation is opportunistic: every remote takes part unless it opts out with `--federation off`.
const federationOption = (): Option =>
	new Option(
		'--federation <on|off>',
		'Look for a Maestro host on this remote (on, the default) or never (off)'
	);

/** The SSH remote editor's "Keep turns running when the connection drops" switch. */
const keepTurnsOption = (): Option =>
	new Option(
		'--keep-turns <on|off>',
		'Keep a turn running on this remote when the connection drops, and pick it up again (off, the default)'
	);

// Create SSH remote command - add a new SSH remote configuration
withJson(
	program
		.command('create-ssh-remote <name>')
		.description('Create a new SSH remote configuration')
		.requiredOption(
			'-H, --host <host>',
			'SSH hostname or IP (or SSH config Host pattern with --ssh-config)'
		)
		.option('-p, --port <port>', 'SSH port (default: 22)')
		.option('-u, --username <user>', 'SSH username')
		.option('-k, --key <path>', 'Path to private key file')
		.option('--env <KEY=VALUE>', 'Remote environment variable (repeatable)', collect, [])
		.option(
			'--ssh-option <KEY=VALUE>',
			'Extra ssh -o option, e.g. ProxyCommand=... or ConnectTimeout=45 (repeatable)',
			collect,
			[]
		)
		.option('--ssh-config', 'Use ~/.ssh/config for connection settings (host becomes Host pattern)')
		.option('--disabled', 'Create in disabled state')
		.addOption(federationOption())
		.addOption(keepTurnsOption())
		.option('--set-default', 'Set as the global default SSH remote')
).action(createSshRemote);

// Update SSH remote command - edit an existing SSH remote configuration
withJson(
	program
		.command('update-ssh-remote <remote-id>')
		.description('Update an existing SSH remote configuration')
		.option('-n, --name <name>', 'Display name')
		.option('-H, --host <host>', 'SSH hostname, IP, or SSH config Host pattern')
		.option('-p, --port <port>', 'SSH port')
		.option('-u, --username <user>', 'SSH username (empty string clears it)')
		.option('-k, --key <path>', 'Path to private key file (empty string clears it)')
		.option(
			'--env <KEY=VALUE>',
			'Remote environment variable, merged with existing (repeatable)',
			collect,
			[]
		)
		.option('--clear-env', 'Remove all remote environment variables before applying --env')
		.option(
			'--disable-env <KEY>',
			'Switch an env var off, keeping its value (repeatable)',
			collect,
			[]
		)
		.option(
			'--enable-env <KEY>',
			'Switch a previously disabled env var back on (repeatable)',
			collect,
			[]
		)
		.option(
			'--ssh-option <KEY=VALUE>',
			'Extra ssh -o option, merged with existing (repeatable)',
			collect,
			[]
		)
		.option('--clear-ssh-options', 'Remove all extra ssh -o options before applying --ssh-option')
		.option(
			'--disable-ssh-option <KEY>',
			'Switch an ssh -o option off, keeping its value (repeatable)',
			collect,
			[]
		)
		.option(
			'--enable-ssh-option <KEY>',
			'Switch a previously disabled ssh -o option back on (repeatable)',
			collect,
			[]
		)
		.option('--ssh-config <bool>', 'Use ~/.ssh/config for connection settings (true/false)')
		.option('--enabled <bool>', 'Enable or disable this remote (true/false)')
		.addOption(federationOption())
		.addOption(keepTurnsOption())
		.option('--set-default', 'Set as the global default SSH remote')
).action(updateSshRemote);

// Remove SSH remote command - delete an SSH remote configuration
program
	.command('remove-ssh-remote <remote-id>')
	.description('Remove an SSH remote configuration')
	.option('--json', 'Output as JSON (for scripting)')
	.action(removeSshRemote);

// Test SSH remote command - dial a configured remote and report the result
program
	.command('test-ssh-remote <remote>')
	.description('Test an SSH remote connection and report what the remote answered')
	.option('-a, --agent <command>', 'Also check whether this binary is on the remote PATH')
	.option('--timeout <seconds>', 'Give up after this many seconds', Number, 60)
	.option('--json', 'Output as JSON (for scripting)')
	.action(testSshRemote);

// SSH remote status - the running app's view of which remotes are unreachable
program
	.command('ssh-remote-status')
	.description(
		'List SSH remotes the running app holds as unreachable, or re-check one (the dialog\'s "Check Now")'
	)
	.option('--check <remote-id>', 'Probe this remote now; exits 2 if it is still unreachable')
	.option('--json', 'Output as JSON (for scripting)')
	.action(sshRemoteStatus);

// Logs - the running app's system log (the System Log Viewer and its Clear button)
program
	.command('logs')
	.description("Show the running app's system log (the System Log Viewer), or clear it")
	.option('--level <level>', 'Lowest level to show: debug, info, warn, or error')
	.option('--context <context>', 'Only entries from this context (e.g. WebServer)')
	.option('--since <time>', 'Only entries since then: 30m, 2h, ISO-8601, or epoch')
	.option('--limit <n>', 'Keep the newest N matching entries')
	.option('--clear', "Clear the log, as the viewer's Clear button does")
	.option('--json', 'Output as JSON (for scripting)')
	.action(logs);

// Claude TUI canary - did the installed Claude Code pass a maestro-p turn?
program
	.command('claude-canary')
	.description(
		'Show whether the installed Claude Code passed the TUI canary (one real maestro-p turn the app runs after every Claude Code update); --run runs it now'
	)
	.option('--run', 'Run the canary now; exits 2 if Claude Code fails it')
	.option('--json', 'Output as JSON (for scripting)')
	.action(claudeCanary);

// Harness rules - signed Claude TUI dialog fixes the app downloads from
// runmaestro.ai, so a Claude Code dialog change is fixed without a release.
program
	.command('harness-rules')
	.description(
		'Signed Claude TUI dialog fixes downloaded from runmaestro.ai: status (setting, whether updates run and why, pack serial, rules applied for the installed Claude Code, last check), check (fetch now), enable, disable'
	)
	.addArgument(
		new Argument('[action]', 'What to do')
			.choices(['status', 'check', 'enable', 'disable'])
			.default('status')
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((action: HarnessRulesAction, options: { json?: boolean }) =>
		harnessRules(action, options)
	);

// Display / typography commands
//
// Addressed by SURFACE rather than by settings key: `settings set` can already
// write these twelve keys, but only if you know their names and the
// empty-string-means-inherit convention. These validate against the shared
// registry, so a scripted setup can put the app in a known typographic state.
registerSubcommands(
	program.command('display').description('View and manage typography (fonts, sizes, zoom)'),
	[
		{
			name: 'font [surface] [value]',
			description:
				'Get or set a surface font. Surfaces: interface, terminal, chat, filePreview, documentGraph, fileEditor. Pass "inherit" (or "inherit:terminal") to follow a root surface. Omit the surface to list all.',
			action: (
				surface: string | undefined,
				value: string | undefined,
				options: { json?: boolean }
			) => {
				if (!surface) displayFontList(options);
				else displayFont(surface, value, options);
			},
		},
		{
			name: 'size <surface> [value]',
			description:
				'Get or set a surface font size in px. Pass "inherit" to follow the interface size.',
			action: displayFontSize,
		},
		{
			name: 'zoom [level]',
			description: 'Get or set the global zoom applied to every surface (e.g. 125% or 1.25)',
			action: displayZoom,
		},
		{
			name: 'preset [name]',
			description:
				'Get the active typography preset, or reset every font and size to one (default | hacker)',
			action: displayPreset,
		},
		{
			name: 'heading [level]',
			description:
				'Get or set the font and size of a markdown heading level (h1-h6). Omit the level to list all six. Pass "default" to --font or --size to clear one field, or --reset to clear the level (or every level when none is named).',
			options: [
				[
					'--font <family>',
					'Font family for this level ("default" keeps the surrounding text font)',
				],
				['--size <px>', 'Size in px before zoom ("default" keeps the stylesheet size)'],
				['--reset', 'Restore the default style (one level, or all six when no level is named)'],
			],
			action: displayHeading,
		},
		{
			name: 'fonts',
			description: 'List the fonts bundled with Maestro (guaranteed available on any machine)',
			action: displayFontsCatalog,
		},
	],
	{ json: true }
);

// Settings commands
const settings = program.command('settings').description('View and manage Maestro configuration');
registerSubcommands(settings, [
	{
		name: 'list',
		description: 'List all settings with current values',
		options: [
			['--json', 'Output as JSON lines (for scripting)'],
			['-v, --verbose', 'Show descriptions for each setting (useful for LLM context)'],
			['--keys-only', 'Show only setting key names'],
			['--defaults', 'Show default values alongside current values'],
			['-c, --category <name>', 'Filter by category (e.g., appearance, shell, editor)'],
			['--show-secrets', 'Show sensitive values like API keys (masked by default)'],
		],
		action: settingsList,
	},
	{
		name: 'get <key>',
		description:
			'Get the value of a setting (supports dot-notation, e.g., encoreFeatures.directorNotes)',
		options: [
			['--json', 'Output as JSON (for scripting)'],
			['-v, --verbose', 'Show full details including description, type, and default'],
		],
		action: settingsGet,
	},
	{
		name: 'set <key> <value>',
		description: 'Set a setting value (auto-detects type: bool, number, JSON, string)',
		options: [
			['--json', 'Output as JSON (for scripting)'],
			['--raw <json>', 'Pass an explicit JSON value (bypasses auto type coercion)'],
		],
		action: settingsSet,
	},
	{
		name: 'reset <key>',
		description: 'Reset a setting to its default value',
		json: true,
		action: settingsReset,
	},
	{
		name: 'media-status',
		description: 'Report media tools available to this CLI process and allowed models as JSON',
		action: settingsMediaStatus,
	},
]);

// Agent-specific config subcommands
registerSubcommands(
	settings.command('agent').description('View and manage per-agent configuration'),
	[
		{
			name: 'list [agent-id]',
			description:
				'List provider configurations (all, or one provider type), or the settings of one agent when given an agent ID',
			options: [
				['--json', 'Output as JSON lines (for scripting)'],
				['-v, --verbose', 'Show descriptions for each config key'],
			],
			action: settingsAgentList,
		},
		{
			name: 'get <agent-id> <key>',
			description:
				'Get a provider config value, or one setting of an agent when given an agent ID (e.g. codexTransport)',
			options: [
				['--json', 'Output as JSON (for scripting)'],
				['-v, --verbose', 'Show full details including description'],
			],
			action: settingsAgentGet,
		},
		{
			name: 'set <agent-id> <key> <value>',
			description: 'Set an agent config value (auto-detects type)',
			options: [
				['--json', 'Output as JSON (for scripting)'],
				['--raw <json>', 'Pass an explicit JSON value (bypasses auto type coercion)'],
			],
			action: settingsAgentSet,
		},
		{
			name: 'reset <agent-id> <key>',
			description: 'Remove an agent config key',
			json: true,
			action: settingsAgentReset,
		},
	]
);

// Set theme command - switch the active theme live (ergonomic wrapper over the
// activeThemeId setting with validation + discovery).
withJson(
	program
		.command('set-theme [name-or-id]')
		.description('Switch the active Maestro theme (applies live). Use --list to see options.')
		.option('-l, --list', 'List available themes')
).action((nameOrId, options) => setTheme(nameOrId, options));

// Gloss command - how much light the app chrome catches (the themeGloss
// setting). Mirrors Settings -> Themes -> Surface Gloss. Prints the current
// level when called with no argument.
withJson(
	program
		.command('gloss [level]')
		.description(
			'Set the surface gloss level: off, sheen, strong or max (applies live). Omit the level to see the current one.'
		)
		.option('-l, --list', 'List the gloss levels and what each one does')
).action((level, options) => gloss(level, options));

// Theme commands - manage the user-configurable "Custom" theme palette
// (the customThemeColors / customThemeBaseId settings). Mirrors the in-app
// Custom Theme Builder; export files round-trip with the UI. Activate the
// result with "set-theme custom" (or the --activate flag on import/set).
registerSubcommands(
	program.command('theme').description('Manage the custom theme palette'),
	[
		{
			name: 'show',
			description: 'Print the current custom theme palette and base (reads from disk)',
			action: (options) => themeShow(options),
		},
		{
			name: 'export',
			description: 'Export the custom theme as portable JSON (stdout, or --file <path>)',
			options: [['-f, --file <path>', 'Write the theme JSON to this file instead of stdout']],
			action: (options) => themeExport(options),
		},
		{
			name: 'import <file>',
			description: 'Import a theme JSON file, apply it live, and activate it',
			options: [['--no-activate', 'Save the palette without switching to the Custom theme']],
			action: (file, options) => themeImport(file, options),
		},
		{
			name: 'set [assignments...]',
			description: 'Set custom theme colors (key=value, e.g. accent=#ff0000) and/or re-base',
			options: [
				['-b, --base <id>', 'Initialize from a built-in theme before applying overrides'],
				['-a, --activate', 'Switch to the Custom theme after applying'],
			],
			action: (assignments, options) => themeSet(assignments, options),
		},
	],
	{ json: true }
);

// Encore commands - list and toggle the optional features on Settings > Plugins
// (applies live). Always visible: it is how a hidden feature is turned on.
registerSubcommands(
	program
		.command('encore')
		.description('List and toggle the optional features on Settings > Plugins'),
	[
		{
			name: 'list',
			description: 'List the optional features and whether each is on',
			action: (options) => encoreList(options),
		},
		{
			name: 'enable <feature>',
			description:
				'Turn a feature on (any id from `encore list`, e.g. computerHistory or groups-plus)',
			action: (feature, options) => encoreSet(feature, true, options),
		},
		{
			name: 'disable <feature>',
			description: 'Turn a feature off',
			action: (feature, options) => encoreSet(feature, false, options),
		},
	],
	{ json: true }
);

// Computer History - local record of what the user saw and typed (Encore-gated,
// off by default). Reads come from disk and work with the app closed; writes go
// to the running app's ComputerHistoryService. Captured content is untrusted.
const computerHistory = encoreCommand(
	program,
	'computer-history',
	'computerHistory',
	encoreFlags
).description(
	'Computer History: query what the user saw and typed across apps (local, untrusted content)'
);

registerSubcommands(
	computerHistory,
	[
		{
			name: 'status',
			description: 'Show whether recording is on, permission state, and store size',
			action: (options) => computerHistoryStatus(options),
		},
		{
			name: 'list',
			description: 'List recorded 15-minute segments in a time range',
			options: [
				['--since <time>', 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 2h)'],
				['--until <time>', 'End (default now)'],
				['--app <id>', 'Only segments that include this app id'],
			],
			action: (options) => computerHistoryList(options),
		},
		{
			name: 'query',
			description: 'Search recorded events (text, selections, snapshots, app and window changes)',
			options: [
				['--since <time>', 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1h)'],
				['--until <time>', 'End (default now)'],
				{
					flags: '--app <id>',
					description: 'App id or name (comma list or repeat)',
					repeatable: true,
				},
				{
					flags: '--kind <kind>',
					description: 'text | selection | snapshot | app | window (comma list or repeat)',
					repeatable: true,
				},
				['--grep <regex>', 'Case-insensitive regex over text, titles, URLs, and labels'],
				['--limit <n>', 'Most recent N matches (default 200)'],
				['--drafts', 'Keep text commits a later commit in the same field supersedes'],
			],
			action: (options) => computerHistoryQuery(options),
		},
		{
			name: 'apps',
			description: 'Apps used in a time range, by foreground time and event count',
			options: [
				['--since <time>', 'Start (default 1d)'],
				['--until <time>', 'End (default now)'],
				['--by-window', 'One entry per 15-minute window, newest first, with its apps'],
			],
			action: (options) => computerHistoryApps(options),
		},
		{
			name: 'digests',
			description: 'List 15-minute digests and 6-hour roll-ups (agent-written, untrusted content)',
			options: [
				['--since <time>', 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1d)'],
				['--until <time>', 'End (default now)'],
				['--kind <kind>', '15m | 6h (default both)'],
				[
					'--grep <regex>',
					'Case-insensitive regex over each digest summary (literal when invalid)',
				],
			],
			action: (options) => computerHistoryDigests(options),
		},
		{
			name: 'pause',
			description: 'Pause recording (until resumed, or for a duration)',
			options: [['--for <duration>', 'Pause for 30m, 2h, 1d, 1w (default: until resumed)']],
			action: (options) => computerHistoryPause(options),
		},
		{
			name: 'resume',
			description: 'Resume recording',
			action: (options) => computerHistoryResume(options),
		},
	],
	{ json: true }
);

registerSubcommands(
	computerHistory
		.command('rules')
		.description('Which apps are recorded (exclude or include mode) and domains never recorded'),
	[
		{
			name: 'list',
			description: 'Show the app mode and user rules (built-in exclusions always apply)',
			action: (options) => computerHistoryRulesList(options),
		},
		{
			name: 'mode [mode]',
			description:
				'Show or set the app mode: exclude (record every app except ignored ones) or include (record only the record-only list)',
			action: (mode, options) => computerHistoryRulesMode(mode, options),
		},
		{
			name: 'add',
			description:
				'Never record an app or a domain (and its subdomains); with --include, add an app to the record-only list',
			options: [
				['--app <id>', 'App id or exact name: macOS bundle id, Windows exe name, Linux desktop id'],
				['--domain <domain>', 'Domain, e.g. bank.example.com'],
				['--include', 'Add the app to the record-only list used in include mode'],
			],
			action: (options) => computerHistoryRulesAdd(options),
		},
		{
			name: 'remove <id>',
			description: 'Remove a rule by id (or by its app id / domain)',
			options: [['--include', 'When removing by value, remove it from the record-only list']],
			action: (id, options) => computerHistoryRulesRemove(id, options),
		},
	],
	{ json: true }
);

registerSubcommands(
	computerHistory,
	[
		{
			// Deleting a recording takes a footprint away, so it still runs with the feature switched off.
			name: 'clear',
			description: 'Delete recorded history: everything since a time, or all of it',
			options: [
				['--since <time>', 'Delete what was recorded since: 30m, 2h, 1d, 1w, ISO-8601'],
				['--all', 'Delete all recorded history (settings and rules stay)'],
			],
			wrap: allowWhileEncoreOff,
			action: (options) => computerHistoryClear(options),
		},
		{
			name: 'enable-accessibility',
			description:
				'macOS: show the Accessibility prompt. Linux: turn on the desktop accessibility bus. Windows: not needed',
			action: (options) => computerHistoryEnableAccessibility(options),
		},
		{
			name: 'config',
			description: 'Show settings, or change them with the flags below',
			options: [
				['--retention-days <n>', 'Keep this many days (default 90)'],
				['--max-gb <n>', 'Keep at most this many GB (default 25)'],
				['--snapshots <on|off>', 'Record visible window text snapshots'],
				[
					'--skip-private-windows <on|off>',
					'Never record private / incognito browser windows (default on)',
				],
				['--digests <on|off>', 'Have an agent write 15-minute digests (off by default)'],
				['--digest-agent <id>', 'Agent that writes digests (empty string clears it)'],
				[
					'--digest-rollup <on|off>',
					'Also write 6-hour roll-ups from the 15-minute digests (default on)',
				],
			],
			action: (options) => computerHistoryConfig(options),
		},
	],
	{ json: true }
);

// Pianola - the autonomous manager agent (Encore-gated, off by default).
const pianola = encoreCommand(program, 'pianola', 'pianola', encoreFlags).description(
	'Pianola manager agent: watch tabs, auto-answer or escalate per your rules'
);

registerSubcommands(
	pianola,
	[
		{
			name: 'resolve <id>',
			description: 'Resolve a persisted manager handoff or founder ask after revalidation',
			options: [
				['--answer <text>', 'Answer the requesting agent exactly once'],
				['--escalation <text>', 'Ask the human to decide, with a concrete recommendation'],
				['--option <text>', 'Resolve a founder ask with this option'],
				['--note <text>', 'Add a note to a founder-ask resolution'],
				['--background', 'Preserve the active agent and tab'],
			],
			json: 'Output as JSON',
			action: (id, options) =>
				options.option !== undefined
					? pianolaResolve(id, options)
					: pianolaResolveDecision(id, options),
		},
		{
			name: 'watch-scope <scope-id>',
			description: 'Run one registered agent/group selection under the native supervisor',
			options: [
				['--once', 'Run one bounded scope cycle and exit'],
				['--dry-run', 'Classify and record without sending answers'],
			],
			json: 'Output cycle status as JSON',
			action: (scopeId, options) => pianolaWatchScope(scopeId, options),
		},
		{
			name: 'watch <tab-id>',
			description: 'Watch a desktop tab and act on awaiting-input prompts per your rules',
			options: [
				['--agent <agent-id>', 'Agent id to dispatch answers to (defaults to the tab owner)'],
				['--interval <seconds>', 'Polling interval in seconds (default 5)'],
				[
					'--idle-hours <hours>',
					'Stop watching after this many hours with no tab activity (default 6, 0 = never)',
				],
				['--dry-run', 'Classify and record decisions but never send a message'],
				['--once', 'Run a single iteration instead of looping'],
			],
			json: 'Reserved for scripting; affects the disabled-feature error only',
			action: (tabId, options) => pianolaWatch(tabId, options),
		},
		{
			name: 'rules',
			description: 'List the configured Pianola rules',
			action: (options) => pianolaRules(options),
		},
		{
			name: 'add-rule',
			description:
				'Add a Pianola rule (how the manager agent turns a conversation into a durable rule)',
			options: [
				['--scope <scope>', 'global | project | tab (default global)'],
				['--scope-id <id>', 'Project path (scope project) or tab id (scope tab)'],
				['--action <action>', 'auto_answer | escalate | ignore (required)'],
				['--answer <text>', 'Reply text (required for auto_answer)'],
				['--max-risk <risk>', 'Only fire when risk is at most: low | medium | high'],
				['--kinds <list>', 'Comma list of signal kinds: question,blocked,none'],
				['--topic-includes <list>', 'Comma list of case-insensitive topic substrings'],
				['--priority <n>', 'Lower runs first (default 100)'],
				['--description <text>', 'Human-readable description'],
				['--disabled', 'Create the rule disabled'],
			],
			action: (options) => pianolaAddRule(options),
		},
		{
			name: 'learn',
			description:
				'Crawl installed CLI transcripts into a labeled decision corpus (Claude Code, Codex, Grok CLI)',
			options: [
				[
					'--agent <list>',
					'Comma list of agents to crawl: claude-code, codex, grok (default claude-code,codex)',
				],
				['--limit <n>', 'Max sessions per agent, newest first (default 300)'],
				['--since <date>', 'Only crawl transcripts modified on/after this date (e.g. 2026-06-01)'],
				[
					'--project <substr>',
					'Only keep decisions from sessions whose path contains this substring',
				],
				['--exclude <substr>', 'Drop decisions from sessions whose path contains this substring'],
				[
					'--max-pairs <n>',
					'Max decision pairs to print inline when --out is not used (default 200)',
				],
				['--out <file>', 'Write the full corpus JSON to a file instead of stdout'],
			],
			json: 'Compact JSON output (for scripting)',
			action: (options) => pianolaLearn(options),
		},
		{
			name: 'profile',
			description: 'Read a learned decision profile (per-project with --project, else global)',
			options: [
				['--project <path>', 'Project path to read the profile for (falls back to global)'],
			],
			action: (options) => pianolaProfile(options),
		},
		{
			name: 'set-profile',
			description: 'Save a learned decision profile from --file or stdin (per-project or global)',
			options: [
				['--project <path>', 'Project path this profile is for (omit for the global profile)'],
				['--file <path>', 'Read the profile markdown from this file (else reads stdin)'],
				['--pair-count <n>', 'How many decision pairs this profile was synthesized from'],
			],
			action: (options) => pianolaSetProfile(options),
		},
		{
			name: 'memory [action] [value...]',
			description: 'Backfill and retrieve evidence-backed user and project memory',
			options: [
				['--project <path>', 'Project scope'],
				['--provider <id>', 'Historical provider for a custom root'],
				['--root <path>', 'Custom account/data root'],
				['--mine', 'Explicitly attribute selected pools to your human-authored history'],
				['--mode <mode>', 'local, cli, hosted, or batch'],
				['--cli-provider <id>', 'Installed Maestro CLI to use for extraction'],
				['--hosted-provider <id>', 'Hosted extraction provider: openai or nan'],
				['--model <model>', 'Extraction model'],
				['--endpoint <url>', 'Loopback local extraction endpoint'],
				['--qualify-model <model>', 'Recall qualification model (default: qwen3:8b)'],
				['--qualify-provider <id>', 'Recall qualification provider: local or hosted'],
				['--qualify-endpoint <url>', 'Qualification endpoint (loopback for local)'],
				['--rerank-model <model>', 'Hosted recall reranker model (default: rerank)'],
				['--rerank-endpoint <url>', 'Hosted reranker endpoint'],
				['--tokens <n>', 'Total token cap including reservations'],
				['--dollars <n>', 'Total cost cap including reservations'],
				['--exclude <paths...>', 'Exclude absolute roots/projects/files before reads'],
				['--consent-hosted', 'Consent to off-device processing of selected excerpts'],
				['--ongoing', 'Continue incremental learning after backfill completes'],
				['--no-ongoing', 'Stop after the current backfill completes'],
				['--kind <kind>', 'preference, project, decision, episode, commitment, or context'],
				['--history', 'List-only: browse all lifecycle statuses and dates'],
				[
					'--intent <mode>',
					'Recall: current, as-of, previous, proposed, contested, or history (default: current; --qualify may infer)',
				],
				['--at <date>', 'Required instant for --intent as-of'],
				['--qualify', 'Opt into slower, fallible local model review; not a correctness guarantee'],
				['--rerank', 'Opt into hosted reranking; sends the question and shortlisted assertions'],
				['--out <file>', 'Write JSON output to a file'],
			],
			json: 'JSON output',
			action: (action, values, options) => pianolaMemory(action ?? 'status', values ?? [], options),
		},
		{
			name: 'log',
			description: 'Show recent Pianola decisions from the audit log',
			options: [['--limit <n>', 'Maximum number of records to show (default 20)']],
			action: (options) => pianolaLog(options),
		},
	],
	{ json: true }
);

registerSubcommands(
	pianola.command('program').description('Manage product programs'),
	[
		{
			name: 'apply',
			options: [
				{ flags: '--file <path>', description: 'YAML or JSON program manifest', required: true },
			],
			action: (options) => pianolaProgramApply(options),
		},
		{ name: 'list', action: (options) => pianolaProgramList(options) },
		{ name: 'show <id>', action: (id, options) => pianolaProgramShow(id, options) },
		{ name: 'pause <id>', action: (id, options) => pianolaProgramStatus(id, 'paused', options) },
		{ name: 'resume <id>', action: (id, options) => pianolaProgramStatus(id, 'active', options) },
	],
	{ json: 'Output as JSON' }
);

registerSubcommands(pianola, [
	{
		name: 'escalate',
		options: [
			{ flags: '--title <text>', required: true },
			{ flags: '--detail <text>', required: true },
			['--program <id>'],
			['--agent <id>'],
			['--tab <id>'],
			['--severity <level>'],
			['--requested-action <text>'],
			['--distinct'],
			['--json'],
		],
		action: (options) => pianolaEscalate(options),
	},
	{ name: 'needs-me', options: [['--json']], action: (options) => pianolaNeedsMe(options) },
	{
		name: 'dismiss <askId>',
		options: [['--json']],
		action: (askId, options) => pianolaDismiss(askId, options),
	},
	{ name: 'brief', options: [['--json']], action: (options) => pianolaBrief(options) },
]);

// Pianola plan - author and inspect task DAGs the orchestrator runs.
registerSubcommands(
	pianola.command('plan').description('Author and inspect Pianola task plans (DAGs)'),
	[
		{
			name: 'set',
			description: 'Save a plan from --file or piped stdin (validated before write)',
			options: [['--file <path>', 'Read the plan JSON from this file (else reads stdin)']],
			action: (options) => pianolaPlanSet(options),
		},
		{
			name: 'revise <planId> <taskId>',
			description: 'Revise a reviewed or failed task and queue it again without replacing its plan',
			options: [
				{
					flags: '--prompt <text>',
					description: 'Corrected implementation instructions; validation stays unchanged',
					required: true,
				},
			],
			action: (planId, taskId, options) => pianolaPlanRevise(planId, taskId, options),
		},
		{
			name: 'skip <planId> <taskId>',
			description: 'Skip a failed task while keeping its dependents blocked',
			action: (planId, taskId, options) => pianolaPlanSkip(planId, taskId, options),
		},
		{
			name: 'list',
			description: 'List saved plans with a progress summary',
			action: (options) => pianolaPlanList(options),
		},
		{
			name: 'show <planId>',
			description: 'Show one plan: its tasks, statuses, and dependencies',
			action: (planId, options) => pianolaPlanShow(planId, options),
		},
	],
	{ json: true }
);

registerSubcommands(
	pianola,
	[
		{
			name: 'orchestrate <planId>',
			description: 'Run a saved plan to completion, dispatching tasks as their dependencies finish',
			options: [
				['--interval <seconds>', 'Polling interval in seconds (default 5)'],
				['--concurrency <n>', 'Max tasks running at once (default 3)'],
				['--once', 'Run a single iteration instead of looping'],
			],
			action: (planId, options) => pianolaOrchestrate(planId, options),
		},
		{
			name: 'validate <planId> <taskId>',
			description: 'Run the task validation oracle in the sandbox and append its Agent Run check',
			action: (planId, taskId, options) => pianolaValidate(planId, taskId, options),
		},
		{
			name: 'program-loop <programId>',
			options: [
				['--interval <seconds>', 'Polling interval (default 120)'],
				['--once', 'Perform one tick and exit'],
			],
			json: 'Output as JSON',
			action: (programId, options) => pianolaProgramLoop(programId, options),
		},
	],
	{ json: true }
);

// Pianola supervise - register background targets the desktop keeps alive
// (restart on crash, relaunch on app start, visible health). These write the
// shared supervisor store; the running app reconciles within ~1s.
registerSubcommands(
	pianola
		.command('supervise')
		.description(
			'Register desktop-supervised watchers and orchestrations (survive crashes/restarts)'
		),
	[
		{
			name: 'scope',
			description:
				'Configure or reconcile an owner-authorized agent/group selection through the desktop host',
			options: [
				{ flags: '--manager <agent-id>', description: 'Manager agent id', required: true },
				{ flags: '--label <label>', description: 'Selection label', required: true },
				['--id <scope-id>', 'Existing owner-authorized selection id'],
				['--agents <ids>', 'Comma-separated agent IDs'],
				['--groups <ids>', 'Comma-separated group IDs'],
				['--exclude <ids>', 'Comma-separated excluded agent IDs'],
				[
					'--future-local-agents',
					'Include future local agents (requires --id or --request-owner-approval)',
				],
				[
					'--request-owner-approval',
					'Request one native owner confirmation for this exact configuration',
				],
				['--enable', 'Request an enabled new scope (requires --request-owner-approval)'],
			],
			json: 'Output as JSON',
			action: (options) => pianolaSuperviseScope(options),
		},
		{
			name: 'watch <tabId>',
			description: 'Register a supervised tab watcher the desktop keeps alive',
			options: [
				['--agent <agent-id>', 'Agent id to dispatch answers to (required)'],
				['--interval <seconds>', 'Polling interval in seconds (default 5)'],
				[
					'--idle-hours <hours>',
					'Retire the watcher after this many hours with no tab activity (default 6, 0 = never)',
				],
			],
			action: (tabId, options) => pianolaSuperviseWatch(tabId, options),
		},
		{
			name: 'orchestrate <planId>',
			description: 'Register a supervised plan orchestration the desktop keeps alive',
			options: [
				['--concurrency <n>', 'Max tasks running at once (default 3)'],
				['--interval <seconds>', 'Polling interval in seconds (default 5)'],
			],
			action: (planId, options) => pianolaSuperviseOrchestrate(planId, options),
		},
		{
			name: 'program <programId>',
			options: [['--interval <seconds>', 'Polling interval (default 120)']],
			json: 'Output as JSON',
			action: (programId, options) => pianolaSuperviseProgram(programId, options),
		},
		{
			name: 'list',
			description: 'List registered supervised targets',
			options: [['--live', 'Read worker and coverage status from the desktop host']],
			action: (options) => pianolaSuperviseList(options),
		},
		{
			name: 'remove <id>',
			description: 'Unregister a supervised target by id (the desktop stops its child)',
			action: (id, options) => pianolaSuperviseRemove(id, options),
		},
		{
			name: 'enable <id>',
			description: 'Enable a supervised target by id',
			action: (id, options) => pianolaSuperviseSetEnabled(id, true, options),
		},
		{
			name: 'disable <id>',
			description: 'Disable a supervised target by id (the desktop stops its child)',
			action: (id, options) => pianolaSuperviseSetEnabled(id, false, options),
		},
	],
	{ json: true }
);

// Prompts command - read Maestro's bundled or user-customized system prompts.
// Designed for agent self-fetch: parent prompts reference includes via `{{REF:_name}}`
// and the agent retrieves the full content on demand with `prompts get _name`.
const prompts = program.command('prompts').description('Read Maestro system prompts');

prompts
	.command('list')
	.description('List all known prompt ids with descriptions')
	.option('--json', 'Output as JSON (for scripting)')
	.action(promptsList);

prompts
	.command('get <id>')
	.description('Print a prompt by id (honors user customizations from Settings → Maestro Prompts)')
	.option('--json', 'Output as JSON object with metadata + content')
	.action(promptsGet);

// Gist commands - publish agent session transcripts to GitHub gists via the
// running Maestro desktop app. Grouped as a subcommand so we can add more gist
// operations (list, show, delete, etc.) later.
const gist = program.command('gist').description('Publish session context to GitHub gists');

gist
	.command('create <agent-id>')
	.description(
		"Publish an agent's session transcript as a GitHub gist (requires running Maestro app)"
	)
	.option('-d, --description <text>', 'Gist description')
	.option('-p, --public', 'Create a public gist (default: private)')
	.option(
		'-s, --session <id>',
		"Publish one provider session's transcript (from `send -s <id>`) instead of the agent's open desktop tabs"
	)
	.action(gistCreate);

// Notify commands - surface notifications in the Maestro desktop app
const notify = program
	.command('notify')
	.description('Show notifications in the Maestro desktop app');

notify
	.command('toast <title> <message>')
	.description('Show a toast notification (queued, click X or icon to dismiss)')
	.option('-c, --color <color>', 'green | yellow | orange | red | theme (default: theme)')
	.option(
		'-t, --timeout <seconds>',
		'Auto-dismiss after N seconds (range: (0, 60]; omitted = app default)'
	)
	.option(
		'--dismissible',
		'Sticky toast - no auto-dismiss; user must click to close. Cannot combine with --timeout'
	)
	.option('-a, --agent <id>', 'Associate with an agent so clicking jumps to it')
	.option(
		'--source-agent <label>',
		'Label shown in the toast header identifying which agent/pipeline fired it. Store-independent, so it shows even for cron/watchdog toasts. Wins over the name resolved from --agent; pair with --agent to also get click-to-jump'
	)
	.option(
		'--tab <id>',
		'AI tab ID within the agent - clicking jumps to that tab (requires --agent)'
	)
	.option(
		'--action-url <url>',
		'Inline link rendered beneath the message body (opens in browser when clicked)'
	)
	.option('--action-label <text>', 'Label for --action-url (defaults to the URL itself)')
	.option(
		'--open-file <path>',
		'On click, switch to the agent and open this file in its File Preview pane (requires --agent; mutually exclusive with the other --open-* flags)'
	)
	.option(
		'--open-terminal [tab]',
		'On click, switch to the agent and focus a terminal tab. Optional value is a tab id or name; bare uses the active terminal tab (requires --agent)'
	)
	.option(
		'--open-browser <url>',
		'On click, open this URL in a new in-app browser tab on the agent (requires --agent)'
	)
	.option(
		'--open-browser-tab <id>',
		'On click, focus this existing in-app browser tab (the id `open-browser` printed; requires --agent)'
	)
	.option(
		'--open-url <url>',
		'On click, open this URL in the system browser (opens outside Maestro; use --open-browser for an in-app tab)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(notifyToast);

const inbox = notify
	.command('inbox')
	.description('Read and manage the desktop notification center history');
inbox
	.command('list')
	.description('List retained notifications with stable IDs')
	.option('--unread', 'Only list unread entries')
	.option('--json', 'Output as JSON')
	.action((options) => notificationInbox({ action: 'list', unread: options.unread }, options));
for (const action of ['open', 'close', 'read-all', 'clear', 'collapse'] as const) {
	inbox
		.command(action)
		.description(
			{
				open: 'Open the notification center',
				close: 'Close the notification center',
				'read-all': 'Mark every history entry read',
				clear: 'Clear retained history',
				collapse: 'Collapse expanded notification details',
			}[action]
		)
		.option('--json', 'Output as JSON')
		.action((options) => notificationInbox({ action }, options));
}
inbox
	.command('dismiss [id]')
	.description('Dismiss one notification or all visible toasts and mark their entries read')
	.option('--json', 'Output as JSON')
	.action((id, options) => notificationInbox({ action: 'dismiss', id }, options));
for (const action of ['read', 'activate', 'link', 'detail'] as const) {
	inbox
		.command(`${action} <id>`)
		.description(
			{
				read: 'Mark one notification read',
				activate: 'Run a notification body action',
				link: 'Open a notification inline link',
				detail:
					'Expand full notification details in the inbox (requires notificationCenterDetails)',
			}[action]
		)
		.option('--json', 'Output as JSON')
		.action((id, options) => notificationInbox({ action, id }, options));
}

notify
	.command('flash <message>')
	.description('Show a center-screen flash (momentary, exclusive - replaces any active flash)')
	.option('-c, --color <color>', 'green | yellow | orange | red | theme (default: theme)')
	.option('-D, --detail <text>', 'Optional second line shown beneath the message')
	.option('-t, --timeout <seconds>', 'Auto-dismiss after N seconds (range: (0, 5]; default 1.5)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(notifyFlash);

registerSubcommands(
	program
		.command('profiling')
		.description(
			'Start/stop a Chromium performance capture in the desktop app (for perf iteration)'
		),
	[
		{
			name: 'start',
			description: 'Begin a performance capture (no-ops if one is already recording)',
			action: profilingStart,
		},
		{
			name: 'stop',
			description: 'Stop the capture and write the compressed .zip bundle to --output',
			options: [
				{
					flags: '-o, --output <path>',
					description:
						'Destination .zip path (absolute or relative to cwd; ~ expanded). Parent dirs are created.',
					required: true,
				},
			],
			action: profilingStop,
		},
		{
			name: 'status',
			description: 'Report whether a capture is currently recording',
			action: profilingStatus,
		},
	],
	{ json: true }
);

// MaestroRun commands (macOS only) - install the signed launcher that holds
// Full Disk Access for scheduled scripts, and walk the grant. Each verb is the
// same action as the matching button on the MaestroRun tile in Settings.
registerSubcommands(
	encoreCommand(program, 'maestro-run', 'maestroRun', encoreFlags).description(
		'MaestroRun (macOS): install the launcher and grant it Full Disk Access for scheduled scripts'
	),
	[
		{
			name: 'status',
			description: 'Re-check the launcher: installed version, signature, and Full Disk Access',
			options: [['--check-latest', 'Also ask GitHub for the newest release']],
			action: (options) => maestroRun('status', options),
		},
		{
			name: 'install',
			description:
				'Download, verify, and install the newest MaestroRun release for this Mac (or update it)',
			action: (options) => maestroRun('install', options),
		},
		{
			name: 'grant',
			description:
				'Open System Settings on the Full Disk Access list and watch for the switch (the user flips it)',
			options: [['--reveal', 'Also show MaestroRun.app in Finder, for dragging into the list']],
			action: (options) => maestroRun('grant', options),
		},
	],
	{ json: true }
);

// Dataview commands - run the Dataview queries of a note the way File Preview
// renders them. Every verb reaches the running app's DataviewService, the same
// one the preview queries. Hidden and refused while the Dataview Encore Feature
// is off.
const dataviewCmd = encoreCommand(program, 'dataview', 'dataview', encoreFlags).description(
	"Dataview: run a note's Dataview queries, manage the vault index, and choose the vaults DataviewJS trusts"
);

registerSubcommands(
	dataviewCmd,
	[
		{
			name: 'query <file>',
			description:
				"Run a note's dataview blocks with `this` bound to the note (DataviewJS blocks are desktop-only)",
			options: [
				[
					'--block <n>',
					'Run only the n-th dataview block (1-based; dataviewjs fences not counted)',
				],
				['--agent <id>', 'Agent the note belongs to (default: the agent whose folder holds it)'],
			],
			action: (file, options) => dataviewQuery(file, options),
		},
		{
			name: 'eval <file> <dql>',
			description:
				'Run an ad-hoc DQL query with `this` bound to the note; start with = for an inline expression',
			options: [
				['--agent <id>', 'Agent the note belongs to (default: the agent whose folder holds it)'],
			],
			action: (file, dql, options) => dataviewEval(file, dql, options),
		},
	],
	{ json: true }
);

registerSubcommands(
	dataviewCmd.command('index').description('Inspect or rebuild the Dataview index of a vault'),
	[
		{
			name: 'status [root]',
			description:
				'Show the open vault indexes, or one vault root (pages, revision, watcher, cache)',
			action: (root, options) => dataviewIndexStatus(root, options),
		},
		{
			name: 'rebuild <root>',
			description: "Drop a vault root's index cache and index it again from scratch",
			action: (root, options) => dataviewIndexRebuild(root, options),
		},
	],
	{
		beforeOptions: (cmd) =>
			cmd.option('--agent <id>', 'Agent whose SSH remote holds the root (default: a local root)'),
		json: true,
	}
);

registerSubcommands(
	dataviewCmd,
	[
		{
			name: 'trust <root>',
			description: 'Trust a vault root: its DataviewJS blocks run in the sandbox without asking',
			action: (root, options) => dataviewTrust(root, options),
		},
		{
			name: 'untrust <root>',
			description: 'Stop trusting a vault root: its DataviewJS blocks ask before they run',
			action: (root, options) => dataviewUntrust(root, options),
		},
		{
			name: 'trusted',
			description: 'List the vault roots whose DataviewJS blocks run without asking',
			action: (options) => dataviewTrusted(options),
		},
	],
	{ json: true }
);

// Maestro Crew commands - live FlashMob stage, UML diagrams, audited persona
// dossiers, 5-horizon spotlights, banter, and One-Click Setup. Hidden and
// refused while `encoreFeatures.crew` is off.
registerCrewCommands(program, encoreFlags);

// SQLite commands - read a database the way the file preview's SQLite viewer
// shows it. The app opens the file read-only and answers with the viewer's own
// functions, so the app must be running.
registerSubcommands(
	program
		.command('sqlite')
		.description('SQLite: inspect a database the way the file preview shows it (read-only)'),
	[
		{
			name: 'info <path>',
			description:
				"Show a SQLite database's page size and count, free pages, encoding, journal mode, user_version, and application_id, and optionally check its integrity",
			options: [
				[
					'--check <mode>',
					'Also check integrity: quick (PRAGMA quick_check) or full (PRAGMA integrity_check, slower); exits 1 when problems are found',
				],
			],
			action: (file, options) => sqliteInfo(file, options),
		},
		{
			name: 'tables <path>',
			description:
				'List the tables, views, indexes, and triggers in a SQLite database, with row counts and sizes',
			options: [
				[
					'--internal',
					'Also list internal objects (sqlite_sequence, autoindexes, FTS shadow tables)',
				],
			],
			action: (file, options) => sqliteTables(file, options),
		},
		{
			name: 'schema <path> <object>',
			description:
				"Show a table's or view's columns (type, affinity, nullability, default, primary key, foreign keys), an index's key columns, and the object's CREATE SQL",
			options: [
				[
					'--kind <kind>',
					'Pick table, view, index, or trigger when a trigger shares a name with another object',
				],
			],
			action: (file, object, options) => sqliteSchema(file, object, options),
		},
		{
			name: 'rows <path> <object>',
			description:
				"Show one window of a table's or view's rows, paged with LIMIT/OFFSET and optionally filtered and sorted in SQLite",
			configure: (cmd) =>
				withSqlitePageOptions(cmd)
					.option(
						'--sort <column>',
						'Sort by this column (server side, ties broken by rowid or primary key)'
					)
					.option('--desc', 'Sort descending (needs --sort)')
					.option(
						'--filter <expr>',
						'Filter rows in SQLite, in the viewer\'s filter language (e.g. "status = active and price > 100", or a bare word to search every column)'
					),
			action: (file, object, options) => sqliteRows(file, object, options),
		},
		{
			name: 'count <path> <object>',
			description:
				"Count a table's or view's rows, or the rows a filter matches, the way the viewer's footer counts them",
			options: [
				[
					'--filter <expr>',
					"Count only the rows this filter matches, in the viewer's filter language",
				],
			],
			action: (file, object, options) => sqliteCount(file, object, options),
		},
		{
			name: 'blob <path> <object> <column>',
			description:
				"Save one BLOB cell to a file, whole, the way the viewer's record view saves it (the database is not changed)",
			options: [
				['--rowid <id>', "The row, by rowid (`sqlite rows --json` lists each row's rowid)"],
				[
					'--offset <n>',
					'The row, by position: what `sqlite rows --offset <n> --limit 1` shows with the same --sort and --filter',
				],
				['--sort <column>', 'Order used to place --offset (as for `sqlite rows`)'],
				['--desc', 'Sort descending (needs --sort)'],
				['--filter <expr>', 'Filter used to place --offset (as for `sqlite rows`)'],
				{
					flags: '--output <file>',
					description: 'File to write; replaced if it exists',
					required: true,
				},
			],
			action: (file, object, column, options) => sqliteBlob(file, object, column, options),
		},
		{
			name: 'query <path> <sql>',
			description:
				"Run one read-only statement (SELECT, WITH, VALUES, EXPLAIN, or a read PRAGMA) the way the viewer's Query mode runs it, and show a window of its result; a statement that would write is refused unless --enable-editing, and an error points at the line and token it is about",
			options: [
				{
					flags: '--param <name=value>',
					description:
						'Bind a parameter (`?1`, `:id`, or `id`) as TEXT (repeatable); values are bound, never spliced into the SQL',
					repeatable: true,
				},
				{
					flags: '--param-number <name=value>',
					description: 'Bind a parameter as a number (repeatable)',
					repeatable: true,
				},
				{
					flags: '--param-null <name>',
					description: 'Bind a parameter as NULL (repeatable)',
					repeatable: true,
				},
				[
					'--plan',
					"Show the statement's EXPLAIN QUERY PLAN as a tree instead of its rows (full scans, index searches, temporary sorts); nothing is read from the tables",
				],
			],
			configure: (cmd) =>
				withSqlitePageOptions(cmd, {
					offsetDesc: 'Result rows to skip (not with --plan or --output)',
					limitDesc: 'Rows to show (at most 1000; not with --plan or --output)',
				})
					.option(
						'--output <file>',
						"Write EVERY row to this file instead, whole (Query mode's Export): CSV, or JSON Lines for a .jsonl / .ndjson name; the app writes it"
					)
					.option(
						'--format <format>',
						'Export format: csv or jsonl (default: from the --output name)'
					)
					.option(
						'--enable-editing',
						"Lift the read-only assertion for this one run, as the viewer's Enable editing does in Query mode: a statement that changes the database (INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, ...) runs once in a transaction of its own, the session's first change backing the file up beside itself first. ATTACH, DETACH, VACUUM INTO, and BEGIN/COMMIT stay refused"
					)
					.option(
						'--dry-run',
						"With --enable-editing, Query mode's Dry run: say what kind of statement it is and what it would change, then change nothing. A write is tried once in a transaction and rolled back (no backup); a read is not run; VACUUM and a writing PRAGMA are not tried"
					),
			action: (file, sql, options) => sqliteQuery(file, sql, options),
		},
		{
			name: 'history <path>',
			description:
				"List the statements run against a database, newest first, as the viewer's Query mode History rail shows them (runs from the viewer and from `sqlite query` alike)",
			options: [
				['--forget <id>', 'Forget one entry, by its id or the start of it the listing shows'],
				['--clear', "Forget the database's whole query history"],
			],
			action: (file, options) => sqliteHistory(file, options),
		},
		{
			name: 'log <path>',
			description:
				'List every write made to a database through Maestro, newest first, as the viewer\'s Log shows it: cell edits, inserts, deletes, Undo, Query-mode writes, and transactions, from the viewer and from this CLI alike. Answers "what did I just do to this database"',
			options: [
				['--limit <n>', 'Writes to show, newest first', '20'],
				['--clear', "Forget the database's whole statement log"],
			],
			action: (file, options) => sqliteLog(file, options),
		},
		{
			name: 'set <path> <table> <column>',
			description:
				"Change one cell the way the viewer's table view does: one parameterised UPDATE of the row named by its rowid or primary key. Writes to the database, so it needs --enable-editing; the session's first change backs the file up beside itself first",
			configure: (cmd) =>
				withSqliteRowKeyOptions(cmd)
					.option(
						'--value <text>',
						'The new value, bound as TEXT (the column affinity converts it)'
					)
					.option('--value-number <n>', 'The new value, bound as a number')
					.option('--null', 'Set the cell to NULL')
					.option(
						'--if-version <version>',
						"Change nothing unless the row still has this version (`sqlite rows --json` lists each row's `rowVersions`), so a change made since you read it is never overwritten"
					)
					.option('--enable-editing', SQLITE_ENABLE_EDITING_DESC),
			action: (file, table, column, options) => sqliteSet(file, table, column, options),
		},
		{
			name: 'insert <path> <table>',
			description:
				"Add one row the way the viewer's Insert row does: one parameterised INSERT, columns not given taking their DEFAULT; a NOT NULL, UNIQUE, CHECK, or FOREIGN KEY failure is reported in SQLite's words. Writes to the database, so it needs --enable-editing; the session's first change backs the file up beside itself first",
			options: [
				{
					flags: '--value <column=value>',
					description:
						'A column value, bound as TEXT (repeatable; the column affinity must keep it as text)',
					repeatable: true,
				},
				{
					flags: '--value-number <column=value>',
					description: 'A column value, bound as a number (repeatable)',
					repeatable: true,
				},
				{
					flags: '--null <column>',
					description:
						'Set a column to NULL (repeatable); a NULL rowid column takes the next rowid',
					repeatable: true,
				},
				['--enable-editing', SQLITE_ENABLE_EDITING_DESC],
			],
			action: (file, table, options) => sqliteInsert(file, table, options),
		},
		{
			name: 'delete <path> <table>',
			description:
				"Remove one row the way the viewer's record view does: one parameterised DELETE of the row named by its rowid or primary key. Foreign keys are enforced, so a row a child still references is refused in SQLite's words, and rows ON DELETE CASCADE or triggers changed are counted. Needs --enable-editing; the session's first change backs the file up beside itself first",
			configure: (cmd) =>
				withSqliteRowKeyOptions(cmd)
					.option(
						'--if-version <version>',
						"Delete nothing unless the row still has this version (`sqlite rows --json` lists each row's `rowVersions`), so a row changed since you read it is never removed"
					)
					.option('--enable-editing', SQLITE_ENABLE_EDITING_DESC),
			action: (file, table, options) => sqliteDelete(file, table, options),
		},
		{
			name: 'undo <path>',
			description:
				"Take back one write the way the viewer's Undo does: apply the `undo` step that sqlite set, insert, or delete printed (with --json, or as the Undo step line): a cell gets its old value back, an inserted row is removed, a deleted row is put back whole with its rowid. Refused, with nothing written, when the row changed since the write. Needs --enable-editing",
			options: [
				['--step <json>', 'The undo step as JSON, or @file holding it'],
				['--enable-editing', SQLITE_ENABLE_EDITING_DESC],
			],
			action: (file, options) => sqliteUndo(file, options),
		},
		{
			name: 'transaction <path> <sql...>',
			description:
				"Run several statements in ONE transaction, the way the viewer's Begin transaction, Run, and Commit or Roll back do in Query mode: each statement (one per argument, in order) sees what the ones before it changed, each one's outcome and rows are printed, and nothing reaches the file unless --commit and every statement succeeded. The first failure stops it and rolls everything back. Needs --enable-editing",
			options: [
				['--commit', 'Commit at the end, when every statement ran'],
				['--rollback', 'Roll back at the end: see what the statements do, keep nothing'],
				['--limit <n>', 'Rows to show per statement that returns rows (at most 1000)', '50'],
				[
					'--enable-editing',
					'Unlock editing for this one call (the tab\'s "Enable editing"); the session\'s first change backs the file up beside itself first',
				],
			],
			action: (file, statements, options) => sqliteTransaction(file, statements, options),
		},
	],
	{ json: true }
);

// Quick Chat commands - the hotkey-summoned floating chat window. Each verb is
// the same action as the matching button in the window.
registerSubcommands(
	encoreCommand(program, 'quick-chat', 'quickChat', encoreFlags).description(
		'Drive the Quick Chat window: a floating chat with one agent, summoned by a hotkey'
	),
	[
		{
			name: 'show',
			description: 'Open the Quick Chat window (same as the hotkey when it is closed)',
			action: (options) => quickChat('show', {}, options),
		},
		{
			name: 'hide',
			description: 'Close the Quick Chat window; the conversation is kept',
			action: (options) => quickChat('hide', {}, options),
		},
		{
			name: 'return',
			description:
				'Close the Quick Chat window and bring Maestro forward (the show-Maestro hotkey)',
			action: (options) => quickChat('return', {}, options),
		},
		{
			name: 'toggle',
			description: 'Open the window, focus it, or close it (exactly what the hotkey does)',
			action: (options) => quickChat('toggle', {}, options),
		},
		{
			name: 'status',
			description: 'Show the window state, the agent, the mode, and the current conversation',
			action: (options) => quickChat('status', {}, options),
		},
		{
			name: 'send [message...]',
			description:
				'Send a message in the current Quick Chat (starts a chat if none is open); --image attaches images',
			options: [
				['--image <path...>', 'Image file(s) to send with the message (PNG, JPG, GIF, WebP)'],
			],
			action: (words: string[], options) => quickChat('send', { text: words.join(' ') }, options),
		},
		{
			name: 'new',
			description:
				'Start a new chat (the previous one finishes any reply in progress; an ephemeral one is then deleted)',
			action: (options) => quickChat('new', {}, options),
		},
		{
			name: 'keep [state]',
			description: 'Keep the current chat as a visible tab on its agent ("off" makes it ephemeral)',
			action: (state: string | undefined, options) => quickChat('keep', { state }, options),
		},
		{
			name: 'pin [state]',
			description: 'Float the window above other windows ("off" lets it fall behind them)',
			action: (state: string | undefined, options) => quickChat('pin', { state }, options),
		},
		{
			name: 'tab [target]',
			description:
				"Where the next message goes: a tab id (from status), new, auto, or daily (today's Quick Chat YYYY-MM-DD tab); the chat stays there (no target prints it)",
			action: (target: string | undefined, options) => quickChat('tab', { state: target }, options),
		},
		{
			name: 'thinking [mode]',
			description:
				"Show the agent's reasoning: off, on (until the answer arrives), sticky (kept), or cycle (no mode prints it)",
			action: (mode: string | undefined, options) =>
				quickChat('thinking', { state: mode }, options),
		},
		{
			name: 'font [size]',
			description:
				'Text size of the conversation: in, out, reset, or a size such as 120% (no size prints it)',
			action: (size: string | undefined, options) => quickChat('font', { state: size }, options),
		},
		{
			name: 'agent <agent-id>',
			description: 'Switch Quick Chat to another agent and start a new chat there',
			action: (agent: string, options) => quickChat('agent', { agent }, options),
		},
		{
			name: 'reveal [message-id]',
			description:
				'Open a tab of the chat in the main Maestro window: the tab a message went to, or the latest',
			action: (messageId: string | undefined, options) =>
				quickChat('reveal', { messageId }, options),
		},
		{
			name: 'new-tab [message-id]',
			description:
				'Send a message to a new tab instead of the tab it went to: out of the queue, or stopped and sent again if it already ran (default: the latest queued one)',
			action: (messageId: string | undefined, options) =>
				quickChat('new-tab', { messageId }, options),
		},
		{
			name: 'steer [message-id]',
			description:
				'Steer a queued message into the reply already running in its tab, so the agent changes course now instead of answering it afterwards (default: the latest steerable one)',
			action: (messageId: string | undefined, options) =>
				quickChat('steer', { messageId }, options),
		},
		{
			name: 'history',
			description: "List the recent chats, newest first (what the window's History button shows)",
			action: (options) => quickChat('history', {}, options),
		},
		{
			name: 'recall <chat>',
			description:
				'Bring back a recent chat (its agent, tab, and messages): its number in `history`, its id, or an id prefix',
			action: (chat: string, options) => quickChat('recall', { chatId: chat }, options),
		},
		{
			name: 'stop',
			description: 'Stop the replies in progress and withdraw the messages still queued',
			action: (options) => quickChat('stop', {}, options),
		},
		{
			name: 'bounds',
			description:
				'Move or resize the window, as dragging it does, and remember it (--height is the conversation height)',
			options: [
				['--x <px>', 'Left edge, in screen points (give with --y)'],
				['--y <px>', 'Top edge, in screen points (give with --x)'],
				['--width <px>', 'Width'],
				['--height <px>', 'Height of the conversation shape'],
			],
			action: (options) => quickChat('bounds', {}, options),
		},
	],
	{ json: true }
);

// Cadenza commands - open small cadenza panels that display or track work.
registerSubcommands(
	encoreCommand(program, 'cadenza', 'concerto', encoreFlags).description(
		'Open small cadenza views to display or track work in the Maestro desktop app'
	),
	[
		{
			name: 'open <id>',
			description: 'Open (or replace by id) a cadenza view',
			options: [
				[
					'--type <type>',
					'tracker | file | markdown | image | code | view | html | decision (default: tracker)',
				],
				['--title <text>', 'Header label for the panel'],
				[
					'--body <text>',
					'Body content - tracker line, markdown/code source, JSON block spec (--type view), HTML document, or decision prompt',
				],
				[
					'--body-file <path>',
					'Read body content from a file (markdown, view JSON, code, or HTML)',
				],
				[
					'--path <path>',
					'File/image path (required for file and image; for --type code, shows that file as a snippet)',
				],
				[
					'--lang <lang>',
					'Language for --type code highlighting (inferred from --path if omitted)',
				],
				{
					flags: '--option <label:value>',
					description:
						'A decision button (repeatable); clicking replies value to --agent. Requires --type decision',
					repeatable: true,
				},
				['-c, --color <color>', 'green | yellow | orange | red | theme (default: theme)'],
				[
					'-a, --agent <id>',
					'Owning agent - lets a file cadenza expand into its tab, and the reply target for --type decision',
				],
			],
			action: cadenzaOpen,
		},
		{
			name: 'update <id>',
			description: 'Update fields of an open cadenza in place (the living view)',
			options: [
				['--title <text>', 'New header label'],
				['--body <text>', 'New body content (tracker line or markdown source)'],
				['--body-file <path>', 'Read new body content from a file'],
				['--path <path>', 'New file/image path'],
				['-c, --color <color>', 'green | yellow | orange | red | theme'],
			],
			action: cadenzaUpdate,
		},
		{ name: 'close <id>', description: 'Close a cadenza view by id', action: cadenzaClose },
	],
	{ json: true }
);

// Movement commands - compose the roomy, agent-driven "living view" in the main
// window. Each item is free-placed at (x, y) and renders a native BlockView or
// an isolated single-page HTML mockup.
registerSubcommands(
	encoreCommand(program, 'movement', 'concerto', encoreFlags).description(
		'Compose the agent-driven movement (free-placed data views) in the Maestro main window'
	),
	[
		{
			name: 'begin <id>',
			description: 'Reserve a host-rendered Concerto shell without opening the stage',
			options: [
				{
					flags: '--title <text>',
					description: 'Concerto title shown in its frame',
					required: true,
				},
				['--x <px>', 'X position (px from the Concerto stage left)'],
				['--y <px>', 'Y position (px from the Concerto stage top)'],
				['--width <px>', 'Shell width in px (default: 880)'],
				['--height <px>', 'Shell height in px (default: 560)'],
			],
			action: movementBegin,
		},
		{
			name: 'add <id>',
			description: 'Add or replace a native data view or HTML mockup without opening the stage',
			options: [
				['--type <type>', 'view | html (default: view)'],
				['--x <px>', 'X position (px from movement left)'],
				['--y <px>', 'Y position (px from movement top)'],
				['--width <px>', 'Item width in px (default: 500 view, 880 html)'],
				['--height <px>', 'Optional fixed item height in px (default: fit content)'],
				['--title <text>', 'Item header title'],
				[
					'--body <content>',
					'Block spec JSON for --type view, or a complete document for --type html',
				],
				['--body-file <path>', 'Read the view JSON or HTML document from a file'],
				['--html-file <path>', 'Read an HTML document from a file (implies --type html)'],
			],
			action: movementAdd,
		},
		{
			name: 'update <id>',
			description: 'Update fields of an existing movement item in place',
			options: [
				['--type <type>', 'Switch or confirm the item type: view | html'],
				['--x <px>', 'New X position'],
				['--y <px>', 'New Y position'],
				['--width <px>', 'New width'],
				['--height <px>', 'New fixed height'],
				['--title <text>', 'New title'],
				['--body <content>', 'New block spec JSON or HTML document'],
				['--body-file <path>', 'Read the new view JSON or HTML document from a file'],
				['--html-file <path>', 'Read a new HTML document from a file (implies --type html)'],
			],
			action: movementUpdate,
		},
		{
			name: 'move <id>',
			description: 'Reposition a movement item',
			options: [
				{ flags: '--x <px>', description: 'New X position', required: true },
				{ flags: '--y <px>', description: 'New Y position', required: true },
			],
			action: movementMove,
		},
		{ name: 'remove <id>', description: 'Remove a movement item by id', action: movementRemove },
		{ name: 'clear', description: 'Remove all movement items', action: movementClear },
		{
			name: 'progress <id>',
			description: "Report one Concerto track's current design phase and subdivision",
			options: [
				{
					flags: '--title <text>',
					description: 'Concerto title shown in the pipeline',
					required: true,
				},
				{
					flags: '--phase <phase>',
					description: 'composing | refining | arranging | reviewing | testing',
					required: true,
				},
				['--step <n>', 'Active one-based substep (default: 1)'],
				['--steps <n>', 'Planned substeps in this phase, 1 through 8 (default: 1)'],
				[
					'--notes <pattern>',
					'Comma-separated quarter/eighth/sixteenth notes with optional +dotted, +triad, or +tie',
				],
			],
			action: movementProgress,
		},
		{
			name: 'state',
			description: 'Read the current movement layout (items + size) to compose around it',
			action: movementState,
		},
		{
			name: 'inspect <id>',
			description:
				'Capture a visible HTML Movement preview (requires an open stage) and diagnostics',
			options: [
				{
					flags: '--output <png>',
					description: 'Write the live mockup screenshot to this PNG path',
					required: true,
				},
			],
			action: movementInspect,
		},
		{
			name: 'interact <id>',
			description: 'Interact with a live HTML Movement by CSS selector',
			options: [
				['--click <selector>', 'Click the matching element'],
				['--type <selector>', 'Enter text into the matching input or editable element'],
				['--value <text>', 'Text used with --type'],
			],
			action: movementInteract,
		},
	],
	{ json: true }
);

withJson(
	program
		.command('support-package')
		.description(
			'Write a sanitized support (debug) package zip, as Create Debug Package does, without a save dialog'
		)
		.requiredOption(
			'-o, --output <dir>',
			'Directory to write maestro-debug-<timestamp>.zip into (created if missing; ~ expanded)'
		)
		.option('--no-logs', 'Leave out application logs')
		.option('--no-errors', 'Leave out recent errors')
		.option('--no-sessions', 'Leave out agent/session metadata')
		.option('--no-group-chats', 'Leave out group chat metadata')
		.option('--no-batch-state', 'Leave out Auto Run state')
).action(supportPackage);

registerSubcommands(
	program
		.command('feedback')
		.description(
			'Send Feedback from the CLI: check gh, find duplicates, +1 an issue, or file a new one (open the modal with `open feedback`)'
		),
	[
		{
			name: 'auth',
			description:
				'Check that the GitHub CLI (gh) is installed, logged in, and allowed to file on the feedback repo (required to file); names the gh account, and prints the login command when signing in can fix it',
			options: [['--fresh', 'Skip the cached verdict (after logging in elsewhere)']],
			action: feedbackAuth,
		},
		{
			name: 'login',
			description:
				'Sign the GitHub CLI in for feedback (gh auth login, device code + browser), as the modal\'s "Log in to GitHub" does',
			json: 'Output the result as JSON (for scripting)',
			action: feedbackLogin,
		},
		{
			name: 'accounts',
			description:
				'List the provider accounts the Feedback chat can run as, in the order it tries them (first usable one wins)',
			options: [
				[
					'--use <key>',
					'Make this account (a key from the list) the one the next chat tries first',
				],
				['--clear', 'Forget the remembered account and pick automatically again'],
			],
			action: feedbackAccounts,
		},
		{
			name: 'diagnose',
			description:
				'Read the live app state the Feedback chat starts from: agents that are busy, errored, limit-paused, retrying, or running Auto Run, plus recent warnings and errors (redacted, read-only)',
			action: feedbackDiagnose,
		},
		{
			name: 'search <query>',
			description: 'Search RunMaestro/Maestro for issues matching a description',
			action: feedbackSearch,
		},
		{
			name: 'submit',
			description:
				'File a GitHub issue exactly as the Feedback modal does. Stops on likely duplicates unless --force',
			options: [
				{
					flags: '-c, --category <category>',
					description: 'bug | feature | improvement | general',
					required: true,
				},
				{
					flags: '-s, --summary <text>',
					description: 'One-line summary (max 120 chars; becomes the title)',
					required: true,
				},
				{
					flags: '-e, --expected <text>',
					description: 'Expected behavior (bug) or desired outcome (other categories)',
					required: true,
				},
				{
					flags: '-a, --actual <text>',
					description: 'Actual behavior (bug) or details (other categories)',
					required: true,
				},
				['--steps <text>', 'Steps to reproduce'],
				['--context <text>', 'Additional context'],
				[
					'--attach <image...>',
					'Screenshots to attach: PNG, JPG, GIF, or WebP, up to 5 files, 10 MB each',
				],
				[
					'--support-package',
					'Generate a sanitized support package and link it from the issue (the modal checkbox)',
				],
				['--force', 'File even when possible duplicates exist'],
			],
			action: feedbackSubmit,
		},
		{
			name: 'subscribe <issue>',
			description: 'Add a +1 to an existing issue instead of filing a duplicate',
			options: [['--comment <text>', 'Also post this comment on the issue']],
			action: feedbackSubscribe,
		},
	],
	{ json: true }
);

// Stats commands - introspect the Usage Dashboard's SQLite store (requires the
// running Maestro desktop app, which owns the open database).
withJson(
	withRangeOption(
		encoreCommand(program, 'stats', 'usageStats', encoreFlags).description(
			'Show aggregated Usage Dashboard metrics for a time range'
		)
	),
	'Output the full aggregation object as JSON'
).action(stats);

withJson(
	withRangeOption(
		encoreCommand(program, 'stats-tokens', 'usageStats', encoreFlags).description(
			'Show token usage, cost, and tokens per second (average and peak) per provider and model'
		)
	).option('--refresh', "Re-read changed transcripts instead of the app's cached result"),
	'Output the full token usage object as JSON'
).action(statsTokens);

// Not gated on Usage & Stats: a host answers a peer's dashboard whatever this machine's own
// dashboard setting is, and this reads exactly what it answers.
withJson(
	program
		.command('stats-project-tokens')
		.description(
			"Show the token usage this machine's host answers a peer for projects kept here (SSH and hosted agents)"
		)
		.requiredOption('--provider <id>', 'Provider id (claude-code, codex, ...)')
		.requiredOption(
			'--project <path>',
			'Working directory on this machine (repeatable)',
			collect,
			[]
		),
	'Output the conversations and unreadable providers as JSON'
).action(statsProjectTokens);

withJson(
	program
		.command('stats-indexing')
		.description(
			'Show progress of a usage-data scan (a one-time re-read after an upgrade, or a first index)'
		)
		.option('--wait', 'Block until no scan is running, printing progress each second')
		.option('--timeout <seconds>', 'With --wait, give up after this many seconds (exit code 1)'),
	'Output as JSON'
).action(statsIndexing);

withJson(
	encoreCommand(program, 'stats-query <sql>', 'usageStats', encoreFlags)
		.description('Run a read-only SQL query against the stats database (SELECT / read PRAGMA only)')
		.option(
			'-p, --param <value>',
			'Bind a value to a positional ? placeholder (repeatable, in order)',
			collect,
			[]
		),
	'Output rows as JSON instead of a tab-separated table'
).action(statsQuery);

registerSubcommands(program, [
	{
		name: 'stats-delegation',
		description:
			'Show the delegation split (interactive turns vs Auto Run tasks vs Cue runs) for a range and per day',
		configure: (cmd) => withRangeOption(cmd),
		json: 'Output totals, delegated share, and the per-day split as JSON',
		action: statsDelegation,
	},
	{
		name: 'stats-cue',
		description:
			'Show the Usage Dashboard Cue tab: run totals, durations, and per-pipeline breakdowns',
		configure: (cmd) =>
			withRangeOption(cmd).option(
				'--exclude-trigger <type>',
				'Leave out a trigger type, like the Cue tab filter chips (repeatable)',
				collect,
				[]
			),
		json: 'Output the full Cue statistics object as JSON',
		action: statsCue,
	},
	{
		name: 'stats-plan-usage',
		description:
			'Show the last sampled plan usage per Anthropic (Claude) and OpenAI (Codex) account',
		options: [['--provider <provider>', 'Only one provider: claude or codex']],
		json: 'Output the accounts as JSON',
		action: statsPlanUsage,
	},
	{
		name: 'stats-agents',
		description: 'Show Agents Over Time: agents that existed each day, plus created and deleted',
		configure: (cmd) => withRangeOption(cmd),
		json: 'Output the daily series as JSON',
		action: statsAgents,
	},
	{
		name: 'stats-activity',
		description:
			'Show Auto Run runs, wizard runs, resilience outages, and shortcut presses for a range and per day',
		configure: (cmd) => withRangeOption(cmd),
		json: 'Output totals and the daily counts as JSON',
		action: statsActivity,
	},
	{
		name: 'stats-export',
		description: 'Export everything the Usage Dashboard reads for a range (the Export button)',
		options: [
			{
				flags: '-o, --output <path>',
				description: 'File to write (a .zip of CSVs, or a .json file)',
				required: true,
			},
			['-f, --format <format>', 'csv (a zip of CSV files) or json (default: csv)'],
		],
		configure: (cmd) => withRangeOption(cmd),
		json: 'Output the result (path, row counts, notes) as JSON',
		action: statsExport,
	},
]);

// Plugin authoring commands - scaffold, validate, sign, and package a Maestro
// plugin from the command line. The manifest/signature contracts are the shared
// pure modules the host loads against, so what validates and signs here is what
// the desktop app verifies at install time.
registerSubcommands(
	program.command('plugin').description('Author, validate, sign, and package Maestro plugins'),
	[
		{
			name: 'list',
			description: 'Read installed plugin versions, load status, and enable state from the desktop',
			json: 'Output as JSON',
			action: (options) => pluginRuntime('list', undefined, options),
		},
		{
			name: 'update <dir>',
			description: 'Update an installed plugin from a local package directory, preserving data',
			json: 'Output the resulting plugin registry as JSON',
			action: (dir, options) => pluginRuntime('update', dir, options),
		},
		{
			name: 'init [dir]',
			description: 'Scaffold a new plugin in <dir> (defaults to the current directory)',
			options: [
				['--tier <0|1|2>', 'Plugin trust/capability tier (default 1)'],
				['--id <id>', 'Plugin id (defaults to a slug of the directory name)'],
				['--name <name>', 'Human-readable plugin name (defaults to the id)'],
				['--force', 'Scaffold into a non-empty directory'],
			],
			action: (dir, options) => pluginInit(dir, options),
		},
		{
			name: 'validate [dir]',
			description: 'Validate <dir>/plugin.json and, when present, its signature.json',
			options: [
				[
					'--trusted-key <keys>',
					'Comma-separated base64 public keys to treat as trusted when resolving signature status',
				],
			],
			action: (dir, options) => pluginValidate(dir, options),
		},
		{
			name: 'sign <dir>',
			description: 'Sign <dir> with ed25519 and write signature.json',
			options: [
				['--key <path>', 'Private key to sign with (PEM, or base64-encoded PKCS8 DER)'],
				['--gen-key', 'Generate a fresh ed25519 keypair (requires --key-out)'],
				['--key-out <path>', 'Where to write the generated private key (with --gen-key)'],
			],
			action: (dir, options) => pluginSign(dir, options),
		},
		{
			name: 'pack <dir>',
			description: 'Package <dir> into a distributable archive (excludes node_modules/.git/keys)',
			options: [['--out <file>', 'Output archive path (default <id>-<version>.tgz)']],
			action: (dir, options) => pluginPack(dir, options),
		},
	],
	{ json: true }
);

// MCP bridge command - an MCP stdio server that exposes the running app's
// registered plugin tools to an agent's model. Agents spawn this via their
// per-invocation MCP config (see src/shared/plugins/mcp-agent-config.ts); it
// bridges tools/list + tools/call to the desktop over the CLI WebSocket, each
// call risk-gated before the broker invokes the plugin handler.
const mcp = program
	.command('mcp')
	.description('Model Context Protocol bridge for Maestro plugin tools');

mcp
	.command('serve')
	.description(
		'Run an MCP stdio server exposing registered plugin tools (spawned by an agent via its MCP config)'
	)
	.option('--tab <id>', 'Originating desktop tab id (diagnostics only)')
	.action((options) => mcpServe(options));

// maestro-p turns this CLI spawns (src/cli/services/agent-spawner.ts) answer
// Claude's dialogs with the harness rules pack the app stored in the data
// directory, resolved at each spawn so `--data-dir` is honored.
setHarnessRulesDir('default');

// Commander auto-switches to from: 'electron' when process.versions.electron is
// set, which is still true under ELECTRON_RUN_AS_NODE=1. In that mode Commander
// only strips argv[0] and treats the script path as the first user command.
// Force node-style argv parsing so the shim that spawns us via Electron-as-Node
// (see MaestroCliManager.writeUnixShim / writeWindowsShim) works correctly.
program.parse(process.argv, { from: 'node' });
