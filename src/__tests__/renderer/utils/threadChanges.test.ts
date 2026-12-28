import { describe, expect, it } from 'vitest';
import type { LogEntry } from '../../../renderer/types';
import { editedFiles, editedPaths, pathInFolder } from '../../../renderer/utils/threadChanges';

let at = 0;
const log = (source: LogEntry['source'], text: string, toolState?: object) =>
	({
		id: `log-${++at}`,
		timestamp: at,
		source,
		text,
		...(toolState ? { metadata: { toolState } } : {}),
	}) as LogEntry;
const edit = (file: string, status = 'completed') =>
	log('tool', 'Edit', { status, input: { file_path: file, old_string: 'a', new_string: 'b' } });

const logs = [
	log('user', 'First'),
	edit('C:\\work\\api\\src\\first.ts'),
	log('user', 'Second'),
	log('tool', 'Read', { status: 'completed', input: { file_path: 'src/only-read.ts' } }),
	edit('src/refused.ts', 'failed'),
	edit('src/second.ts'),
];

const files = [
	'src/first.ts',
	'src/second.ts',
	'src/only-read.ts',
	'src/refused.ts',
	'packages/api/src/first.ts',
];

describe('files a thread changed', () => {
	it('lists what its edits touched, not what it read or failed to change', () => {
		expect([...editedFiles(editedPaths(logs), files, { cwd: 'c:/work/api' })]).toEqual([
			'src/first.ts',
			'src/second.ts',
		]);
	});

	it('can be limited to the last turn', () => {
		expect(editedPaths(logs, true)).toEqual(['src/second.ts']);
	});

	it('claims the one file an edit names, not another that ends the same way', () => {
		const nested = editedPaths([edit('/repo/packages/api/src/first.ts')]);
		expect([...editedFiles(nested, files, { cwd: '/repo' })]).toEqual([
			'packages/api/src/first.ts',
		]);
		expect([...editedFiles(['src/first.ts'], files, { cwd: '/repo' })]).toEqual(['src/first.ts']);
		const detour = editedPaths([edit('/repo/./src//first.ts')]);
		expect([...editedFiles(detour, files, { cwd: '/repo' })]).toEqual(['src/first.ts']);
		expect([...editedFiles(['/elsewhere/src/first.ts'], files, { cwd: '/repo' })]).toEqual([]);
	});

	it('finds a file through the real path of a linked folder', () => {
		const place = { cwd: '/tmp/repo/sub', root: '/private/tmp/repo', prefix: 'sub/' };
		expect([...editedFiles(['/private/tmp/repo/sub/src/first.ts'], files, place)]).toEqual([
			'src/first.ts',
		]);
	});

	it('reads the files of a Codex change', () => {
		const input = '/repo/src/first.ts (update)\n/repo/src/second.ts (delete)';
		const change = log('tool', 'apply_patch', { status: 'completed', input });
		expect([...editedFiles(editedPaths([change]), files, { cwd: '/repo' })]).toEqual([
			'src/first.ts',
			'src/second.ts',
		]);
	});

	it('names a status path from the folder, and leaves out what is outside it', () => {
		expect(pathInFolder('"sub/new name.ts"', 'sub/')).toBe('new name.ts');
		expect(pathInFolder('other/a.ts', 'sub/')).toBeUndefined();
		expect(pathInFolder('sub/a.ts', undefined)).toBeUndefined();
	});
});
