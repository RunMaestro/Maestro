/**
 * @file dispatch-callback-listener.test.ts
 * @description The listener hands the registry which queued message a turn runs.
 */

import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProcessManager } from '../../../main/process-manager';
import {
	disposeDispatchCallbacks,
	getDispatchCallbackRegistry,
	initDispatchCallbacks,
} from '../../../main/dispatch-callbacks';
import { setupDispatchCallbackListener } from '../../../main/process-listeners/dispatch-callback-listener';

describe('setupDispatchCallbackListener', () => {
	afterEach(() => disposeDispatchCallbacks());

	it('arms a queued callback only on the spawn of its own message', () => {
		initDispatchCallbacks({ enqueue: vi.fn().mockResolvedValue({ success: true }) });
		const processManager = new EventEmitter();
		setupDispatchCallbackListener(processManager as unknown as ProcessManager);

		const registry = getDispatchCallbackRegistry()!;
		const entry = registry.register({
			targetAgentId: 'agent',
			targetTabId: 'tab',
			callerAgentId: 'caller',
			timeoutMs: 60_000,
			prompt: 'go',
		});
		registry.bindQueuedItem(entry.callbackId, 'item-ours');

		processManager.emit('spawn', { sessionId: 'agent-ai-tab', queueItemId: 'item-ahead' });
		expect(registry.list()[0].state).toBe('pending');
		processManager.emit('spawn', { sessionId: 'agent-ai-tab', queueItemId: 'item-ours' });
		expect(registry.list()[0].state).toBe('armed');
	});
});
