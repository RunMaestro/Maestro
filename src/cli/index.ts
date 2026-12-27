#!/usr/bin/env node
// Maestro CLI
// Command-line interface for Maestro

import { Command } from 'commander';
import { asThinkingMode, type ThinkingMode } from '../shared/types';
import { BROWSER_VIEWPORT_PRESETS } from '../shared/browserViewport';
import { DEFAULT_CHAT_SHELL_TAIL_LINES } from '../shared/chatShellCommands';
import { parseCliBool, isInheritValue } from './utils/parse';
import { parseCodexCyberAccessInput } from '../shared/codexCyberAccess';
import { listGroups } from './commands/list-groups';
import { listAgents } from './commands/list-agents';
import { listPlaybooks } from './commands/list-playbooks';
import { showPlaybook } from './commands/show-playbook';
import { showAgent } from './commands/show-agent';
import { cleanPlaybooks } from './commands/clean-playbooks';
import { send } from './commands/send';
import { dispatch } from './commands/dispatch';
import { shellRead, shellStop, DEFAULT_SHELL_WAIT_SECONDS } from './commands/shell';
import { ask } from './commands/ask';
import { queueList, queueRemove } from './commands/queue';
import {
	snoozeDismiss,
	snoozeHistory,
	snoozeList,
	snoozeReschedule,
	snoozeTabCommand,
	snoozeWake,
} from './commands/snooze';
import { draftsDelete, draftsEdit, draftsList, draftsSend } from './commands/drafts';
import { accountList, accountSwitch } from './commands/account';
import { windowList, windowMoveAgent, windowMoveGroup } from './commands/window';
import { sessionList, sessionShow } from './commands/session';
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
	groupChatStatus,
	groupChatStop,
	groupChatArchive,
	groupChatAdd,
	groupChatUnread,
} from './commands/group-chat';
import { doctor } from './commands/doctor';
import { completions } from './commands/completions';
import { reference } from './commands/reference';
import { autoRun } from './commands/auto-run';
import { autoRunQueue } from './commands/auto-run-queue';
import { cueTrigger } from './commands/cue-trigger';
import { cueList } from './commands/cue-list';
import { cueStatus } from './commands/cue-status';
import { cueFleet } from './commands/cue-fleet';
import { cueEnable, cueDisable, cueActivity } from './commands/cue-control';
import { cuePipelines, cueSuspend, cueResume } from './commands/cue-suspend';
import { marketplaceList, marketplaceShow, marketplaceImport } from './commands/marketplace';
import { cueSchedule } from './commands/cue-schedule';
import { cueModel } from './commands/cue-model';
import {
	cuePipelineAdd,
	cuePipelineExport,
	cuePipelineGet,
	cuePipelineList,
	cuePipelineRemove,
	cuePipelineReplace,
} from './commands/cue-pipeline';
import { createAgent } from './commands/create-agent';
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
import { updateSshRemote } from './commands/update-ssh-remote';
import { directorNotesHistory } from './commands/director-notes-history';
import { directorNotesSynopsis } from './commands/director-notes-synopsis';
import { settingsList } from './commands/settings-list';
import { settingsGet } from './commands/settings-get';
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
import { steerAutoRunCancel, steerAutoRunList, steerAutoRunSend } from './commands/steer-auto-run';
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
import { removePlaybook } from './commands/remove-playbook';
import { focusAgent, switchMode } from './commands/agent-control';
import {
	tabNew,
	tabClose,
	tabRename,
	tabStar,
	tabReopen,
	tabMove,
	tabUnread,
	tabSaveToHistory,
	tabThinking,
	tabReadOnly,
	tabModel,
	tabEffort,
	tabCyberAccess,
	tabEnterToSend,
	tabShow,
} from './commands/tab';
import { setBookmark } from './commands/bookmark';
import { setTheme } from './commands/set-theme';
import { gloss } from './commands/gloss';
import { themeShow, themeExport, themeImport, themeSet } from './commands/theme';
import { encoreList, encoreSet } from './commands/encore';
import {
	liveStatus,
	liveOn,
	liveOff,
	liveTunnel,
	liveTunnelConfig,
	liveStableLink,
} from './commands/live';
import {
	devServerList,
	devServerDetect,
	devServerStart,
	devServerExpose,
	devServerStop,
	devServerLogs,
} from './commands/dev-server';
import { setVerbosity } from './output/verbosity';
import { pianolaWatch, pianolaRules, pianolaAddRule, pianolaLog } from './commands/pianola';
import { pianolaLearn } from './commands/pianola-learn';
import { pianolaProfile, pianolaSetProfile } from './commands/pianola-profile';
import {
	pianolaPlanSet,
	pianolaPlanList,
	pianolaPlanShow,
	pianolaOrchestrate,
} from './commands/pianola-orchestrate';
import {
	pianolaSuperviseWatch,
	pianolaSuperviseOrchestrate,
	pianolaSuperviseList,
	pianolaSuperviseRemove,
	pianolaSuperviseSetEnabled,
} from './commands/pianola-supervise';
import { pluginInit, pluginValidate, pluginSign, pluginPack } from './commands/plugin';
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
import { logger } from '../main/utils/logger';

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

program.name('maestro-cli').description('Command-line interface for Maestro').version(cliVersion);

// Global verbosity flags. `--verbose` has no short alias on purpose: several
// subcommands already use `-v` for their own verbose option, and a global `-v`
// would shadow them. The preAction hook below copies the parsed values into the
// shared verbosity module before any command action runs.
program
	.option('-q, --quiet', 'Suppress incidental success output (errors still print)')
	.option('--verbose', 'Print extra detail where available');

program.hook('preAction', (thisCommand) => {
	const opts = thisCommand.opts();
	setVerbosity({ quiet: Boolean(opts.quiet), verbose: Boolean(opts.verbose) });
});
// AgentRun and campaign commands - neutral ledger/read-model spine for external
// agent work. Pianola remains the authoritative orchestrator; these commands
// record and inspect runs/campaigns without replacing `pianola plan`.
const agentRun = program.command('agent-run').description('Record and inspect agent runs');

agentRun
	.command('record')
	.description('Record or update an agent run from a JSON file')
	.requiredOption('--file <json>', 'Agent run JSON file')
	.option('--json', 'Output as JSON (for scripting)')
	.action(agentRunRecord);

agentRun
	.command('append-event <run-id>')
	.description('Append an event to an agent run')
	.requiredOption('--type <type>', 'Event type')
	.option('--status <status>', 'Update the run status with this event')
	.option('--message <text>', 'Human-readable event message')
	.option('--json', 'Output as JSON (for scripting)')
	.action((runId, options) => agentRunAppendEvent(runId, options));

agentRun
	.command('list')
	.description('List recent agent runs')
	.option('--status <status>', 'Filter by run status')
	.option('--campaign <id>', 'Filter by campaign id')
	.option('--limit <n>', 'Maximum number of runs to show')
	.option('--json', 'Output as JSON (for scripting)')
	.action(agentRunList);

agentRun
	.command('show <run-id>')
	.description('Show an agent run and its events')
	.option('--json', 'Output as JSON (for scripting)')
	.action((runId, options) => agentRunShow(runId, options));

const campaign = program.command('campaign').description('Record and inspect agent campaigns');

campaign
	.command('record')
	.description('Record or update a campaign from a JSON file')
	.requiredOption('--file <json>', 'Campaign JSON file')
	.option('--json', 'Output as JSON (for scripting)')
	.action(campaignRecord);

campaign
	.command('list')
	.description('List campaigns')
	.option('--status <status>', 'Filter by campaign status')
	.option('--limit <n>', 'Maximum number of campaigns to show')
	.option('--json', 'Output as JSON (for scripting)')
	.action(campaignList);

campaign
	.command('show <id>')
	.description('Show a campaign')
	.option('--json', 'Output as JSON (for scripting)')
	.action((campaignId, options) => campaignShow(campaignId, options));

// List commands
const list = program.command('list').description('List resources');

list
	.command('groups')
	.description('List all session groups')
	.option('--json', 'Output as JSON lines (for scripting)')
	.action(listGroups);

list
	.command('agents')
	.description('List all agents')
	.option('-g, --group <id>', 'Filter by group ID')
	.option('--json', 'Output as JSON lines (for scripting)')
	.action(listAgents);

list
	.command('playbooks')
	.description('List playbooks (optionally filter by agent)')
	.option('-a, --agent <id>', 'Agent ID (shows all if not specified)')
	.option('--json', 'Output as JSON lines (for scripting)')
	.action(listPlaybooks);

list
	.command('sessions <agent-id>')
	.description('List agent sessions (most recent first)')
	.option('-l, --limit <count>', 'Maximum number of sessions to show (default: 25)')
	.option('-k, --skip <count>', 'Number of sessions to skip for pagination (default: 0)')
	.option('-s, --search <keyword>', 'Filter sessions by keyword in name or first message')
	.option('--json', 'Output as JSON (for scripting)')
	.action(listSessions);

list
	.command('ssh-remotes')
	.description('List all configured SSH remotes')
	.option('--json', 'Output as JSON lines (for scripting)')
	.action(listSshRemotes);

list
	.command('models <provider>')
	.description(
		'List the models a provider offers (e.g. opencode, claude-code), as the model pickers see them'
	)
	.option('--refresh', 'Re-run discovery past the cache and update every open model picker')
	.option('--ssh-remote <id>', 'Discover on this SSH remote instead of this machine')
	.option('--json', 'Output as JSON (for scripting)')
	.action(listModels);

list
	.command('terminals')
	.description('List open terminal tabs in the desktop app (all agents unless --agent is given)')
	.option('-a, --agent <id>', 'Only list terminals belonging to this agent')
	.option('--json', 'Output as JSON (for scripting)')
	.action(listTerminals);

// Show command
const show = program.command('show').description('Show details of a resource');

show
	.command('agent <id>')
	.description('Show agent details including history and usage stats')
	.option('--json', 'Output as JSON (for scripting)')
	.action(showAgent);

show
	.command('playbook <id>')
	.description('Show detailed information about a playbook')
	.option('--json', 'Output as JSON (for scripting)')
	.action(showPlaybook);

// Playbook command (lazy-loaded to keep CLI startup lean)
program
	.command('playbook <playbook-id>')
	.description('Run a playbook')
	.option('--dry-run', 'Show what would be executed without running')
	.option('--no-history', 'Do not write history entries')
	.option('--json', 'Output as JSON lines (for scripting)')
	.option('--debug', 'Show detailed debug output for troubleshooting')
	.option('--verbose', 'Show full prompt sent to agent on each iteration')
	.option('--no-synopsis', 'Skip synopsis generation after each task (reduces overhead)')
	.option('--wait', 'Wait for agent to become available if busy')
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
	.action(async (playbookId: string, options: Record<string, unknown>) => {
		const { runPlaybook } = await import('./commands/run-playbook');
		return runPlaybook(playbookId, options);
	});

// Goal-Driven Auto Run command (lazy-loaded)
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
	.option('--wait', 'With --visible, wait for the agent to become available if busy')
	.option(
		'--model <model>',
		"Model to use for this run only, overriding the agent's configured default"
	)
	.option(
		'--effort <effort>',
		"Reasoning effort for this run only, overriding the agent's configured default"
	)
	.action(async (agentId: string, goal: string, options: Record<string, unknown>) => {
		const { goalRun } = await import('./commands/goal-run');
		return goalRun(agentId, goal, options);
	});

// Run-doc command - run raw Auto Run documents headlessly without saving a
// playbook first. Self-contained (spawns the agent itself); unlike
// `auto-run --launch` it does not route through the desktop renderer, so it
// works whether or not the Maestro window is open.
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
	.option('--dry-run', 'Show what would be executed without running')
	.option('--no-history', 'Do not write history entries')
	.option('--json', 'Output as JSON lines (for scripting)')
	.option('--debug', 'Show detailed debug output for troubleshooting')
	.option('--verbose', 'Show full prompt sent to agent on each iteration')
	.option('--no-synopsis', 'Skip synopsis generation after each task (reduces overhead)')
	.option('--wait', 'Wait for agent to become available if busy')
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
	.action(async (docs: string[], options: Record<string, unknown>) => {
		const { runDoc } = await import('./commands/run-doc');
		return runDoc(docs, options as never);
	});

