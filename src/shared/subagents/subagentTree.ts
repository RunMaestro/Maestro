/**
 * The one tree builder behind the Subagents view: the Right Bar tab, the
 * running-count badges and `maestro-cli subagents` all read `buildSubagentTree()`.
 * Pure: rows and records in, tree out.
 */

import { SUBAGENT_TOOL_NAME } from '../maestro-lib/turns/turn-events';
import type {
	SubagentDetail,
	SubagentNode,
	SubagentRecord,
	SubagentStatus,
	SubagentStep,
	SubagentTree,
} from './types';

/** The slice of a transcript entry the tree reads (`LogEntry` satisfies it). */
export interface SubagentLogRow {
	id: string;
	source: string;
	text: string;
	timestamp: number;
	/** The turn's process exited here. */
	turnEnded?: boolean;
	/** A prompt kept to be sent again: after a lost provider session, or after a limit. */
	recoveryAction?: unknown;
	agentError?: { type?: string };
	/** The outage whose automatic retry sends the prompt again. */
	retryOutageId?: string;
	metadata?: {
		toolState?: {
			status?: string;
			interrupted?: boolean;
			input?: unknown;
			output?: unknown;
			/** Grok's reported outcome, finer than `status`. */
			outcome?: unknown;
		};
		parentToolUseId?: string;
	};
}

export interface SubagentTreeOptions {
	/** Whether the tab has a turn running. Nothing runs without one. */
	turnActive: boolean;
	/** What the provider's files on disk say, when they were read. */
	records?: readonly SubagentRecord[];
}

/** Tool calls that start a subagent: Claude Code's two names, and the entry Grok lineage draws. */
const SPAWN_TOOL_NAMES = new Set(['Agent', 'Task', SUBAGENT_TOOL_NAME]);
/** Tool calls that stop a background task, by Claude Code. */
const STOP_TOOL_NAMES = new Set(['TaskStop', 'KillShell']);
/** What Claude Code answers a background launch with. It is a receipt, never the subagent's answer. */
const BACKGROUND_RECEIPT = 'Async agent launched';
const TOOL_ID_PREFIX = 'tool-';
const EMPTY_TREE: SubagentTree = { roots: [], nodes: [], runningCount: 0 };

