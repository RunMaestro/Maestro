import type { ManagedQueueRoutingProgress } from '../../shared/crossAgentTypes';
import type { MentionRouting } from '../../shared/crossAgentContext';
/**
 * Preload API for cross-agent `@mention` dispatch (Phase 03).
 *
 * Exposes `window.maestro.crossAgent`:
 * - `send(request)`  -> invoke `cross-agent:send`, returns `{ requestId }`.
 * - `cancel(sourceSessionId)` -> invoke `cross-agent:cancel`, stopping every
 *   consult that agent still has in flight (Stop).
 * - `onChunk(handler)` -> subscribe to streamed `cross-agent:chunk` events,
 *   returns a cleanup function.
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { CrossAgentSendRequest, CrossAgentResponseChunk } from '../../shared/crossAgentTypes';

const invoke = bindInvoke('cross-agent');

/**
 * Creates the cross-agent API object for preload exposure.
 */
export function createCrossAgentApi() {
	return {
		/** Owning desktop queue drain only; the host pins the actual plan. */
		prepareQueue: invoke<
			[input: { sourceSessionId: string; sourceTabId: string; dispatchId: string }],
			{ generation: string; routing: MentionRouting; targetSessionIds: string[] }
		>('prepare-queue'),
		onQueueSettled: (
			handler: (
				result: ManagedQueueRoutingProgress & {
					sourceSessionId: string;
					sourceTabId: string;
					dispatchId: string;
				}
			) => void
		): (() => void) => subscribeIpc('cross-agent:queue-settled', handler),
		/**
		 * Dispatch a cross-agent request. Non-blocking: the target agent's response
		 * streams back via {@link onChunk}, correlated by the returned `requestId`.
		 */
		send: invoke<[request: CrossAgentSendRequest], { requestId: string }>('send'),

		/**
		 * Stop every consult a source agent still has in flight (the Stop button).
		 * Each one settles with a terminal `canceled` chunk, so the response bubbles
		 * and the "N agents responding" indicator both close out. `sourceTabId`
		 * narrows it to the consults one tab's turn started.
		 */
		cancel: (sourceSessionId: string, sourceTabId?: string): Promise<{ canceled: number }> =>
			ipcRenderer.invoke('cross-agent:cancel', { sourceSessionId, sourceTabId }),

		/**
		 * Subscribe to streamed cross-agent response chunks.
		 * @returns Cleanup function to unsubscribe.
		 */
		onChunk: (handler: (chunk: CrossAgentResponseChunk) => void): (() => void) =>
			subscribeIpc('cross-agent:chunk', handler),
	};
}

/**
 * TypeScript type for the cross-agent API.
 */
export type CrossAgentApi = ReturnType<typeof createCrossAgentApi>;
