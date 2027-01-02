// Human-readable output formatter for CLI
// Provides beautiful, colored terminal output

import { formatDurationDecimal } from '../../shared/formatters';
import type { DetectedProviderRow, ProviderRefreshDebugInfo } from '../../shared/detectedProviders';
import { agentInstallPlatform } from '../../shared/agentInstall';
import { acpCapabilityLabels } from '../../shared/acp/connection-check';
import { NOT_REPORTED } from '../../shared/acp/usage-display';
import type { AcpAgentReport } from '../services/acp-capabilities';
import { stripAnsiCodes } from '../../shared/stringUtils';
import {
	codexCyberAccessLabel,
	type CodexModelDaybreakSupport,
} from '../../shared/codexCyberAccess';

// ANSI color codes
const colors = {
	reset: '\x1b[0m',
	bold: '\x1b[1m',
	dim: '\x1b[2m',

	// Foreground colors
	black: '\x1b[30m',
	red: '\x1b[31m',
	green: '\x1b[32m',
	yellow: '\x1b[33m',
	blue: '\x1b[34m',
	magenta: '\x1b[35m',
	cyan: '\x1b[36m',
	white: '\x1b[37m',
	gray: '\x1b[90m',

	// Bright foreground colors
	brightRed: '\x1b[91m',
	brightGreen: '\x1b[92m',
	brightYellow: '\x1b[93m',
	brightBlue: '\x1b[94m',
	brightMagenta: '\x1b[95m',
	brightCyan: '\x1b[96m',
	brightWhite: '\x1b[97m',
};

// Check if stdout supports colors
const supportsColor = process.stdout.isTTY;

function c(color: keyof typeof colors, text: string): string {
	if (!supportsColor) return text;
	return `${colors[color]}${text}${colors.reset}`;
}

/**
 * Public color helper for callers that build their own lines (e.g. the doctor
 * checklist) and need a colored glyph without the `formatSuccess`/`formatError`
 * prefix decorations. Respects the same `supportsColor` gate as everything else.
 */
export function colorize(color: keyof typeof colors, text: string): string {
	return c(color, text);
}

function bold(text: string): string {
	return c('bold', text);
}

function dim(text: string): string {
	return c('dim', text);
}

// Format helpers
function truncate(str: string, maxLen: number): string {
	if (str.length <= maxLen) return str;
	return str.slice(0, maxLen - 1) + '…';
}

// Group formatting
export interface GroupDisplay {
	id: string;
	name: string;
	emoji?: string;
	collapsed?: boolean;
	/** Parked out of the Left Bar. */
	hidden?: boolean;
}

export function formatGroups(groups: GroupDisplay[]): string {
	if (groups.length === 0) {
		return dim('No groups found.');
	}

	const lines: string[] = [];
	lines.push(bold(c('cyan', 'GROUPS')) + dim(` (${groups.length})`));
	lines.push('');

	for (const group of groups) {
		const emoji = group.emoji || '📁';
		const name = c('white', group.name);
		const id = dim(group.id);
		lines.push(`  ${emoji}  ${name}${group.hidden ? dim(' (hidden)') : ''}`);
		lines.push(`      ${id}`);
	}

	return lines.join('\n');
}

// Agent formatting
export interface AgentDisplay {
	id: string;
	name: string;
	toolType: string;
	cwd: string;
	groupId?: string;
	/** The agent's group name; printed on the row unless the whole list is one group. */
	groupName?: string;
	/** The agent's group (or its parent) is hidden from the Left Bar. */
	groupHidden?: boolean;
	autoRunFolderPath?: string;
	bookmarked?: boolean;
	/** The Primary Agent (Settings > General > Primary Agent). */
	primary?: boolean;
	/** Set on an agent a Federation peer's host owns: the peer it lives on. */
	peer?: string;
	/** Set on a local agent that was lifted onto its host: `peer:agentId`, where it runs now. */
	liftedTo?: string;
}

/**
 * The agent list. `scope.peer` titles a list read from one Federation peer. A row with `peer`
 * set is tagged with it, and its id line reads `peer:id`, the target the other verbs take. A
 * lifted local agent gets one more line naming the `peer:agentId` it was moved to. A row names its
 * group (unless `groupName` titles the whole list) and is tagged `[hidden group]` when that group
 * is hidden from the Left Bar.
 */
export function formatAgents(
	agents: AgentDisplay[],
	groupName?: string,
	scope: { peer?: string } = {}
): string {
	if (agents.length === 0) {
		return dim(scope.peer ? `No agents found on peer ${scope.peer}.` : 'No agents found.');
	}

	const lines: string[] = [];
	const where = groupName ? ` in ${groupName}` : scope.peer ? ` on peer ${scope.peer}` : '';
	const title = bold(c('cyan', 'AGENTS')) + dim(`${where} (${agents.length})`);
	lines.push(title);
	lines.push('');

	for (const agent of agents) {
		const name = c('white', agent.name);
		const toolType = c('green', agent.toolType);
		const cwd = dim(truncate(agent.cwd, 60));
		const id = dim(agent.peer ? `${agent.peer}:${agent.id}` : agent.id);
		const autoRun = agent.autoRunFolderPath ? c('yellow', ' [Auto Run]') : '';
		const bookmark = agent.bookmarked ? c('yellow', ' \u2605') : '';
		const primary = agent.primary ? c('cyan', ' [Primary]') : '';
		const peer = agent.peer ? c('magenta', ` @${agent.peer}`) : '';
		const group = agent.groupName && !groupName ? dim(` in ${agent.groupName}`) : '';
		const hiddenGroup = agent.groupHidden ? c('yellow', ' [hidden group]') : '';

		lines.push(`  ${name}${bookmark} ${toolType}${primary}${autoRun}${peer}${group}${hiddenGroup}`);
		lines.push(`      ${cwd}`);
		lines.push(`      ${id}`);
		if (agent.liftedTo) lines.push(`      ${c('magenta', `moved to ${agent.liftedTo}`)}`);
	}

	return lines.join('\n');
}

