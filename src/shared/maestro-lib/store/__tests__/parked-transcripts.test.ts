import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createParkedTranscriptStore } from '../parked-transcripts';

const rows = [
	{ id: 'a', timestamp: 1, source: 'user', text: 'Question' },
	{
		id: 'b',
		timestamp: 2,
		source: 'tool',
		text: 'ran',
		metadata: { toolState: { status: 'completed', output: 'x'.repeat(5000) } },
	},
];

let dir: string;
const store = createParkedTranscriptStore(() => dir);
const fileOf = (marker: { file: string }) => path.join(dir, ...marker.file.split('/'));

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parked-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('parked transcript files', () => {
	it('gives back exactly the rows it was handed, tool output included', async () => {
		const parkedTranscript = await store.write('agent', 'tab', rows);
		expect(await store.read({ parkedTranscript })).toEqual(rows);
		expect(store.unparkSync({ id: 'tab', logs: [], parkedTranscript })).toEqual({
			id: 'tab',
			logs: rows,
		});
	});

	it('never overwrites an earlier version: a stored marker keeps reading its own rows', async () => {
		const first = await store.write('agent', 'tab', rows);
		const second = await store.write('agent', 'tab', [...rows, { id: 'c', timestamp: 3 }]);
		expect(second.file).not.toBe(first.file);
		expect(await store.read({ parkedTranscript: first })).toHaveLength(2);
		expect(await store.read({ parkedTranscript: second })).toHaveLength(3);
	});

	it('writes a damaged file again when the same rows are parked once more', async () => {
		const marker = await store.write('agent', 'tab', rows);
		fs.writeFileSync(fileOf(marker), 'garbage');
		await store.write('agent', 'tab', rows);
		expect(await store.read({ parkedTranscript: marker })).toEqual(rows);
	});

	it('fails with a reason, never with no rows', async () => {
		const marker = await store.write('agent', 'tab', rows);
		const text = fs.readFileSync(fileOf(marker), 'utf8');
		for (const contents of ['', text.slice(0, -10), text.replace('Question', 'Quastion')]) {
			fs.writeFileSync(fileOf(marker), contents);
			await expect(store.read({ parkedTranscript: marker })).rejects.toMatchObject({
				code: 'damaged',
			});
		}
		fs.rmSync(fileOf(marker));
		await expect(store.read({ parkedTranscript: marker })).rejects.toMatchObject({
			code: 'missing',
		});
		expect(() =>
			store.unparkAgentSync({ aiTabs: [{ logs: [], parkedTranscript: marker }] })
		).toThrow(/missing/);
		await expect(store.read({ parkedTranscript: { ...marker, v: 99 } })).rejects.toMatchObject({
			code: 'unreadable',
		});
	});

	it('stays inside its folder, whatever an id or a marker says', async () => {
		const marker = await store.write('../../agent', '../tab', rows);
		expect(path.relative(dir, fileOf(marker)).startsWith('..')).toBe(false);
		await expect(
			store.read({ parkedTranscript: { ...marker, file: '../outside.json' } })
		).rejects.toMatchObject({ code: 'unreadable' });
	});

	it('refuses to park an empty transcript', async () => {
		await expect(store.write('agent', 'tab', [])).rejects.toThrow(/never parked/);
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});
