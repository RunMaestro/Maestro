/**
 * Which Computer History digests a Director's Notes synopsis may read. The
 * point of these is the refusals: screen history reaches a model only when the
 * user opted in, and never on behalf of a browser or another machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../main/utils/context-groomer', () => ({ groomContext: vi.fn() }));

import { readSynopsisDigests } from '../../../main/utils/director-notes-synopsis';
import { dailyDigestRelativePath } from '../../../shared/computer-history/paths';

const NOW = new Date(2026, 9, 10, 12).getTime();
const day = (d: number) => new Date(2026, 9, d).getTime();

let userDataDir: string;
let settings: Record<string, unknown>;

function writeDaily(d: number): string {
	const abs = path.join(
		userDataDir,
		'computer-history',
		...dailyDigestRelativePath(day(d)).split('/')
	);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, '# Daily digest\n\n**Title**\n');
	return abs;
}

const read = (over: { lookbackDays?: number; remoteCaller?: boolean } = {}) =>
	readSynopsisDigests({
		settingsStore: { get: (key) => settings[key] },
		lookbackDays: 3,
		remoteCaller: false,
		userDataDir,
		nowMs: NOW,
		...over,
	});

beforeEach(() => {
	userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-digests-'));
	settings = {
		directorNotesSettings: { includeComputerHistory: true },
		encoreFeatures: { computerHistory: true },
	};
});
afterEach(() => {
	fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('readSynopsisDigests', () => {
	it('hands over the digests of the lookback, and only those', async () => {
		const recent = writeDaily(9);
		writeDaily(2);
		expect(await read()).toEqual([recent]);
		expect(await read({ lookbackDays: 0 })).toHaveLength(2);
	});

	it('hands over nothing unless the switch is on', async () => {
		writeDaily(9);
		settings.directorNotesSettings = {};
		expect(await read()).toEqual([]);
		settings.directorNotesSettings = undefined;
		expect(await read()).toEqual([]);
	});

	it('hands over nothing while Computer History is off, even with the switch left on', async () => {
		writeDaily(9);
		settings.encoreFeatures = { computerHistory: false };
		expect(await read()).toEqual([]);
	});

	it('hands over nothing to a browser or another machine', async () => {
		writeDaily(9);
		expect(await read({ remoteCaller: true })).toEqual([]);
	});
});
