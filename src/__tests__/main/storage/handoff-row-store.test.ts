import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userData = '';
vi.mock('../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => userData }));

import {
	readHandoffRows,
	removeHandoffRows,
	saveHandoffRows,
} from '../../../main/storage/handoff-row-store';
import { HANDOFF_ROWS_DIR } from '../../../shared/handoffRows';

const SESSION = '410ff9ff-7015-408e-b617-0e9ba5c63f50';
const pill = (id: string, timestamp: number, status?: string) => ({
	id,
	timestamp,
	source: 'system',
	text: `Delegated to ${id}`,
	delegation: { kind: 'dispatch', toAgentName: id, ...(status ? { status } : {}) },
});

/** The one file in the folder, whatever it is named. */
async function onlyFile(): Promise<string> {
	const dir = path.join(userData, HANDOFF_ROWS_DIR);
	const names = await fs.readdir(dir);
	expect(names).toHaveLength(1);
	return path.join(dir, names[0]);
}

beforeEach(async () => {
	userData = await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-rows-'));
});
afterEach(() => fs.rm(userData, { recursive: true, force: true }));

describe('handoff row store', () => {
	it('gives a conversation its own rows back, oldest first, and no other conversation any', async () => {
		await saveHandoffRows(SESSION, [pill('b', 2)]);
		await saveHandoffRows(SESSION, [pill('a', 1)]);
		expect(await readHandoffRows(SESSION)).toEqual([pill('a', 1), pill('b', 2)]);
		expect(await readHandoffRows('another')).toEqual([]);
	});

	it('writes nothing for a row it already holds, so closing a tab again does not grow the file', async () => {
		await saveHandoffRows(SESSION, [pill('a', 1)]);
		const before = await fs.readFile(await onlyFile(), 'utf-8');
		await saveHandoffRows(SESSION, [pill('a', 1)]);
		expect(await fs.readFile(await onlyFile(), 'utf-8')).toBe(before);
	});

	it('keeps the newest state of a row', async () => {
		await saveHandoffRows(SESSION, [pill('a', 1, 'done')]);
		await saveHandoffRows(SESSION, [pill('a', 1, 'error')]);
		expect(await readHandoffRows(SESSION)).toEqual([pill('a', 1, 'error')]);
	});

	it('never brings back a row the user deleted', async () => {
		await saveHandoffRows(SESSION, [pill('a', 1), pill('b', 2)]);
		await removeHandoffRows(SESSION, ['a', 'never-stored']);
		await saveHandoffRows(SESSION, [pill('a', 1)]);
		expect(await readHandoffRows(SESSION)).toEqual([pill('b', 2)]);
	});

	it('loses only the line a crash cut short', async () => {
		await saveHandoffRows(SESSION, [pill('a', 1)]);
		await fs.appendFile(await onlyFile(), '{"id":"torn","timest');
		await saveHandoffRows(SESSION, [pill('b', 2)]);
		expect(await readHandoffRows(SESSION)).toEqual([pill('a', 1), pill('b', 2)]);
	});

	it('stores only finished hand-off rows', async () => {
		await saveHandoffRows(SESSION, [
			pill('waiting', 1, 'pending'),
			{ id: 'x', timestamp: 2 },
			null,
		]);
		expect(await readHandoffRows(SESSION)).toEqual([]);
	});
});
