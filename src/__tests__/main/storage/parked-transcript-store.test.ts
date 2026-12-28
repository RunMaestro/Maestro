import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

import {
	configureParkedTranscripts,
	parkedTranscripts,
	readParkedRows,
	withParkedTabsForOldClient,
	withStoredTranscriptSync,
} from '../../../main/storage/parked-transcript-store';
import { isTranscriptParked } from '../../../shared/parkedTranscript';
import { PARKED_TRANSCRIPTS_DIR } from '../../../shared/syncPath';
import type { StoredSession } from '../../../main/stores/types';

const rows = [{ id: 'a', timestamp: 1, source: 'user', text: 'Question' }];
let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parked-main-'));
	configureParkedTranscripts(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const parkedTab = async () => ({
	id: 'tab',
	logs: [] as unknown[],
	parkedTranscript: await parkedTranscripts.write('agent', 'tab', rows),
});
const loseFiles = () =>
	fs.rmSync(path.join(dir, PARKED_TRANSCRIPTS_DIR), { recursive: true, force: true });

it('answers a failed read as data, and leaves the tab parked for a synchronous reader', async () => {
	const tab = await parkedTab();
	expect(await readParkedRows(tab)).toEqual({ ok: true, rows });
	loseFiles();
	expect(await readParkedRows(tab)).toMatchObject({ ok: false, code: 'missing' });
	expect(isTranscriptParked(withStoredTranscriptSync(tab))).toBe(true);
});

it('gives an older browser client whole transcripts, or a row that says why not', async () => {
	const agent = { id: 'agent', aiTabs: [await parkedTab()] } as unknown as StoredSession;
	expect((await withParkedTabsForOldClient(agent)).aiTabs).toEqual([{ id: 'tab', logs: rows }]);
	loseFiles();
	const [tab] = (await withParkedTabsForOldClient(agent)).aiTabs;
	expect(tab.logs).toEqual([
		expect.objectContaining({
			source: 'system',
			text: expect.stringContaining('could not be read'),
		}),
	]);
});