// Playbook formatting
export interface PlaybookDocDisplay {
	filename: string;
	resetOnCompletion: boolean;
}

export interface PlaybookDisplay {
	id: string;
	name: string;
	sessionId: string;
	documents: PlaybookDocDisplay[];
	loopEnabled?: boolean;
	maxLoops?: number | null;
}

export interface PlaybooksByAgent {
	agentId: string;
	agentName: string;
	playbooks: PlaybookDisplay[];
}

export function formatPlaybooks(
	playbooks: PlaybookDisplay[],
	agentName?: string,
	folderPath?: string
): string {
	if (playbooks.length === 0) {
		return dim('No playbooks found.');
	}

	const lines: string[] = [];
	const title = agentName
		? bold(c('cyan', 'PLAYBOOKS')) + dim(` for ${agentName} (${playbooks.length})`)
		: bold(c('cyan', 'PLAYBOOKS')) + dim(` (${playbooks.length})`);
	lines.push(title);

	if (folderPath) {
		lines.push(dim(`  📁 ${folderPath}`));
	}

	lines.push('');

	for (const playbook of playbooks) {
		const name = c('white', playbook.name);
		const docCount = c(
			'green',
			`${playbook.documents.length} doc${playbook.documents.length !== 1 ? 's' : ''}`
		);
		const loop = playbook.loopEnabled
			? c('yellow', ` ↻ loop${playbook.maxLoops ? ` (max ${playbook.maxLoops})` : ''}`)
			: '';
		const id = dim(playbook.id.slice(0, 8));

		lines.push(`  ${name} ${docCount}${loop} ${id}`);

		// Show all documents with details
		for (const doc of playbook.documents) {
			const reset = doc.resetOnCompletion ? c('magenta', ' ↺') : '';
			lines.push(`      ${dim('•')} ${doc.filename}${reset}`);
		}

		lines.push('');
	}

	return lines.join('\n').trimEnd();
}

// Playbook detail formatting
export interface PlaybookDetailDisplay {
	id: string;
	name: string;
	agentId: string;
	agentName: string;
	folderPath?: string;
	loopEnabled?: boolean;
	maxLoops?: number | null;
	prompt: string;
	documents: {
		filename: string;
		resetOnCompletion: boolean;
		taskCount: number;
		tasks: string[];
	}[];
}

export function formatPlaybookDetail(playbook: PlaybookDetailDisplay): string {
	const lines: string[] = [];

	// Header
	lines.push(bold(c('cyan', 'PLAYBOOK')));
	lines.push('');

	// Basic info
	lines.push(`  ${c('white', 'Name:')}       ${playbook.name}`);
	lines.push(`  ${c('white', 'ID:')}         ${playbook.id}`);
	lines.push(
		`  ${c('white', 'Agent:')}      ${playbook.agentName} ${dim(`(${playbook.agentId.slice(0, 8)})`)}`
	);

	if (playbook.folderPath) {
		lines.push(`  ${c('white', 'Folder:')}     ${dim(playbook.folderPath)}`);
	}

	// Loop configuration
	if (playbook.loopEnabled) {
		const loopInfo = playbook.maxLoops ? `max ${playbook.maxLoops}` : '∞';
		lines.push(`  ${c('white', 'Loop:')}       ${c('yellow', `enabled (${loopInfo})`)}`);
	} else {
		lines.push(`  ${c('white', 'Loop:')}       ${dim('disabled')}`);
	}

	lines.push('');

	// Prompt
	lines.push(`  ${c('white', 'Prompt:')}`);
	const promptLines = playbook.prompt.split('\n');
	for (const line of promptLines) {
		lines.push(`    ${dim(line)}`);
	}

	lines.push('');

	// Documents
	const totalTasks = playbook.documents.reduce((sum, d) => sum + d.taskCount, 0);
	lines.push(
		`  ${c('white', 'Documents:')} ${dim(`(${playbook.documents.length} files, ${totalTasks} pending tasks)`)}`
	);
	lines.push('');

	for (const doc of playbook.documents) {
		const reset = doc.resetOnCompletion ? c('magenta', ' ↺ reset') : '';
		const taskInfo =
			doc.taskCount > 0 ? c('green', ` (${doc.taskCount} tasks)`) : dim(' (0 tasks)');
		lines.push(`    ${c('blue', '📄')} ${doc.filename}${taskInfo}${reset}`);

		// Show tasks (up to 5)
		const tasksToShow = doc.tasks.slice(0, 5);
		for (let i = 0; i < tasksToShow.length; i++) {
			const task = truncate(tasksToShow[i], 60);
			lines.push(`        ${dim(`${i + 1}.`)} ${task}`);
		}
		if (doc.tasks.length > 5) {
			lines.push(`        ${dim(`... and ${doc.tasks.length - 5} more`)}`);
		}
	}

	return lines.join('\n');
}

