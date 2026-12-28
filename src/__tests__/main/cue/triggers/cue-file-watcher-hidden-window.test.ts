/**
 * A `file.changed` subscription keeps firing while the app window is hidden.
 *
 * Runs the real watcher under the real trigger source (only chokidar is
 * mocked), because the loss was in how the two are wired: the source handed the
 * watcher the renderer's visibility flag, and the watcher dropped every event
 * that arrived while it was off. Nothing scans for those files again later.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const watcherHandlers = vi.hoisted(() => new Map<string, (path: string) => void>());
vi.mock('chokidar', () => ({
	watch: vi.fn(() => {
		const watcher = {
			on: (event: string, handler: (path: string) => void) => {
				watcherHandlers.set(event, handler);
				return watcher;
			},
			close: vi.fn(),
		};
		return watcher;
	}),
}));

import { resetCueActiveForTests, setCueActive } from '../../../../main/cue/cue-active-state';
import { createCueSessionRegistry } from '../../../../main/cue/cue-session-registry';
import { createCueFileWatcherTriggerSource } from '../../../../main/cue/triggers/cue-file-watcher-trigger-source';

describe('file.changed while the window is hidden', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		watcherHandlers.clear();
	});

	afterEach(() => {
		resetCueActiveForTests();
		vi.useRealTimers();
	});

	it('emits a change that lands while the window is hidden', () => {
		const emit = vi.fn();
		const source = createCueFileWatcherTriggerSource({
			session: {
				id: 'session-1',
				name: 'Test',
				toolType: 'claude-code',
				cwd: '/p',
				projectRoot: '/p',
			},
			subscription: {
				name: 'watch-notes',
				event: 'file.changed',
				enabled: true,
				prompt: 'do work',
				watch: '**/*.md',
				debounce_ms: 1000,
			},
			registry: createCueSessionRegistry(),
			enabled: () => true,
			onLog: vi.fn(),
			emit,
		})!;
		source.start();

		setCueActive(false);
		watcherHandlers.get('change')!('notes.md');
		vi.advanceTimersByTime(1000);

		expect(emit).toHaveBeenCalledOnce();
		expect(emit.mock.calls[0][0]).toMatchObject({
			type: 'file.changed',
			payload: { filename: 'notes.md' },
		});

		source.stop();
	});
});
