/**
 * Tests for main/cot-export/retention.ts.
 *
 * Every log is built by the real writer in a temp directory, and every pass is
 * judged by the real verifier: what the age limit leaves behind has to verify,
 * and a log that was tampered with has to keep every file.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listTurnFiles, turnFileDay, turnFilePath } from '../../../main/cot-export/layout';
import { RETENTION_GRACE_MS, createCotRetention } from '../../../main/cot-export/retention';
import { verifyAgentChain } from '../../../main/cot-export/verify';
import { createCotWriter } from '../../../main/cot-export/writer';
import type { CotWriter } from '../../../main/cot-export/writer';
import { COT_GENESIS_CHAIN_SEQ, COT_GENESIS_HASH } from '../../../shared/cotExport/types';
import type { CotAgentConfig, CotChainMark, CotChainState } from '../../../shared/cotExport/types';

const AGENT = 'agent-1';
/** Noon on 20 October 2026, on the local clock. Seven days back is the 13th. */
const NOW = new Date(2026, 9, 20, 12, 0, 0).getTime();

describe('cot-export/retention', () => {
	let folder: string;
	let head: CotChainState;
	let config: CotAgentConfig;
	let prunedTo: CotChainMark | null;
	let keptSince: number | null;
	let saveFails: boolean;
	let trustedSince: number | null;
	let errors: string[];
	let writer: CotWriter;

	beforeEach(() => {
		folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cot-retention-')));
		head = { folder, head: COT_GENESIS_HASH, chainSeq: COT_GENESIS_CHAIN_SEQ };
		config = { enabled: true, folder, updatedAt: 0, retentionDays: 7 };
		prunedTo = null;
		keptSince = null;
		saveFails = false;
		trustedSince = 0;
		errors = [];
		writer = createCotWriter({
			getChainState: () => head,
			onHeadAdvanced: (_agentId, next) => {
				head = next;
			},
			onError: (_agentId, error) => errors.push(error.message),
			now: () => NOW,
		});
	});

	afterEach(() => {
		fs.rmSync(folder, { recursive: true, force: true });
	});

	const fileOn = (day: number, turnId: string): string =>
		turnFilePath(folder, new Date(2026, 9, day, 9, 0, 0), 'tab-1', turnId);

	/** Appends one record, timed at nine on the day its file is filed under. */
	const write = async (file: string, text: string): Promise<void> => {
		const record = await writer.append(AGENT, file, {
			turnId: path.basename(file),
			ts: new Date(`${turnFileDay(file)}T09:00:00`).toISOString(),
			kind: 'text',
			text,
		});
		if (!record) throw new Error('The record did not land.');
	};

	/** One file of two records on each of `days`. */
	const writeDays = async (days: number[]): Promise<string[]> => {
		const files = days.map((day) => fileOn(day, `turn${day}`));
		for (const file of files) {
			await write(file, 'one');
			await write(file, 'two');
		}
		return files;
	};

	const sweep = (): Promise<void> =>
		createCotRetention({
			listEnabledAgents: () => [AGENT],
			getAgentConfig: () => config,
			getTrustedSince: () => trustedSince,
			getPrunedTo: () => prunedTo,
			markPruned: (_agentId, _folder, mark, since) => {
				if (saveFails) throw new Error('The mark could not be saved.');
				prunedTo = mark;
				keptSince = since;
			},
			writer,
			onError: (_agentId, error) => errors.push(error.message),
			now: () => NOW,
		}).sweep();

	const filesLeft = async (): Promise<string[]> => (await listTurnFiles(folder)).reverse();
	const verify = () => verifyAgentChain(folder, head.head, prunedTo);

	it('deletes the days past the limit and leaves a log that verifies', async () => {
		const files = await writeDays([1, 12, 13, 20]);

		await sweep();

		expect(errors).toEqual([]);
		expect(await filesLeft()).toEqual(files.slice(2));
		expect(prunedTo?.chainSeq).toBe(3);
		expect(keptSince).toBe(new Date(2026, 9, 13).getTime());
		expect(fs.existsSync(path.dirname(path.dirname(files[0])))).toBe(false);
		expect(await verify()).toMatchObject({ ok: true, recordsChecked: 4, recordsExpired: 4 });
		// Without the mark the same folder reads as one somebody cut.
		expect((await verifyAgentChain(folder, head.head)).ok).toBe(false);
	});

	it('goes on from the mark: the chain grows, and a later pass takes the next days', async () => {
		const files = await writeDays([1, 14, 20]);
		await sweep();
		await write(files[2], 'three');
		config = { ...config, retentionDays: 1 };

		await sweep();

		expect(errors).toEqual([]);
		expect(await filesLeft()).toEqual([files[2]]);
		expect((await verify()).ok).toBe(true);
	});

	it('keeps an old file whose records come after one in a file that stays', async () => {
		const [first] = await writeDays([1]);
		const late = fileOn(12, 'late');
		const kept = fileOn(13, 'kept');
		await write(late, 'before midnight');
		await write(kept, 'another tab');
		await write(late, 'after midnight');

		await sweep();

		expect(errors).toEqual([]);
		expect(await filesLeft()).toEqual([late, kept]);
		expect(fs.existsSync(first)).toBe(false);
		expect((await verify()).ok).toBe(true);
	});

	it('keeps the file with the newest record, however old it is', async () => {
		const files = await writeDays([1, 2]);

		await sweep();

		expect(await filesLeft()).toEqual([files[1]]);
		expect((await verify()).ok).toBe(true);
	});

	it.each([
		['edited', (file: string) => fs.writeFileSync(file, readEdited(file))],
		['removed', (file: string) => fs.rmSync(file)],
	])('deletes nothing and says so when an old record was %s', async (_label, damage) => {
		const files = await writeDays([1, 2, 3, 20]);
		damage(files[1]);
		const before = await filesLeft();

		await sweep();

		expect(await filesLeft()).toEqual(before);
		expect(prunedTo).toBeNull();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain('the log is not intact');
	});

	it('deletes nothing when the mark cannot be saved', async () => {
		const files = await writeDays([1, 20]);
		saveFails = true;

		await sweep();

		expect(await filesLeft()).toEqual(files);
		expect(errors).toEqual(['The mark could not be saved.']);
	});

	it('finishes a pass that stopped after the mark was saved', async () => {
		const files = await writeDays([1, 20]);
		const copy = fs.readFileSync(files[0]);
		await sweep();
		fs.mkdirSync(path.dirname(files[0]), { recursive: true });
		fs.writeFileSync(files[0], copy);
		expect((await verify()).ok).toBe(true);

		await sweep();

		expect(await filesLeft()).toEqual([files[1]]);
		expect(errors).toEqual([]);
	});

	it('keeps a new file that somebody moved into an old folder', async () => {
		const files = await writeDays([1, 19, 20]);
		const moved = fileOn(2, 'moved');
		fs.mkdirSync(path.dirname(moved), { recursive: true });
		fs.renameSync(files[1], moved);

		await sweep();

		expect(await filesLeft()).toEqual([moved, files[2]]);
		expect(prunedTo?.chainSeq).toBe(1);
	});

	it('reports a deleted record that turns up among the kept files', async () => {
		const files = await writeDays([1, 14, 20]);
		const [line] = fs.readFileSync(files[0], 'utf8').split('\n');
		await sweep();
		expect((await verify()).ok).toBe(true);

		const copy = fileOn(15, 'copy');
		fs.mkdirSync(path.dirname(copy), { recursive: true });
		fs.writeFileSync(copy, `${line}\n`);
		expect((await verify()).firstBreak).toMatchObject({ file: copy, chainSeq: 0 });

		fs.rmSync(copy);
		fs.writeFileSync(files[1], `${line}\n${fs.readFileSync(files[1], 'utf8')}`);
		expect((await verify()).firstBreak).toMatchObject({ file: files[1], chainSeq: 0 });
	});

	it.each([
		['are not the ones the person left', null],
		['were put right less than an hour ago', NOW - 1],
	])('deletes nothing when the saved settings %s', async (_label, since) => {
		const files = await writeDays([1, 20]);
		trustedSince = since;

		await sweep();

		expect(await filesLeft()).toEqual(files);
	});

	it('leaves a file that holds no record alone', async () => {
		await writeDays([1, 20]);
		const foreign = path.join(path.dirname(fileOn(1, 'x')), 'notes.jsonl');
		fs.writeFileSync(foreign, 'not a record\n');

		await sweep();

		expect(fs.existsSync(foreign)).toBe(true);
	});

	it.each<[string, Partial<CotAgentConfig>]>([
		['with no age limit', { retentionDays: undefined }],
		['while the log is off', { enabled: false }],
		['within an hour of a change', { updatedAt: NOW - RETENTION_GRACE_MS + 1 }],
	])('deletes nothing %s', async (_label, change) => {
		const files = await writeDays([1, 20]);
		config = { ...config, ...change };

		await sweep();

		expect(await filesLeft()).toEqual(files);
		expect(errors).toEqual([]);
	});
});

function readEdited(file: string): string {
	return fs.readFileSync(file, 'utf8').replace('"one"', '"changed"');
}