export function formatPlaybooksByAgent(groups: PlaybooksByAgent[]): string {
	// Filter to only agents with playbooks
	const agentsWithPlaybooks = groups.filter((g) => g.playbooks.length > 0);

	if (agentsWithPlaybooks.length === 0) {
		return dim('No playbooks found.');
	}

	const totalPlaybooks = agentsWithPlaybooks.reduce((sum, g) => sum + g.playbooks.length, 0);
	const agentWord = agentsWithPlaybooks.length === 1 ? 'agent' : 'agents';
	const lines: string[] = [];
	lines.push(
		bold(c('cyan', 'PLAYBOOKS')) +
			dim(` (${totalPlaybooks} across ${agentsWithPlaybooks.length} ${agentWord})`)
	);
	lines.push('');

	for (const group of agentsWithPlaybooks) {
		// Agent header
		const agentName = c('white', group.agentName);
		const count = dim(`(${group.playbooks.length})`);
		const agentId = dim(group.agentId.slice(0, 8));
		lines.push(`  ${agentName} ${count} ${agentId}`);

		// Playbooks under this agent
		for (const playbook of group.playbooks) {
			const name = playbook.name;
			const docCount = c(
				'green',
				`${playbook.documents.length} doc${playbook.documents.length !== 1 ? 's' : ''}`
			);
			const loop = playbook.loopEnabled ? c('yellow', ` ↻`) : '';
			const id = dim(playbook.id.slice(0, 8));

			lines.push(`      ${name} ${docCount}${loop} ${id}`);
		}

		lines.push('');
	}

	return lines.join('\n').trimEnd();
}

// Run playbook event formatting
export interface RunEvent {
	type: string;
	timestamp: number;
	[key: string]: unknown;
}

export function formatRunEvent(event: RunEvent, options?: { debug?: boolean }): string {
	const time = new Date(event.timestamp).toLocaleTimeString();
	const timeStr = dim(`[${time}]`);
	const debug = options?.debug ?? false;

	switch (event.type) {
		case 'start':
			return `${timeStr} ${c('cyan', '▶')} ${bold('Starting playbook run')}`;

		case 'document_start': {
			const doc = event.document as string;
			const taskCount = event.taskCount as number;
			return `${timeStr} ${c('blue', '📄')} ${bold(doc)} ${dim(`(${taskCount} tasks)`)}`;
		}

		case 'task_start': {
			const taskIndex = (event.taskIndex as number) + 1;
			const task = truncate((event.task as string) || '', 60);
			// Indent: 3 spaces under document
			return `${timeStr}    ${c('yellow', '⏳')} Task ${taskIndex}: ${task}`;
		}

		case 'task_preview': {
			const taskIndex = (event.taskIndex as number) + 1;
			const task = truncate((event.task as string) || '', 70);
			// Indent: 3 spaces under document (same as task_start)
			return `${timeStr}    ${dim(`${taskIndex}.`)} ${task}`;
		}

		case 'task_complete': {
			const success = event.success as boolean;
			const elapsed = ((event.elapsedMs as number) / 1000).toFixed(1);
			const icon = success ? c('green', '✓') : c('red', '✗');
			const sessionId = event.agentSessionId as string | undefined;
			// Indent: 6 spaces under task (result of task)

			if (debug && event.fullResponse) {
				// In debug mode, show first line of response (Summary) + session ID
				const fullResponse = event.fullResponse as string;
				const firstLine = fullResponse.split('\n')[0] || '';
				const sessionInfo = sessionId ? dim(` [${sessionId.slice(0, 8)}]`) : '';
				return `${timeStr}       ${icon} ${firstLine}\n                   ${dim(`(${elapsed}s)`)}${sessionInfo}`;
			} else {
				// Normal mode: truncated summary
				const summary = truncate((event.summary as string) || '', 60);
				return `${timeStr}       ${icon} ${summary} ${dim(`(${elapsed}s)`)}`;
			}
		}

		case 'history_write': {
			const entryId = event.entryId as string;
			// Indent: 6 spaces under task (same level as task_complete)
			return `${timeStr}       ${c('gray', '🔖')} ${dim(`[history] Wrote history entry: ${entryId.slice(0, 8)}`)}`;
		}

		case 'document_complete': {
			const completed = event.tasksCompleted as number;
			return `${timeStr} ${c('green', '✓')} Document complete ${dim(`(${completed} tasks)`)}`;
		}

		case 'document_stalled': {
			const reason = event.reason as string;
			const remaining = event.remainingTasks as number;
			const next = event.hasNextDocument as boolean;
			return [
				`${timeStr} ${c('yellow', '⚠')} Document stalled ${dim(`(${reason})`)}`,
				`${timeStr}       ${dim(`${remaining} task${remaining === 1 ? '' : 's'} left unchecked. ${next ? 'Moving to the next document.' : 'No more documents.'}`)}`,
			].join('\n');
		}

		case 'document_gated': {
			const reason = event.reason as string;
			const artifact = event.artifact as string | undefined;
			const line = event.line as number;
			return [
				`${timeStr} ${c('yellow', '⏸')} Document needs a human ${dim(`(line ${line})`)}`,
				`${timeStr}       ${reason}`,
				...(artifact ? [`${timeStr}       ${dim(artifact)}`] : []),
			].join('\n');
		}

		case 'halt': {
			const reason = event.reason as string;
			return [
				`${timeStr} ${c('red', '■')} ${bold('Playbook halted by the agent')}`,
				`${timeStr}       ${reason}`,
				`${timeStr}       ${dim('Remove the <!-- maestro:halt --> marker before re-running.')}`,
			].join('\n');
		}

		case 'loop_complete': {
			const loopNum = event.iteration as number;
			return `${timeStr} ${c('magenta', '↻')} Loop ${loopNum} complete`;
		}

		case 'complete': {
			const isDryRun = event.dryRun as boolean;
			if (isDryRun) {
				const wouldProcess = event.wouldProcess as number;
				return `\n${timeStr} ${c('cyan', 'ℹ')} ${bold('Dry run complete')} ${dim(`(${wouldProcess} tasks would be processed)`)}`;
			}
			const total = event.totalTasksCompleted as number;
			const elapsed = ((event.totalElapsedMs as number) / 1000).toFixed(1);
			if (event.stopped) {
				return `\n${timeStr} ${c('yellow', '■')} ${bold('Playbook stopped')} ${dim(`(${total} tasks in ${elapsed}s)`)}`;
			}
			return `\n${timeStr} ${c('green', '✓')} ${bold('Playbook complete')} ${dim(`(${total} tasks in ${elapsed}s)`)}`;
		}

		case 'error': {
			const message = event.message as string;
			return `${timeStr} ${c('red', '✗')} ${c('red', 'Error:')} ${message}`;
		}

		case 'debug': {
			const category = event.category as string;
			const message = event.message as string;
			const categoryColors: Record<string, keyof typeof colors> = {
				config: 'cyan',
				scan: 'blue',
				loop: 'magenta',
				reset: 'yellow',
				stall: 'yellow',
			};
			const categoryColor = categoryColors[category] || 'gray';
			return `${timeStr} ${c('gray', '🔍')} ${c(categoryColor, `[${category}]`)} ${dim(message)}`;
		}

		case 'verbose': {
			const category = event.category as string;
			const doc = event.document as string;
			const taskIndex = (event.taskIndex as number) + 1;
			const prompt = event.prompt as string;
			const separator = c('gray', '─'.repeat(80));
			const header = `${timeStr} ${c('magenta', '📝')} ${c('magenta', `[${category}]`)} ${bold(doc)} Task ${taskIndex}`;
			return `${separator}\n${header}\n${separator}\n${prompt}\n${separator}`;
		}

		case 'goal_start':
			return `${timeStr} ${c('cyan', '🎯')} ${bold('Starting Goal-Driven Auto Run')} ${dim(
				truncate((event.goal as string) || '', 60)
			)}`;

		case 'goal_iteration_start': {
			const iteration = event.iteration as number;
			return `${timeStr} ${c('yellow', '⏳')} Iteration ${iteration}`;
		}

		case 'goal_iteration_complete': {
			const iteration = event.iteration as number;
			const progress = event.progress as number;
			const summary = truncate((event.summary as string) || '', 70);
			return `${timeStr}    ${c('green', '✓')} Iteration ${iteration} ${bold(`${progress}%`)} ${dim(summary)}`;
		}

		case 'goal_verify_start':
			return `${timeStr}    ${c('yellow', '⏳')} Verifying: ${truncate((event.command as string) || '', 70)}`;

		case 'goal_verify_complete': {
			const icon = event.passed ? c('green', '✓') : c('red', '✗');
			return `${timeStr}    ${icon} ${truncate((event.summary as string) || '', 90)}`;
		}

		case 'goal_complete': {
			const success = event.success as boolean;
			const finalProgress = event.finalProgress as number;
			const iterations = event.iterations as number;
			const reason = event.exitReason as string;
			const icon = success ? c('green', '✓') : c('yellow', '■');
			return `${timeStr} ${icon} ${bold('Goal run finished')} ${dim(
				`(${reason}, ${finalProgress}%, ${iterations} iteration${iterations === 1 ? '' : 's'})`
			)}`;
		}

		default:
			return `${timeStr} ${dim(event.type)}`;
	}
}

