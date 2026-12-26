import { describe, expect, it } from 'vitest';
import type { LogEntry } from '../../../renderer/types';
import { editedPaths, isEditedPath } from '../../../renderer/utils/threadChanges';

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

describe('files a thread changed', () => {
	it('lists what its edits touched, not what it read or failed to change', () => {
		const edited = editedPaths(logs);
		expect(isEditedPath(edited, 'src/first.ts')).toBe(true);
		expect(isEditedPath(edited, 'src/second.ts')).toBe(true);
		expect(isEditedPath(edited, 'src/only-read.ts')).toBe(false);
		expect(isEditedPath(edited, 'src/refused.ts')).toBe(false);
	});

	it('can be limited to the last turn', () => {
		expect(editedPaths(logs, true)).toEqual(['src/second.ts']);
	});

	it('does not claim a file that only shares the end of its name', () => {
		expect(isEditedPath(['src/second.ts'], 'src/not-second.ts')).toBe(false);
	});
});
