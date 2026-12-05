/**
 * Memory Agent helpers shared by the desktop renderer, the main process, and the
 * CLI bridge (see src/main/memory-kit.ts).
 */

import { escapeRegExp } from './stringUtils';

/** Memory names allow letters, digits, `.`, `_` and `-` only (the kit's installer enforces the same set). */
export function memoryAgentName(displayName: string): string {
	const edges = /^[-.]+|[-.]+$/g;
	// Trim edge punctuation again after truncating, so the result is always a fixed point.
	const cleaned = displayName
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(edges, '')
		.slice(0, 64)
		.replace(edges, '');
	return cleaned || 'agent';
}

/**
 * The line every new session of a Memory Agent starts with. It must match the text
 * scripts/agent-memory-kit/install.sh prints (memory-kit.test.ts checks both).
 */
export function memoryAgentSessionMessage(memoryName: string): string {
	return (
		`Your memory agent name is ${memoryName}. Follow the memory rules in .maestro/memory/RULES.md: ` +
		`run .maestro/memory/bin/mem init ${memoryName} now, read your own memory under ` +
		`.maestro/memory/agents/${memoryName}/ (never another agent's), learn as you go, ` +
		'and save memory before you finish.'
	);
}

/**
 * The memory line goes first so it is the first thing a new session reads; an existing
 * message is kept below it. A naming line copied from another Memory Agent (a duplicated
 * config) is dropped, so the agent is never told two names.
 */
export function combineSessionMessages(memoryMessage: string, existing?: string): string {
	const rest = stripMemorySessionMessage(existing)?.trim();
	if (!rest) return memoryMessage;
	if (rest.includes(memoryMessage)) return rest;
	return `${memoryMessage}\n\n${rest}`;
}

/** Exactly the text memoryAgentSessionMessage() writes (one name throughout), and the space after it. */
const MEMORY_LINE = (() => {
	const [head, ...rest] = memoryAgentSessionMessage('\u0000').split('\u0000').map(escapeRegExp);
	return new RegExp(`^${head}([A-Za-z0-9._-]+)${rest.join('\\1')}\\s*`);
})();

/**
 * Remove the naming line a Memory Agent's New Session Message starts with, keeping the
 * rest. Used when an install fails, and for agents that copy another agent's message
 * (duplicates, worktree children) so they never point at a memory that is not theirs.
 */
export function stripMemorySessionMessage(message?: string): string | undefined {
	if (!message) return message;
	const stripped = message.replace(MEMORY_LINE, '');
	if (stripped === message) return message;
	return stripped.trim() ? stripped : undefined;
}
