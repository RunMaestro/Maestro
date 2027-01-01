/**
 * @file dispatch-callback-listener.test.ts
 * @description What a dispatched turn's process events tell the callback registry.
 */

import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const registry = { noteSpawn: vi.fn(), noteData: vi.fn(), noteError: vi.fn(), noteExit: vi.fn() };
vi.mock('../../../main/dispatch-callbacks', () => ({
	getDispatchCallbackRegistry: () => registry,
}));

import { setupDispatchCallbackListener } from '../../../main/process-listeners/dispatch-callback-listener';
import type { ProcessManager } from '../../../main/process-manager';

const KEY = 'agent-1-ai-tab-1';

describe('setupDispatchCallbackListener', () => {
	let processManager: EventEmitter;

	beforeEach(() => {
		vi.clearAllMocks();
		processManager = new EventEmitter();
		setupDispatchCallbackListener(processManager as unknown as ProcessManager);
	});

	it.each([
		['interrupted', { turnFailed: false, stopped: true }],
		['crashed', { turnFailed: true, stopped: false }],
		['completed', { turnFailed: false, stopped: false }],
	])('reports a turn settled as %s, not only its exit code', (outcome, facts) => {
		processManager.emit('exit', KEY, 0, undefined, { outcome });
		expect(registry.noteExit).toHaveBeenCalledExactlyOnceWith(KEY, 0, facts);
	});

	it('goes by the exit code alone when the exit carries no settlement', () => {
		processManager.emit('exit', KEY, 1);
		expect(registry.noteExit).toHaveBeenCalledExactlyOnceWith(KEY, 1, {
			turnFailed: false,
			stopped: false,
		});
	});

	it('says which queued message a started turn runs, and nothing for a typed one', () => {
		processManager.emit('spawn', { sessionId: KEY, queueItemId: 'item-1' });
		processManager.emit('spawn', { sessionId: KEY });
		expect(registry.noteSpawn.mock.calls).toEqual([
			[KEY, 'item-1'],
			[KEY, undefined],
		]);
	});

	it('passes on the error the turn raised', () => {
		processManager.emit('agent-error', KEY, { message: 'Rate limit reached' });
		expect(registry.noteError).toHaveBeenCalledExactlyOnceWith(KEY, 'Rate limit reached');
	});
});
