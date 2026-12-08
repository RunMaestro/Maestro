import type { EventEmitter } from 'events';
import type { ManagedProcess } from '../types';
import type { ParsedEvent } from '../../parsers/agent-output-parser';

/** Extract the status string from a tool execution state object. */
export function getToolStatus(toolState: unknown): string | null {
	if (!toolState || typeof toolState !== 'object') {
		return null;
	}

	const status = (toolState as { status?: unknown }).status;
	return typeof status === 'string' ? status : null;
}

/** Get or lazily initialize the per-process set of emitted tool call IDs for deduplication. */
export function getEmittedToolCallIds(managedProcess: ManagedProcess): Set<string> {
	if (!managedProcess.emittedToolCallIds) {
		managedProcess.emittedToolCallIds = new Set<string>();
	}
	return managedProcess.emittedToolCallIds;
}

/**
 * Emit each tool result an event carries beside its own content, settling
 * those calls. Claude Code bundles parallel tool results into one message;
 * Antigravity puts the tools a failed turn left running on its error result.
 * Shared by StdoutHandler (a line that arrived whole) and ExitHandler (the last
 * line of a stream that ended without a newline).
 */
export function emitToolResultBlocks(
	emitter: EventEmitter,
	sessionId: string,
	managedProcess: ManagedProcess,
	event: ParsedEvent
): void {
	if (!event.toolResultBlocks?.length) return;
	for (const result of event.toolResultBlocks) {
		const status = getToolStatus(result.toolState);
		if (
			result.toolCallId &&
			(status === 'completed' || status === 'failed' || status === 'error')
		) {
			getEmittedToolCallIds(managedProcess).delete(result.toolCallId);
		}
		emitter.emit('tool-execution', sessionId, {
			toolName: result.toolName,
			state: result.toolState,
			timestamp: Date.now(),
			toolCallId: result.toolCallId,
			parentToolUseId: result.parentToolUseId,
		});
	}
}
