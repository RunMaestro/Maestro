import type { LogEntry } from '../../../types';
import { DURATION_LADDER_HOURS, humanizeDuration } from '../../../../shared/duration';
import {
	extractAgentTaskList,
	isEmptyPlanSnapshot,
	type AgentTaskList,
} from '../../../utils/agentTaskList';
import { steerJoinsRunningTurn } from '../../../utils/logEntries';
import { isHiddenProgressEntry } from './collapseAiResponseLogs';
import { summarizeToolInput } from './toolSummaries';

export interface ActiveTurnWorkingState {
	/** Latest checklist emitted in the active turn (update_steps, TodoWrite, update_plan). */
	taskList: AgentTaskList | null;
	/** Primary shimmering status phrase describing what the agent is currently doing. */
	focusLabel: string;
	/** Underlying tool-call entries for the expandable activity drawer. */
	activityLogs: LogEntry[];
	/** Log IDs folded into the working panel so they are not duplicated in the flat list. */
	foldedLogIds: Set<string>;
	/** Timestamp (ms) when the current turn started working. */
	startTime: number;
}

/** Strip optional namespace prefixes like `default_api:` or `mcp__server__`. */
function normalizeToolName(rawName: string | undefined): string {
	if (!rawName) return '';
	const trimmed = rawName.trim();
	const afterColon = trimmed.includes(':') ? (trimmed.split(':').pop() ?? trimmed) : trimmed;
	return afterColon.toLowerCase();
}

/** Extract a basename from a path-like string for compact activity phrases. */
function shortPathLabel(rawPath: unknown): string | null {
	if (typeof rawPath !== 'string') return null;
	const trimmed = rawPath.trim();
	if (!trimmed) return null;
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? trimmed;
}

function getStringField(record: Record<string, unknown>, keys: readonly string[]): string | null {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === 'string' && value.trim()) {
			return value.trim();
		}
	}
	return null;
}

/**
 * Detect an `update_focus`-style tool log and return its focus phrase, or null.
 */
export function extractFocusToolLabel(log: LogEntry): string | null {
	if (log.source !== 'tool') return null;
	const input = log.metadata?.toolState?.input;
	if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
	const record = input as Record<string, unknown>;
	const focus = typeof record.focus === 'string' ? record.focus.trim() : '';
	if (!focus) return null;

	const normalized = normalizeToolName(log.text);
	if (normalized === 'update_focus' || normalized.endsWith('_focus')) {
		return focus;
	}
	return null;
}

/** True when a tool log carries a checklist payload (`update_steps`, `TodoWrite`, `update_plan`). */
export function isChecklistToolLog(log: LogEntry): boolean {
	if (log.source !== 'tool') return false;
	return extractAgentTaskList(log.metadata?.toolState?.input) !== null;
}

function isToolFailure(log: LogEntry): boolean {
	const status = log.metadata?.toolState?.status;
	return status === 'failed' || status === 'error';
}

/** True for pure non-failed focus-update meta tool calls that should not clutter completed transcripts. */
export function isFocusToolLog(log: LogEntry): boolean {
	if (log.source !== 'tool') return false;
	if (isToolFailure(log)) return false;
	const normalized = normalizeToolName(log.text);
	return normalized === 'update_focus' || normalized.endsWith('_focus');
}

/**
 * Convert a single tool-call log into a concise, human-friendly present-participle
 * status phrase suitable for the shimmering working-state line.
 */
export function humanizeToolActivity(log: LogEntry): string | null {
	const focusPhrase = extractFocusToolLabel(log);
	if (focusPhrase) return focusPhrase;

	const input = log.metadata?.toolState?.input;
	const record =
		input && typeof input === 'object' && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: null;

	// Prefer explicit human-authored summaries (`toolSummary` / `description`)
	if (record) {
		const explicit = getStringField(record, ['toolSummary', 'description']);
		if (explicit) return explicit;
	}

	const normalized = normalizeToolName(log.text);
	const fileName = record
		? shortPathLabel(
				getStringField(record, [
					'Path',
					'path',
					'file_path',
					'filePath',
					'target_file',
					'TargetFile',
				])
			)
		: null;

	switch (normalized) {
		case 'read_file':
		case 'read':
		case 'view_file':
		case 'view_file_outline':
		case 'view_code_item':
			return fileName ? `Reading ${fileName}` : 'Reading file';
		case 'edit_file':
		case 'edit':
		case 'multiedit':
		case 'replace_file_content':
		case 'multi_replace_file_content':
		case 'apply_patch':
			return fileName ? `Editing ${fileName}` : 'Editing file';
		case 'write_file':
		case 'write':
		case 'write_to_file':
			return fileName ? `Writing ${fileName}` : 'Writing file';
		case 'run_command':
		case 'bash':
		case 'shell':
		case 'exec_command': {
			const cmd = record
				? getStringField(record, ['CommandLine', 'command', 'cmd'])
				: typeof input === 'string'
					? input.trim()
					: null;
			if (cmd) {
				const firstLine = cmd.split('\n')[0]?.trim() ?? '';
				if (firstLine && firstLine.length <= 44) {
					return `Running ${firstLine}`;
				}
			}
			return 'Running command';
		}
		case 'grep_search':
		case 'grep':
		case 'ripgrep': {
			const query = record ? getStringField(record, ['Query', 'pattern', 'query']) : null;
			if (query && query.length <= 32) return `Searching for ${query}`;
			return 'Searching codebase';
		}
		case 'find_by_name':
		case 'glob':
		case 'list_dir':
		case 'ls':
			return 'Exploring workspace files';
		case 'search_web':
		case 'websearch':
			return 'Searching the web';
		case 'webfetch':
		case 'read_url_content':
			return 'Reading web page';
		case 'agent':
		case 'task':
		case 'invoke_subagent': {
			const role = record ? getStringField(record, ['Role', 'role', 'subagent_type']) : null;
			return role ? `Delegating to ${role}` : 'Running subagent';
		}
		default: {
			const summary = summarizeToolInput(input);
			if (summary?.description) return summary.description;
			if (!normalized) return null;
			const pretty = normalized.replace(/[_-]+/g, ' ').trim();
			return pretty ? `Running ${pretty}` : null;
		}
	}
}

