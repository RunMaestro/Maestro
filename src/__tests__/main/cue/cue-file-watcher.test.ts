/**
 * Tests for the Cue file watcher provider.
 *
 * Tests cover:
 * - Chokidar watcher creation with correct options
 * - Per-file debouncing of change events
 * - CueEvent construction with correct payload
 * - Cleanup of timers and watcher
 * - Error handling
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fsOverrides = vi.hoisted(() => ({
	lstatSync: null as
		| ((
				actual: typeof import('fs').lstatSync,
				...args: Parameters<typeof import('fs').lstatSync>
		  ) => ReturnType<typeof import('fs').lstatSync>)
		| null,
}));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) =>
		fsOverrides.lstatSync
			? fsOverrides.lstatSync(actual.lstatSync, ...args)
			: actual.lstatSync(...args)) as typeof actual.lstatSync;
	return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

// Mock crypto.randomUUID
vi.mock('crypto', () => ({
	randomUUID: vi.fn(() => 'test-uuid-1234'),
}));

// Mock chokidar
const mockOn = vi.fn().mockReturnThis();
const mockClose = vi.fn();
vi.mock('chokidar', () => ({
	watch: vi.fn(() => ({
		on: mockOn,
		close: mockClose,
	})),
}));

import {
	createCueFileWatcher,
	CUE_POLLING_FALLBACK_INTERVAL_MS,
} from '../../../main/cue/cue-file-watcher';
import type { CueEvent } from '../../../main/cue/cue-types';
import * as chokidar from 'chokidar';

describe('cue-file-watcher', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
	});

	afterEach(() => {
		fsOverrides.lstatSync = null;
		vi.useRealTimers();
	});

	it('creates a chokidar watcher with correct options', () => {
		createCueFileWatcher({
			watchGlob: 'src/**/*.ts',
			projectRoot: '/projects/test',
			debounceMs: 5000,
			onEvent: vi.fn(),
			triggerName: 'test-trigger',
		});

		expect(chokidar.watch).toHaveBeenCalledWith('src/**/*.ts', {
			cwd: '/projects/test',
			ignored: expect.any(Function),
			ignoreInitial: true,
			persistent: true,
		});
	});

	it('watches the base-folder chain shallowly, never through a recursive FSEvents stream', () => {
		createCueFileWatcher({
			watchGlob: 'src/**/*.ts',
			projectRoot: '/projects/test',
			debounceMs: 5000,
			onEvent: vi.fn(),
			triggerName: 'test-trigger',
		});

		// The chain watcher sits on the project root. On macOS FSEvents would
		// deliver every event under it to JS before `depth` filtered it out.
		expect(chokidar.watch).toHaveBeenCalledWith(
			path.resolve('/projects/test'),
			expect.objectContaining({ depth: 0, useFsEvents: false, usePolling: false })
		);
	});

	it('registers change, add, and unlink handlers', () => {
		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 5000,
			onEvent: vi.fn(),
			triggerName: 'test',
		});

		const registeredEvents = mockOn.mock.calls.map((call) => call[0]);
		expect(registeredEvents).toContain('change');
		expect(registeredEvents).toContain('add');
		expect(registeredEvents).toContain('unlink');
		expect(registeredEvents).toContain('error');
	});

	it('debounces events per file', () => {
		const onEvent = vi.fn();
		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 5000,
			onEvent,
			triggerName: 'test',
		});

		const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];
		expect(changeHandler).toBeDefined();

		// Rapid changes to the same file
		changeHandler('src/index.ts');
		changeHandler('src/index.ts');
		changeHandler('src/index.ts');

		vi.advanceTimersByTime(5000);
		expect(onEvent).toHaveBeenCalledTimes(1);
	});

	it('does not coalesce events from different files', () => {
		const onEvent = vi.fn();
		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 5000,
			onEvent,
			triggerName: 'test',
		});

		const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];

		changeHandler('src/a.ts');
		changeHandler('src/b.ts');

		vi.advanceTimersByTime(5000);
		expect(onEvent).toHaveBeenCalledTimes(2);
	});

	it('constructs a CueEvent with correct payload for change events', () => {
		const onEvent = vi.fn();
		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 100,
			onEvent,
			triggerName: 'my-trigger',
		});

		const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];
		changeHandler('src/index.ts');
		vi.advanceTimersByTime(100);

		expect(onEvent).toHaveBeenCalledTimes(1);
		const event: CueEvent = onEvent.mock.calls[0][0];
		expect(event.id).toBe('test-uuid-1234');
		expect(event.type).toBe('file.changed');
		expect(event.triggerName).toBe('my-trigger');
		expect(event.payload.filename).toBe('index.ts');
		expect(event.payload.extension).toBe('.ts');
		expect(event.payload.changeType).toBe('change');
	});

	it('reports correct changeType for add events', () => {
		const onEvent = vi.fn();
		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 100,
			onEvent,
			triggerName: 'test',
		});

		const addHandler = mockOn.mock.calls.find((call) => call[0] === 'add')?.[1];
		addHandler('src/new.ts');
		vi.advanceTimersByTime(100);

		const event: CueEvent = onEvent.mock.calls[0][0];
		expect(event.payload.changeType).toBe('add');
	});

	it('reports correct changeType for unlink events', () => {
		const onEvent = vi.fn();
		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 100,
			onEvent,
			triggerName: 'test',
		});

		const unlinkHandler = mockOn.mock.calls.find((call) => call[0] === 'unlink')?.[1];
		unlinkHandler('src/deleted.ts');
		vi.advanceTimersByTime(100);

		const event: CueEvent = onEvent.mock.calls[0][0];
		expect(event.payload.changeType).toBe('unlink');
	});

	it('cleanup function clears timers and closes watcher', () => {
		const onEvent = vi.fn();
		const cleanup = createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 5000,
			onEvent,
			triggerName: 'test',
		});

		// Trigger a change to create a pending timer
		const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];
		changeHandler('src/index.ts');

		cleanup();

		// Advance past debounce - event should NOT fire since cleanup was called
		vi.advanceTimersByTime(5000);
		expect(onEvent).not.toHaveBeenCalled();
		expect(mockClose).toHaveBeenCalled();
	});

	it('handles watcher errors gracefully with console.error fallback', () => {
		const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 5000,
			onEvent: vi.fn(),
			triggerName: 'test',
		});

		const errorHandler = mockOn.mock.calls.find((call) => call[0] === 'error')?.[1];
		expect(errorHandler).toBeDefined();

		// Should not throw
		errorHandler(new Error('Watch error'));
		expect(consoleSpy).toHaveBeenCalled();

		consoleSpy.mockRestore();
	});

	it('routes errors through onLog when provided', () => {
		const onLog = vi.fn();
		const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		createCueFileWatcher({
			watchGlob: '**/*.ts',
			projectRoot: '/test',
			debounceMs: 5000,
			onEvent: vi.fn(),
			triggerName: 'my-watcher',
			onLog,
		});

		const errorHandler = mockOn.mock.calls.find((call) => call[0] === 'error')?.[1];
		expect(errorHandler).toBeDefined();

		errorHandler(new Error('Watch error'));

		expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('my-watcher'));
		expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('Watch error'));
		expect(consoleSpy).not.toHaveBeenCalled();

		consoleSpy.mockRestore();
	});

	// PR-B 1.4: visibility-aware pause
	describe('isActive gate', () => {
		it('drops the debounced event when isActive returns false', () => {
			const onEvent = vi.fn();
			let active = false;

			createCueFileWatcher({
				watchGlob: '**/*.ts',
				projectRoot: '/test',
				debounceMs: 5000,
				onEvent,
				triggerName: 'test',
				isActive: () => active,
			});

			const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];
			changeHandler('src/index.ts');
			vi.advanceTimersByTime(5000);

			expect(onEvent).not.toHaveBeenCalled();
		});

		it('dispatches the next event after isActive flips to true', () => {
			const onEvent = vi.fn();
			let active = false;

			createCueFileWatcher({
				watchGlob: '**/*.ts',
				projectRoot: '/test',
				debounceMs: 5000,
				onEvent,
				triggerName: 'test',
				isActive: () => active,
			});

			const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];
			changeHandler('src/inactive.ts');
			vi.advanceTimersByTime(5000);
			expect(onEvent).not.toHaveBeenCalled();

			active = true;
			changeHandler('src/active.ts');
			vi.advanceTimersByTime(5000);
			expect(onEvent).toHaveBeenCalledTimes(1);
		});

		it('still subscribes to chokidar even when isActive is false (no setup teardown)', () => {
			createCueFileWatcher({
				watchGlob: '**/*.ts',
				projectRoot: '/test',
				debounceMs: 5000,
				onEvent: vi.fn(),
				triggerName: 'test',
				isActive: () => false,
			});

			const registeredEvents = mockOn.mock.calls.map((call) => call[0]);
			expect(registeredEvents).toContain('change');
			expect(registeredEvents).toContain('add');
			expect(registeredEvents).toContain('unlink');
		});

		it('defaults to always-active when isActive is omitted', () => {
			const onEvent = vi.fn();
			createCueFileWatcher({
				watchGlob: '**/*.ts',
				projectRoot: '/test',
				debounceMs: 5000,
				onEvent,
				triggerName: 'test',
			});

			const changeHandler = mockOn.mock.calls.find((call) => call[0] === 'change')?.[1];
			changeHandler('src/index.ts');
			vi.advanceTimersByTime(5000);

			expect(onEvent).toHaveBeenCalledTimes(1);
		});
	});

	describe('OS file-watch limit fallback', () => {
		const limitError = (code: string) => Object.assign(new Error(`${code}: watch`), { code });
		// The latest registered handler for an event, i.e. the live watcher's.
		const latestHandler = (event: string) =>
			[...mockOn.mock.calls].reverse().find((call) => call[0] === event)?.[1];

		it.each(['EMFILE', 'ENOSPC'])(
			'restarts in polling mode when the OS refuses a native watch (%s)',
			(code) => {
				const onLog = vi.fn();
				const onEvent = vi.fn();
				createCueFileWatcher({
					watchGlob: '.maestro/slack-monitor/events/*.json',
					projectRoot: '/config/agent',
					debounceMs: 100,
					onEvent,
					triggerName: 'inbox-reply',
					onLog,
				});

				// The glob has a static folder, so the base-folder chain watcher
				// starts too: two native watchers, both restarted to poll.
				expect(chokidar.watch).toHaveBeenCalledTimes(2);
				latestHandler('error')(limitError(code));

				expect(mockClose).toHaveBeenCalledTimes(2);
				expect(chokidar.watch).toHaveBeenCalledTimes(4);
				expect(chokidar.watch).toHaveBeenCalledWith('.maestro/slack-monitor/events/*.json', {
					cwd: '/config/agent',
					ignored: expect.any(Function),
					ignoreInitial: true,
					persistent: true,
					usePolling: true,
					interval: CUE_POLLING_FALLBACK_INTERVAL_MS,
					binaryInterval: CUE_POLLING_FALLBACK_INTERVAL_MS,
				});
				expect(chokidar.watch).toHaveBeenLastCalledWith(
					expect.any(String),
					expect.objectContaining({
						usePolling: true,
						interval: CUE_POLLING_FALLBACK_INTERVAL_MS,
					})
				);
				expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining(`${code}`));
				expect(onLog).toHaveBeenCalledWith(
					'warn',
					expect.stringContaining('fs.inotify.max_user_instances')
				);

				// The polling watcher delivers events like the native one.
				latestHandler('add')('.maestro/slack-monitor/events/evt_1.json');
				vi.advanceTimersByTime(100);
				expect(onEvent).toHaveBeenCalledTimes(1);
				// Resolved the platform's way: a drive letter and backslashes on Windows.
				expect((onEvent.mock.calls[0][0] as CueEvent).payload.path).toBe(
					path.resolve('/config/agent', '.maestro/slack-monitor/events/evt_1.json')
				);
			}
		);

		it('falls back only once; a later error while polling is logged, not retried', () => {
			const onLog = vi.fn();
			createCueFileWatcher({
				watchGlob: '*.json',
				projectRoot: '/test',
				debounceMs: 100,
				onEvent: vi.fn(),
				triggerName: 'once',
				onLog,
			});

			latestHandler('error')(limitError('EMFILE'));
			latestHandler('error')(limitError('EMFILE'));

			expect(chokidar.watch).toHaveBeenCalledTimes(2);
			expect(onLog).toHaveBeenLastCalledWith(
				'error',
				expect.stringContaining('File watcher error for "once"')
			);
		});

		it('does not restart on other watcher errors', () => {
			const onLog = vi.fn();
			createCueFileWatcher({
				watchGlob: '*.json',
				projectRoot: '/test',
				debounceMs: 100,
				onEvent: vi.fn(),
				triggerName: 'other',
				onLog,
			});

			latestHandler('error')(limitError('EACCES'));

			expect(chokidar.watch).toHaveBeenCalledTimes(1);
			expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('EACCES'));
		});

		it('does not restart after cleanup, and cleanup closes the polling watcher', () => {
			const cleanup = createCueFileWatcher({
				watchGlob: '*.json',
				projectRoot: '/test',
				debounceMs: 100,
				onEvent: vi.fn(),
				triggerName: 'closed',
				onLog: vi.fn(),
			});
			const nativeError = latestHandler('error');

			cleanup();
			nativeError(limitError('EMFILE'));

			expect(chokidar.watch).toHaveBeenCalledTimes(1);
		});
	});

	describe('symlinked projectRoot unlink containment', () => {
		it('accepts unlink events under a symlinked projectRoot even when the parent directory was also deleted', () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-symlink-'));
			try {
				const realProj = path.join(tmpDir, 'real-proj');
				const linkProj = path.join(tmpDir, 'link-proj');
				fs.mkdirSync(realProj, { recursive: true });
				const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
				fs.symlinkSync(realProj, linkProj, dirLinkType);

				const onEvent = vi.fn();
				const onLog = vi.fn();
				const cleanup = createCueFileWatcher({
					watchGlob: '**/*.md',
					projectRoot: linkProj,
					debounceMs: 50,
					onEvent,
					onLog,
					triggerName: 'symlink-unlink',
				});

				try {
					const unlinkHandler = mockOn.mock.calls.find((c) => c[0] === 'unlink')![1];
					// Neither `sub` nor `sub/note.md` exists on disk anymore, so
					// fs.realpathSync(path.dirname(absolutePath)) throws ENOENT and
					// containment must resolve via realpathThroughAncestor(absolutePath).
					unlinkHandler('sub/note.md');
					vi.advanceTimersByTime(50);

					expect(onLog).not.toHaveBeenCalledWith(
						'warn',
						expect.stringContaining('Dropped file event outside projectRoot')
					);
					expect(onEvent).toHaveBeenCalledTimes(1);
					expect(onEvent.mock.calls[0][0].payload).toMatchObject({
						changeType: 'unlink',
						filename: 'note.md',
					});
				} finally {
					cleanup();
				}
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('still rejects unlink events through a symlinked subdir pointing outside projectRoot', () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-escape-'));
			try {
				const realProj = path.join(tmpDir, 'real-proj');
				const outsideDir = path.join(tmpDir, 'outside');
				fs.mkdirSync(realProj, { recursive: true });
				fs.mkdirSync(outsideDir, { recursive: true });
				const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
				fs.symlinkSync(outsideDir, path.join(realProj, 'escape'), dirLinkType);

				const onEvent = vi.fn();
				const onLog = vi.fn();
				const cleanup = createCueFileWatcher({
					watchGlob: '**/*.md',
					projectRoot: realProj,
					debounceMs: 50,
					onEvent,
					onLog,
					triggerName: 'symlink-escape',
				});

				try {
					const unlinkHandler = mockOn.mock.calls.find((c) => c[0] === 'unlink')![1];
					// `escape` points outside realProj; `escape/gone/secret.md` resolves via ancestor `escape` -> outsideDir
					unlinkHandler('escape/gone/secret.md');
					vi.advanceTimersByTime(50);

					expect(onEvent).not.toHaveBeenCalled();
					expect(onLog).toHaveBeenCalledWith(
						'warn',
						expect.stringContaining('Dropped file event outside projectRoot')
					);
				} finally {
					cleanup();
				}
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('fails closed when ancestor resolution encounters EACCES instead of ENOENT', () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-eacces-'));
			const realProj = path.join(tmpDir, 'real-proj');
			fs.mkdirSync(realProj, { recursive: true });
			const realRoot = fs.realpathSync.native(realProj);
			const nativeSpy = vi.spyOn(fs.realpathSync, 'native').mockImplementation((p) => {
				const str = String(p);
				if (str.includes('secret-dir')) {
					const err = new Error('permission denied') as NodeJS.ErrnoException;
					err.code = 'EACCES';
					throw err;
				}
				return realRoot;
			});

			const onEvent = vi.fn();
			const onLog = vi.fn();
			const cleanup = createCueFileWatcher({
				watchGlob: '**/*.md',
				projectRoot: realProj,
				debounceMs: 50,
				onEvent,
				onLog,
				triggerName: 'eacces-unlink',
			});

			try {
				const unlinkHandler = mockOn.mock.calls.find((c) => c[0] === 'unlink')![1];
				unlinkHandler('secret-dir/note.md');
				vi.advanceTimersByTime(50);

				expect(onEvent).not.toHaveBeenCalled();
				expect(onLog).toHaveBeenCalledWith(
					'warn',
					expect.stringContaining('Dropped file event outside projectRoot')
				);
			} finally {
				cleanup();
				nativeSpy.mockRestore();
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('fails closed when a missing descendant (ENOENT) climbs into an ancestor failing with EACCES', () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-nested-eacces-'));
			const realProj = path.join(tmpDir, 'real-proj');
			fs.mkdirSync(realProj, { recursive: true });
			const realRoot = fs.realpathSync.native(realProj);
			const nativeSpy = vi.spyOn(fs.realpathSync, 'native').mockImplementation((p) => {
				const str = String(p);
				if (str.includes('missing-sub')) {
					const err = new Error('no such file') as NodeJS.ErrnoException;
					err.code = 'ENOENT';
					throw err;
				}
				if (str.includes('locked-dir')) {
					const err = new Error('permission denied') as NodeJS.ErrnoException;
					err.code = 'EACCES';
					throw err;
				}
				return realRoot;
			});

			const onEvent = vi.fn();
			const onLog = vi.fn();
			const cleanup = createCueFileWatcher({
				watchGlob: '**/*.md',
				projectRoot: realProj,
				debounceMs: 50,
				onEvent,
				onLog,
				triggerName: 'nested-eacces-unlink',
			});

			try {
				const unlinkHandler = mockOn.mock.calls.find((c) => c[0] === 'unlink')![1];
				unlinkHandler('locked-dir/missing-sub/note.md');
				vi.advanceTimersByTime(50);

				expect(onEvent).not.toHaveBeenCalled();
				expect(onLog).toHaveBeenCalledWith(
					'warn',
					expect.stringContaining('Dropped file event outside projectRoot')
				);
			} finally {
				cleanup();
				nativeSpy.mockRestore();
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('handles ENOTDIR ancestor walks while still containing events within projectRoot', () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-enotdir-'));
			try {
				const realProj = path.join(tmpDir, 'real-proj');
				fs.mkdirSync(realProj, { recursive: true });
				// Create a regular file where a directory segment appears so realpath throws ENOTDIR.
				fs.writeFileSync(path.join(realProj, 'as-file'), 'data', 'utf-8');

				const onEvent = vi.fn();
				const onLog = vi.fn();
				const cleanup = createCueFileWatcher({
					watchGlob: '**/*.md',
					projectRoot: realProj,
					debounceMs: 50,
					onEvent,
					onLog,
					triggerName: 'enotdir-unlink',
				});

				try {
					const unlinkHandler = mockOn.mock.calls.find((c) => c[0] === 'unlink')![1];
					unlinkHandler('as-file/note.md');
					vi.advanceTimersByTime(50);

					expect(onLog).not.toHaveBeenCalledWith(
						'warn',
						expect.stringContaining('Dropped file event outside projectRoot')
					);
					expect(onEvent).toHaveBeenCalledTimes(1);
				} finally {
					cleanup();
				}
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it.skipIf(process.platform === 'win32')(
			'rejects events for a direct dangling symlink inside projectRoot pointing outside',
			() => {
				const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-dangling-'));
				try {
					const realProj = path.join(tmpDir, 'real-proj');
					const outsideDir = path.join(tmpDir, 'outside');
					fs.mkdirSync(realProj, { recursive: true });
					fs.mkdirSync(outsideDir, { recursive: true });
					fs.symlinkSync(path.join(outsideDir, 'missing.md'), path.join(realProj, 'escape.md'));

					const onEvent = vi.fn();
					const onLog = vi.fn();
					const cleanup = createCueFileWatcher({
						watchGlob: '**/*.md',
						projectRoot: realProj,
						debounceMs: 50,
						onEvent,
						onLog,
						triggerName: 'dangling-symlink',
					});

					try {
						const addHandler = mockOn.mock.calls.find((c) => c[0] === 'add')![1];
						const changeHandler = mockOn.mock.calls.find((c) => c[0] === 'change')![1];

						addHandler('escape.md');
						vi.advanceTimersByTime(50);
						changeHandler('escape.md');
						vi.advanceTimersByTime(50);

						expect(onEvent).not.toHaveBeenCalled();
						expect(onLog).toHaveBeenCalledWith(
							'warn',
							expect.stringContaining('Dropped file event outside projectRoot')
						);
					} finally {
						cleanup();
					}
				} finally {
					fs.rmSync(tmpDir, { recursive: true, force: true });
				}
			}
		);

		it.skipIf(process.platform === 'win32')(
			'rejects events for descendant paths beneath a dangling directory symlink inside projectRoot',
			() => {
				const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-dangling-dir-'));
				try {
					const realProj = path.join(tmpDir, 'real-proj');
					fs.mkdirSync(realProj, { recursive: true });
					fs.symlinkSync(
						path.join(tmpDir, 'outside', 'missing-dir'),
						path.join(realProj, 'escape-dir')
					);

					const onEvent = vi.fn();
					const onLog = vi.fn();
					const cleanup = createCueFileWatcher({
						watchGlob: '**/*.md',
						projectRoot: realProj,
						debounceMs: 50,
						onEvent,
						onLog,
						triggerName: 'dangling-dir-symlink',
					});

					try {
						const changeHandler = mockOn.mock.calls.find((c) => c[0] === 'change')![1];
						const unlinkHandler = mockOn.mock.calls.find((c) => c[0] === 'unlink')![1];

						changeHandler('escape-dir/sub/secret.md');
						vi.advanceTimersByTime(50);
						unlinkHandler('escape-dir/sub/secret.md');
						vi.advanceTimersByTime(50);

						expect(onEvent).not.toHaveBeenCalled();
						expect(onLog).toHaveBeenCalledWith(
							'warn',
							expect.stringContaining('Dropped file event outside projectRoot')
						);
					} finally {
						cleanup();
					}
				} finally {
					fs.rmSync(tmpDir, { recursive: true, force: true });
				}
			}
		);

		it('fails closed on dangling symlink and lstatSync EACCES (platform-independent)', () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-fw-dangling-mock-'));
			const realProj = path.join(tmpDir, 'real-proj');
			fs.mkdirSync(realProj, { recursive: true });
			const realRoot = fs.realpathSync.native(realProj);
			const danglingPath = path.resolve(realProj, 'escape.md');
			const eaccesPath = path.resolve(realProj, 'restricted.md');
			const makeErr = (code: string) => {
				const err = new Error(code) as NodeJS.ErrnoException;
				err.code = code;
				return err;
			};

			const nativeSpy = vi.spyOn(fs.realpathSync, 'native').mockImplementation((p) => {
				const candidate = String(p);
				if (candidate === realProj || candidate === realRoot) return realRoot;
				throw makeErr('ENOENT');
			});
			fsOverrides.lstatSync = (_actual, p) => {
				const candidate = String(p);
				if (candidate === danglingPath) {
					return {} as fs.Stats;
				}
				if (candidate === eaccesPath) {
					throw makeErr('EACCES');
				}
				throw makeErr('ENOENT');
			};

			const onEvent = vi.fn();
			const onLog = vi.fn();
			const cleanup = createCueFileWatcher({
				watchGlob: '**/*.md',
				projectRoot: realProj,
				debounceMs: 50,
				onEvent,
				onLog,
				triggerName: 'dangling-mock',
			});

			try {
				const changeHandler = mockOn.mock.calls.find((c) => c[0] === 'change')![1];

				changeHandler('escape.md');
				vi.advanceTimersByTime(50);
				expect(onEvent).not.toHaveBeenCalled();

				changeHandler('restricted.md');
				vi.advanceTimersByTime(50);
				expect(onEvent).not.toHaveBeenCalled();

				expect(onLog).toHaveBeenCalledWith(
					'warn',
					expect.stringContaining('Dropped file event outside projectRoot')
				);

				// Truly absent path under realProj still passes containment and dispatches.
				changeHandler('new-dir/new-file.md');
				vi.advanceTimersByTime(50);
				expect(onEvent).toHaveBeenCalledTimes(1);
				expect(onEvent.mock.calls[0][0].payload.filename).toBe('new-file.md');
			} finally {
				cleanup();
				nativeSpy.mockRestore();
				fsOverrides.lstatSync = null;
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});
	});
});