// Clean command
const clean = program.command('clean').description('Clean up orphaned resources');

clean
	.command('playbooks')
	.description('Remove playbooks for deleted sessions')
	.option('--dry-run', 'Show what would be removed without actually removing')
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
	.option(
		'--no-system-prompt',
		'Skip the Maestro system prompt (agent identity, git branch, history path, conductor profile). Default is to include it for parity with the desktop app.'
	)
	.action(send);

// Dispatch command - hand a prompt to the desktop and return tab/session ID.
// Splits the desktop-handoff half of `send --live` into a dedicated verb so
// callers can address the same tab again without owning a persistent channel.
program
	.command('dispatch <agent-id> <message>')
	.description(
		'Dispatch a prompt to an agent in the Maestro desktop app and return its tab/session ID'
	)
	.option(
		'--new-tab',
		'Create a fresh AI tab and deliver the prompt into it. It runs now, even while another tab of the agent is working.'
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
		'--if-last-message <message-id>',
		"Deliver only if this is still the tab's last message (the last `id` from `session show <tab-id> --json`) and no turn is running. Otherwise nothing is sent and the code is LAST_MESSAGE_CHANGED. Requires --tab; cannot be combined with --new-tab, --queue, --force or --shell."
	)
	.option(
		'--notify-on-complete <agent-id>',
		'Wake this agent with a real turn in its live tab when THIS dispatch finishes. Correlated to the dispatched tab, fires exactly once, and waits for a multi-task Auto Run to finish rather than firing per task. Requires --new-tab or --tab.'
	)
	.option(
		'--callback-tab <id>',
		'Specific tab of the --notify-on-complete agent to wake (default: its active AI tab)'
	)
	.option(
		'--callback-prompt <text>',
		'Override the callback prompt body. {{DISPATCH_STATUS}}, {{DISPATCH_TAB_ID}}, {{DISPATCH_TARGET_ID}}, {{DISPATCH_OUTPUT}}, {{DISPATCH_DURATION}}, {{DISPATCH_TASKS_COMPLETED}}, {{DISPATCH_TASKS_TOTAL}}, {{DISPATCH_PROMPT}} and {{DISPATCH_CALLBACK_ID}} are substituted.'
	)
	.option(
		'--callback-timeout <seconds>',
		'Give up and fire a timeout callback after this long (default 3600, max 86400)'
	)
	.option(
		'--shell',
		"Run <message> as a shell command in the chat (command mode, the composer's `!`) instead of sending it to the agent. It runs now in the agent's working directory, even mid-turn; the agent never sees it. Returns a runId for `shell read`. Takes --tab, --background and --focus only."
	)
	.action(dispatch);

// Shell commands - the read and stop halves of `dispatch --shell`. They address a
// command-mode card in an AI chat, not a terminal tab (that is `send-terminal`
// and `read-terminal`).
const shell = program
	.command('shell')
	.description('Read or stop a shell command run in an AI chat (start one with dispatch --shell)');

shell
	.command('read <agent-id> [run-id]')
	.description(
		"Print a chat shell command's output (default: the newest in the tab, whoever ran it)"
	)
	.option('-t, --tab <id>', "AI tab to read (default: the agent's active AI tab)")
	.option('--tail <n>', `Return only the last N lines (default: ${DEFAULT_CHAT_SHELL_TAIL_LINES})`)
	.option('--wait', 'Wait for the command to finish before printing')
	.option(
		'--timeout <seconds>',
		`With --wait: give up and exit 1 after this long (default ${DEFAULT_SHELL_WAIT_SECONDS}); the command keeps running`
	)
	.option('--json', 'Output as JSON: status, exit code, duration, and output')
	.action(shellRead);

shell
	.command('stop <agent-id> [run-id]')
	.description("Stop a running chat shell command, as the card's Stop button does")
	.option('-t, --tab <id>', "AI tab to act on (default: the agent's active AI tab)")
	.option('--json', 'Output as JSON')
	.action(shellStop);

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
// `dispatch --queue`. Read-only `list` plus a `remove` verb for scriptable
// cleanup/debugging. The queue lives authoritatively in the desktop renderer.
const queue = program
	.command('queue')
	.description('Inspect and manage the desktop execution queue (from dispatch --queue)');

queue
	.command('list')
	.description('List queued execution items as JSON (all agents, or one with --agent)')
	.option(
		'-a, --agent <id>',
		'Only list items for this agent (default: every agent with queued items)'
	)
	.action(queueList);

queue
	.command('remove <item-id>')
	.description('Remove a queued item by its id (from dispatch --queue output or queue list)')
	.option('-a, --agent <id>', 'Agent whose queue the item belongs to (required)')
	.action(queueRemove);

// Window commands - the CLI half of the Left Bar's "Move to Window" menus (on an
// agent and on a group) and the matching Cmd+K commands. Answered by the primary
// window through the same code path as a click.
const windowCmd = program
	.command('window')
	.description('List Maestro windows, and move agents or whole groups between them');

windowCmd
	.command('list')
	.description('List open windows and the agents each one holds')
	.option('--json', 'Output as JSON')
	.action(windowList);

windowCmd
	.command('move-agent <agent-id>')
	.description('Move an agent (with its worktrees) to another window')
	.option('--to <window>', '"new", "main", a window number, a window id, or a window name')
	.option('--json', 'Output as JSON')
	.action(windowMoveAgent);

windowCmd
	.command('move-group <group-id>')
	.description('Move every agent in a group (with subgroups when nesting is on) to another window')
	.option('--to <window>', '"new", "main", a window number, a window id, or a window name')
	.option('--json', 'Output as JSON')
	.action(windowMoveGroup);

// Provider accounts - the CLI half of the Switch Account modal. `list` shows the
// login accounts an agent can run as; `switch` moves the agent onto one without
// logging in again.
const account = program
	.command('account')
	.description("List an agent's provider accounts, or switch the agent to another");

account
	.command('list')
	.description('List the provider accounts an agent can run as, with who is signed in')
	.requiredOption('-a, --agent <id>', 'Agent to list accounts for')
	.option('--json', 'Output as JSON')
	.action(accountList);

account
	.command('switch')
	.description('Run an agent as another provider account (no login; open conversations carry over)')
	.requiredOption('-a, --agent <id>', 'Agent to switch')
	.requiredOption('--to <accountKey>', 'Account directory to switch to (see `account list`)')
	.option('--json', 'Output as JSON')
	.action(accountSwitch);

// Snooze commands - the CLI half of the Snooze dialog (Opt+Cmd+S), the Snoozed
// Tabs list, and its history log. `<when>` takes the same expressions the dialog
// does ("2h", "tomorrow", "next fri 3pm", "aug 5"), parsed locally so a typo
// fails before a round trip.
const snooze = program
	.command('snooze')
	.description('Park a tab until later, and manage what is parked');

snooze
	.command('tab <tab-id> <when>')
	.description('Snooze a tab or tiled group until <when> (e.g. 2h, tomorrow, "next fri 3pm")')
	.option(
		'-a, --agent <id>',
		'Agent that owns the tab. Required for a file, terminal, browser, or group tab, which are not in the AI tab list'
	)
	.option('-n, --note <text>', 'Note-to-self surfaced in the wake notification')
	.option(
		'-p, --wake-prompt <text>',
		'Prompt sent to the agent the moment the tab comes back (AI tabs and groups only)'
	)
	.option('--background', 'Park it without flashing the "Snoozed until ..." confirmation')
	.option('--focus', 'Show the confirmation flash (the default)')
	.option('--json', 'Output the stored snooze as JSON')
	.action(snoozeTabCommand);

snooze
	.command('list')
	.description('List snoozed tabs across every agent, soonest wake first')
	.option('-a, --agent <id>', 'Only list snoozes held by this agent')
	.option('--json', 'Output as JSON')
	.action(snoozeList);

snooze
	.command('wake <snooze-id>')
	.description('Bring a snoozed tab back right now (accepts a unique id prefix)')
	.option('--background', 'Accepted and ignored: a wake restores the tab without focusing it')
	.option('--focus', 'Accepted and ignored: a wake restores the tab without focusing it')
	.option('--json', 'Output as JSON')
	.action(snoozeWake);

snooze
	.command('dismiss <snooze-id>')
	.description("Drop a snooze and its tab - it won't come back")
	.option('--background', 'Dismiss it without raising the "Snooze dismissed" toast')
	.option('--focus', 'Raise the toast (the default)')
	.option('--json', 'Output as JSON')
	.action(snoozeDismiss);

snooze
	.command('reschedule <snooze-id> <when>')
	.description('Move a snooze to a new time, optionally rewriting its note or wake prompt')
	.option('-n, --note <text>', 'Replace the note (pass an empty string to clear it)')
	.option('-p, --wake-prompt <text>', 'Replace the wake prompt (empty string clears it)')
	.option('--json', 'Output as JSON')
	.action(snoozeReschedule);

snooze
	.command('history')
	.description('Snoozes that have already resolved - woken, unsnoozed, or dismissed')
	.option('--limit <n>', 'Only show the newest <n> entries')
	.option('--json', 'Output as JSON')
	.action(snoozeHistory);

// Draft commands - the CLI half of the Draft Messages review (Cmd+K -> "Send All
// Draft Messages"): the unsent text, images and Design Mode picks waiting in AI
// tab composers. Shell-mode drafts are never listed or sent.
const drafts = program
	.command('drafts')
	.description('List, edit, send or delete unsent draft messages across agents');

drafts
	.command('list')
	.description('List every unsent draft, agent by agent')
	.option('-a, --agent <id>', 'Only list drafts in this agent')
	.option('--json', 'Output as JSON')
	.action(draftsList);

drafts
	.command('edit <tab-id> <text>')
	.description("Replace a draft's text (accepts a unique tab id prefix; images and picks stay)")
	.option('-a, --agent <id>', 'Agent that owns the tab')
	.option('--json', 'Output the edited draft as JSON')
	.action(draftsEdit);

drafts
	.command('send [tab-ids...]')
	.description('Send drafts to their own tabs, queued behind any work the agent has')
	.option('--all', 'Send every draft (of --agent, when given)')
	.option('-a, --agent <id>', 'Only act on drafts in this agent')
	.option('--json', 'Output as JSON')
	.action(draftsSend);

drafts
	.command('delete [tab-ids...]')
	.description('Discard drafts: their text, staged images and Design Mode picks')
	.option('--all', 'Delete every draft (of --agent, when given)')
	.option('-a, --agent <id>', 'Only act on drafts in this agent')
	.option('--json', 'Output as JSON')
	.action(draftsDelete);

// `unsnooze` is the verb people reach for, and it is what the Snoozed Tabs list
// calls the button, so it is spelled out here rather than left as `snooze wake`.
program
	.command('unsnooze <snooze-id>')
	.description('Bring a snoozed tab back right now (alias for "snooze wake")')
	.option('--background', 'Accepted and ignored: a wake restores the tab without focusing it')
	.option('--focus', 'Accepted and ignored: a wake restores the tab without focusing it')
	.option('--json', 'Output as JSON')
	.action(snoozeWake);

// Session inspection commands - read-only access to desktop conversation state.
// Lets external pollers (Maestro-Discord, Cue follow-ups) pick up where Maestro
// left off without owning a persistent channel - pair with `dispatch` to write
// and `session show` to follow up.
const session = program
	.command('session')
	.description('Inspect open desktop tabs and their conversation history');

