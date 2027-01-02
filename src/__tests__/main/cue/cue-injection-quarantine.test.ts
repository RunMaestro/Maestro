/**
 * Tests for the quarantine of events the prompt-injection screen stopped, over
 * a real cue.db. What they guard: a decision covers one exact text, "allow
 * once" means once, and a hold does not outlive the outage that caused it.
 */

import { nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';
import { vi, afterEach, beforeEach, describe, expect, it } from 'vitest';
vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());

const verifyWaiver = vi.hoisted(() => vi.fn());
vi.mock('../../../main/cue/cue-susfactor', () => ({
	verifyAndConsumeSusFactorBypassWaiver: verifyWaiver,
}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	allowSusFactorBlock,
	closeCueDb,
	dismissSusFactorBlock,
	getSusFactorBlock,
	initCueDb,
	listSusFactorBlocks,
} from '../../../main/cue/cue-db';
import {
	createCueInjectionQuarantine,
	hashInjectionTargets,
} from '../../../main/cue/cue-injection-quarantine';
import { createCueEvent } from '../../../main/cue/cue-types';
import type { CueInjectionRecord } from '../../../shared/cue/injection-screen';

const target = (text: string, variable = 'CUE_GH_ITEM') => ({
	variable,
	description: 'title, branch and body',
	text,
});
const REF = {
	sessionId: 'agent-1',
	subscriptionName: 'triage',
	contentHash: hashInjectionTargets([target('Crash')]),
};
const SUB_ID = 'agent-1:triage';
const event = createCueEvent('github.issue', 'triage', { repo: 'o/r', number: 7, title: 'Crash' });
const blocked: CueInjectionRecord = {
	outcome: 'blocked',
	reason: 'Scored high.',
	score: 0.93,
	threshold: 0.8,
};
const held: CueInjectionRecord = { outcome: 'held', reason: 'Not installed.', threshold: 0.8 };

describe('hashInjectionTargets', () => {
	it('changes with the text, and with which piece held it', () => {
		const hashes = [
			[target('Crash')],
			[target('Crash.')],
			[target('Crash', 'CUE_NEW_COMMENTS')],
			[target('Cra'), target('sh')],
		].map(hashInjectionTargets);
		expect(new Set(hashes).size).toBe(4);
	});

	it('is bound to the raw text, not to the copy a classifier reads', () => {
		const raw = target('<b>Crash</b>');
		expect(hashInjectionTargets([{ ...raw, scoredText: ' Crash ' }])).toBe(
			hashInjectionTargets([raw])
		);
	});
});

describe('createCueInjectionQuarantine', () => {
	let dir: string;
	const quarantine = createCueInjectionQuarantine();
	const row = () => getSusFactorBlock(SUB_ID, REF.contentHash);

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-quarantine-'));
		initCueDb(undefined, path.join(dir, 'cue.db'));
		verifyWaiver.mockReset();
	});

	afterEach(() => {
		closeCueDb();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('knows nothing about text it never stopped', async () => {
		await expect(quarantine.decide(REF)).resolves.toBeNull();
	});

	it('lists a stopped event with the item, the screen and the score', () => {
		quarantine.add(REF, event, blocked);
		expect(listSusFactorBlocks()).toMatchObject([
			{
				detector: 'injection-screen',
				outcome: 'blocked',
				itemRef: 'o/r#7',
				score: 0.93,
				threshold: 0.8,
				reason: 'Scored high.',
			},
		]);
	});

	it('stores no score for a held event, and not a score of zero', () => {
		quarantine.add(REF, event, held);
		expect(row()).toMatchObject({ outcome: 'held', score: null });
	});

	it('keeps blocked text stopped, waiting or dismissed, without a new score', async () => {
		quarantine.add(REF, event, blocked);
		await expect(quarantine.decide(REF)).resolves.toMatchObject({
			verdict: 'stopped',
			// The words of the first decision, which hold any second opinion.
			record: { outcome: 'blocked', score: 0.93, reason: expect.stringContaining('Scored high.') },
		});
		dismissSusFactorBlock(SUB_ID, REF.contentHash);
		await expect(quarantine.decide(REF)).resolves.toMatchObject({
			verdict: 'stopped',
			record: { reason: expect.stringContaining('dismissed') },
		});
	});

	it('screens held text again, because the screen may be back', async () => {
		quarantine.add(REF, event, held);
		await expect(quarantine.decide(REF)).resolves.toBeNull();
	});

	it('lets allowed text run only while the one-time waiver is unspent', async () => {
		quarantine.add(REF, event, blocked);
		allowSusFactorBlock(SUB_ID, REF.contentHash);

		verifyWaiver.mockResolvedValueOnce({ allowed: true });
		await expect(quarantine.decide(REF)).resolves.toEqual({ verdict: 'allowed' });

		verifyWaiver.mockResolvedValueOnce({ allowed: false });
		await expect(quarantine.decide(REF)).resolves.toBeNull();
	});

	it('asks again when text the user allowed once is stopped a second time', () => {
		quarantine.add(REF, event, blocked);
		allowSusFactorBlock(SUB_ID, REF.contentHash);
		quarantine.add(REF, event, blocked);
		expect(row()).toMatchObject({ allowed: false, dismissed: false });
		expect(listSusFactorBlocks()).toHaveLength(1);
	});

	it('settles a hold once the text is clean, and never settles a block', () => {
		quarantine.add(REF, event, held);
		quarantine.settle(REF);
		expect(row()?.dismissed).toBe(true);

		const other = { ...REF, contentHash: hashInjectionTargets([target('Other')]) };
		quarantine.add(other, event, blocked);
		quarantine.settle(other);
		expect(getSusFactorBlock(SUB_ID, other.contentHash)?.dismissed).toBe(false);
	});
});
