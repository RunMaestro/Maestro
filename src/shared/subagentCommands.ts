/**
 * Wire shape for the `subagents_command` message: the CLI half of the Subagents
 * view (`maestro-cli subagents list|show`). The renderer that owns the tab answers
 * it, with the same tree and the same file reads the Right Bar tab shows.
 */

import type { SubagentContent } from './subagents/subagentTree';
import type { SubagentNode } from './subagents/types';

export const SUBAGENTS_COMMAND_ACTIONS = ['list', 'show'] as const;
export type SubagentsCommandAction = (typeof SUBAGENTS_COMMAND_ACTIONS)[number];

/** How long main waits for the answer: `show` over SSH makes three remote reads. */
export const SUBAGENTS_COMMAND_TIMEOUT_MS = 60_000;

/** One command, already validated. */
export interface SubagentsCommandRequest {
	action: SubagentsCommandAction;
	/** Agent that owns the tab. */
	sessionId: string;
	/** The AI tab whose subagents are read. */
	tabId: string;
	/** `show`: the subagent (exact id or unique prefix). */
	subagentId?: string;
}

/** One subagent without its content. */
export type SubagentSummary = Omit<SubagentNode, 'steps' | 'prompt' | 'answer' | 'children'>;

export interface SubagentsCommandResult {
	success: boolean;
	error?: string;
	/** `list`: every subagent of the tab's conversation, each after the one that started it. */
	subagents?: SubagentSummary[];
	runningCount?: number;
	/** `show`: the subagent with its prompt, steps and answer. */
	subagent?: SubagentSummary & SubagentContent;
	/** Whether `show` read the provider's transcript, or only what the tab holds. */
	source?: 'transcript' | 'tab';
	/** The provider's files could not be read, so the answer is only what the tab holds. */
	readError?: string;
}

export function subagentSummary(node: SubagentNode): SubagentSummary {
	const { steps: _steps, prompt: _prompt, answer: _answer, children: _children, ...summary } = node;
	return summary;
}

/** Narrow whatever the renderer sent back, so a malformed answer reads as a failure. */
export function normalizeSubagentsCommandResult(raw: unknown): SubagentsCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid subagents response' };
	}
	const candidate = raw as Partial<SubagentsCommandResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error: typeof candidate.error === 'string' ? candidate.error : 'Subagents command failed',
		};
	}
	return {
		success: true,
		...(Array.isArray(candidate.subagents) ? { subagents: candidate.subagents } : {}),
		...(typeof candidate.runningCount === 'number' ? { runningCount: candidate.runningCount } : {}),
		...(candidate.subagent && typeof candidate.subagent === 'object'
			? { subagent: candidate.subagent }
			: {}),
		...(candidate.source ? { source: candidate.source } : {}),
		...(typeof candidate.readError === 'string' ? { readError: candidate.readError } : {}),
	};
}

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Validate a raw `subagents_command` message, in main, between the CLI and the renderer. */
export function parseSubagentsCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: SubagentsCommandRequest } | { ok: false; error: string } {
	const action = SUBAGENTS_COMMAND_ACTIONS.find((candidate) => candidate === message.action);
	if (!action) {
		return {
			ok: false,
			error: `Invalid or missing subagents action. Must be one of: ${SUBAGENTS_COMMAND_ACTIONS.join(', ')}`,
		};
	}
	const sessionId = trimmed(message.sessionId);
	if (!sessionId) return { ok: false, error: `Subagents ${action} requires a sessionId` };
	const tabId = trimmed(message.tabId);
	if (!tabId) return { ok: false, error: `Subagents ${action} requires a tabId` };
	if (action === 'list') return { ok: true, request: { action, sessionId, tabId } };

	const subagentId = trimmed(message.subagentId);
	if (!subagentId) return { ok: false, error: 'Subagents show requires a subagent id' };
	return { ok: true, request: { action, sessionId, tabId, subagentId } };
}
