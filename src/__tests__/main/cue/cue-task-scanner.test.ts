/**
 * Tests for the Cue task scanner module.
 *
 * Tests cover:
 * - extractPendingTasks: parsing markdown for unchecked tasks
 * - createCueTaskScanner: polling lifecycle, hash tracking, event emission
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fs. The scanner prunes folders through watcher-ignore, which reads
// fs as a default import and stats for CACHEDIR.TAG; nothing here is tagged.
// The polling scanner uses async `fs.promises` while `scanTaskFilesNow` uses sync fs.
const mockReadFileSync = vi.fn();
const mockReaddirSync = vi.fn();
const mockStatSync = vi.fn((targetPath: unknown) => {
	if (String(targetPath).includes('CACHEDIR.TAG')) {
		throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
	}
	return { size: 64 };
});
const mockPromisesReaddir = vi.fn((...args: unknown[]) =>
	Promise.resolve(mockReaddirSync(...args))
);
const mockPromisesReadFile = vi.fn((...args: unknown[]) =>
	Promise.resolve(mockReadFileSync(...args))
);
const mockPromisesStat = vi.fn((targetPath: unknown) => Promise.resolve(mockStatSync(targetPath)));
let nextMockFd = 100;
const openSyncFds = new Map<number, { targetPath: unknown; data: Buffer | null; offset: number }>();
vi.mock('fs', () => {
	const mod = {
		readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
		readdirSync: (...args: unknown[]) => mockReaddirSync(...args),
		statSync: (targetPath: unknown) => mockStatSync(targetPath),
		openSync: (targetPath: unknown) => {
			const fd = nextMockFd++;
			openSyncFds.set(fd, { targetPath, data: null, offset: 0 });
			return fd;
		},
		fstatSync: (fd: number) => {
			const entry = openSyncFds.get(fd);
			if (!entry) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
			return mockStatSync(entry.targetPath);
		},
		readSync: (fd: number, buffer: Buffer, offset: number, length: number) => {
			const entry = openSyncFds.get(fd);
			if (!entry) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
			if (entry.data === null) {
				const raw = mockReadFileSync(entry.targetPath, 'utf-8');
				entry.data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf-8');
			}
			const remaining = entry.data.length - entry.offset;
			if (remaining <= 0) return 0;
			const toCopy = Math.min(length, remaining);
			entry.data.copy(buffer, offset, entry.offset, entry.offset + toCopy);
			entry.offset += toCopy;
			return toCopy;
		},
		closeSync: (fd: number) => {
			openSyncFds.delete(fd);
		},
		existsSync: () => false,
		promises: {
			readdir: (...args: unknown[]) => mockPromisesReaddir(...args),
			readFile: (...args: unknown[]) => mockPromisesReadFile(...args),
			stat: (targetPath: unknown) => mockPromisesStat(targetPath),
			open: async (targetPath: unknown) => {
				let data: Buffer | null = null;
				let offset = 0;
				return {
					stat: () => mockPromisesStat(targetPath),
					read: async (buffer: Buffer, bufOffset: number, length: number) => {
						if (data === null) {
							const raw = await mockPromisesReadFile(targetPath, 'utf-8');
							data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf-8');
						}
						const remaining = data.length - offset;
						if (remaining <= 0) return { bytesRead: 0, buffer };
						const toCopy = Math.min(length, remaining);
						data.copy(buffer, bufOffset, offset, offset + toCopy);
						offset += toCopy;
						return { bytesRead: toCopy, buffer };
					},
					close: async () => {},
				};
			},
		},
	};
	return { ...mod, default: mod };
});

// Mock picomatch. `scan` (used to find a glob's static folder) stays real.
vi.mock('picomatch', async () => {
	const actual = await vi.importActual<{ default: { scan: unknown } }>('picomatch');
	const matcher = (pattern: string) => {
		// Simple mock: match files ending in .md for "**/*.md" pattern
		if (pattern === '**/*.md' || pattern === 'tasks/**/*.md') {
			return (file: string) => file.endsWith('.md');
		}
		return () => true;
	};
	return { default: Object.assign(matcher, { scan: actual.default.scan }) };
});

