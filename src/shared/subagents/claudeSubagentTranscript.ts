/**
 * Reading Claude Code's subagent files, line by line and without a file system:
 *
 *   <session-id>/subagents/agent-<agent-id>.meta.json   what started it
 *   <session-id>/subagents/agent-<agent-id>.jsonl       its conversation
 *
 * A local read and an SSH read feed the same functions (measured on claude 2.1.358).
 */

import { compactToolInput, compactToolOutput } from '../toolOutput';
import type { SubagentDetail, SubagentRecord, SubagentStep } from './types';

/**
 * What decides a subagent's times and status, as extended regular expressions that
 * both JavaScript and `grep -oE` run. Quoted text inside a message has its quotes
 * escaped, so it cannot match.
 */
export const SUBAGENT_TIME_PATTERN = '"timestamp":"[0-9TZ:.-]+"';
export const SUBAGENT_END_PATTERN = '"stop_reason":"[a-z_]+"|"isApiErrorMessage":true';

/** Stop reasons after which the subagent goes on. */
const OPEN_STOP_REASONS = new Set(['tool_use', 'pause_turn']);

function parseTime(value: unknown): number | undefined {
	const time = typeof value === 'string' ? Date.parse(value) : NaN;
	return Number.isFinite(time) ? time : undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === 'string' && value ? value : undefined;
}

/**
 * One subagent from its meta file and the pattern matches of its transcript, in
 * file order (the first and last time and the last two endings are enough). Null
 * for a file that names no spawning call.
 */
export function parseClaudeSubagentRecord(
	agentId: string,
	metaText: string,
	matches: readonly string[]
): SubagentRecord | null {
	let meta: Record<string, unknown>;
	try {
		meta = JSON.parse(metaText) as Record<string, unknown>;
	} catch {
		// Claude Code is still writing it; the next read has it whole.
		return null;
	}
	const toolCallId = text(meta?.toolUseId);
	if (!toolCallId) return null;

	let ended: SubagentRecord['ended'] = null;
	const times: number[] = [];
	for (const token of matches) {
		const value = token.slice(token.indexOf(':') + 1).replace(/"/g, '');
		if (token.startsWith('"timestamp"')) {
			const time = parseTime(value);
			if (time !== undefined) times.push(time);
		} else if (token.startsWith('"isApiErrorMessage"') || value === 'refusal') {
			ended = 'failed';
		} else {
			ended = OPEN_STOP_REASONS.has(value) ? null : 'completed';
		}
	}
	return {
		toolCallId,
		agentId,
		parentAgentId: text(meta.parentAgentId),
		agentType: text(meta.agentType),
		description: text(meta.description),
		model: text(meta.model),
		background: meta.requestShape === 'background',
		ended,
		startedAt: times[0],
		lastActivityAt: times[times.length - 1],
	};
}

interface TranscriptBlock {
	type?: string;
	id?: string;
	name?: string;
	text?: string;
	input?: unknown;
	tool_use_id?: string;
	content?: unknown;
	is_error?: boolean;
}

function resultValue(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return (content as TranscriptBlock[])
		.map((block) => (block?.type === 'text' ? (block.text ?? '') : `[${block?.type ?? 'content'}]`))
		.join('\n');
}

/** Folds a subagent transcript's lines into its prompt, its steps and its answer. */
export function createClaudeSubagentReader(): {
	push(line: string): void;
	finish(record: SubagentRecord): SubagentDetail;
} {
	let prompt: string | undefined;
	const steps: SubagentStep[] = [];
	const calls = new Map<string, Extract<SubagentStep, { kind: 'tool' }>>();

	return {
		push(line) {
			if (!line.trim()) return;
			let row: { type?: string; isMeta?: boolean; timestamp?: string; message?: unknown };
			try {
				row = JSON.parse(line) as typeof row;
			} catch {
				// The last line of a transcript still being written.
				return;
			}
			if ((row?.type !== 'user' && row?.type !== 'assistant') || row.isMeta) return;
			const message = row.message as { model?: string; content?: unknown } | undefined;
			if (!message) return;
			const timestamp = parseTime(row.timestamp);
			const blocks: TranscriptBlock[] =
				typeof message.content === 'string'
					? [{ type: 'text', text: message.content }]
					: Array.isArray(message.content)
						? (message.content as TranscriptBlock[])
						: [];

			for (const block of blocks) {
				if (block?.type === 'tool_use' && block.id) {
					const step = {
						kind: 'tool' as const,
						id: block.id,
						name: block.name || 'tool',
						input: compactToolInput(block.input).input,
						status: 'running' as const,
						timestamp,
					};
					calls.set(step.id, step);
					steps.push(step);
				} else if (block?.type === 'tool_result' && block.tool_use_id) {
					const call = calls.get(block.tool_use_id);
					if (!call) continue;
					call.output = compactToolOutput(resultValue(block.content)).output;
					call.status = block.is_error ? 'failed' : 'completed';
				} else if (block?.type === 'text' && block.text?.trim()) {
					if (row.type === 'user') {
						// The first is the prompt; a later one is a message it was sent.
						if (prompt === undefined) {
							prompt = block.text;
							continue;
						}
					}
					steps.push({
						kind: 'text',
						id: `text-${steps.length}`,
						text: block.text,
						...(row.type === 'user' ? { received: true } : {}),
						timestamp,
					});
				}
			}
		},
		finish(record) {
			let answer: string | null = null;
			if (record.ended) {
				let from = steps.length;
				const said = (step: SubagentStep) => step.kind === 'text' && !step.received;
				while (from > 0 && said(steps[from - 1])) from--;
				const closing = steps.splice(from);
				answer =
					closing.map((step) => (step.kind === 'text' ? step.text : '')).join('\n\n') || null;
				// Its process is gone, so a call with no result will not get one.
				for (const call of calls.values()) {
					if (call.status === 'running') call.status = 'failed';
				}
			}
			return { record, prompt: prompt ?? '', steps, answer };
		},
	};
}
