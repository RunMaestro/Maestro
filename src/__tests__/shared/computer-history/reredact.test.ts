import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	isStoredRedactionDue,
	readPurgedBuiltIns,
	readRedactionMarker,
	redactSegmentText,
	redactStoredSegments,
	type PurgedSegments,
} from '../../../shared/computer-history/reredact';
import { allBuiltInValues } from '../../../shared/computer-history/exclusions';
import { SCREEN_REDACTION_VERSION } from '../../../shared/redactSecrets';

let storeDir: string;

const OLD = 'segments/2026-10-03/1400Z.jsonl';
const NEW = 'segments/2026-10-03/1415Z.jsonl';

function line(seq: number, text: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		v: 1,
		ts: `2026-10-03T14:0${seq}:00.000Z`,
		kind: 'content.snapshot',
		app: { id: 'com.apple.MobileSMS', name: 'Messages' },
		text,
		seq,
		...extra,
	});
}

function write(rel: string, text: string): void {
	const abs = path.join(storeDir, ...rel.split('/'));
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, text);
}

function read(rel: string): string {
	return fs.readFileSync(path.join(storeDir, ...rel.split('/')), 'utf-8');
}

beforeEach(() => {
	storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-reredact-'));
});
afterEach(() => {
	fs.rmSync(storeDir, { recursive: true, force: true });
});

describe('redactSegmentText', () => {
	it('rewrites only lines the current rules change, keeping order, seq and torn tails', () => {
		const clean = line(0, 'Lunch at noon? Zip code is 78701');
		const torn = '{"v":1,"ts":"2026-10-03T14:0';
		const text = [
			clean,
			line(1, '482913 is your one-time code to use your Amex card online'),
			line(2, '482913 is your Luma sign-in code'),
			torn,
		].join('\n');
		const out = redactSegmentText(text);
		expect(out.changedEvents).toBe(2);
		const lines = out.text.split('\n');
		expect(lines[0]).toBe(clean);
		expect(lines[3]).toBe(torn);
		const events = lines.slice(1, 3).map((l) => JSON.parse(l));
		expect(events.map((e) => e.seq)).toEqual([1, 2]);
		expect(events.map((e) => e.text)).toEqual([
			'[REDACTED_CODE] is your one-time code to use your Amex card online',
			'[REDACTED_CODE] is your Luma sign-in code',
		]);
		expect(out.text).not.toContain('482913');
	});

	it('returns an unchanged file byte for byte, and a second pass changes nothing', () => {
		const text = `${line(0, 'sign-in code. Your zip code is 78701')}\n`;
		expect(redactSegmentText(text)).toMatchObject({ text, changedEvents: 0, removedEvents: 0 });
		const once = redactSegmentText(`${line(0, 'Your code is 123456')}\n`).text;
		expect(redactSegmentText(once)).toMatchObject({
			text: once,
			changedEvents: 0,
			removedEvents: 0,
		});
	});

	it('drops events of built-in excluded apps and keeps every other line byte for byte', () => {
		const kept = [line(0, 'hello'), line(3, 'still here')];
		const text = [
			kept[0],
			line(1, 'Enter your password', {
				app: { id: 'com.apple.SecurityAgent', name: 'SecurityAgent' },
			}),
			line(2, 'Touch ID', { app: { id: 'com.apple.coreautha', name: 'coreautha' } }),
			kept[1],
			'',
		].join('\n');
		const out = redactSegmentText(text);
		expect(out).toMatchObject({ changedEvents: 0, removedEvents: 2 });
		expect(out.text).toBe(`${kept.join('\n')}\n`);
		expect(out.kept.map((e) => e.seq)).toEqual([0, 3]);
	});
});