const toolCallIdOf = (row: SubagentLogRow): string =>
	row.id.startsWith(TOOL_ID_PREFIX) ? row.id.slice(TOOL_ID_PREFIX.length) : row.id;

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function nonEmpty(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

/** The text of a tool result, whether the provider sent a string or content blocks. */
export function subagentResultText(output: unknown): string | undefined {
	if (typeof output === 'string') return nonEmpty(output);
	const blocks = Array.isArray(output) ? output : asRecord(output).content;
	if (typeof blocks === 'string') return nonEmpty(blocks);
	if (!Array.isArray(blocks)) return undefined;
	return nonEmpty(
		blocks
			.map((block) => asRecord(block).text)
			.filter((text): text is string => typeof text === 'string')
			.join('\n')
	);
}

function stepStatus(
	status: string | undefined,
	interrupted?: boolean
): 'running' | 'completed' | 'failed' {
	if (status === 'completed') return 'completed';
	if (status === 'error' || status === 'failed' || interrupted) return 'failed';
	return 'running';
}

/**
 * Whether the provider session was lost at this row. A limit keeps its prompt in the
 * same `recoveryAction`, with the limit's error or its retry card beside it, and the
 * conversation goes on in the same session.
 */
function lostSession(row: SubagentLogRow): boolean {
	if (!row.recoveryAction || row.retryOutageId) return false;
	return !row.agentError || row.agentError.type === 'session_not_found';
}

/** The rows of the provider session the tab is in now: a lost session's subagents went with it. */
function currentSessionRows(logs: readonly SubagentLogRow[]): readonly SubagentLogRow[] {
	for (let i = logs.length - 1; i >= 0; i--) {
		if (lostSession(logs[i])) return logs.slice(i + 1);
	}
	return logs;
}

interface SpawnFacts {
	background: boolean;
	/** Whether the process that ran it can still be alive. */
	mayRun: boolean;
	/** Its background task was stopped by a later call. */
	killed: boolean;
}

function logStatus(
	row: SubagentLogRow,
	facts: SpawnFacts,
	record?: SubagentRecord
): SubagentStatus {
	const state = row.metadata?.toolState;
	if (facts.background) {
		if (record?.ended) return record.ended;
		if (facts.killed) return 'stopped';
		if (facts.mayRun) return 'running';
		return record ? 'stopped' : 'unknown';
	}
	if (state?.outcome === 'cancelled') return 'stopped';
	if (state?.outcome === 'unknown') return 'unknown';
	if (state?.interrupted) return record?.ended ?? 'stopped';
	const status = stepStatus(state?.status);
	return status === 'running' && !facts.mayRun ? (record?.ended ?? 'stopped') : status;
}

function nodeFromRecord(record: SubagentRecord, turnActive: boolean): SubagentNode {
	const status: SubagentStatus = record.ended ?? (turnActive ? 'running' : 'stopped');
	return {
		id: record.toolCallId,
		name: record.description || record.agentType || 'Subagent',
		agentType: record.agentType,
		model: record.model,
		status,
		background: record.background,
		startedAt: record.startedAt,
		endedAt: status === 'running' ? undefined : record.lastActivityAt,
		depth: 0,
		steps: [],
		children: [],
	};
}

/** The subagents of one tab, nested as they were started. */
export function buildSubagentTree(
	logs: readonly SubagentLogRow[],
	{ turnActive, records = [] }: SubagentTreeOptions
): SubagentTree {
	const rows = currentSessionRows(logs);
	const recordsById = new Map(records.map((record) => [record.toolCallId, record]));

	const parentIds = new Set<string>();
	const stoppedTasks = new Set<string>();
	let lastTurnEnd = -1;
	rows.forEach((row, index) => {
		if (row.turnEnded) lastTurnEnd = index;
		if (row.source !== 'tool') return;
		if (row.metadata?.parentToolUseId) parentIds.add(row.metadata.parentToolUseId);
		if (STOP_TOOL_NAMES.has(row.text) && row.metadata?.toolState?.status === 'completed') {
			const input = asRecord(row.metadata.toolState.input);
			const task = nonEmpty(input.task_id) ?? nonEmpty(input.shell_id);
			if (task) stoppedTasks.add(task);
		}
	});

	const byId = new Map<string, SubagentNode>();
	rows.forEach((row, index) => {
		if (row.source !== 'tool') return;
		const id = toolCallIdOf(row);
		const state = row.metadata?.toolState;
		if (!SPAWN_TOOL_NAMES.has(row.text) && !parentIds.has(id)) return;

		const input = asRecord(state?.input);
		const record = recordsById.get(id);
		const output = subagentResultText(state?.output);
		const background =
			record?.background === true ||
			input.run_in_background === true ||
			output?.startsWith(BACKGROUND_RECEIPT) === true;
		const agentId = record?.agentId ?? output?.match(/agentId:\s*([\w-]+)/)?.[1];
		const status = logStatus(
			row,
			{
				background,
				mayRun: turnActive && index > lastTurnEnd,
				killed: agentId !== undefined && stoppedTasks.has(agentId),
			},
			record
		);
		const agentType =
			record?.agentType ?? nonEmpty(input.subagent_type) ?? nonEmpty(input.agentType);
		byId.set(id, {
			id,
			name: nonEmpty(input.description) ?? record?.description ?? agentType ?? row.text,
			agentType,
			model: record?.model ?? nonEmpty(input.model),
			status,
			background,
			startedAt: record?.startedAt ?? row.timestamp,
			endedAt: status === 'running' ? undefined : record?.lastActivityAt,
			depth: 0,
			parentId: row.metadata?.parentToolUseId,
			steps: [],
			prompt: nonEmpty(input.prompt),
			answer: background ? undefined : output,
			children: [],
		});
	});

	// What only the disk knows: a subagent started deep inside another, or one
	// whose rows the log no longer holds.
	const idByAgentId = new Map(records.map((record) => [record.agentId, record.toolCallId]));
	for (const record of records) {
		let node = byId.get(record.toolCallId);
		if (!node) {
			node = nodeFromRecord(record, turnActive);
			byId.set(record.toolCallId, node);
		}
		if (!node.parentId && record.parentAgentId) {
			node.parentId = idByAgentId.get(record.parentAgentId);
		}
	}
	if (byId.size === 0) return EMPTY_TREE;

	for (const row of rows) {
		const parent = row.metadata?.parentToolUseId && byId.get(row.metadata.parentToolUseId);
		if (!parent || row.source !== 'tool') continue;
		const state = row.metadata?.toolState;
		parent.steps.push({
			kind: 'tool',
			id: toolCallIdOf(row),
			name: row.text,
			input: state?.input,
			output: state?.output,
			status: stepStatus(state?.status, state?.interrupted),
			timestamp: row.timestamp,
		} satisfies SubagentStep);
	}

	const roots: SubagentNode[] = [];
	for (const node of byId.values()) {
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		if (parent && parent !== node) {
			parent.children.push(node);
		} else {
			node.parentId = undefined;
			roots.push(node);
		}
	}

	const nodes: SubagentNode[] = [];
	const visit = (node: SubagentNode, depth: number) => {
		node.depth = depth;
		nodes.push(node);
		for (const child of node.children) visit(child, depth + 1);
	};
	for (const root of roots) visit(root, 0);

	return {
		roots,
		nodes,
		runningCount: nodes.filter((node) => node.status === 'running').length,
	};
}

/** A background subagent the tree calls running: only the disk can say when it ends. */
export function hasOpenBackgroundSubagent(tree: SubagentTree): boolean {
	return tree.nodes.some((node) => node.background && node.status === 'running');
}

/** What one subagent was asked, did and answered, as the tab and the CLI show it. */
export interface SubagentContent {
	prompt?: string;
	steps: SubagentStep[];
	answer?: string;
}

/**
 * One subagent's content: the provider's own transcript where it was read, and the
 * tab's log for what it does not hold. The log cuts long text and misses the steps
 * of a deeply nested subagent, so the transcript wins.
 */
export function subagentContent(
	node: SubagentNode,
	detail?: SubagentDetail | null
): SubagentContent {
	return {
		prompt: detail?.prompt || node.prompt,
		steps: detail && detail.steps.length > 0 ? detail.steps : node.steps,
		answer: detail?.answer ?? (node.status === 'running' ? undefined : node.answer),
	};
}
