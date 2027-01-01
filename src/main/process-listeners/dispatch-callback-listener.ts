/**
 * Feeds process spawn/exit into the dispatch-callback registry.
 *
 * Kept as its own listener rather than folded into exit-listener.ts because the
 * correlation is exact-match on composite ids the registry itself minted
 * (`{agentId}-ai-{tabId}`). Group-chat, batch, synopsis and terminal session ids
 * can never match a registered key, so this path needs none of the group-chat
 * containment machinery that makes exit-listener.ts load-bearing.
 */

import type { ProcessManager } from '../process-manager';
import type { AgentError, TurnSettlement } from '../process-manager/types';
import { getDispatchCallbackRegistry } from '../dispatch-callbacks';

export function setupDispatchCallbackListener(processManager: ProcessManager): void {
	processManager.on('spawn', (config: { sessionId?: string; queueItemId?: string }) => {
		const sessionId = config?.sessionId;
		if (!sessionId) return;
		getDispatchCallbackRegistry()?.noteSpawn(sessionId, config.queueItemId);
	});

	// The dispatched turn's reply, for {{DISPATCH_OUTPUT}}. `data` carries the
	// same display text the renderer appends to the tab's transcript.
	processManager.on('data', (sessionId: string, data: string) => {
		if (typeof data !== 'string') return;
		getDispatchCallbackRegistry()?.noteData(sessionId, data);
	});

	// Why the turn is about to end, for the failure the caller reads.
	processManager.on('agent-error', (sessionId: string, error: AgentError) => {
		getDispatchCallbackRegistry()?.noteError(sessionId, error.message);
	});

	// The settlement says what the exit code cannot: Claude Code exits 0 when it
	// is stopped, and a provider error can end a turn with exit 0. By code alone
	// both were reported as completed.
	processManager.on(
		'exit',
		(sessionId: string, code: number, _signal?: number, settlement?: TurnSettlement) => {
			getDispatchCallbackRegistry()?.noteExit(sessionId, code ?? null, {
				turnFailed: settlement?.outcome === 'crashed',
				stopped: settlement?.outcome === 'interrupted',
			});
		}
	);
}
