/**
 * Real-filesystem tests for the task.pending scanner's walk: it starts at the
 * glob's static folder and prunes the folders a file.changed watcher skips.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCueTaskScanner, scanTaskFilesNow } from '../../../main/cue/cue-task-scanner';
import type { CueEvent } from '../../../main/cue/cue-types';

const TASK = '- [ ] do it\n';

describe('scanTaskFilesNow on a real tree', () => {
	let root: string;

	const write = (rel: string, content = TASK) => {
		const abs = path.join(root, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
	};

	const scanned = (glob: string) =>
		scanTaskFilesNow(root, glob)
			.map((f) => f.relPath.split(path.sep).join('/'))
			.sort();

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-task-scan-'));
		write('tasks/a.md');
		write('docs/b.md');
		write('node_modules/dep/README.md');
		write('.git/x.md');
		write('.next/cache.md');
		write('target/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
		write('target/doc/crate/README.md');
		write('cargo-home/registry/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
		write('cargo-home/registry/src/x/README.md');
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('skips dependency, VCS, .next and tagged cache folders for **/*.md', () => {
		expect(scanned('**/*.md')).toEqual(['docs/b.md', 'tasks/a.md']);
	});

	it('still matches a folder the glob names', () => {
		expect(scanned('node_modules/**/*.md')).toEqual(['node_modules/dep/README.md']);
		expect(scanned('target/doc/**/*.md')).toEqual(['target/doc/crate/README.md']);
	});

	it('only walks below the static folder of the glob', () => {
		expect(scanned('tasks/**/*.md')).toEqual(['tasks/a.md']);
	});

	it('returns nothing when the static folder does not exist yet', () => {
		expect(scanned('missing/**/*.md')).toEqual([]);
	});

	it('walks a folder whose name only starts with ..', () => {
		write('..notes/n.md');
		expect(scanned('..notes/*.md')).toEqual(['..notes/n.md']);
	});

	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
		'hostile: a folder that cannot be listed for one poll keeps its hashes',
		async () => {
			const locked = path.join(root, 'tasks', 'sub');
			write('tasks/sub/x.md');
			const events: CueEvent[] = [];
			vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
			const stop = createCueTaskScanner({
				watchGlob: 'tasks/**/*.md',
				pollMinutes: 1,
				projectRoot: root,
				onEvent: (e) => events.push(e),
				onLog: () => {},
				triggerName: 'perm',
			});
			try {
				await vi.advanceTimersByTimeAsync(2_000); // seeds both files
				fs.chmodSync(locked, 0o000);
				await vi.advanceTimersByTimeAsync(60_000); // sub/ unreadable
				fs.chmodSync(locked, 0o755);
				fs.writeFileSync(path.join(locked, 'x.md'), `${TASK}- [ ] another\n`);
				await vi.advanceTimersByTimeAsync(60_000);
				// Had its hash been dropped, this change would be seeded in silence.
				expect(events.map((e) => path.basename(String(e.payload.path)))).toEqual(['x.md']);
			} finally {
				stop();
				fs.chmodSync(locked, 0o755);
				vi.useRealTimers();
			}
		}
	);

	it('throws when the project root itself cannot be read', () => {
		expect(() => scanTaskFilesNow(path.join(root, 'nope'), '**/*.md')).toThrow();
	});

	it('hostile: never lists a large tagged tree', () => {
		const spy = fs.readdirSync;
		const visited: string[] = [];
		for (let i = 0; i < 200; i++) write(`target/debug/build/c${i}/out/notes.md`);
		(fs as { readdirSync: unknown }).readdirSync = ((dir: fs.PathLike, opts: unknown) => {
			visited.push(String(dir));
			return (spy as (d: fs.PathLike, o: unknown) => unknown)(dir, opts);
		}) as typeof fs.readdirSync;
		try {
			expect(scanned('**/*.md')).toEqual(['docs/b.md', 'tasks/a.md']);
		} finally {
			(fs as { readdirSync: unknown }).readdirSync = spy;
		}
		expect(visited.some((d) => d.includes(`${path.sep}target`))).toBe(false);
	});

	it('hostile: a glob that climbs out of the project finds nothing outside it', () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-task-out-'));
		try {
			fs.writeFileSync(path.join(outside, 'secret.md'), TASK);
			const rel = path.relative(root, outside).split(path.sep).join('/');
			expect(scanned(`${rel}/*.md`)).toEqual([]);
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});
});