// Agent detail formatting
export interface AgentDetailDisplay {
	id: string;
	name: string;
	toolType: string;
	cwd: string;
	projectRoot: string;
	groupId?: string;
	/** Null when a peer could not list its groups; omitted for an ungrouped agent. */
	groupName?: string | null;
	/** The group (or its parent) is hidden from the Left Bar; null when a peer could not say. */
	groupHidden?: boolean | null;
	autoRunFolderPath?: string;
	bookmarked?: boolean;
	primary?: boolean;
	// Editable per-agent settings (the Edit Agent modal fields). `null` = unset.
	nudgeMessage?: string | null;
	newSessionMessage?: string | null;
	customPath?: string | null;
	customArgs?: string | null;
	customEnvVars?: Record<string, string> | null;
	customModel?: string | null;
	customEffort?: string | null;
	cyberAccessProgram?: string | null;
	codexModelWarning?: string | null;
	codexModels?: CodexModelDaybreakSupport[] | null;
	customContextWindow?: number | null;
	tokenSource?: string | null;
	codexTransport?: string | null;
	/** Only for an agent on another machine. */
	browserTunnel?: boolean;
	/** Control Mode (current | native); null for a provider without native control. */
	harnessControlMode?: string | null;
	acpPresetId?: string | null;
	/** What an ACP agent said it can do; null when it was never connected. */
	acp?: AcpAgentReport | null;
	/** Federation: the peer whose host owns the agent. Absent for a local agent. */
	peer?: string;
	/** Federation: the host's tabs, so a turn started from here can be found again. */
	tabs?: { id: string; name: string | null; state: 'idle' | 'busy' }[];
	/** The peer that runs this agent, for a local agent that moved to a host. */
	hostedOn?: string;
	/** A total is null when an ACP agent never sent it. */
	/** Null for a peer's agent: its History lives on the host, and the bridge does not carry it. */
	stats: {
		historyEntries: number;
		successCount: number;
		failureCount: number;
		totalInputTokens: number | null;
		totalOutputTokens: number | null;
		totalCacheReadTokens: number | null;
		totalCacheCreationTokens: number | null;
		totalCost: number | null;
		totalElapsedMs: number;
	} | null;
	recentHistory: {
		id: string;
		type: string;
		timestamp: number;
		summary: string;
		success?: boolean;
		elapsedTimeMs?: number;
		cost?: number;
	}[];
}

/**
 * Format token count for CLI display (decimal format with K/M suffixes).
 * Note: This differs from shared/formatters.ts which uses integer rounding
 * and ~prefix for approximation. This version uses decimal for precision.
 */
function formatTokens(count: number): string {
	if (count >= 1_000_000) {
		return `${(count / 1_000_000).toFixed(1)}M`;
	} else if (count >= 1_000) {
		return `${(count / 1_000).toFixed(1)}K`;
	}
	return count.toString();
}

const formatDuration = formatDurationDecimal;