session
	.command('list')
	.description('List open desktop AI tabs and their tab/session IDs')
	.option('--include-hidden', 'Also list hidden tabs (consults) the tab bar does not show')
	.option('--hidden', 'List only hidden tabs (consults and other tabs the tab bar does not show)')
	.option(
		'--all',
		'List every tab, visible, hidden, and orphaned (no tab-strip slot), with a visibility field'
	)
	.option(
		'--type <kind>',
		'Which tabs: ai (default), file, browser, terminal, or all. Non-AI tabs are listed under "tabs" in JSON',
		'ai'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(sessionList);

session
	.command('show <tab-id>')
	.description('Print conversation history for a desktop tab')
	.option(
		'--since <timestamp>',
		'Only return messages after this timestamp (ISO-8601 or epoch ms/sec)'
	)
	.option('--tail <n>', 'Only return the last N messages (applied after --since)')
	.option('--json', 'Output as JSON (for scripting); default is a formatted transcript')
	.action(sessionShow);

// Group chat commands - start and drive multi-agent group chats in the desktop app.
// `start` is how a script hands a job to a moderator (the release commands use it);
// participants join by @mention, exactly as when a user types them. Never moves the view.
const groupChat = program
	.command('group-chat')
	.description('Start, message, and inspect group chats in the desktop app');

groupChat
	.command('start <name>')
	.description('Create a group chat and send its moderator the opening message')
	.option(
		'-p, --participant <agent>',
		'Participant agent ID or name (repeatable; at least one)',
		(value: string, prev: string[]) => [...prev, value],
		[] as string[]
	)
	.option(
		'--moderator <agent-type>',
		"Moderator agent type (e.g. claude-code); defaults to the first participant's type"
	)
	.option(
		'--moderator-ssh-remote <id>',
		'Run the moderator on this SSH remote (ID or unique prefix) instead of this machine'
	)
	.option('-m, --message <text>', 'Opening message for the moderator (defaults to the name)')
	.option('--message-file <path>', 'Read the opening message from a file')
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatStart);

groupChat
	.command('send <chat> [message]')
	.description('Send a message to a group chat (ID, ID prefix, or name); refused while busy')
	.option('--message-file <path>', 'Read the message from a file')
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatSend);

groupChat
	.command('status <chat>')
	.description("Show a group chat's state, participants, and latest messages")
	.option('--tail <n>', 'How many recent messages to print (default 5; 0 for none)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatStatus);

groupChat
	.command('list')
	.description('List group chats and whether each is busy')
	.option('--all', 'Include archived chats')
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatList);

groupChat
	.command('stop <chat>')
	.description("Stop a group chat's moderator and participants")
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatStop);

groupChat
	.command('add <chat> <agent>')
	.description(
		'Add an agent (ID, ID prefix, or name) to a group chat without an @mention; linked by ID'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatAdd);

groupChat
	.command('archive <chat>')
	.description(
		'Archive a group chat (stops its moderator and participants); --restore brings it back'
	)
	.option('--restore', 'Unarchive the chat instead')
	.option('--json', 'Output as JSON (for scripting)')
	.action(groupChatArchive);

groupChat
	.command('unread <chat>')
	.description('Mark a group chat unread (the red dot on its Left Bar row)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((chat: string, options: { json?: boolean }) => groupChatUnread(chat, true, options));

groupChat
	.command('read <chat>')
	.description("Clear a group chat's unread dot")
	.option('--json', 'Output as JSON (for scripting)')
	.action((chat: string, options: { json?: boolean }) => groupChatUnread(chat, false, options));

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
	.option(
		'--heading <text>',
		'Markdown only: land on this heading, by its text or slug (fails if the file has no such heading)'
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
	.description(
		'Open a URL as a browser tab in the Maestro desktop app (http(s), file://, or a path to a local .html/.htm file)'
	)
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
	.option('--list', 'List every openable surface, its tabs, and its shortcut')
	.option('--json', 'Output as JSON (for scripting)')
	.action(openModal);

// Image commands - reach the screenshots a user pasted into the chat.
//
// The agent can see a pasted image but has no path to it, so saving one used to
// be a right-click only the human could perform. `image list` names them and
// `image save` writes the bytes to disk.
const image = program
	.command('image')
	.description('List and save images pasted into a Maestro chat');

image
	.command('list')
	.description("List images pasted into an agent's conversation, newest first")
	.option('-a, --agent <id>', 'Only this agent (defaults to every agent)')
	.option('-t, --tab <tab-id>', 'Only this AI tab')
	.option('--limit <n>', 'Maximum images to show (default: 20)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(imageList);

image
	.command('save [target]')
	.description('Save a pasted image to disk (target: index, handle, or "latest")')
	.option('-a, --agent <id>', 'Only this agent (defaults to every agent)')
	.option('-t, --tab <tab-id>', 'Only this AI tab')
	.option(
		'-o, --output <path>',
		'File or directory to write (default: a generated name in the cwd)'
	)
	.option('--all', 'Save every image in scope instead of just the newest')
	.option('--force', 'Overwrite an existing file named by --output')
	.option('--json', 'Output as JSON (for scripting)')
	.action(imageSave);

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
	.option(
		'--queue',
		'Launch now if the agent is idle, otherwise queue behind its current Auto Run (implies --launch; list with auto-run-queue)'
	)
	.action(autoRun);

// Auto Run queue - the runs `auto-run --queue` stacked behind an agent's current run.
program
	.command('auto-run-queue')
	.description(
		"List the Auto Runs queued behind an agent's current run, or remove, clear, or resume them"
	)
	.option('-a, --agent <id>', 'Target agent ID (list: omit to show every agent with a queue)')
	.option('--remove <queueId>', 'Remove one queued run by its queue ID (or a unique prefix)')
	.option('--clear', 'Remove every queued run for the agent')
	.option(
		'--resume',
		'Release a held queue (after a Stop or a failed launch) and start the next run if the agent is idle'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(autoRunQueue);

// Auto Run control commands - stop a run and recover from an error pause. These
// complement `auto-run` (which launches) for full lifecycle control.
program
	.command('stop-auto-run')
	.description('Stop the active Auto Run for an agent')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => stopAutoRun(options.agent, options));

program
	.command('resume-auto-run')
	.description('Resume an Auto Run that paused on an error')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => resumeAutoRun(options.agent, options));

program
	.command('skip-auto-run')
	.description('Skip the current document of an error-paused Auto Run and continue')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => skipAutoRun(options.agent, options));

program
	.command('abort-auto-run')
	.description('Abort an error-paused Auto Run')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => abortAutoRun(options.agent, options));

program
	.command('reset-auto-run-tasks <filename>')
	.description('Reset all completed [x] tasks back to [ ] in an Auto Run document')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((filename, options) => resetAutoRunTasks(options.agent, filename, options));

program
	.command('auto-run-status')
	.description('Show whether an Auto Run is active and its document/task progress')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => autoRunStatus(options.agent, options));

program
	.command('auto-run-folder <path>')
	.description(
		"Point an agent at a different Auto Run folder (relative paths resolve against this shell's cwd)"
	)
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--json', 'Output as JSON (for scripting)')
	.action((folder, options) => autoRunFolder(options.agent, folder, options));

// Steering commands - the CLI half of the Thought Stream's Steer Auto Run bar.
// A note parks until the run dispatches its next task, then opens that task's
// prompt. Named for Auto Run because "steering" also means typing into a live
// chat turn, which is a different mechanism with no CLI verb here.
const steerAutoRun = program
	.command('steer-auto-run')
	.description('Course-correct a running Auto Run without stopping it');

steerAutoRun
	.command('send <note>')
	.description('Send a steering note; it is delivered at the start of the next task')
	.requiredOption('-a, --agent <id>', 'Agent whose Auto Run to steer')
	.option('--background', 'Queue it without flashing the "Steering note queued" confirmation')
	.option('--focus', 'Show the confirmation flash (the default)')
	.option('--json', 'Output the stored note as JSON')
	.action(steerAutoRunSend);

steerAutoRun
	.command('list')
	.description('Show the notes still waiting, and each delivered note with its task reply')
	.requiredOption('-a, --agent <id>', 'Agent whose steering notes to read')
	.option('--background', 'Accepted and ignored: reading the notes changes nothing on screen')
	.option('--focus', 'Accepted and ignored: reading the notes changes nothing on screen')
	.option('--json', 'Output as JSON, including each full reply')
	.action(steerAutoRunList);

steerAutoRun
	.command('cancel <note-id>')
	.description('Take back a note no task has read yet (accepts a unique id prefix)')
	.requiredOption('-a, --agent <id>', 'Agent that holds the note')
	.option('--background', 'Accepted and ignored: cancelling a note raises no notice')
	.option('--focus', 'Accepted and ignored: cancelling a note raises no notice')
	.option('--json', 'Output the cancelled note as JSON')
	.action(steerAutoRunCancel);

// Git Diff review comments - the CLI half of the Git Diff viewer's Review tray.
// Comments are pinned to lines of the agent's current diff and sent to it as
// one prompt, each with its path:lines and hunk.
const diffReview = program
	.command('diff-review')
	.description("Pin review comments to lines of an agent's git diff and send them as one review");

diffReview
	.command('list')
	.description('Show the pending comments, flagging any whose lines changed since')
	.requiredOption('-a, --agent <id>', 'Agent whose diff is being reviewed')
	.option('--background', 'Accepted and ignored: listing comments changes nothing on screen')
	.option('--focus', 'Accepted and ignored: listing comments changes nothing on screen')
	.option('--json', 'Output as JSON')
	.action(diffReviewList);

diffReview
	.command('add <path> <lines> <comment>')
	.description('Pin a comment to path:lines of the current diff (lines: 12 or 12-14)')
	.requiredOption('-a, --agent <id>', 'Agent whose diff is being reviewed')
	.option('--side <side>', 'Which version the line numbers are in: new (default) or old', 'new')
	.option('--background', 'Accepted and ignored: adding a comment raises no notice')
	.option('--focus', 'Accepted and ignored: adding a comment raises no notice')
	.option('--json', 'Output the new comment as JSON')
	.action(diffReviewAdd);

diffReview
	.command('edit <comment-id> <comment>')
	.description('Reword a pending comment, keeping its id and lines (accepts a unique id prefix)')
	.requiredOption('-a, --agent <id>', 'Agent whose diff is being reviewed')
	.option('--background', 'Accepted and ignored: editing a comment raises no notice')
	.option('--focus', 'Accepted and ignored: editing a comment raises no notice')
	.option('--json', 'Output the updated comment as JSON')
	.action(diffReviewEdit);

diffReview
	.command('remove <comment-id>')
	.description('Drop one pending comment (accepts a unique id prefix)')
	.requiredOption('-a, --agent <id>', 'Agent whose diff is being reviewed')
	.option('--background', 'Accepted and ignored: removing a comment raises no notice')
	.option('--focus', 'Accepted and ignored: removing a comment raises no notice')
	.option('--json', 'Output the removed comment as JSON')
	.action(diffReviewRemove);

diffReview
	.command('clear')
	.description('Discard every pending comment')
	.requiredOption('-a, --agent <id>', 'Agent whose diff is being reviewed')
	.option('--background', 'Accepted and ignored: discarding raises no notice')
	.option('--focus', 'Accepted and ignored: discarding raises no notice')
	.option('--json', 'Output as JSON')
	.action(diffReviewClear);

diffReview
	.command('send')
	.description('Send every current comment to the agent as one queued prompt')
	.requiredOption('-a, --agent <id>', 'Agent to send the review to')
	.option('--compose', "Put the review in the agent's message box instead of sending it")
	.option('--background', 'Deliver without switching the view (the default)')
	.option('--focus', 'Take the user to the agent, as the Send Review button does')
	.option('--json', 'Output what was sent, what was left behind, and the prompt as JSON')
	.action(diffReviewSend);

// File review comments - the CLI half of the File Preview's Review tray.
// Comments are pinned to lines of one file ("Comment on line" on the File
// Preview's right-click menu) and sent to the agent as one prompt, each with
// its path:lines and the lines it quotes.
const fileReview = program
	.command('file-review')
	.description('Pin review comments to lines of a file and send them to an agent as one review');

