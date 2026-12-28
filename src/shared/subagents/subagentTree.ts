/**
 * The one tree builder behind the Subagents view: the Right Bar tab, the
 * running-count badges and `maestro-cli subagents` all read `buildSubagentTree()`.
 * Pure: rows and records in, tree out.
 */

import { isUserTurnStart, runningTurnMessageIndex } from '../maestro-lib/agents/rules';
import { SUBAGENT_TOOL_NAME } from '../maestro-lib/turns/turn-events';
import type {
	SubagentDetail,
	SubagentNode,
	SubagentReadMoment,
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
	turnEndedAt?: number;
	steerTurnEndedAt?: number;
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
	/** When the read that brought `records` began. */
	recordsRead?: SubagentReadMoment;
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

/**
 * When the turns stamped on a row ended. The times are not in row order: a retry that
 * left nothing of its own is stamped on its message, above the attempt before it. A
 * queued steer can hold two, the end of the turn it was sent into and its own.
 */
function turnEndTimes(row: SubagentLogRow): number[] {
	if (!row.turnEnded) return [];
	const at = row.turnEndedAt ?? row.timestamp;
	return row.steerTurnEndedAt === undefined ? [at] : [at, row.steerTurnEndedAt];
}

/**
 * Whether a read of the files saw everything a turn's subagents left there: it began
 * after the turn's process exited. That process runs the subagents, the background
 * ones too, so nothing of theirs is written later. A turn with no end stamp (the app
 * quit in it) is over for any read made while the tab was idle.
 */
function readCoversTurn(read: SubagentReadMoment | undefined, endedAt?: number): boolean {
	if (!read) return false;
	return endedAt === undefined ? !read.duringTurn : read.at >= endedAt;
}

/** Whether a read still tells all there is to know of an idle tab's subagents. */
export function readCoversTab(
	read: SubagentReadMoment | undefined,
	logs: readonly SubagentLogRow[]
): boolean {
	if (!read || read.duringTurn) return false;
	return logs.every((row) => turnEndTimes(row).every((endedAt) => readCoversTurn(read, endedAt)));
}

/** The turn a subagent belongs to: the one running now, or one that is over. */
interface OwningTurn {
	running: boolean;
	/** When it ended, if the tab recorded that. */
	endedAt?: number;
}

/** Tells the turn of a log row, or of a subagent that only the files know. */
function turnFinder(rows: readonly SubagentLogRow[], turnActive: boolean) {
	const ends = rows
		.flatMap((row, index) => turnEndTimes(row).map((at) => ({ index, at })))
		.sort((a, b) => a.at - b.at);
	const running: OwningTurn = { running: true };
	const open = turnActive ? running : { running: false };
	const message = turnActive ? rows[runningTurnMessageIndex(rows)] : undefined;
	const atTime = (time: number): OwningTurn => {
		const end = ends.find((candidate) => candidate.at >= time);
		if (end) return { running: false, endedAt: end.at };
		// A conversation opened again has no end stamps, but its last message dates the turn.
		return message && time < message.timestamp
			? { running: false, endedAt: message.timestamp }
			: open;
	};
	return {
		/**
		 * The first end from the row on. A tool call is never stamped, so the end of its turn
		 * can also be on a row above it, back to the message that began the turn.
		 */
		ofRow(index: number): OwningTurn {
			let start = index;
			while (start > 0 && !isUserTurnStart(rows[start])) start--;
			const { timestamp } = rows[index];
			const end = ends.find(
				(candidate) =>
					candidate.index >= index || (candidate.index >= start && candidate.at >= timestamp)
			);
			return end ? { running: false, endedAt: end.at } : open;
		},
		ofRecord({ startedAt, timeErrorMs = 0 }: SubagentRecord): OwningTurn {
			if (startedAt === undefined) return { running: false };
			const earliest = atTime(startedAt - timeErrorMs);
			const latest = atTime(startedAt + timeErrorMs);
			// Too near a boundary to tell the turn that runs from the one before it.
			if (latest.running && !earliest.running) return { running: false };
			return latest;
		},
	};
}

/** The status of a subagent whose files show no ending, from the turn that ran it. */
function unfinishedStatus(turn: OwningTurn, read: SubagentReadMoment | undefined): SubagentStatus {
	if (turn.running) return 'running';
	return readCoversTurn(read, turn.endedAt) ? 'stopped' : 'unknown';
}

interface SpawnFacts {
	background: boolean;
	turn: OwningTurn;
	/** Its background task was stopped by a later call. */
	killed: boolean;
	read?: SubagentReadMoment;
}

function logStatus(
	row: SubagentLogRow,
	facts: SpawnFacts,
	record?: SubagentRecord
): SubagentStatus {
	const state = row.metadata?.toolState;
	if (facts.background) {
		if (record?.ended) return record.ended;
		// A launch that worked says nothing of the end. One that failed is the end.
		if (stepStatus(state?.status) === 'failed') return 'failed';
		if (facts.killed) return 'stopped';
		return unfinishedStatus(facts.turn, record && facts.read);
	}
	if (state?.outcome === 'cancelled') return 'stopped';
	if (state?.outcome === 'unknown') return 'unknown';
	if (state?.interrupted) return record?.ended ?? 'stopped';
	const status = stepStatus(state?.status);
	return status === 'running' && !facts.turn.running ? (record?.ended ?? 'stopped') : status;
}

function nodeFromRecord(record: SubagentRecord, status: SubagentStatus): SubagentNode {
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
	{ turnActive, records = [], recordsRead }: SubagentTreeOptions
): SubagentTree {
	const rows = currentSessionRows(logs);
	const recordsById = new Map(records.map((record) => [record.toolCallId, record]));

	const parentIds = new Set<string>();
	const stoppedTasks = new Set<string>();
	rows.forEach((row) => {
		if (row.source !== 'tool') return;
		if (row.metadata?.parentToolUseId) parentIds.add(row.metadata.parentToolUseId);
		if (STOP_TOOL_NAMES.has(row.text) && row.metadata?.toolState?.status === 'completed') {
			const input = asRecord(row.metadata.toolState.input);
			const task = nonEmpty(input.task_id) ?? nonEmpty(input.shell_id);
			if (task) stoppedTasks.add(task);
		}
	});

	const turns = turnFinder(rows, turnActive);
	const turnById = new Map<string, OwningTurn>();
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
		const turn = turns.ofRow(index);
		turnById.set(id, turn);
		const status = logStatus(
			row,
			{
				background,
				turn,
				killed: agentId !== undefined && stoppedTasks.has(agentId),
				read: recordsRead,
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
	const recordByAgentId = new Map(records.map((record) => [record.agentId, record]));
	const placing = new Set<string>();
	const place = (record: SubagentRecord): SubagentNode => {
		const id = record.toolCallId;
		const parentRecord = record.parentAgentId
			? recordByAgentId.get(record.parentAgentId)
			: undefined;
		let node = byId.get(id);
		if (!node) {
			// It ran in its parent's turn, so the parent is placed first. Files that name
			// each other as parents are placed by time.
			placing.add(id);
			const parent =
				parentRecord && !placing.has(parentRecord.toolCallId) ? place(parentRecord) : undefined;
			placing.delete(id);
			const turn = (parent && turnById.get(parent.id)) ?? turns.ofRecord(record);
			let status = record.ended ?? unfinishedStatus(turn, recordsRead);
			if (status === 'running' && !record.background && parent && parent.status !== 'running') {
				// A parent waits for a foreground child, so one that is over has none at work. Its
				// end in this same read, or its being stopped, says the child's was cut off.
				status = parentRecord?.ended || parent.status === 'stopped' ? 'stopped' : 'unknown';
			}
			node = nodeFromRecord(record, status);
			turnById.set(id, turn);
			byId.set(id, node);
		}
		node.parentId ??= parentRecord?.toolCallId;
		return node;
	};
	records.forEach(place);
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