export function formatAgentDetail(agent: AgentDetailDisplay): string {
	const lines: string[] = [];

	// Header
	lines.push(bold(c('cyan', 'AGENT')));
	lines.push('');

	// Basic info
	lines.push(`  ${c('white', 'Name:')}       ${agent.name}`);
	lines.push(`  ${c('white', 'ID:')}         ${agent.id}`);
	lines.push(`  ${c('white', 'Type:')}       ${c('green', agent.toolType)}`);
	lines.push(`  ${c('white', 'Directory:')}  ${dim(agent.cwd)}`);
	if (agent.peer) {
		lines.push(`  ${c('white', 'Peer:')}       ${c('magenta', agent.peer)}`);
	}
	if (agent.hostedOn) {
		lines.push(`  ${c('white', 'Hosted on:')}  ${c('magenta', agent.hostedOn)}`);
	}

	if (agent.groupName) {
		const hiddenGroup = agent.groupHidden ? c('yellow', ' [hidden group]') : '';
		lines.push(`  ${c('white', 'Group:')}      ${agent.groupName}${hiddenGroup}`);
	}

	if (agent.autoRunFolderPath) {
		lines.push(`  ${c('white', 'Auto Run:')}   ${dim(agent.autoRunFolderPath)}`);
	}

	if (agent.bookmarked) {
		lines.push(`  ${c('white', 'Bookmarked:')} ${c('yellow', '\u2605 yes')}`);
	}

	if (agent.primary) {
		lines.push(`  ${c('white', 'Primary:')}    ${c('cyan', 'yes')}`);
	}

	// Configuration (the Edit Agent modal settings). Only render the rows that
	// are actually set so an unconfigured agent stays terse.
	const configRows: string[] = [];
	const addConfig = (label: string, value: string | null | undefined) => {
		if (value === null || value === undefined || value === '') return;
		configRows.push(
			`  ${c('white', `${label}:`)}${' '.repeat(Math.max(1, 20 - label.length))}${value}`
		);
	};
	addConfig('Nudge', agent.nudgeMessage ? truncate(agent.nudgeMessage, 60) : undefined);
	addConfig(
		'New session msg',
		agent.newSessionMessage ? truncate(agent.newSessionMessage, 60) : undefined
	);
	addConfig('Model', agent.customModel);
	addConfig('Effort', agent.customEffort);
	if (agent.toolType === 'codex') {
		addConfig('Cyber access', codexCyberAccessLabel(agent.cyberAccessProgram));
	}
	addConfig(
		'Model warning',
		agent.codexModelWarning ? c('yellow', agent.codexModelWarning) : undefined
	);
	if (agent.codexModels?.some((m) => m.daybreak)) {
		const named = (daybreak: boolean) =>
			agent.codexModels
				?.filter((m) => m.daybreak === daybreak)
				.map((m) => m.model)
				.join(', ');
		addConfig('Daybreak models', named(true));
		addConfig('No Daybreak', named(false) || undefined);
	}
	addConfig(
		'Context window',
		typeof agent.customContextWindow === 'number' ? String(agent.customContextWindow) : undefined
	);
	addConfig('Binary path', agent.customPath ? dim(agent.customPath) : undefined);
	addConfig('Custom args', agent.customArgs);
	if (agent.customEnvVars && Object.keys(agent.customEnvVars).length > 0) {
		addConfig('Env vars', Object.keys(agent.customEnvVars).join(', '));
	}
	if (agent.toolType === 'claude-code' && agent.tokenSource) {
		addConfig('Token source', agent.tokenSource);
	}
	if (agent.toolType === 'codex' && agent.codexTransport) {
		addConfig('Codex transport', agent.codexTransport);
	}
	if (agent.browserTunnel !== undefined) {
		addConfig('Browser tunnel', agent.browserTunnel ? 'on' : 'off');
	}
	// Only the opt-in is shown, like the other settings: current is the default.
	if (agent.harnessControlMode === 'native') {
		addConfig('Control mode', 'native');
	}
	addConfig('ACP preset', agent.acpPresetId);
	if (agent.acp) {
		const { capabilities, readAt } = agent.acp;
		addConfig('Supported', acpCapabilityLabels(capabilities.supported));
		addConfig('Not supported', acpCapabilityLabels(capabilities.unsupported));
		addConfig('Not known yet', acpCapabilityLabels(capabilities.unknown));
		addConfig('Capabilities read', readAt === null ? undefined : new Date(readAt).toLocaleString());
	} else if (agent.acp === null) {
		addConfig('Capabilities', 'not known (test it with `acp check`)');
	}
	if (configRows.length > 0) {
		lines.push('');
		lines.push(bold(c('cyan', 'CONFIGURATION')));
		lines.push('');
		lines.push(...configRows);
	}

	if (agent.tabs && agent.tabs.length > 0) {
		lines.push('');
		lines.push(bold(c('cyan', 'TABS')));
		lines.push('');
		for (const tab of agent.tabs) {
			const state = tab.state === 'busy' ? c('yellow', 'busy') : c('green', 'idle');
			lines.push(`  ${state}  ${tab.id}${tab.name ? `  ${tab.name}` : ''}`);
		}
	}

	lines.push('');

	// Stats
	lines.push(bold(c('cyan', 'USAGE STATS')));
	lines.push('');

	const { stats } = agent;
	if (!stats) {
		lines.push(
			`  ${dim(`Kept on peer ${agent.peer ?? 'host'}: its History is not read from here.`)}`
		);
		return lines.join('\n');
	}
	const successRate =
		stats.historyEntries > 0 ? ((stats.successCount / stats.historyEntries) * 100).toFixed(0) : '0';

	lines.push(
		`  ${c('white', 'Sessions:')}      ${stats.historyEntries} total ${dim(`(${stats.successCount} success, ${stats.failureCount} failed, ${successRate}% success rate)`)}`
	);
	const totalCost =
		stats.totalCost === null ? dim(NOT_REPORTED) : c('yellow', `$${stats.totalCost.toFixed(4)}`);
	const tokens = (count: number | null) => (count === null ? NOT_REPORTED : formatTokens(count));
	lines.push(`  ${c('white', 'Total Cost:')}    ${totalCost}`);
	lines.push(`  ${c('white', 'Total Time:')}    ${formatDuration(stats.totalElapsedMs)}`);
	lines.push('');
	lines.push(
		`  ${c('white', 'Tokens:')}        ${dim('Input:')} ${tokens(stats.totalInputTokens)}  ${dim('Output:')} ${tokens(stats.totalOutputTokens)}`
	);
	lines.push(
		`  ${c('white', 'Cache:')}         ${dim('Read:')} ${tokens(stats.totalCacheReadTokens)}  ${dim('Created:')} ${tokens(stats.totalCacheCreationTokens)}`
	);

	// Recent history
	if (agent.recentHistory.length > 0) {
		lines.push('');
		lines.push(bold(c('cyan', 'RECENT HISTORY')) + dim(` (last ${agent.recentHistory.length})`));
		lines.push('');

		for (const entry of agent.recentHistory) {
			const date = new Date(entry.timestamp);
			const dateStr = date.toLocaleDateString();
			const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
			const icon =
				entry.success === true
					? c('green', '✓')
					: entry.success === false
						? c('red', '✗')
						: c('gray', '•');
			const typeLabel = c('gray', `[${entry.type}]`);
			const summary = truncate(entry.summary, 50);
			const costStr = entry.cost !== undefined ? dim(` $${entry.cost.toFixed(4)}`) : '';
			const timeElapsed = entry.elapsedTimeMs ? dim(` ${formatDuration(entry.elapsedTimeMs)}`) : '';

			lines.push(
				`  ${icon} ${dim(`${dateStr} ${timeStr}`)} ${typeLabel} ${summary}${costStr}${timeElapsed}`
			);
		}
	}

	return lines.join('\n');
}

