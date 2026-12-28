// Open tool calls, for the run-mode idle watchdog.
//
// The watchdog measures transcript silence, but claude writes nothing to the
// transcript while a tool runs: a Bash `npm test`, a pre-push suite, or a
// subagent can keep the turn silent for many minutes. Measured on Pedsidian,
// turns were killed (exit 3) at the 300s budget while a Bash tool was still
// running and returned a few seconds later.
//
// A silent screen does not tell a running tool from a turn parked on a
// permission dialog: claude keeps animating its spinner in both. So a running
// tool only holds the watchdog off when nothing can be waiting on the user: no
// permission prompt is on screen (none can be, with permissions bypassed), and
// no open call is a tool that asks the user something (AskUserQuestion).

import type { PromptedToolCall } from './permission-prompt';

// Tools that park the TUI on a question to the user. ExitPlanMode is not here:
// run mode finalizes on it directly (see plan-mode.ts). Run mode finalizes on a
// well-formed AskUserQuestion too (see ask-user-question.ts); it stays here so
// one that slips past that check still never holds the watchdog off.
const USER_BLOCKING_TOOLS = new Set(['AskUserQuestion']);

export class OpenToolCalls {
	// Insertion order is call order, which a permission prompt follows.
	private readonly open = new Map<string, PromptedToolCall>();

	/**
	 * Record every tool_use block of an assistant message; `agent` is the
	 * subagent type for a subagent's message (see PromptedToolCall.agent).
	 */
	noteAssistant(message: unknown, agent?: string): void {
		for (const block of contentBlocks(message)) {
			if (block.type === 'tool_use' && typeof block.id === 'string') {
				const input = block.input;
				this.open.set(block.id, {
					id: block.id,
					name: typeof block.name === 'string' ? block.name : '',
					input:
						input && typeof input === 'object' && !Array.isArray(input)
							? (input as Record<string, unknown>)
							: {},
					...(agent === undefined ? {} : { agent }),
				});
			}
		}
	}

	/** The open calls, in call order. */
	calls(): PromptedToolCall[] {
		return [...this.open.values()];
	}

	/** Close every call a tool_result row answers. */
	noteToolResult(message: unknown): void {
		for (const block of contentBlocks(message)) {
			if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
				this.open.delete(block.tool_use_id);
			}
		}
	}

	/**
	 * True when a tool call is open and none of the open calls can be waiting on
	 * the user. `promptWaiting` is whether a permission prompt is on screen.
	 */
	runningUnattended(promptWaiting: boolean): boolean {
		if (promptWaiting || this.open.size === 0) return false;
		for (const call of this.open.values()) {
			if (USER_BLOCKING_TOOLS.has(call.name)) return false;
		}
		return true;
	}
}

/** Whether claude's flags mean no tool call can stop on a permission dialog. */
export function skipsPermissionPrompts(claudeArgs: readonly string[]): boolean {
	for (let i = 0; i < claudeArgs.length; i += 1) {
		const arg = claudeArgs[i];
		if (arg === '--dangerously-skip-permissions') return true;
		if (arg === '--permission-mode=bypassPermissions') return true;
		if (arg === '--permission-mode' && claudeArgs[i + 1] === 'bypassPermissions') return true;
	}
	return false;
}

/**
 * Claude's flags with permission prompts bypassed, unless the caller said how
 * prompts are to be handled.
 *
 * `claude -p` cannot show a permission dialog, so it never stops on one. The
 * TUI can, and the turn sat on the dialog until the idle watchdog failed it, so
 * maestro-p bypasses by default. Two flags are left alone: an explicit
 * `--permission-mode` (`plan` is how a caller asks for a read-only turn, and
 * bypassing would lift that), and a `--permission-prompt-tool` (Maestro's
 * Standard mode: the tool decides each call, see permission-tool.ts). The driver
 * answers the prompts such a turn meets (see permission-prompt.ts).
 */
export function withPermissionBypass(claudeArgs: readonly string[]): string[] {
	const args = [...claudeArgs];
	if (skipsPermissionPrompts(args)) return args;
	if (
		args.some(
			(arg) =>
				arg === '--permission-mode' ||
				arg.startsWith('--permission-mode=') ||
				arg === '--permission-prompt-tool' ||
				arg.startsWith('--permission-prompt-tool=')
		)
	) {
		return args;
	}
	args.push('--dangerously-skip-permissions');
	return args;
}

/** The object blocks of a message's content array, or none. */
export function contentBlocks(message: unknown): Record<string, unknown>[] {
	if (!message || typeof message !== 'object') return [];
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return [];
	return content.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object');
}
