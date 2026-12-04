import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createCueTaskScanner, scanTaskFilesNow } from '../../../main/cue/cue-task-scanner';
import type { CueEvent } from '../../../main/cue/cue-types';

// Exercise Windows path semantics on every host with the real glob matcher.
vi.mock('path', async () => {
	const actual = await vi.importActual<typeof import('path')>('path');
	return { ...actual.win32, default: actual.win32 };
});

vi.mock('fs', () => {
	const readdirSync = vi.fn();
	const readFileSync = vi.fn();
	const statSync = vi.fn((targetPath: unknown) => {
		if (String(targetPath).includes('CACHEDIR.TAG')) {
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		}
		return { size: 64 };
	});
	const mod = {
		readdirSync,
		readFileSync,
		statSync,
		promises: {
			readdir: (...args: unknown[]) => Promise.resolve(readdirSync(...args)),
			readFile: (...args: unknown[]) => Promise.resolve(readFileSync(...args)),
			stat: (targetPath: unknown) => Promise.resolve(statSync(targetPath)),
		},
	};
	return { ...mod, default: mod };
});

describe('Cue task scanning with Windows paths', () => {
	const root = 'C:\\repo';

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(fs.readFileSync).mockReturnValue('- [ ] first task\n');
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		['tasks/**/*.md', 'tasks/a.md'],
		['tasks/*.md', 'tasks/a.md'],
		['tasks/a.md', 'tasks/a.md'],
		['node_modules/dep/*.md', 'node_modules/dep/README.md'],
		['..notes/*.md', '..notes/n.md'],
	])('matches %s and retains native filesystem paths', (glob, relativeFile) => {
		const absPath = path.resolve(root, relativeFile);
		vi.mocked(fs.readdirSync).mockReturnValue([
			{ name: path.basename(absPath), isDirectory: () => false, isFile: () => true } as fs.Dirent,
		]);

		expect(scanTaskFilesNow(root, glob)).toEqual([
			expect.objectContaining({ absPath, relPath: path.relative(root, absPath) }),
		]);
		expect(fs.readdirSync).toHaveBeenCalledWith(path.dirname(absPath), { withFileTypes: true });
		expect(fs.readFileSync).toHaveBeenCalledWith(absPath, 'utf-8');
	});

	it('does not read files that fail the glob', () => {
		vi.mocked(fs.readdirSync).mockReturnValue([
			{ name: 'a.txt', isDirectory: () => false, isFile: () => true } as fs.Dirent,
		]);

		expect(scanTaskFilesNow(root, 'tasks/**/*.md')).toEqual([]);
		expect(fs.readFileSync).not.toHaveBeenCalled();
	});

	it('seeds and then emits changes through the polling scanner', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
		vi.mocked(fs.readdirSync).mockReturnValue([
			{ name: 'a.md', isDirectory: () => false, isFile: () => true } as fs.Dirent,
		]);
		const events: CueEvent[] = [];
		const stop = createCueTaskScanner({
			watchGlob: 'tasks/**/*.md',
			pollMinutes: 1,
			projectRoot: root,
			onEvent: (event) => events.push(event),
			onLog: () => {},
			triggerName: 'windows-tasks',
		});
		try {
			await vi.advanceTimersByTimeAsync(2_000);
			expect(events).toEqual([]);
			vi.mocked(fs.readFileSync).mockReturnValue('- [ ] changed task\n');
			await vi.advanceTimersByTimeAsync(60_000);
			expect(events).toHaveLength(1);
			expect(events[0].payload).toMatchObject({
				path: path.join(root, 'tasks', 'a.md'),
				filename: 'a.md',
				taskCount: 1,
				taskList: 'L1: changed task',
			});
		} finally {
			stop();
		}
	});
});