// Session formatting
export interface SessionDisplay {
	sessionId: string;
	sessionName?: string;
	modifiedAt: string;
	firstMessage: string;
	messageCount: number;
	/** Null when an ACP agent never sent a cost. */
	costUsd: number | null;
	durationSeconds: number;
	starred?: boolean;
}

export function formatSessions(
	sessions: SessionDisplay[],
	agentName: string,
	totalCount: number,
	filteredCount: number,
	searchQuery?: string
): string {
	if (sessions.length === 0) {
		if (searchQuery) {
			return dim(`No sessions matching "${searchQuery}" found.`);
		}
		return dim('No sessions found.');
	}

	const lines: string[] = [];
	const countInfo = searchQuery
		? `${filteredCount} matching of ${totalCount} total`
		: `showing ${sessions.length} of ${totalCount}`;
	lines.push(bold(c('cyan', 'SESSIONS')) + dim(` for ${agentName} (${countInfo})`));
	lines.push('');

	for (const session of sessions) {
		const date = new Date(session.modifiedAt);
		const dateStr = date.toLocaleDateString();
		const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
		const star = session.starred ? c('yellow', '★ ') : '  ';
		const name = session.sessionName ? c('white', session.sessionName) : dim('(unnamed)');
		const cost =
			session.costUsd === null
				? dim('cost not reported')
				: session.costUsd > 0
					? c('yellow', `$${session.costUsd.toFixed(4)}`)
					: dim('$0');
		const msgs = dim(`${session.messageCount} msgs`);
		const dur =
			session.durationSeconds > 0 ? dim(formatDurationSeconds(session.durationSeconds)) : '';
		const preview = session.firstMessage
			? dim(truncate(session.firstMessage.replace(/\n/g, ' '), 70))
			: '';
		const id = dim(session.sessionId);

		lines.push(`${star}${name} ${msgs} ${cost}${dur ? ` ${dur}` : ''}`);
		lines.push(`      ${dim(`${dateStr} ${timeStr}`)} ${id}`);
		if (preview) {
			lines.push(`      ${preview}`);
		}
		lines.push('');
	}

	return lines.join('\n').trimEnd();
}