fileReview
	.command('list <file>')
	.description('Show the pending comments on a file, flagging any whose lines changed since')
	.requiredOption('-a, --agent <id>', 'Agent the review goes to')
	.option('--background', 'Accepted and ignored: listing comments changes nothing on screen')
	.option('--focus', 'Accepted and ignored: listing comments changes nothing on screen')
	.option('--json', 'Output as JSON')
	.action(fileReviewList);

fileReview
	.command('add <file> <lines> <comment>')
	.description('Pin a comment to lines of a file (lines: 12 or 12-14), quoting them from disk')
	.requiredOption('-a, --agent <id>', 'Agent the review goes to')
	.option('--background', 'Accepted and ignored: adding a comment raises no notice')
	.option('--focus', 'Accepted and ignored: adding a comment raises no notice')
	.option('--json', 'Output the new comment as JSON')
	.action(fileReviewAdd);

fileReview
	.command('edit <file> <comment-id> <comment>')
	.description('Reword a pending comment, keeping its id and lines (accepts a unique id prefix)')
	.requiredOption('-a, --agent <id>', 'Agent the review goes to')
	.option('--background', 'Accepted and ignored: editing a comment raises no notice')
	.option('--focus', 'Accepted and ignored: editing a comment raises no notice')
	.option('--json', 'Output the updated comment as JSON')
	.action(fileReviewEdit);

fileReview
	.command('remove <file> <comment-id>')
	.description('Drop one pending comment (accepts a unique id prefix)')
	.requiredOption('-a, --agent <id>', 'Agent the review goes to')
	.option('--background', 'Accepted and ignored: removing a comment raises no notice')
	.option('--focus', 'Accepted and ignored: removing a comment raises no notice')
	.option('--json', 'Output the removed comment as JSON')
	.action(fileReviewRemove);

fileReview
	.command('clear <file>')
	.description('Discard every pending comment on a file')
	.requiredOption('-a, --agent <id>', 'Agent the review goes to')
	.option('--background', 'Accepted and ignored: discarding raises no notice')
	.option('--focus', 'Accepted and ignored: discarding raises no notice')
	.option('--json', 'Output as JSON')
	.action(fileReviewClear);

fileReview
	.command('send <file>')
	.description('Send every current comment on a file to the agent as one queued prompt')
	.requiredOption('-a, --agent <id>', 'Agent to send the review to')
	.option('--compose', "Put the review in the agent's message box instead of sending it")
	.option('--background', 'Deliver without switching the view (the default)')
	.option('--focus', 'Take the user to the agent, as the Send Review button does')
	.option('--json', 'Output what was sent, what was left behind, and the prompt as JSON')
	.action(fileReviewSend);

// Prompt Links - `maestro://run/<token>` URLs that open a new tab in one agent
// and send one stored prompt. The URL carries only a random token; creating a
// link needs the Prompt Links Encore Feature. Same service as the Prompt Links
// window (Opt+Cmd+Shift+L).
const promptLink = program
	.command('prompt-link')
	.description(
		'Create, list, and revoke one-shot maestro://run links (the window: `open prompt-links`)'
	);

promptLink
	.command('create <agent> [prompt]')
	.description('Create a link that runs PROMPT in a new tab of AGENT; prints the URL once')
	.option('--prompt-file <path>', 'Read the prompt from a file instead of the argument')
	.option('--uses <n>', 'How many times the link may run: a number, or "unlimited" (default: 1)')
	.option('--expires <duration>', 'Expire after 12h, 7d, 30d, ... or "never" (default: never)')
	.option('--label <text>', 'A name to recognize the link by in lists and toasts')
	.option(
		'--open <mode>',
		'Where the tab opens when the link fires: background (default) or foreground'
	)
	.option('--background', 'Accepted and ignored: creating a link changes nothing on screen')
	.option('--focus', 'Accepted and ignored: creating a link changes nothing on screen')
	.option('--json', 'Output the URL and link as JSON')
	.action(promptLinkCreate);

promptLink
	.command('list')
	.description('List active prompt links (never their URLs: only a hash is stored)')
	.option('--all', 'Include used, expired, and revoked links')
	.option('--background', 'Accepted and ignored: listing changes nothing on screen')
	.option('--focus', 'Accepted and ignored: listing changes nothing on screen')
	.option('--json', 'Output as JSON')
	.action(promptLinkList);

promptLink
	.command('revoke <id>')
	.description('Revoke a prompt link so it never runs again (accepts a unique id prefix)')
	.option('--background', 'Accepted and ignored: revoking changes nothing on screen')
	.option('--focus', 'Accepted and ignored: revoking changes nothing on screen')
	.option('--json', 'Output the revoked link as JSON')
	.action(promptLinkRevoke);

// Playbook Exchange - browse and install community playbooks
const marketplace = program
	.command('marketplace')
	.description('Browse and import Playbook Exchange playbooks (the modal: `open marketplace`)');

marketplace
	.command('list')
	.description('List playbooks in the official + local catalog')
	.option('-c, --category <name>', 'Only this category')
	.option('-s, --search <text>', 'Match id, title, description, or tags')
	.option('--refresh', 'Bypass the catalog cache')
	.option('--json', 'Output as JSON (for scripting)')
	.action(marketplaceList);

marketplace
	.command('show <playbook-id>')
	.description("Show a playbook's details, documents, and README")
	.option('--json', 'Output as JSON (for scripting)')
	.action(marketplaceShow);

marketplace
	.command('import <playbook-id>')
	.description("Install a playbook into an agent's Auto Run folder")
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('-f, --folder <name>', 'Folder name under the Auto Run folder (default: from the title)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(marketplaceImport);

// Remove playbook command - delete a saved playbook from an agent
program
	.command('remove-playbook <agent-id> <playbook-id>')
	.description('Remove a saved playbook from an agent (find IDs via "list playbooks -a <agent>")')
	.option('--json', 'Output as JSON (for scripting)')
	.action((agentId, playbookId, options) => removePlaybook(agentId, playbookId, options));

// Cue commands - interact with Maestro Cue automation
const cue = program.command('cue').description('Interact with Maestro Cue automation');

cue
	.command('trigger <subscription-name>')
	.description('Manually trigger a Cue subscription by name')
	.option('-p, --prompt <text>', 'Override the subscription prompt with custom text')
	.option('--json', 'Output as JSON (for scripting)')
	.option('--source-agent-id <id>', 'Agent ID to pass as source context for write-back')
	.action(cueTrigger);

cue
	.command('list')
	.description('List all Cue subscriptions across agents')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueList);

cue
	.command('status')
	.description('Show whether the Cue engine is running, stopped, or blocked by a lease')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueStatus);

// Read or change the model one subscription runs on. No setting flag = read.
// Works with the desktop app closed; the engine's YAML watcher picks it up.
cue
	.command('model <subscription-name>')
	.description(
		'Show or set the model tier, exact model, and effort a Cue subscription runs at (no setting flag = show)'
	)
	.option('-a, --agent <id-or-name>', 'Scope to one agent (required when the name exists on two)')
	.option('--tier <level>', 'Model tier: low, medium, high (mapped per provider)')
	.option('--model <id>', 'Exact model id (instead of --tier)')
	.option('--effort <level>', 'Effort: low, medium, high (mapped per provider)')
	.option('--clear-model', "Remove the tier / model and use the agent's own model")
	.option('--clear-effort', "Remove the effort and use the agent's own effort")
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueModel);

cue
	.command('enable <subscription>')
	.description('Turn a Cue subscription on (name, or the full id from `cue list --json`)')
	.option('-a, --agent <id>', 'Disambiguate a name several agents share')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueEnable);

cue
	.command('disable <subscription>')
	.description('Turn a Cue subscription off without deleting it')
	.option('-a, --agent <id>', 'Disambiguate a name several agents share')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueDisable);

// Suspend / resume whole pipelines - the Pipeline List's Suspend and Resume
// buttons. Writes the agents' cue.yaml directly, so it works with the app closed.
cue
	.command('pipelines')
	.description('List Cue pipelines with their owning agent, group, and suspended state')
	.option('-a, --agent <id-or-name>', 'Only pipelines this agent owns')
	.option('-g, --group <id-or-name>', 'Only pipelines owned by an agent in this Left Bar group')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cuePipelines);

cue
	.command('suspend [pipelines...]')
	.description(
		'Switch off every subscription of the named pipelines, or of every pipeline an agent or group owns'
	)
	.option('-a, --agent <id-or-name>', 'Suspend every pipeline this agent owns')
	.option(
		'-g, --group <id-or-name>',
		'Suspend every pipeline owned by an agent in this Left Bar group'
	)
	.option('--dry-run', 'Show which pipelines would change without writing anything')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueSuspend);

cue
	.command('resume [pipelines...]')
	.description(
		'Switch every subscription of the named pipelines back on, or of every pipeline an agent or group owns'
	)
	.option('-a, --agent <id-or-name>', 'Resume every pipeline this agent owns')
	.option(
		'-g, --group <id-or-name>',
		'Resume every pipeline owned by an agent in this Left Bar group'
	)
	.option('--dry-run', 'Show which pipelines would change without writing anything')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueResume);

cue
	.command('fleet')
	.description(
		'The Cue Dashboard: runs per hour over the last day, the next fires, what triggers what, and what needs attention'
	)
	.option('--hour <hour>', 'List what ran in one local hour (0-23, or a timestamp)')
	.option('--heartbeats', 'Count time.heartbeat runs too (hidden by default, like the Dashboard)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueFleet);

cue
	.command('activity')
	.description('Show recent Cue runs, newest first')
	.option('-a, --agent <id>', 'Only runs for this agent')
	.option('-n, --limit <n>', 'How many runs to show (default 20)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueActivity);

// Cue schedule - author / inspect / edit / cancel Scheduled Tasks (the
// clock-driven subscriptions: time.once, time.scheduled, time.heartbeat).
// Primary agent surface for "in 20 minutes do X", "remind me at 4pm…", and
// "every weekday at 9am…" - writes directly to the agent's `.maestro/cue.yaml`
// so it works without the desktop app running. The same tasks are listed and
// editable in the app under Maestro Cue → Scheduled Tasks. See
// `cue-schedule.ts` for the full flag matrix.
cue
	.command('schedule')
	.description('Create a scheduled task (or --list / --cancel / --reschedule / --pause)')
	.option('--in <duration>', 'One-shot: fire after a relative delay (e.g. 30s, 20m, 2h, 1d)')
	.option('--at <timestamp>', 'One-shot: fire at ISO-8601 timestamp or "YYYY-MM-DD HH:MM" (local)')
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
	.option('-p, --prompt <text>', 'Prompt to send when the task fires')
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
	.option('--model <id>', 'Exact model id for the prompt run (instead of --tier)')
	.option('--effort <level>', 'Effort for the prompt run: low, medium, high (mapped per provider)')
	.option(
		'--keep-on-failure',
		'Keep the subscription on a failed/timed-out run (default: self-destructs on both success and failure)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(cueSchedule);

// Cue pipeline subcommands - manage entries in cue-pipeline-layout.json.
// Designed for batch scaffolding (e.g. PowerShell scripts that bootstrap
// a fleet of project agents with a templated pipeline). All mutations go
// through the daemon so they don't race with the desktop app's own writes.
const cuePipeline = cue
	.command('pipeline')
	.description('Manage Cue pipeline layout entries (cue-pipeline-layout.json)');

cuePipeline
	.command('list')
	.description('List all pipelines in the layout file')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cuePipelineList);

cuePipeline
	.command('get <name>')
	.description('Print one pipeline entry as JSON to stdout')
	.option('--json', 'Output as JSON (default; flag kept for parity)')
	.action(cuePipelineGet);

cuePipeline
	.command('export <name>')
	.description('Alias for `get`: print one pipeline entry as JSON to stdout')
	.option('--json', 'Output as JSON (default; flag kept for parity)')
	.action(cuePipelineExport);

cuePipeline
	.command('add <name>')
	.description('Add a new pipeline entry from a JSON file')
	.requiredOption('--from <file>', 'JSON file with one pipeline entry (matches `get` output)')
	.option('--force', 'Replace any existing pipeline with the same name/id')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cuePipelineAdd);

cuePipeline
	.command('replace <name>')
	.description('Replace an existing pipeline entry from a JSON file')
	.requiredOption('--from <file>', 'JSON file with one pipeline entry (matches `get` output)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cuePipelineReplace);

cuePipeline
	.command('remove <name>')
	.description('Remove a pipeline entry by name or id')
	.option('--force', 'Suppress the no-op error when the pipeline is already absent')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cuePipelineRemove);

// Director's Notes commands
const directorNotes = program
	.command('director-notes')
	.description("Director's Notes: unified history and AI synopsis");

directorNotes
	.command('history')
	.description('Show unified history across all agents')
	.option('-d, --days <n>', 'Lookback period in days (default: from app settings)')
	.option('-f, --format <type>', 'Output format: json, markdown, text (default: text)')
	.option('--filter <type>', 'Filter by entry type: auto, user, cue, agent')
	.option('-l, --limit <n>', 'Maximum entries to show (default: 100)')
	.option(
		'-s, --search <text>',
		'Only entries whose summary, response, tab name, agent name, or sender match <text>'
	)
	.option('--json', 'Output as JSON (shorthand for --format json)')
	.action(directorNotesHistory);

directorNotes
	.command('synopsis')
	.description('Generate AI synopsis of recent activity (requires running Maestro app)')
	.option('-d, --days <n>', 'Lookback period in days (default: from app settings)')
	.option('-f, --format <type>', 'Output format: json, markdown, text (default: text)')
	.option('--json', 'Output as JSON (shorthand for --format json)')
	.action(directorNotesSynopsis);

// Status command - check if Maestro desktop app is running and reachable
program
	.command('status')
	.description(
		'Check if the Maestro desktop app is running and reachable, and how long it has been up'
	)
	.action(status);

// Version command - report the running app's version + build commit hash (the
// hash shown in the About modal), plus the CLI's own version.
program
	.command('version')
	.description("Show the running Maestro app's version, build commit hash, and uptime")
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => version(cliVersion, options));