describe('redactStoredSegments', () => {
	it('counts without writing on a dry run, then rewrites and marks the version', async () => {
		const before = `${line(0, 'Your code is 123456')}\n${line(1, 'hello')}\n`;
		write(OLD, before);
		write(NEW, `${line(0, 'nothing secret')}\n`);
		expect(await isStoredRedactionDue(storeDir)).toBe(true);

		const dry = await redactStoredSegments({ storeDir, dryRun: true });
		expect(dry).toMatchObject({ dryRun: true, segments: 2, changedSegments: 1, changedEvents: 1 });
		expect(read(OLD)).toBe(before);
		expect(await readRedactionMarker(storeDir)).toBeNull();

		const real = await redactStoredSegments({ storeDir, now: () => 0 });
		expect(real).toMatchObject({
			dryRun: false,
			segments: 2,
			changedSegments: 1,
			changedEvents: 1,
		});
		expect(read(OLD)).not.toContain('123456');
		expect(read(OLD).endsWith('\n')).toBe(true);
		expect(await readRedactionMarker(storeDir)).toMatchObject({
			version: SCREEN_REDACTION_VERSION,
			changedEvents: 1,
		});
		expect(await isStoredRedactionDue(storeDir)).toBe(false);

		const again = await redactStoredSegments({ storeDir });
		expect(again.changedEvents).toBe(0);
	});

	// The startup pass ends early when Computer History stops; the next start
	// must run it again, not trust a marker for a pass that never finished.
	it('ends between files once asked to stop, and stays due', async () => {
		write(OLD, `${line(0, 'Your code is 123456')}\n`);
		write(NEW, `${line(0, 'Your code is 654321')}\n`);
		let files = 0;
		const counts = await redactStoredSegments({
			storeDir,
			exclusive: (fn) => {
				files += 1;
				return fn();
			},
			shouldStop: () => files >= 1,
		});

		expect(counts.segments).toBe(1);
		expect(read(NEW)).not.toContain('654321');
		expect(read(OLD)).toContain('123456');
		expect(await readRedactionMarker(storeDir)).toBeNull();
		expect(await isStoredRedactionDue(storeDir)).toBe(true);
	});

	it('skips the open segment and checks it inside the exclusive slot', async () => {
		write(OLD, `${line(0, 'Your code is 123456')}\n`);
		write(NEW, `${line(0, 'Your code is 654321')}\n`);
		let inSlot = false;
		let slots = 0;
		const checkedInSlot: boolean[] = [];
		const counts = await redactStoredSegments({
			storeDir,
			openFile: () => {
				checkedInSlot.push(inSlot);
				return NEW;
			},
			exclusive: async (fn) => {
				inSlot = true;
				slots += 1;
				try {
					return await fn();
				} finally {
					inSlot = false;
				}
			},
		});
		expect(slots).toBe(2);
		expect(checkedInSlot).toEqual([true, true]);
		expect(counts).toMatchObject({ segments: 1, changedEvents: 1, skippedOpen: 1 });
		expect(read(NEW)).toContain('654321');
		expect(read(OLD)).not.toContain('123456');
	});

	it('purges excluded-app events: reindexes closed segments, reports emptied ones, marks the list', async () => {
		const blocked = { app: { id: 'com.apple.SecurityAgent', name: 'SecurityAgent' } };
		write(OLD, `${line(0, 'hello')}\n${line(1, 'Password:', blocked)}\n`);
		write(NEW, `${line(0, 'Password:', blocked)}\n`);
		const oldEntry = { file: OLD, start: 'x', end: 'y', events: 2, bytes: 1, apps: {}, dropped: 4 };
		write('index.jsonl', `${JSON.stringify(oldEntry)}\n`);

		const calls: PurgedSegments[] = [];
		const onPurged = async (p: PurgedSegments) => {
			calls.push(p);
		};
		const dry = await redactStoredSegments({ storeDir, dryRun: true, onPurged });
		expect(dry).toMatchObject({ removedEvents: 2, deletedSegments: 1, changedEvents: 0 });
		expect(calls).toEqual([]);
		expect(read(OLD)).toContain('SecurityAgent');

		const real = await redactStoredSegments({ storeDir, onPurged });
		expect(real).toMatchObject({ removedEvents: 2, deletedSegments: 1, changedSegments: 2 });
		expect(read(OLD)).toBe(`${line(0, 'hello')}\n`);
		expect(read(NEW)).toBe('');
		expect(calls).toHaveLength(1);
		expect(calls[0].emptied).toEqual([
			{ file: NEW, startMs: Date.parse('2026-10-03T14:15:00.000Z'), bytes: expect.any(Number) },
		]);
		expect(calls[0].reindexed).toEqual([
			expect.objectContaining({
				file: OLD,
				events: 1,
				apps: { 'com.apple.MobileSMS': 1 },
				dropped: 4,
				bytes: Buffer.byteLength(read(OLD)),
			}),
		]);
		expect(await readPurgedBuiltIns(storeDir)).toEqual(allBuiltInValues());
		expect(await isStoredRedactionDue(storeDir)).toBe(false);
	});

	it('is due again when the built-in exclusion list gains an app', async () => {
		await redactStoredSegments({ storeDir });
		expect(await isStoredRedactionDue(storeDir)).toBe(false);
		write('purged-built-ins.json', JSON.stringify(allBuiltInValues().slice(1)));
		expect(await isStoredRedactionDue(storeDir)).toBe(true);
	});

	it('treats an older marker version as due', async () => {
		write('redaction.json', JSON.stringify({ version: SCREEN_REDACTION_VERSION - 1 }));
		expect(await isStoredRedactionDue(storeDir)).toBe(true);
	});
});