function formatDurationSeconds(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${(seconds / 60).toFixed(1)}m`;
	return `${(seconds / 3600).toFixed(1)}h`;
}

// Settings formatting
export interface SettingDisplay {
	key: string;
	value: unknown;
	type: string;
	category: string;
	description?: string;
	defaultValue?: unknown;
	isDefault?: boolean;
	sensitive?: boolean;
}

function formatSettingValue(value: unknown, sensitive?: boolean): string {
	if (sensitive) return c('red', '***');
	if (value === null) return dim('null');
	if (value === undefined) return dim('undefined');
	if (typeof value === 'boolean') return c(value ? 'green' : 'red', String(value));
	if (typeof value === 'number') return c('yellow', String(value));
	if (typeof value === 'string') {
		if (value === '') return dim('""');
		return c('white', value.length > 60 ? truncate(value, 60) : value);
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return dim('[]');
		const compact = JSON.stringify(value);
		return dim(compact.length > 60 ? truncate(compact, 60) : compact);
	}
	if (typeof value === 'object') {
		const compact = JSON.stringify(value);
		return dim(compact.length > 60 ? truncate(compact, 60) : compact);
	}
	return String(value);
}

export function formatSettingsList(
	settings: SettingDisplay[],
	options?: { verbose?: boolean; keysOnly?: boolean; showDefaults?: boolean }
): string {
	if (settings.length === 0) {
		return dim('No settings found.');
	}

	const verbose = options?.verbose ?? false;
	const keysOnly = options?.keysOnly ?? false;
	const showDefaults = options?.showDefaults ?? false;

	const lines: string[] = [];
	lines.push(bold(c('cyan', 'SETTINGS')) + dim(` (${settings.length})`));
	lines.push('');

	let currentCategory = '';
	for (const setting of settings) {
		// Category header
		if (setting.category !== currentCategory) {
			if (currentCategory !== '') lines.push('');
			lines.push(`  ${bold(c('blue', setting.category))}`);
			currentCategory = setting.category;
		}

		if (keysOnly) {
			lines.push(`    ${c('white', setting.key)}`);
			continue;
		}

		const valueStr = formatSettingValue(setting.value, setting.sensitive);
		const defaultMarker = setting.isDefault ? dim(' (default)') : '';
		lines.push(`    ${c('white', setting.key)} = ${valueStr}${defaultMarker}`);

		if (showDefaults && !setting.isDefault) {
			const defStr = formatSettingValue(setting.defaultValue);
			lines.push(`      ${dim('default:')} ${defStr}`);
		}

		if (verbose && setting.description) {
			lines.push(`      ${dim(setting.description)}`);
		}
	}

	return lines.join('\n');
}

export function formatSettingDetail(setting: SettingDisplay): string {
	const lines: string[] = [];
	lines.push(bold(c('cyan', 'SETTING')));
	lines.push('');
	lines.push(`  ${c('white', 'Key:')}       ${setting.key}`);
	lines.push(
		`  ${c('white', 'Value:')}     ${formatSettingValue(setting.value, setting.sensitive)}`
	);
	lines.push(`  ${c('white', 'Type:')}      ${dim(setting.type)}`);
	lines.push(`  ${c('white', 'Default:')}   ${formatSettingValue(setting.defaultValue)}`);
	lines.push(`  ${c('white', 'Category:')}  ${setting.category}`);
	if (setting.description) {
		lines.push('');
		lines.push(`  ${dim(setting.description)}`);
	}
	return lines.join('\n');
}

// SSH Remote formatting
export interface SshRemoteDisplay {
	id: string;
	name: string;
	host: string;
	port: number;
	username: string;
	enabled: boolean;
	useSshConfig?: boolean;
	isDefault?: boolean;
}

export function formatSshRemotes(remotes: SshRemoteDisplay[]): string {
	if (remotes.length === 0) {
		return dim('No SSH remotes configured.');
	}

	const lines: string[] = [];
	lines.push(bold(c('cyan', 'SSH REMOTES')) + dim(` (${remotes.length})`));
	lines.push('');

	for (const remote of remotes) {
		const name = c('white', remote.name);
		const status = remote.enabled ? c('green', 'enabled') : c('red', 'disabled');
		const defaultTag = remote.isDefault ? c('yellow', ' [default]') : '';
		const sshConfig = remote.useSshConfig ? c('blue', ' [ssh-config]') : '';
		const hostInfo = remote.username ? `${remote.username}@${remote.host}` : remote.host;
		const portInfo = remote.port !== 22 ? `:${remote.port}` : '';
		const id = dim(remote.id);

		lines.push(`  ${name} ${status}${defaultTag}${sshConfig}`);
		lines.push(`      ${dim(hostInfo + portInfo)}`);
		lines.push(`      ${id}`);
	}

	return lines.join('\n');
}

// Detected provider CLIs (`list providers`)
export function formatDetectedProviders(
	providers: DetectedProviderRow[],
	debugInfo?: ProviderRefreshDebugInfo | null,
	options: { onSshRemote?: boolean } = {}
): string {
	if (providers.length === 0) {
		return dim('No providers.');
	}

	const found = providers.filter((provider) => provider.available).length;
	const lines: string[] = [];
	lines.push(bold(c('cyan', 'PROVIDERS')) + dim(` (${found} of ${providers.length} found)`));
	lines.push('');

	for (const provider of providers) {
		const state = provider.available ? c('green', 'found') : c('red', 'not found');
		const version = provider.version ? dim(` ${provider.version}`) : '';
		// `ok` and `not_installed` repeat what found / not found already say.
		const status =
			provider.status && provider.status !== 'ok' && provider.status !== 'not_installed'
				? c('yellow', ` [${provider.status.replace(/_/g, ' ')}]`)
				: '';
		lines.push(
			`  ${c('white', provider.name)} ${dim(`(${provider.id})`)} ${state}${version}${status}`
		);
		const where = provider.available
			? (provider.path ?? '')
			: `looks for ${provider.binaryName ?? provider.id}`;
		if (where) lines.push(`      ${dim(where)}`);
		if (provider.error) lines.push(`      ${c('red', provider.error)}`);
	}

	if (debugInfo && !debugInfo.available) {
		lines.push('');
		lines.push(bold(`Why ${debugInfo.agentId} was not found`));
		lines.push(
			`  ${dim('Looked for:')} ${debugInfo.binaryName} with ${debugInfo.whichCommand} (${debugInfo.platform})`
		);
		// The lookup's own error text ends in a newline; drop it so no blank line follows.
		const result = debugInfo.error?.trim();
		if (result) lines.push(`  ${dim('Result:')} ${result}`);
		if (debugInfo.envPath) lines.push(`  ${dim('PATH:')} ${debugInfo.envPath}`);
		// On an SSH remote the install runs in the remote's shell, not for this machine.
		const platform = options.onSshRemote ? agentInstallPlatform(true, process.platform) : null;
		lines.push(
			`  ${dim('Install command:')} maestro-cli install-command ${debugInfo.agentId}${platform ? ` --platform ${platform}` : ''}`
		);
	}

	return lines.join('\n');
}

// Director's Notes History formatting
export interface DirectorNotesHistoryDisplay {
	stats: {
		agentCount: number;
		autoCount: number;
		userCount: number;
		cueCount: number;
		agentEntryCount: number;
		relayCount: number;
		totalCount: number;
		lookbackDays: number;
	};
	total: number;
	showing: number;
	entries: Array<{
		id: string;
		type: string;
		timestamp: number;
		summary: string;
		agentName?: string;
		sourceSessionId: string;
		success?: boolean;
		elapsedTimeMs?: number;
		usageStats?: { totalCostUsd?: number };
	}>;
}

export function formatDirectorNotesHistory(
	data: DirectorNotesHistoryDisplay,
	lookbackDays: number
): string {
	const lines: string[] = [];

	// Header
	const period =
		lookbackDays > 0 ? `last ${lookbackDays} day${lookbackDays !== 1 ? 's' : ''}` : 'all time';
	lines.push(bold(c('cyan', "DIRECTOR'S NOTES - HISTORY")) + dim(` (${period})`));
	lines.push('');

	// Stats
	const { stats } = data;
	lines.push(
		`  ${c('white', 'Agents:')}   ${stats.agentCount}    ${c('white', 'Entries:')} ${stats.totalCount} ${dim(`(${stats.autoCount} auto, ${stats.userCount} user, ${stats.cueCount} cue, ${stats.agentEntryCount} agent, ${stats.relayCount} relay)`)}`
	);
	lines.push(`  ${c('white', 'Showing:')}  ${data.showing} of ${data.total}`);
	lines.push('');

	if (data.entries.length === 0) {
		lines.push(dim('  No entries found for the specified period.'));
		return lines.join('\n');
	}

	for (const entry of data.entries) {
		const date = new Date(entry.timestamp);
		const dateStr = date.toLocaleDateString();
		const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
		const icon =
			entry.success === true
				? c('green', '✓')
				: entry.success === false
					? c('red', '✗')
					: c('gray', '•');
		const typeLabel =
			entry.type === 'AUTO'
				? c('blue', '[AUTO]')
				: entry.type === 'CUE'
					? c('magenta', '[CUE]')
					: entry.type === 'AGENT'
						? c('cyan', '[AGENT]')
						: entry.type === 'RELAY'
							? c('cyan', '[RELAY]')
							: c('yellow', '[USER]');
		const agent = entry.agentName
			? c('white', truncate(entry.agentName, 20))
			: dim(entry.sourceSessionId.slice(0, 8));
		const summary = truncate(entry.summary || '', 50);
		const costStr =
			entry.usageStats?.totalCostUsd !== undefined
				? dim(` $${entry.usageStats.totalCostUsd.toFixed(4)}`)
				: '';
		const timeElapsed = entry.elapsedTimeMs ? dim(` ${formatDuration(entry.elapsedTimeMs)}`) : '';

		lines.push(
			`  ${icon} ${dim(`${dateStr} ${timeStr}`)} ${typeLabel} ${agent}  ${summary}${costStr}${timeElapsed}`
		);
	}

	return lines.join('\n');
}

// Plain-text tables

/** The narrowest a column shrinks to when a table is capped to the terminal width. */
const MIN_TABLE_COLUMN_WIDTH = 5;

export interface TextTableOptions {
	/**
	 * Cap each line at this many characters (usually `process.stdout.columns`). The widest columns
	 * shrink first and their cells are truncated with an ellipsis; no column goes below
	 * {@link MIN_TABLE_COLUMN_WIDTH}, so a very narrow terminal can still wrap. Uncapped when omitted.
	 */
	maxWidth?: number;
}

/** The largest per-column cap at which every column fits `budget`, never below the minimum. */
function capColumnWidths(widths: number[], budget: number): number[] {
	const total = (cap: number) => widths.reduce((sum, width) => sum + Math.min(width, cap), 0);
	if (total(Infinity) <= budget) return widths;
	let low = MIN_TABLE_COLUMN_WIDTH;
	let high = Math.max(low, ...widths);
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (total(mid) <= budget) low = mid;
		else high = mid - 1;
	}
	return widths.map((width) => Math.min(width, low));
}

/**
 * Text the CLI did not write (an agent's words, a name, a database cell) as one line that is safe to
 * print. A terminal obeys escape sequences wherever they come from, so a page an agent quoted could
 * otherwise retitle the window, write the clipboard, or draw over the lines above it.
 */
export function terminalSafeLine(text: string): string {
	return stripAnsiCodes(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');
}

/**
 * Lay `rows` out under `headers` as plain-text columns: each column as wide as its widest cell, two
 * spaces between columns, the last column unpadded and trailing spaces trimmed. Every cell goes
 * through `terminalSafeLine()`, so a row stays on one line and a cell cannot carry its own color.
 */
export function formatTextTable(
	headers: string[],
	rows: string[][],
	options: TextTableOptions = {}
): string {
	const lines = [headers, ...rows].map((row) =>
		headers.map((_, i) => terminalSafeLine(row[i] ?? ''))
	);
	const natural = headers.map((_, i) => Math.max(...lines.map((line) => line[i].length)));
	const gaps = 2 * Math.max(0, headers.length - 1);
	const widths =
		options.maxWidth === undefined
			? natural
			: capColumnWidths(natural, Math.max(0, options.maxWidth - gaps));
	return lines
		.map((line) =>
			line
				.map((cell, i) => {
					const text = truncate(cell, widths[i]);
					return i === line.length - 1 ? text : text.padEnd(widths[i]);
				})
				.join('  ')
				.trimEnd()
		)
		.join('\n');
}

// Error formatting
export function formatError(message: string): string {
	return `${c('red', '✗')} ${c('red', 'Error:')} ${message}`;
}

// Success message
export function formatSuccess(message: string): string {
	return `${c('green', '✓')} ${message}`;
}

// Info message
export function formatInfo(message: string): string {
	return `${c('blue', 'ℹ')} ${message}`;
}

// Warning message
export function formatWarning(message: string): string {
	return `${c('yellow', '⚠')} ${message}`;
}