// Mock crypto
vi.mock('crypto', () => ({
	randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2, 8)}`),
	createHash: () => ({
		update: (content: string) => ({
			digest: () => `hash-${content.length}`,
		}),
	}),
}));

import {
	extractPendingTasks,
	createCueTaskScanner,
	scanTaskFilesNow,
	buildTaskPendingPayload,
} from '../../../main/cue/cue-task-scanner';

describe('cue-task-scanner', () => {
	describe('extractPendingTasks', () => {
		it('extracts unchecked tasks from markdown', () => {
			const content = `# Tasks
- [ ] First task
- [x] Completed task
- [ ] Second task
`;
			const tasks = extractPendingTasks(content);
			expect(tasks).toHaveLength(2);
			expect(tasks[0]).toEqual({ line: 2, text: 'First task' });
			expect(tasks[1]).toEqual({ line: 4, text: 'Second task' });
		});

		it('handles indented tasks', () => {
			const content = `# Project
  - [ ] Nested task
    - [ ] Deeply nested
`;
			const tasks = extractPendingTasks(content);
			expect(tasks).toHaveLength(2);
			expect(tasks[0].text).toBe('Nested task');
			expect(tasks[1].text).toBe('Deeply nested');
		});

		it('handles different list markers', () => {
			const content = `- [ ] Dash task
* [ ] Star task
+ [ ] Plus task
`;
			const tasks = extractPendingTasks(content);
			expect(tasks).toHaveLength(3);
		});

		it('returns empty array for no pending tasks', () => {
			const content = `# Done
- [x] All done
- [x] Also done
`;
			const tasks = extractPendingTasks(content);
			expect(tasks).toHaveLength(0);
		});

		it('returns empty array for empty content', () => {
			const tasks = extractPendingTasks('');
			expect(tasks).toHaveLength(0);
		});

		it('skips tasks with empty text', () => {
			const content = `- [ ]
- [ ] Real task
`;
			const tasks = extractPendingTasks(content);
			expect(tasks).toHaveLength(1);
			expect(tasks[0].text).toBe('Real task');
		});

		it('does not match checked tasks', () => {
			const content = `- [x] Done
- [X] Also done
- [ ] Not done
`;
			const tasks = extractPendingTasks(content);
			expect(tasks).toHaveLength(1);
			expect(tasks[0].text).toBe('Not done');
		});
	});

	describe('buildTaskPendingPayload', () => {
		it('maps a file and its tasks into the task.pending payload shape', () => {
			const tasks = [
				{ line: 2, text: 'First' },
				{ line: 5, text: 'Second' },
			];
			const payload = buildTaskPendingPayload(
				'/project/research.md',
				'research.md',
				'- [ ] First\n',
				tasks
			);
			expect(payload).toMatchObject({
				path: '/project/research.md',
				filename: 'research.md',
				directory: '/project',
				extension: '.md',
				taskCount: 2,
				taskList: 'L2: First\nL5: Second',
				tasks,
			});
		});

		it('truncates content to 10K chars', () => {
			const long = 'x'.repeat(20000);
			const payload = buildTaskPendingPayload('/p/a.md', 'a.md', long, [{ line: 1, text: 't' }]);
			expect((payload.content as string).length).toBe(10000);
		});
	});

	describe('scanTaskFilesNow', () => {
		beforeEach(() => {
			vi.clearAllMocks();
		});

		it('returns files that currently have pending tasks, with no hash dedup', () => {
			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'research.md', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});
			mockReadFileSync.mockReturnValue('- [ ] open task\n');

			const result = scanTaskFilesNow('/project', '**/*.md');
			expect(result).toHaveLength(1);
			expect(result[0].relPath).toBe('research.md');
			expect(result[0].tasks).toHaveLength(1);
			expect(result[0].tasks[0].text).toBe('open task');

			// Calling again returns the same result - unlike the polling scanner,
			// there is no seeding or content-hash suppression.
			expect(scanTaskFilesNow('/project', '**/*.md')).toHaveLength(1);
		});

		it('skips files with no pending tasks', () => {
			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'done.md', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});
			mockReadFileSync.mockReturnValue('- [x] done\n');

			expect(scanTaskFilesNow('/project', '**/*.md')).toHaveLength(0);
		});

		it('skips files that do not match the watch glob', () => {
			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'notes.txt', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});
			mockReadFileSync.mockReturnValue('- [ ] open\n');

			expect(scanTaskFilesNow('/project', '**/*.md')).toHaveLength(0);
		});
	});

	describe('createCueTaskScanner', () => {
		beforeEach(() => {
			vi.clearAllMocks();
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('returns a cleanup function', () => {
			const cleanup = createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent: vi.fn(),
				onLog: vi.fn(),
				triggerName: 'test-scanner',
			});
			expect(typeof cleanup).toBe('function');
			cleanup();
		});

		it('cleanup stops polling', () => {
			const onEvent = vi.fn();
			const cleanup = createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent,
				onLog: vi.fn(),
				triggerName: 'test-scanner',
			});

			cleanup();

			// Advance past initial delay
			vi.advanceTimersByTime(3000);
			expect(onEvent).not.toHaveBeenCalled();
		});

		it('seeds hashes on first scan without firing events', async () => {
			const onEvent = vi.fn();

			// Mock directory walk: one .md file with pending tasks
			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'task.md', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});
			mockReadFileSync.mockReturnValue('- [ ] Pending task\n');

			createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent,
				onLog: vi.fn(),
				triggerName: 'test-scanner',
			});

			// Advance past initial delay
			await vi.advanceTimersByTimeAsync(3000);

			// First scan seeds hashes - should NOT fire events
			expect(onEvent).not.toHaveBeenCalled();
		});

		it('fires event on second scan when content has changed and has pending tasks', async () => {
			const onEvent = vi.fn();

			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'task.md', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});

			// First scan: seed with initial content
			mockReadFileSync.mockReturnValueOnce('- [ ] Initial task\n');

			const cleanup = createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent,
				onLog: vi.fn(),
				triggerName: 'test-scanner',
			});

			// First scan (seed)
			await vi.advanceTimersByTimeAsync(3000);
			expect(onEvent).not.toHaveBeenCalled();

			// Second scan: content changed, has pending tasks
			mockReadFileSync.mockReturnValue('- [ ] Initial task\n- [ ] New task\n');
			await vi.advanceTimersByTimeAsync(60 * 1000);

			expect(onEvent).toHaveBeenCalledTimes(1);
			const event = onEvent.mock.calls[0][0];
			expect(event.type).toBe('task.pending');
			expect(event.triggerName).toBe('test-scanner');
			expect(event.payload.taskCount).toBe(2);
			expect(event.payload.filename).toBe('task.md');

			cleanup();
		});

		it.each([false, true])(
			'retains hashes across a nested ENOENT (changed: %s)',
			async (changed) => {
				let missing = false;
				mockReaddirSync.mockImplementation((dir: string) => {
					if (String(dir).endsWith('sub')) {
						if (missing) throw Object.assign(new Error('folder replaced'), { code: 'ENOENT' });
						return [{ name: 'x.md', isDirectory: () => false, isFile: () => true }];
					}
					return [{ name: 'sub', isDirectory: () => true, isFile: () => false }];
				});
				mockReadFileSync.mockReturnValue('- [ ] initial\n');
				const onEvent = vi.fn();
				const stop = createCueTaskScanner({
					watchGlob: 'tasks/**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog: vi.fn(),
					triggerName: 'transient',
				});
				try {
					await vi.advanceTimersByTimeAsync(2_000);
					missing = true;
					await vi.advanceTimersByTimeAsync(60_000);
					missing = false;
					if (changed) mockReadFileSync.mockReturnValue('- [ ] initial\n- [ ] changed\n');
					await vi.advanceTimersByTimeAsync(60_000);
					expect(onEvent).toHaveBeenCalledTimes(changed ? 1 : 0);
					if (changed) expect(onEvent.mock.calls[0][0].payload.filename).toBe('x.md');
				} finally {
					stop();
				}
			}
		);

		it('does not fire when content unchanged', async () => {
			const onEvent = vi.fn();

			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'task.md', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});

			// Same content every scan
			mockReadFileSync.mockReturnValue('- [ ] Same task\n');

			const cleanup = createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent,
				onLog: vi.fn(),
				triggerName: 'test-scanner',
			});

			// First scan + second scan
			await vi.advanceTimersByTimeAsync(3000);
			await vi.advanceTimersByTimeAsync(60 * 1000);

			expect(onEvent).not.toHaveBeenCalled();
			cleanup();
		});

		it('does not fire when content changed but no pending tasks', async () => {
			const onEvent = vi.fn();

			mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
				if (opts?.withFileTypes) {
					return [{ name: 'task.md', isDirectory: () => false, isFile: () => true }];
				}
				return [];
			});

			// First scan: has pending tasks
			mockReadFileSync.mockReturnValueOnce('- [ ] Task\n');

			const cleanup = createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent,
				onLog: vi.fn(),
				triggerName: 'test-scanner',
			});

			// Seed
			await vi.advanceTimersByTimeAsync(3000);

			// Second scan: all tasks completed
			mockReadFileSync.mockReturnValue('- [x] Task\n');
			await vi.advanceTimersByTimeAsync(60 * 1000);

			expect(onEvent).not.toHaveBeenCalled();
			cleanup();
		});

		it('logs error when scan fails', async () => {
			const onLog = vi.fn();

			mockReaddirSync.mockImplementation(() => {
				throw new Error('Permission denied');
			});

			const cleanup = createCueTaskScanner({
				watchGlob: '**/*.md',
				pollMinutes: 1,
				projectRoot: '/project',
				onEvent: vi.fn(),
				onLog,
				triggerName: 'test-scanner',
			});

			await vi.advanceTimersByTimeAsync(3000);

			expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('Task scan error'));

			cleanup();
		});

		// PR-B 1.4: visibility-aware pause
		describe('isActive gate', () => {
			it('skips the directory walk when isActive returns false', async () => {
				const onEvent = vi.fn();
				let active = false;

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog: vi.fn(),
					triggerName: 'test-scanner',
					isActive: () => active,
				});

				await vi.advanceTimersByTimeAsync(3000);

				expect(onEvent).not.toHaveBeenCalled();
				// Walk never happened - readdirSync should not have been called
				expect(mockReaddirSync).not.toHaveBeenCalled();
				expect(mockReadFileSync).not.toHaveBeenCalled();

				cleanup();
			});

			it('resumes scanning on the next interval when isActive flips back to true', async () => {
				const onEvent = vi.fn();
				let active = false;

				mockReaddirSync.mockImplementation((_dir: string, opts: { withFileTypes: boolean }) => {
					if (opts?.withFileTypes) {
						return [{ name: 'task.md', isDirectory: () => false, isFile: () => true }];
					}
					return [];
				});
				mockReadFileSync.mockReturnValue('- [ ] task\n');

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog: vi.fn(),
					triggerName: 'test-scanner',
					isActive: () => active,
				});

				// Initial scan happens but is paused
				await vi.advanceTimersByTimeAsync(3000);
				expect(mockReaddirSync).not.toHaveBeenCalled();

				// Activate - next interval tick should now scan
				active = true;
				await vi.advanceTimersByTimeAsync(60_000); // pollMinutes * 60_000 = 1 min
				expect(mockReaddirSync).toHaveBeenCalled();

				cleanup();
			});

			it('defaults to always-active when isActive is omitted', async () => {
				const onEvent = vi.fn();

				mockReaddirSync.mockImplementation(() => []);

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog: vi.fn(),
					triggerName: 'test-scanner',
					// No isActive - should behave as always-active.
				});

				await vi.advanceTimersByTimeAsync(3000);
				expect(mockPromisesReaddir).toHaveBeenCalled();

				cleanup();
			});
		});

		describe('bounded async I/O caps', () => {
			it('uses async fs.promises instead of blocking sync reads during polling', async () => {
				const onEvent = vi.fn();
				mockPromisesReaddir.mockResolvedValueOnce([
					{ name: 'async.md', isDirectory: () => false, isFile: () => true },
				]);
				mockPromisesStat.mockResolvedValueOnce({ size: 32 });
				mockPromisesReadFile.mockResolvedValueOnce('- [ ] Async task\n');

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog: vi.fn(),
					triggerName: 'async-scanner',
				});

				await vi.advanceTimersByTimeAsync(3000);
				expect(mockPromisesReaddir).toHaveBeenCalled();
				expect(mockPromisesStat).toHaveBeenCalled();
				expect(mockPromisesReadFile).toHaveBeenCalled();
				expect(mockReaddirSync).not.toHaveBeenCalled();
				expect(mockReadFileSync).not.toHaveBeenCalled();

				cleanup();
			});

			it('skips files exceeding maxFileBytes without reading them', async () => {
				const onEvent = vi.fn();
				const onLog = vi.fn();
				mockPromisesReaddir.mockResolvedValue([
					{ name: 'huge.md', isDirectory: () => false, isFile: () => true },
					{ name: 'small.md', isDirectory: () => false, isFile: () => true },
				]);
				mockPromisesStat.mockImplementation((targetPath: unknown) =>
					Promise.resolve({ size: String(targetPath).endsWith('huge.md') ? 1024 * 1024 : 32 })
				);
				mockPromisesReadFile.mockResolvedValueOnce('- [ ] Seed\n');

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog,
					triggerName: 'cap-scanner',
					maxFileBytes: 1024,
				});

				await vi.advanceTimersByTimeAsync(3000);
				expect(mockPromisesReadFile).toHaveBeenCalledTimes(1);
				expect(String(mockPromisesReadFile.mock.calls[0][0])).toContain('small.md');
				expect(onLog).toHaveBeenCalledWith(
					'warn',
					expect.stringContaining('skipped oversized task file')
				);

				cleanup();
			});

			it('enforces maxFiles cap and logs a warning', async () => {
				const onLog = vi.fn();
				mockPromisesReaddir.mockResolvedValue([
					{ name: 'a.md', isDirectory: () => false, isFile: () => true },
					{ name: 'b.md', isDirectory: () => false, isFile: () => true },
					{ name: 'c.md', isDirectory: () => false, isFile: () => true },
					{ name: 'd.md', isDirectory: () => false, isFile: () => true },
				]);
				mockPromisesStat.mockResolvedValue({ size: 20 });
				mockPromisesReadFile.mockResolvedValue('- [ ] Task\n');

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent: vi.fn(),
					onLog,
					triggerName: 'file-cap',
					maxFiles: 2,
				});

				await vi.advanceTimersByTimeAsync(3000);
				expect(mockPromisesReadFile).toHaveBeenCalledTimes(2);
				expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('hit max file cap (2)'));

				cleanup();
			});

			it('skips files that grow past maxFileBytes during read in both manual and polling scans', async () => {
				const oversizedContent = '- [ ] task\n' + 'x'.repeat(2048);

				// Manual scan: fstat reports 32 bytes (under cap), but actual bytes exceed 256-byte cap
				mockReaddirSync.mockReturnValueOnce([
					{ name: 'growing.md', isDirectory: () => false, isFile: () => true },
				]);
				mockStatSync.mockImplementation((targetPath: unknown) => {
					if (String(targetPath).includes('CACHEDIR.TAG')) {
						throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
					}
					return { size: 32 };
				});
				mockReadFileSync.mockReturnValueOnce(oversizedContent);

				const manualResults = scanTaskFilesNow('/project', '**/*.md', { maxFileBytes: 256 });
				expect(manualResults).toEqual([]);

				// Polling scan: handle.stat reports 32 bytes, but actual bytes exceed 256-byte cap
				const onEvent = vi.fn();
				const onLog = vi.fn();
				mockPromisesReaddir.mockResolvedValue([
					{ name: 'growing.md', isDirectory: () => false, isFile: () => true },
				]);
				mockPromisesStat.mockResolvedValue({ size: 32 });
				mockPromisesReadFile.mockResolvedValue(oversizedContent);

				const cleanup = createCueTaskScanner({
					watchGlob: '**/*.md',
					pollMinutes: 1,
					projectRoot: '/project',
					onEvent,
					onLog,
					triggerName: 'growing-cap',
					maxFileBytes: 256,
				});

				await vi.advanceTimersByTimeAsync(3000);
				expect(onEvent).not.toHaveBeenCalled();
				expect(onLog).toHaveBeenCalledWith(
					'warn',
					expect.stringContaining(
						'skipped oversized task file growing.md (257 bytes > 256 byte cap)'
					)
				);

				cleanup();
			});
		});
	});
});
