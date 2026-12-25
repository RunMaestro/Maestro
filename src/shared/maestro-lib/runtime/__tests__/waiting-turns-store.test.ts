/**
 * The waiting messages on disk: what is written, what is left out, and a file that cannot be read.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { QueueItem } from '../../turns/queue';
import {
	createWaitingTurnsStore,
	MAX_WAITING_TURNS_CHARS,
	WAITING_TURNS_FILENAME,
} from '../waiting-turns-store';

interface Item extends QueueItem {
	text: string;
	images?: string[];
}

describe('waiting turns store', () => {
	let dir: string;
	let fenced: boolean;
	const file = () => path.join(dir, WAITING_TURNS_FILENAME);
	const open = () =>
		createWaitingTurnsStore<Item>({
			userDataDir: dir,
			fence: () => (fenced ? ({ ok: false } as never) : { ok: true }),
			parseItem: (raw) => (typeof raw.id === 'string' ? (raw as unknown as Item) : undefined),
		});
	const item = (id: string, extra: Partial<Item> = {}): Item => ({
		id,
		tabId: 't1',
		text: id,
		...extra,
	});

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-waiting-turns-'));
		fenced = false;
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('reads back what it saved, in order, and forgets an agent with nothing left', async () => {
		const store = open();
		const retry = {
			tabId: 't1',
			itemId: 'b',
			outageId: 'o1',
			strategy: 'availability' as const,
			scope: 'agent' as const,
			attempt: 1,
			startedAt: 1,
			nextRetryAt: 2,
		};
		void store.save('a1', [{ item: item('a'), starting: true }]);
		void store.save('a2', [{ item: item('c') }]);
		await store.save('a1', [{ item: item('b'), retry }, { item: item('a') }]);
		expect(await open().load()).toEqual(
			new Map([
				['a1', [{ item: item('b'), retry }, { item: item('a') }]],
				['a2', [{ item: item('c') }]],
			])
		);

		// A change made as the write before it settles is written too.
		await store.save('a1', []).then(() => store.save('a2', []));
		expect(await open().load()).toEqual(new Map());
	});

	it('writes no file while nothing ever waited, and none once the data directory is taken', async () => {
		const store = open();
		await store.save('a1', []);
		fenced = true;
		await store.save('a1', [{ item: item('a') }]);
		expect(fs.existsSync(file())).toBe(false);
	});

	it('leaves out image bytes, and what is past the size limit', async () => {
		const store = open();
		await store.save('a1', [
			{ item: item('bytes', { images: ['data:image/png;base64,AAAA'] }) },
			{ item: item('huge', { text: 'x'.repeat(MAX_WAITING_TURNS_CHARS) }) },
			{ item: item('small') },
		]);
		expect(await open().load()).toEqual(new Map([['a1', [{ item: item('small') }]]]));
	});

	it('moves a damaged file aside instead of writing over it', async () => {
		fs.writeFileSync(file(), '{"version":1,"agents":{');
		const store = open();
		expect(await store.load()).toEqual(new Map());
		await store.save('a1', [{ item: item('a') }]);

		const aside = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'));
		expect(aside).toHaveLength(1);
		expect((await open().load()).get('a1')).toHaveLength(1);
	});
});