/**
 * Format elapsed working duration using the shared duration engine:
 * `0s`, `12s`, `1m 45s`, `1h 2m`.
 */
export function formatWorkingElapsed(elapsedMs: number): string {
	return humanizeDuration(elapsedMs, {
		units: DURATION_LADDER_HOURS,
		maxUnits: 2,
		keepZeroUnits: true,
	});
}

/**
 * Extract the live working state for the currently active turn when a tab is busy.
 * Returns null when the tab is idle.
 */
export function extractActiveTurnWorkingState(
	activeLogs: LogEntry[],
	isBusy: boolean,
	thinkingStartTime?: number | null
): ActiveTurnWorkingState | null {
	if (!isBusy) return null;

	// Locate the start of the active turn (most recent user prompt that started a
	// turn, skipping steered messages that joined the already-running turn).
	let lastUserIdx = -1;
	for (let i = activeLogs.length - 1; i >= 0; i--) {
		const entry = activeLogs[i];
		if (entry.source === 'user' && !(entry.steered && steerJoinsRunningTurn(entry))) {
			lastUserIdx = i;
			break;
		}
	}

	const turnLogs = lastUserIdx >= 0 ? activeLogs.slice(lastUserIdx + 1) : activeLogs;
	const foldedLogIds = new Set<string>();
	const activityLogs: LogEntry[] = [];

	let latestTaskList: AgentTaskList | null = null;
	let latestFocusPhrase: string | null = null;
	let runningToolLabel: string | null = null;
	let latestCompletedToolLabel: string | null = null;

	for (const log of turnLogs) {
		if (log.source === 'tool') {
			foldedLogIds.add(log.id);
			const isFailed = isToolFailure(log);
			const isSubagentTool = Boolean(log.metadata?.parentToolUseId);

			const focusPhrase = !isFailed && !isSubagentTool ? extractFocusToolLabel(log) : null;
			if (focusPhrase) {
				latestFocusPhrase = focusPhrase;
				continue;
			}

			const taskList =
				!isFailed && !isSubagentTool ? extractAgentTaskList(log.metadata?.toolState?.input) : null;
			if (taskList) {
				latestTaskList = taskList;
				continue;
			}
			if (!isFailed && !isSubagentTool && isEmptyPlanSnapshot(log.metadata?.toolState)) {
				latestTaskList = null;
				continue;
			}

			activityLogs.push(log);

			const label = !isFailed && !isSubagentTool ? humanizeToolActivity(log) : null;
			if (label) {
				if (log.metadata?.toolState?.status === 'running') {
					runningToolLabel = label;
				} else {
					latestCompletedToolLabel = label;
				}
			}
		} else if (isHiddenProgressEntry(log)) {
			foldedLogIds.add(log.id);
		}
	}

	const activeStepLabel =
		latestTaskList?.inProgress?.activeForm || latestTaskList?.inProgress?.content || null;

	const focusLabel =
		latestFocusPhrase ||
		runningToolLabel ||
		activeStepLabel ||
		latestCompletedToolLabel ||
		'Thinking';

	const fallbackStartTime =
		(lastUserIdx >= 0 ? activeLogs[lastUserIdx]?.timestamp : undefined) ??
		turnLogs[0]?.timestamp ??
		Date.now();
	const startTime =
		typeof thinkingStartTime === 'number' && thinkingStartTime > 0
			? thinkingStartTime
			: fallbackStartTime;

	return {
		taskList: latestTaskList,
		focusLabel,
		activityLogs,
		foldedLogIds,
		startTime,
	};
}