// Doctor command - diagnose connection, version skew, handler support, SSH config
program
	.command('doctor')
	.description('Diagnose CLI connectivity, version skew, and configuration')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => doctor(cliVersion, options));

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
	.action((options) => reference(program, options));

// Create agent command - create a new agent in the Maestro desktop app
program
	.command('create-agent <name>')
	.description('Create a new agent in the Maestro desktop app')
	.requiredOption('-d, --cwd <path>', 'Working directory for the agent')
	.option(
		'-t, --type <type>',
		'Agent type (claude-code, codex, opencode, factory-droid, copilot-cli, antigravity, gemini-cli, qwen3-coder)',
		'claude-code'
	)
	.option('-g, --group <id>', 'Group ID to assign the agent to')
	.option('--nudge <message>', 'Nudge message appended to every user message')
	.option('--new-session-message <message>', 'Message prefixed to first message in new sessions')
	.option('--custom-path <path>', 'Custom binary path for the agent')
	.option('--custom-args <args>', 'Custom CLI arguments for the agent')
	.option(
		'--env <KEY=VALUE>',
		'Environment variable (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option('--model <model>', 'Model override (e.g., sonnet, opus)')
	.option('--effort <level>', 'Effort/reasoning level override')
	.option(
		'--cyber-access-program <program>',
		'Codex Cyber Access Program every turn requests: default (follow config.toml) | standard (Daybreak off) | daybreak_blue | daybreak_red (Codex agents only; Daybreak needs account enrollment)'
	)
	.option('--context-window <size>', 'Context window size in tokens')
	.option('--provider-path <path>', 'Custom provider path')
	.option('--ssh-remote <id>', 'SSH remote ID for remote execution')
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

// Create group command - create a new group in the Maestro desktop app
program
	.command('create-group <name>')
	.description('Create a new group in the Maestro desktop app')
	.option('-e, --emoji <emoji>', 'Emoji icon for the group')
	.option(
		'--icon <icon-id>',
		'Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji'
	)
	.option('--color <color>', 'Label color as #RRGGBB, or a plugin color ID')
	.option('--parent <group-id>', 'Create inside this root group')
	.option('--json', 'Output as JSON (for scripting)')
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
	.description("Update a group's name, icon, color, or parent in the Maestro desktop app")
	.option('-n, --name <name>', 'New group name')
	.option('-e, --emoji <emoji>', 'Emoji icon for the group. Mutually exclusive with --icon')
	.option(
		'--icon <icon-id>',
		'Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji'
	)
	.option('--color <color>', 'Label color as #RRGGBB, or a plugin color ID')
	.option('--parent <group-id>', 'Move the group inside this root group')
	.option('--clear-emoji', 'Reset the emoji to the default folder')
	.option('--clear-icon', 'Remove the icon')
	.option('--clear-color', 'Remove the label color')
	.option('--clear-parent', 'Promote the group to the top level')
	.option('--json', 'Output as JSON (for scripting)')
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
	.description('Remove an agent from the Maestro desktop app')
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
		'--ssh-remote <id>',
		'Set the SSH remote for remote execution (use "none" to revert to local; agent must be stopped)'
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
		(value: string, prev: string[]) => [...(prev ?? []), value],
		[] as string[]
	)
	.option('--clear-env', 'Clear all per-agent environment variables')
	.option('--model <model>', 'Model override (e.g. sonnet, opus; empty string clears)')
	.option('--effort <level>', 'Effort/reasoning level override (empty string clears)')
	.option(
		'--cyber-access-program <program>',
		'Codex Cyber Access Program every turn requests: default (clears; follow config.toml) | standard (Daybreak off) | daybreak_blue | daybreak_red (Codex agents only; Daybreak needs account enrollment)'
	)
	.option('--context-window <size>', 'Context window size in tokens (0 or "none" clears)')
	.option(
		'--token-source <mode>',
		'Claude token source: api | tui | dynamic (Claude Code agents only)'
	)
	.option('--maestro-p-path <path>', 'Override the maestro-p binary path (empty string clears)')
	.option('--bookmark <bool>', 'Bookmark the agent in the Left Bar (true/false)')
	.option(
		'--provider <type>',
		'Switch the agent provider (resets tabs + clears provider config; requires --force)'
	)
	.option('--force', 'Confirm a destructive change (required for --provider)')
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
	.option(
		'--tab <tab>',
		'Also focus this AI tab of the agent: its ID, a unique ID prefix, or its name'
	)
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

// Tab commands - manage an agent's AI tabs in the desktop app. Every verb that
// takes <tab-id> also accepts the literal "active" (with -a to say whose).
const tab = program.command('tab').description("Manage an agent's tabs in the desktop app");

/**
 * Options every tab-targeted verb shares: --agent disambiguates the "active"
 * tab id, --json switches to machine output. Registered once so a new verb
 * can't quietly ship without them.
 */
const tabTargetOptions = (cmd: Command): Command =>
	cmd
		.option('-a, --agent <id>', 'Whose active tab, when <tab-id> is "active"')
		.option('--json', 'Output as JSON (for scripting)');

tab
	.command('new')
	.description('Open a new tab for an agent (optionally seeded with a prompt)')
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('-p, --prompt <text>', 'Seed the new AI tab with this prompt')
	.option('--background', 'Create the tab without moving the view (agent and tab stay put)')
	.option('--focus', 'Switch to the new tab after creating it (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => tabNew(options));

tabTargetOptions(tab.command('close <tab-id>'))
	.description('Close a tab (owning agent is resolved automatically)')
	.action((tabId, options) => tabClose(tabId, options));

tab
	.command('reopen')
	.description("Reopen an agent's most recently closed tab (same as Cmd+Shift+T)")
	.requiredOption('-a, --agent <id>', 'Target agent ID')
	.option('--background', "Restore the tab without changing the agent's visible tab")
	.option('--focus', 'Make the reopened tab the visible one (default)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => tabReopen(options));

tabTargetOptions(tab.command('rename <tab-id> <new-name>'))
	.description('Rename a tab')
	.action((tabId, newName, options) => tabRename(tabId, newName, options));

tabTargetOptions(tab.command('star <tab-id>'))
	.description('Star a tab')
	.action((tabId, options) => tabStar(tabId, true, options));

tabTargetOptions(tab.command('unstar <tab-id>'))
	.description('Unstar a tab')
	.action((tabId, options) => tabStar(tabId, false, options));

tabTargetOptions(tab.command('unread <tab-id>'))
	.description('Mark a tab unread (flags it for the human in the tab bar)')
	.action((tabId, options) => tabUnread(tabId, true, options));

tabTargetOptions(tab.command('read <tab-id>'))
	.description("Clear a tab's unread marker")
	.action((tabId, options) => tabUnread(tabId, false, options));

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

tabTargetOptions(tab.command('save-to-history <tab-id> <bool>'))
	.description("Enable/disable synopsizing this tab's completions into History (true/false)")
	.action((tabId, bool, options) =>
		tabSaveToHistory(tabId, tabBoolArg(bool, 'save-to-history'), options)
	);

tabTargetOptions(tab.command('show <tab-id>'))
	.description("Show one tab's settings (model, effort, cyber access, thinking, access, history)")
	.action((tabId, options) => tabShow(tabId, options));

tabTargetOptions(tab.command('thinking <tab-id> <mode>'))
	.description('Set the thinking display: off, on, sticky, or cycle')
	.action((tabId, mode, options) => {
		const v = String(mode).trim().toLowerCase();
		if (v !== 'cycle' && asThinkingMode(v) === undefined) {
			console.error(`Invalid mode "${mode}". Use off, on, sticky, or cycle.`);
			process.exit(1);
		}
		return tabThinking(tabId, v as ThinkingMode | 'cycle', options);
	});

tabTargetOptions(tab.command('read-only <tab-id> <bool>'))
	.description('Put the tab in read-only/plan mode so the agent cannot modify files')
	.action((tabId, bool, options) => tabReadOnly(tabId, tabBoolArg(bool, 'read-only'), options));

tabTargetOptions(tab.command('model <tab-id> <model>'))
	.description('Override the model for this tab ("inherit" clears the override)')
	.action((tabId, model, options) =>
		tabModel(tabId, isInheritValue(model) ? null : model, options)
	);

tabTargetOptions(tab.command('effort <tab-id> <level>'))
	.description('Override the effort/reasoning level for this tab ("inherit" clears it)')
	.action((tabId, level, options) =>
		tabEffort(tabId, isInheritValue(level) ? null : level, options)
	);

tabTargetOptions(tab.command('cyber-access <tab-id> <program>'))
	.description(
		'Override the Codex Cyber Access Program for this tab: standard (Daybreak off) | daybreak_blue | daybreak_red ("inherit" clears it)'
	)
	.action((tabId, value, options) => {
		const program = isInheritValue(value) ? null : parseCodexCyberAccessInput(value);
		if (program === undefined) {
			console.error(
				`Invalid program "${value}". Use standard, daybreak_blue, daybreak_red, or inherit.`
			);
			process.exit(1);
		}
		return tabCyberAccess(tabId, program, options);
	});

tabTargetOptions(tab.command('enter-to-send <tab-id> <bool>'))
	.description('Per-tab send key: true = Enter, false = Cmd+Enter, "inherit" = global setting')
	.action((tabId, bool, options) =>
		tabEnterToSend(tabId, isInheritValue(bool) ? null : tabBoolArg(bool, 'enter-to-send'), options)
	);

tabTargetOptions(tab.command('move <tab-id> <position>'))
	.description('Move a tab to a position in its agent\'s tab bar (0-based, or "first"/"last")')
	.action((tabId, position, options) => tabMove(tabId, position, options));

// Create SSH remote command - add a new SSH remote configuration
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
	.option(
		'--env <KEY=VALUE>',
		'Remote environment variable (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option(
		'--ssh-option <KEY=VALUE>',
		'Extra ssh -o option, e.g. ProxyCommand=... or ConnectTimeout=45 (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option('--ssh-config', 'Use ~/.ssh/config for connection settings (host becomes Host pattern)')
	.option('--disabled', 'Create in disabled state')
	.option('--set-default', 'Set as the global default SSH remote')
	.option('--json', 'Output as JSON (for scripting)')
	.action(createSshRemote);

// Update SSH remote command - edit an existing SSH remote configuration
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
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option('--clear-env', 'Remove all remote environment variables before applying --env')
	.option(
		'--disable-env <KEY>',
		'Switch an env var off, keeping its value (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option(
		'--enable-env <KEY>',
		'Switch a previously disabled env var back on (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option(
		'--ssh-option <KEY=VALUE>',
		'Extra ssh -o option, merged with existing (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option('--clear-ssh-options', 'Remove all extra ssh -o options before applying --ssh-option')
	.option(
		'--disable-ssh-option <KEY>',
		'Switch an ssh -o option off, keeping its value (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option(
		'--enable-ssh-option <KEY>',
		'Switch a previously disabled ssh -o option back on (repeatable)',
		(val: string, prev: string[]) => [...prev, val],
		[] as string[]
	)
	.option('--ssh-config <bool>', 'Use ~/.ssh/config for connection settings (true/false)')
	.option('--enabled <bool>', 'Enable or disable this remote (true/false)')
	.option('--set-default', 'Set as the global default SSH remote')
	.option('--json', 'Output as JSON (for scripting)')
	.action(updateSshRemote);

// Remove SSH remote command - delete an SSH remote configuration
program
	.command('remove-ssh-remote <remote-id>')
	.description('Remove an SSH remote configuration')
	.option('--json', 'Output as JSON (for scripting)')
	.action(removeSshRemote);

// Test SSH remote command - dial a configured remote and report the result
program
	.command('test-ssh-remote <remote-id>')
	.description('Test an SSH remote connection and report what the remote answered')
	.option('-a, --agent <command>', 'Also check whether this binary is on the remote PATH')
	.option('--timeout <seconds>', 'Give up after this many seconds (default: 60)')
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

// Display / typography commands
//
// Addressed by SURFACE rather than by settings key: `settings set` can already
// write these ten keys, but only if you know their names and the
// Display / typography commands
//
// Addressed by SURFACE rather than by settings key: `settings set` can already
// write these twelve keys, but only if you know their names and the
// empty-string-means-inherit convention. These validate against the shared
// registry, so a scripted setup can put the app in a known typographic state.
const display = program
	.command('display')
	.description('View and manage typography (fonts, sizes, zoom)');

display
	.command('font [surface] [value]')
	.description(
		'Get or set a surface font. Surfaces: interface, terminal, chat, filePreview, documentGraph, fileEditor. Pass "inherit" (or "inherit:terminal") to follow a root surface. Omit the surface to list all.'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((surface: string | undefined, value: string | undefined, options: { json?: boolean }) => {
		if (!surface) displayFontList(options);
		else displayFont(surface, value, options);
	});

display
	.command('size <surface> [value]')
	.description('Get or set a surface font size in px. Pass "inherit" to follow the interface size.')
	.option('--json', 'Output as JSON (for scripting)')
	.action(displayFontSize);

display
	.command('zoom [level]')
	.description('Get or set the global zoom applied to every surface (e.g. 125% or 1.25)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(displayZoom);

display
	.command('preset [name]')
	.description(
		'Get the active typography preset, or reset every font and size to one (default | hacker | maesbro)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(displayPreset);

display
	.command('heading [level]')
	.description(
		'Get or set the font and size of a markdown heading level (h1-h6). Omit the level to list all six. Pass "default" to --font or --size to clear one field, or --reset to clear the level (or every level when none is named).'
	)
	.option(
		'--font <family>',
		'Font family for this level ("default" keeps the surrounding text font)'
	)
	.option('--size <px>', 'Size in px before zoom ("default" keeps the stylesheet size)')
	.option('--reset', 'Restore the default style (one level, or all six when no level is named)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(displayHeading);

display
	.command('fonts')
	.description('List the fonts bundled with Maestro (guaranteed available on any machine)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(displayFontsCatalog);

// Settings commands
const settings = program.command('settings').description('View and manage Maestro configuration');

settings
	.command('list')
	.description('List all settings with current values')
	.option('--json', 'Output as JSON lines (for scripting)')
	.option('-v, --verbose', 'Show descriptions for each setting (useful for LLM context)')
	.option('--keys-only', 'Show only setting key names')
	.option('--defaults', 'Show default values alongside current values')
	.option('-c, --category <name>', 'Filter by category (e.g., appearance, shell, editor)')
	.option('--show-secrets', 'Show sensitive values like API keys (masked by default)')
	.action(settingsList);

settings
	.command('get <key>')
	.description(
		'Get the value of a setting (supports dot-notation, e.g., encoreFeatures.directorNotes)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.option('-v, --verbose', 'Show full details including description, type, and default')
	.action(settingsGet);

settings
	.command('set <key> <value>')
	.description('Set a setting value (auto-detects type: bool, number, JSON, string)')
	.option('--json', 'Output as JSON (for scripting)')
	.option('--raw <json>', 'Pass an explicit JSON value (bypasses auto type coercion)')
	.action(settingsSet);

settings
	.command('reset <key>')
	.description('Reset a setting to its default value')
	.option('--json', 'Output as JSON (for scripting)')
	.action(settingsReset);

// Agent-specific config subcommands
const agent = settings.command('agent').description('View and manage per-agent configuration');

agent
	.command('list [agent-id]')
	.description('List agent configurations (all agents or a specific one)')
	.option('--json', 'Output as JSON lines (for scripting)')
	.option('-v, --verbose', 'Show descriptions for each config key')
	.action(settingsAgentList);

agent
	.command('get <agent-id> <key>')
	.description('Get a single agent config value')
	.option('--json', 'Output as JSON (for scripting)')
	.option('-v, --verbose', 'Show full details including description')
	.action(settingsAgentGet);

agent
	.command('set <agent-id> <key> <value>')
	.description('Set an agent config value (auto-detects type)')
	.option('--json', 'Output as JSON (for scripting)')
	.option('--raw <json>', 'Pass an explicit JSON value (bypasses auto type coercion)')
	.action(settingsAgentSet);

agent
	.command('reset <agent-id> <key>')
	.description('Remove an agent config key')
	.option('--json', 'Output as JSON (for scripting)')
	.action(settingsAgentReset);

// Set theme command - switch the active theme live (ergonomic wrapper over the
// activeThemeId setting with validation + discovery).
program
	.command('set-theme [name-or-id]')
	.description('Switch the active Maestro theme (applies live). Use --list to see options.')
	.option('-l, --list', 'List available themes')
	.option('--json', 'Output as JSON (for scripting)')
	.action((nameOrId, options) => setTheme(nameOrId, options));

// Gloss command - how much light the app chrome catches (the themeGloss
// setting). Mirrors Settings -> Themes -> Surface Gloss. Prints the current
// level when called with no argument.
program
	.command('gloss [level]')
	.description(
		'Set the surface gloss level: off, sheen, strong or max (applies live). Omit the level to see the current one.'
	)
	.option('-l, --list', 'List the gloss levels and what each one does')
	.option('--json', 'Output as JSON (for scripting)')
	.action((level, options) => gloss(level, options));

// Theme commands - manage the user-configurable "Custom" theme palette
// (the customThemeColors / customThemeBaseId settings). Mirrors the in-app
// Custom Theme Builder; export files round-trip with the UI. Activate the
// result with "set-theme custom" (or the --activate flag on import/set).
const theme = program.command('theme').description('Manage the custom theme palette');

theme
	.command('show')
	.description('Print the current custom theme palette and base (reads from disk)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => themeShow(options));

theme
	.command('export')
	.description('Export the custom theme as portable JSON (stdout, or --file <path>)')
	.option('-f, --file <path>', 'Write the theme JSON to this file instead of stdout')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => themeExport(options));

theme
	.command('import <file>')
	.description('Import a theme JSON file, apply it live, and activate it')
	.option('--no-activate', 'Save the palette without switching to the Custom theme')
	.option('--json', 'Output as JSON (for scripting)')
	.action((file, options) => themeImport(file, options));

theme
	.command('set [assignments...]')
	.description('Set custom theme colors (key=value, e.g. accent=#ff0000) and/or re-base')
	.option('-b, --base <id>', 'Initialize from a built-in theme before applying overrides')
	.option('-a, --activate', 'Switch to the Custom theme after applying')
	.option('--json', 'Output as JSON (for scripting)')
	.action((assignments, options) => themeSet(assignments, options));

// Live commands - the web interface and its Cloudflare tunnel (the LIVE panel)
const live = program
	.command('live')
	.description('Turn the web interface and its Cloudflare tunnel on or off');

live
	.command('status')
	.description('Show whether the web interface is on, its URL, and the tunnel state')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => liveStatus(options));

live
	.command('on')
	.description(
		'Start the web interface on the local network. Rotates the URL token unless Persistent Web Link is on.'
	)
	.option('--tunnel', 'Also start a Cloudflare tunnel for remote access (needs cloudflared)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => liveOn(options));

live
	.command('off')
	.description('Stop the tunnel and the web interface (maestro-cli keeps working)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => liveOff(options));

live
	.command('tunnel <state>')
	.description('Start (on) or stop (off) the Cloudflare tunnel. "on" needs the web interface on.')
	.option('--json', 'Output as JSON (for scripting)')
	.action((state, options) => liveTunnel(state, options));

live
	.command('tunnel-config')
	.description(
		'Show, set, or clear your own Cloudflare tunnel, so the remote URL stays the same across restarts. No options shows it.'
	)
	.option('--hostname <host>', 'Public hostname routed to the tunnel (e.g. maestro.example.com)')
	.option(
		'--token <token>',
		'Tunnel token from the Cloudflare dashboard (visible in `ps`; prefer --token-file)'
	)
	.option('--token-file <path>', 'Read the tunnel token from a file')
	.option('--name <tunnel>', 'Name or UUID of a tunnel made with `cloudflared tunnel create`')
	.option('--clear', 'Forget the named tunnel and go back to quick tunnels')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => liveTunnelConfig(options));

live
	.command('stable-link [action]')
	.description(
		'One fixed Remote Control address through runmaestro.ai, free and with no account: "on", "off" (runmaestro.ai forgets it), or "rotate" (new link, the old one stops working). No action shows it.'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((action, options) => liveStableLink(action, options));

// Dev server commands - automatically set up project dev servers and proxy them through the tunnel
const devServer = program
	.command('dev-server')
	.description(
		'Auto-detect, start, expose, and stop local dev servers proxied through Maestro and its tunnel'
	);

devServer
	.command('list')
	.description('List managed and auto-detected local dev servers with their LAN and tunnel URLs')
	.option('-a, --agent <name-or-id>', 'Filter dev servers to a specific agent')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => devServerList(options));

devServer
	.command('detect')
	.description('Auto-detect how to start a dev server in a project directory')
	.option('-a, --agent <name-or-id>', 'Inspect this agent’s working directory')
	.option('--cwd <dir>', 'Project directory to inspect (defaults to current directory)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => devServerDetect(options));

devServer
	.command('start')
	.description(
		'Auto-detect and start a project dev server, proxying it through Maestro’s web server and tunnel'
	)
	.option(
		'-a, --agent <name-or-id>',
		'Associate with an agent and default to its working directory'
	)
	.option('--cwd <dir>', 'Project directory (defaults to agent cwd or current directory)')
	.option('-c, --command <cmd>', 'Custom command to run instead of auto-detection')
	.option('-p, --port <port>', 'Preferred port (sets PORT env var or static server port)')
	.option('--label <name>', 'Display label for the server')
	.option('--restart', 'Restart if a managed dev server is already running for this directory')
	.option('--tunnel', 'Also ensure Live Mode and the Cloudflare tunnel are running')
	.option('--open', 'Open the dev server in a Maestro Browser Tab (requires --agent)')
	.option('--background', 'With --open, open the Browser Tab without focusing it')
	.option('--focus', 'With --open, focus the Browser Tab')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => devServerStart(options));

devServer
	.command('expose <port>')
	.description('Expose an already-running localhost:<port> server through Maestro and its tunnel')
	.option('-a, --agent <name-or-id>', 'Associate with an agent')
	.option('--label <name>', 'Display label for the exposed server')
	.option('--tunnel', 'Also ensure Live Mode and the Cloudflare tunnel are running')
	.option('--json', 'Output as JSON (for scripting)')
	.action((port, options) => devServerExpose(port, options));

devServer
	.command('stop [id-or-port]')
	.description('Stop a managed dev server or unregister an exposed port')
	.option('--all', 'Stop all active dev servers')
	.option('--json', 'Output as JSON (for scripting)')
	.action((idOrPort, options) => devServerStop(idOrPort, options));

devServer
	.command('logs <id-or-port>')
	.description('Print recent stdout/stderr lines from a managed dev server')
	.option('-n, --tail <lines>', 'Number of lines to show (default: 50)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((idOrPort, options) => devServerLogs(idOrPort, options));

// Encore commands - list and toggle experimental Encore features (applies live)
const encore = program
	.command('encore')
	.description('List and toggle experimental Encore features');

encore
	.command('list')
	.description('List Encore features and whether each is enabled')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => encoreList(options));

encore
	.command('enable <feature>')
	.description(
		'Enable an Encore feature (directorNotes, usageStats, symphony, maestroCue, pianola)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((feature, options) => encoreSet(feature, true, options));

encore
	.command('disable <feature>')
	.description('Disable an Encore feature')
	.option('--json', 'Output as JSON (for scripting)')
	.action((feature, options) => encoreSet(feature, false, options));

// Pianola - the autonomous manager agent (Encore-gated, off by default).
const pianola = program
	.command('pianola')
	.description('Pianola manager agent: watch tabs, auto-answer or escalate per your rules');

pianola
	.command('watch <tab-id>')
	.description('Watch a desktop tab and act on awaiting-input prompts per your rules')
	.option('--agent <agent-id>', 'Agent id to dispatch answers to (defaults to the tab owner)')
	.option('--interval <seconds>', 'Polling interval in seconds (default 5)')
	.option(
		'--idle-hours <hours>',
		'Stop watching after this many hours with no tab activity (default 6, 0 = never)'
	)
	.option('--dry-run', 'Classify and record decisions but never send a message')
	.option('--once', 'Run a single iteration instead of looping')
	.option('--json', 'Reserved for scripting; affects the disabled-feature error only')
	.action((tabId, options) => pianolaWatch(tabId, options));

pianola
	.command('rules')
	.description('List the configured Pianola rules')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaRules(options));

pianola
	.command('add-rule')
	.description(
		'Add a Pianola rule (how the manager agent turns a conversation into a durable rule)'
	)
	.option('--scope <scope>', 'global | project | tab (default global)')
	.option('--scope-id <id>', 'Project path (scope project) or tab id (scope tab)')
	.option('--action <action>', 'auto_answer | escalate | ignore (required)')
	.option('--answer <text>', 'Reply text (required for auto_answer)')
	.option('--max-risk <risk>', 'Only fire when risk is at most: low | medium | high')
	.option('--kinds <list>', 'Comma list of signal kinds: question,blocked,none')
	.option('--topic-includes <list>', 'Comma list of case-insensitive topic substrings')
	.option('--priority <n>', 'Lower runs first (default 100)')
	.option('--description <text>', 'Human-readable description')
	.option('--disabled', 'Create the rule disabled')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaAddRule(options));

pianola
	.command('learn')
	.description(
		'Crawl installed CLI transcripts into a labeled decision corpus (Claude Code + Codex)'
	)
	.option('--agent <list>', 'Comma list of agents to crawl: claude-code,codex (default both)')
	.option('--limit <n>', 'Max sessions per agent, newest first (default 300)')
	.option('--since <date>', 'Only crawl transcripts modified on/after this date (e.g. 2026-06-01)')
	.option(
		'--project <substr>',
		'Only keep decisions from sessions whose path contains this substring'
	)
	.option('--exclude <substr>', 'Drop decisions from sessions whose path contains this substring')
	.option(
		'--max-pairs <n>',
		'Max decision pairs to print inline when --out is not used (default 200)'
	)
	.option('--out <file>', 'Write the full corpus JSON to a file instead of stdout')
	.option('--json', 'Compact JSON output (for scripting)')
	.action((options) => pianolaLearn(options));

pianola
	.command('profile')
	.description('Read a learned decision profile (per-project with --project, else global)')
	.option('--project <path>', 'Project path to read the profile for (falls back to global)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaProfile(options));

pianola
	.command('set-profile')
	.description('Save a learned decision profile from --file or stdin (per-project or global)')
	.option('--project <path>', 'Project path this profile is for (omit for the global profile)')
	.option('--file <path>', 'Read the profile markdown from this file (else reads stdin)')
	.option('--pair-count <n>', 'How many decision pairs this profile was synthesized from')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaSetProfile(options));

pianola
	.command('log')
	.description('Show recent Pianola decisions from the audit log')
	.option('--limit <n>', 'Maximum number of records to show (default 20)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaLog(options));

// Pianola plan - author and inspect task DAGs the orchestrator runs.
const pianolaPlan = pianola
	.command('plan')
	.description('Author and inspect Pianola task plans (DAGs)');

pianolaPlan
	.command('set')
	.description('Save a plan from --file or piped stdin (validated before write)')
	.option('--file <path>', 'Read the plan JSON from this file (else reads stdin)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaPlanSet(options));

pianolaPlan
	.command('list')
	.description('List saved plans with a progress summary')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaPlanList(options));

pianolaPlan
	.command('show <planId>')
	.description('Show one plan: its tasks, statuses, and dependencies')
	.option('--json', 'Output as JSON (for scripting)')
	.action((planId, options) => pianolaPlanShow(planId, options));

pianola
	.command('orchestrate <planId>')
	.description('Run a saved plan to completion, dispatching tasks as their dependencies finish')
	.option('--interval <seconds>', 'Polling interval in seconds (default 5)')
	.option('--concurrency <n>', 'Max tasks running at once (default 3)')
	.option('--once', 'Run a single iteration instead of looping')
	.option('--json', 'Output as JSON (for scripting)')
	.action((planId, options) => pianolaOrchestrate(planId, options));

// Pianola supervise - register background targets the desktop keeps alive
// (restart on crash, relaunch on app start, visible health). These write the
// shared supervisor store; the running app reconciles within ~1s.
const pianolaSupervise = pianola
	.command('supervise')
	.description(
		'Register desktop-supervised watchers and orchestrations (survive crashes/restarts)'
	);

pianolaSupervise
	.command('watch <tabId>')
	.description('Register a supervised tab watcher the desktop keeps alive')
	.option('--agent <agent-id>', 'Agent id to dispatch answers to (required)')
	.option('--interval <seconds>', 'Polling interval in seconds (default 5)')
	.option(
		'--idle-hours <hours>',
		'Retire the watcher after this many hours with no tab activity (default 6, 0 = never)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((tabId, options) => pianolaSuperviseWatch(tabId, options));

pianolaSupervise
	.command('orchestrate <planId>')
	.description('Register a supervised plan orchestration the desktop keeps alive')
	.option('--concurrency <n>', 'Max tasks running at once (default 3)')
	.option('--interval <seconds>', 'Polling interval in seconds (default 5)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((planId, options) => pianolaSuperviseOrchestrate(planId, options));

pianolaSupervise
	.command('list')
	.description('List registered supervised targets')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => pianolaSuperviseList(options));

pianolaSupervise
	.command('remove <id>')
	.description('Unregister a supervised target by id (the desktop stops its child)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((id, options) => pianolaSuperviseRemove(id, options));

pianolaSupervise
	.command('enable <id>')
	.description('Enable a supervised target by id')
	.option('--json', 'Output as JSON (for scripting)')
	.action((id, options) => pianolaSuperviseSetEnabled(id, true, options));

pianolaSupervise
	.command('disable <id>')
	.description('Disable a supervised target by id (the desktop stops its child)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((id, options) => pianolaSuperviseSetEnabled(id, false, options));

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

const profiling = program
	.command('profiling')
	.description('Start/stop a Chromium performance capture in the desktop app (for perf iteration)');

profiling
	.command('start')
	.description('Begin a performance capture (no-ops if one is already recording)')
	.option(
		'--max <duration>',
		'Stop after 30s, 1m, 2m, or 5m (or "full": run until the trace buffer fills). The app then ends and saves the capture itself'
	)
	.option(
		'--send-to <agent>',
		'Agent (name or ID) that gets the saved profile in a new tab for analysis, however the capture ends'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(profilingStart);

profiling
	.command('stop')
	.description('Stop the capture and write the compressed .zip bundle to --output')
	.requiredOption(
		'-o, --output <path>',
		'Destination .zip path (absolute or relative to cwd; ~ expanded). Parent dirs are created.'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(profilingStop);

profiling
	.command('status')
	.description(
		'Report whether a capture is recording, its buffer use, time cap, time left, and target agent'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(profilingStatus);

// Cadenza commands - open small cadenza panels that display or track work.
const cadenza = program
	.command('cadenza')
	.description('Open small cadenza views to display or track work in the Maestro desktop app');

cadenza
	.command('open <id>')
	.description('Open (or replace by id) a cadenza view')
	.option(
		'--type <type>',
		'tracker | file | markdown | image | code | view | html | decision (default: tracker)'
	)
	.option('--title <text>', 'Header label for the panel')
	.option(
		'--body <text>',
		'Body content - tracker line, markdown/code source, JSON block spec (--type view), HTML document, or decision prompt'
	)
	.option(
		'--body-file <path>',
		'Read body content from a file (markdown, view JSON, code, or HTML)'
	)
	.option(
		'--path <path>',
		'File/image path (required for file and image; for --type code, shows that file as a snippet)'
	)
	.option(
		'--lang <lang>',
		'Language for --type code highlighting (inferred from --path if omitted)'
	)
	.option(
		'--option <label:value>',
		'A decision button (repeatable); clicking replies value to --agent. Requires --type decision',
		(val: string, prev: string[]) => prev.concat([val]),
		[] as string[]
	)
	.option('-c, --color <color>', 'green | yellow | orange | red | theme (default: theme)')
	.option(
		'-a, --agent <id>',
		'Owning agent - lets a file cadenza expand into its tab, and the reply target for --type decision'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(cadenzaOpen);

cadenza
	.command('update <id>')
	.description('Update fields of an open cadenza in place (the living view)')
	.option('--title <text>', 'New header label')
	.option('--body <text>', 'New body content (tracker line or markdown source)')
	.option('--body-file <path>', 'Read new body content from a file')
	.option('--path <path>', 'New file/image path')
	.option('-c, --color <color>', 'green | yellow | orange | red | theme')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cadenzaUpdate);

cadenza
	.command('close <id>')
	.description('Close a cadenza view by id')
	.option('--json', 'Output as JSON (for scripting)')
	.action(cadenzaClose);

// Movement commands - compose the roomy, agent-driven "living view" in the main
// window. Each item is free-placed at (x, y) and renders a native BlockView or
// an isolated single-page HTML mockup.
const movement = program
	.command('movement')
	.description(
		'Compose the agent-driven movement (free-placed data views) in the Maestro main window'
	);

movement
	.command('begin <id>')
	.description('Immediately show a host-rendered Concerto shell before its HTML is ready')
	.requiredOption('--title <text>', 'Concerto title shown in its frame')
	.option('--x <px>', 'X position (px from the Concerto stage left)')
	.option('--y <px>', 'Y position (px from the Concerto stage top)')
	.option('--width <px>', 'Shell width in px (default: 880)')
	.option('--height <px>', 'Shell height in px (default: 560)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementBegin);

movement
	.command('add <id>')
	.description('Add (or replace by id) a native data view or interactive HTML mockup')
	.option('--type <type>', 'view | html (default: view)')
	.option('--x <px>', 'X position (px from movement left)')
	.option('--y <px>', 'Y position (px from movement top)')
	.option('--width <px>', 'Item width in px (default: 500 view, 880 html)')
	.option('--height <px>', 'Optional fixed item height in px (default: fit content)')
	.option('--title <text>', 'Item header title')
	.option(
		'--body <content>',
		'Block spec JSON for --type view, or a complete document for --type html'
	)
	.option('--body-file <path>', 'Read the view JSON or HTML document from a file')
	.option('--html-file <path>', 'Read an HTML document from a file (implies --type html)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementAdd);

movement
	.command('update <id>')
	.description('Update fields of an existing movement item in place')
	.option('--type <type>', 'Switch or confirm the item type: view | html')
	.option('--x <px>', 'New X position')
	.option('--y <px>', 'New Y position')
	.option('--width <px>', 'New width')
	.option('--height <px>', 'New fixed height')
	.option('--title <text>', 'New title')
	.option('--body <content>', 'New block spec JSON or HTML document')
	.option('--body-file <path>', 'Read the new view JSON or HTML document from a file')
	.option('--html-file <path>', 'Read a new HTML document from a file (implies --type html)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementUpdate);

movement
	.command('move <id>')
	.description('Reposition a movement item')
	.requiredOption('--x <px>', 'New X position')
	.requiredOption('--y <px>', 'New Y position')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementMove);

movement
	.command('remove <id>')
	.description('Remove a movement item by id')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementRemove);

movement
	.command('clear')
	.description('Remove all movement items')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementClear);

movement
	.command('progress <id>')
	.description("Report one Concerto track's current design phase and subdivision")
	.requiredOption('--title <text>', 'Concerto title shown in the pipeline')
	.requiredOption('--phase <phase>', 'composing | refining | arranging | reviewing | testing')
	.option('--step <n>', 'Active one-based substep (default: 1)')
	.option('--steps <n>', 'Planned substeps in this phase, 1 through 8 (default: 1)')
	.option(
		'--notes <pattern>',
		'Comma-separated quarter/eighth/sixteenth notes with optional +dotted, +triad, or +tie'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementProgress);

movement
	.command('state')
	.description('Read the current movement layout (items + size) to compose around it')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementState);

movement
	.command('inspect <id>')
	.description('Capture a live HTML Movement preview and report its runtime diagnostics')
	.requiredOption('--output <png>', 'Write the live mockup screenshot to this PNG path')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementInspect);

movement
	.command('interact <id>')
	.description('Interact with a live HTML Movement by CSS selector')
	.option('--click <selector>', 'Click the matching element')
	.option('--type <selector>', 'Enter text into the matching input or editable element')
	.option('--value <text>', 'Text used with --type')
	.option('--json', 'Output as JSON (for scripting)')
	.action(movementInteract);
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
	.option('--json', 'Output as JSON (for scripting)')
	.action(supportPackage);

const feedback = program
	.command('feedback')
	.description(
		'Send Feedback from the CLI: check gh, find duplicates, +1 an issue, or file a new one (open the modal with `open feedback`)'
	);

feedback
	.command('auth')
	.description(
		'Check that the GitHub CLI (gh) is installed, logged in, and allowed to file on the feedback repo (required to file); names the gh account, and prints the login command when signing in can fix it'
	)
	.option('--fresh', 'Skip the cached verdict (after logging in elsewhere)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(feedbackAuth);

feedback
	.command('login')
	.description(
		'Sign the GitHub CLI in for feedback (gh auth login, device code + browser), as the modal\'s "Log in to GitHub" does'
	)
	.option('--json', 'Output the result as JSON (for scripting)')
	.action(feedbackLogin);

feedback
	.command('accounts')
	.description(
		'List the provider accounts the Feedback chat can run as, in the order it tries them (first usable one wins)'
	)
	.option(
		'--use <key>',
		'Make this account (a key from the list) the one the next chat tries first'
	)
	.option('--clear', 'Forget the remembered account and pick automatically again')
	.option('--json', 'Output as JSON (for scripting)')
	.action(feedbackAccounts);

feedback
	.command('diagnose')
	.description(
		'Read the live app state the Feedback chat starts from: agents that are busy, errored, limit-paused, retrying, or running Auto Run, plus recent warnings and errors (redacted, read-only)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(feedbackDiagnose);

feedback
	.command('search <query>')
	.description('Search RunMaestro/Maestro for issues matching a description')
	.option('--json', 'Output as JSON (for scripting)')
	.action(feedbackSearch);

feedback
	.command('submit')
	.description(
		'File a GitHub issue exactly as the Feedback modal does. Stops on likely duplicates unless --force'
	)
	.requiredOption('-c, --category <category>', 'bug | feature | improvement | general')
	.requiredOption('-s, --summary <text>', 'One-line summary (max 120 chars; becomes the title)')
	.requiredOption(
		'-e, --expected <text>',
		'Expected behavior (bug) or desired outcome (other categories)'
	)
	.requiredOption('-a, --actual <text>', 'Actual behavior (bug) or details (other categories)')
	.option('--steps <text>', 'Steps to reproduce')
	.option('--context <text>', 'Additional context')
	.option(
		'--attach <image...>',
		'Screenshots to attach: PNG, JPG, GIF, or WebP, up to 5 files, 10 MB each'
	)
	.option(
		'--support-package',
		'Generate a sanitized support package and link it from the issue (the modal checkbox)'
	)
	.option('--force', 'File even when possible duplicates exist')
	.option('--json', 'Output as JSON (for scripting)')
	.action(feedbackSubmit);

feedback
	.command('subscribe <issue>')
	.description('Add a +1 to an existing issue instead of filing a duplicate')
	.option('--comment <text>', 'Also post this comment on the issue')
	.option('--json', 'Output as JSON (for scripting)')
	.action(feedbackSubscribe);

// Stats commands - introspect the Usage Dashboard's SQLite store (requires the
// running Maestro desktop app, which owns the open database).
program
	.command('stats')
	.description('Show aggregated Usage Dashboard metrics for a time range')
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option('--json', 'Output the full aggregation object as JSON')
	.action(stats);

program
	.command('stats-tokens')
	.description(
		'Show token usage, cost, tokens per second (average and peak) per provider and model, and the throughput level'
	)
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option('--refresh', "Re-read changed transcripts instead of the app's cached result")
	.option('--json', 'Output the full token usage object as JSON')
	.action(statsTokens);

program
	.command('stats-indexing')
	.description(
		'Show progress of a usage-data scan (a one-time re-read after an upgrade, or a first index)'
	)
	.option('--wait', 'Block until no scan is running, printing progress each second')
	.option('--timeout <seconds>', 'With --wait, give up after this many seconds (exit code 1)')
	.option('--json', 'Output as JSON')
	.action(statsIndexing);

program
	.command('stats-query <sql>')
	.description('Run a read-only SQL query against the stats database (SELECT / read PRAGMA only)')
	.option(
		'-p, --param <value>',
		'Bind a value to a positional ? placeholder (repeatable, in order)',
		(value: string, prev: string[]) => [...prev, value],
		[] as string[]
	)
	.option('--json', 'Output rows as JSON instead of a tab-separated table')
	.action(statsQuery);

program
	.command('stats-delegation')
	.description(
		'Show the delegation split (interactive turns vs Auto Run tasks vs Cue runs) for a range and per day'
	)
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option('--json', 'Output totals, delegated share, and the per-day split as JSON')
	.action(statsDelegation);

program
	.command('stats-cue')
	.description(
		'Show the Usage Dashboard Cue tab: run totals, durations, and per-pipeline breakdowns'
	)
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option(
		'--exclude-trigger <type>',
		'Leave out a trigger type, like the Cue tab filter chips (repeatable)',
		(value: string, prev: string[]) => [...prev, value],
		[] as string[]
	)
	.option('--json', 'Output the full Cue statistics object as JSON')
	.action(statsCue);

program
	.command('stats-plan-usage')
	.description('Show the last sampled plan usage per Anthropic (Claude) and OpenAI (Codex) account')
	.option('--provider <provider>', 'Only one provider: claude or codex')
	.option('--json', 'Output the accounts as JSON')
	.action(statsPlanUsage);

program
	.command('stats-agents')
	.description('Show Agents Over Time: agents that existed each day, plus created and deleted')
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option('--json', 'Output the daily series as JSON')
	.action(statsAgents);

program
	.command('stats-activity')
	.description(
		'Show Auto Run runs, wizard runs, resilience outages, and shortcut presses for a range and per day'
	)
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option('--json', 'Output totals and the daily counts as JSON')
	.action(statsActivity);

program
	.command('stats-export')
	.description('Export everything the Usage Dashboard reads for a range (the Export button)')
	.requiredOption('-o, --output <path>', 'File to write (a .zip of CSVs, or a .json file)')
	.option('-f, --format <format>', 'csv (a zip of CSV files) or json (default: csv)')
	.option('-r, --range <range>', 'Time range: day, week, month, quarter, year, all (default: week)')
	.option('--json', 'Output the result (path, row counts, notes) as JSON')
	.action(statsExport);

// Plugin authoring commands - scaffold, validate, sign, and package a Maestro
// plugin from the command line. The manifest/signature contracts are the shared
// pure modules the host loads against, so what validates and signs here is what
// the desktop app verifies at install time.
const plugin = program
	.command('plugin')
	.description('Author, validate, sign, and package Maestro plugins');

plugin
	.command('init [dir]')
	.description('Scaffold a new plugin in <dir> (defaults to the current directory)')
	.option('--tier <0|1|2>', 'Plugin trust/capability tier (default 1)')
	.option('--id <id>', 'Plugin id (defaults to a slug of the directory name)')
	.option('--name <name>', 'Human-readable plugin name (defaults to the id)')
	.option('--force', 'Scaffold into a non-empty directory')
	.option('--json', 'Output as JSON (for scripting)')
	.action((dir, options) => pluginInit(dir, options));

plugin
	.command('validate [dir]')
	.description('Validate <dir>/plugin.json and, when present, its signature.json')
	.option(
		'--trusted-key <keys>',
		'Comma-separated base64 public keys to treat as trusted when resolving signature status'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((dir, options) => pluginValidate(dir, options));

plugin
	.command('sign <dir>')
	.description('Sign <dir> with ed25519 and write signature.json')
	.option('--key <path>', 'Private key to sign with (PEM, or base64-encoded PKCS8 DER)')
	.option('--gen-key', 'Generate a fresh ed25519 keypair (requires --key-out)')
	.option('--key-out <path>', 'Where to write the generated private key (with --gen-key)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((dir, options) => pluginSign(dir, options));

plugin
	.command('pack <dir>')
	.description('Package <dir> into a distributable archive (excludes node_modules/.git/keys)')
	.option('--out <file>', 'Output archive path (default <id>-<version>.tgz)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((dir, options) => pluginPack(dir, options));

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

// Commander auto-switches to from: 'electron' when process.versions.electron is
// set, which is still true under ELECTRON_RUN_AS_NODE=1. In that mode Commander
// only strips argv[0] and treats the script path as the first user command.
// Force node-style argv parsing so the shim that spawns us via Electron-as-Node
// (see MaestroCliManager.writeUnixShim / writeWindowsShim) works correctly.
program.parse(process.argv, { from: 'node' });
