/**
 * Tests for shared/autoRunProgramme.ts: the record the runners write and the
 * programme every surface (modal, PNG, `maestro-cli autorun programme`) reads.
 */

import { describe, it, expect } from 'vitest';
import {
	MAX_PROGRAMME_ACTS,
	MAX_UNDONE_TASKS,
	buildAutoRunProgramme,
	createAutoRunProgrammeLedger,
	findLatestProgrammeEntry,
	hasAutoRunProgramme,
	programmeImageFileName,
	toRomanNumeral,
	type AutoRunProgrammeRecord,
} from '../../shared/autoRunProgramme';
import { formatDurationCompact } from '../../shared/duration';
import type { HistoryEntry } from '../../shared/types';

const MIN = 60_000;

function entryWith(
	record: AutoRunProgrammeRecord | undefined,
	over: Partial<HistoryEntry> = {}
): HistoryEntry {
	return {
		id: 'entry-1',
		type: 'AUTO',
		timestamp: 1_000,
		summary: 'Auto Run completed',
		projectPath: '/repo',
		sessionId: 'agent-1',
		...(record ? { autoRunProgramme: record } : {}),
		...over,
	};
}

function documentLedger() {
	return createAutoRunProgrammeLedger({
		kind: 'spec-driven',
		title: 'Ship the Billing API',
		agentType: 'claude-code',
		folderPath: '/repo/.maestro/playbooks',
	});
}

describe('createAutoRunProgrammeLedger', () => {
	it('records nothing until an act runs', () => {
		expect(documentLedger().toRecord()).toBeUndefined();
	});

	it('records one act per document, in run order, with what was left unchecked', () => {
		const ledger = documentLedger();
		ledger.recordDocument('Schema', { elapsedMs: 38 * MIN, tasksCompleted: 12, undoneTasks: [] });
		ledger.recordDocument('Release', {
			elapsedMs: 20 * MIN,
			tasksCompleted: 3,
			undoneTasks: ['Publish the changelog'],
		});
		expect(ledger.toRecord()).toEqual({
			kind: 'spec-driven',
			title: 'Ship the Billing API',
			agentType: 'claude-code',
			folderPath: '/repo/.maestro/playbooks',
			acts: [
				{ name: 'Schema', elapsedMs: 38 * MIN, tasksCompleted: 12, tasksTotal: 12 },
				{
					name: 'Release',
					elapsedMs: 20 * MIN,
					tasksCompleted: 3,
					tasksTotal: 4,
					undoneTasks: ['Publish the changelog'],
				},
			],
		});
	});

	it('merges a document worked again in a loop into its one act', () => {
		const ledger = documentLedger();
		ledger.recordDocument('Tests', {
			elapsedMs: 10 * MIN,
			tasksCompleted: 2,
			undoneTasks: ['a', 'b'],
		});
		ledger.recordDocument('Tests', { elapsedMs: 5 * MIN, tasksCompleted: 2, undoneTasks: [] });
		const [act] = ledger.toRecord()!.acts;
		expect(act).toEqual({ name: 'Tests', elapsedMs: 15 * MIN, tasksCompleted: 4, tasksTotal: 4 });
	});

	it('caps the stored undone tasks and the stored acts', () => {
		const ledger = documentLedger();
		const many = Array.from({ length: MAX_UNDONE_TASKS + 3 }, (_, i) => `task ${i}`);
		ledger.recordDocument('Doc 0', { elapsedMs: 1, tasksCompleted: 0, undoneTasks: many });
		for (let i = 1; i < MAX_PROGRAMME_ACTS + 2; i++) {
			ledger.recordDocument(`Doc ${i}`, { elapsedMs: 1, tasksCompleted: 1, undoneTasks: [] });
		}
		const record = ledger.toRecord()!;
		expect(record.acts[0].undoneTasks).toHaveLength(MAX_UNDONE_TASKS);
		// The total still counts every unchecked task, not just the stored names.
		expect(record.acts[0].tasksTotal).toBe(many.length);
		expect(record.acts).toHaveLength(MAX_PROGRAMME_ACTS);
		expect(record.omittedActs).toBe(2);
	});

	it('records a goal pass per iteration with its progress, clamped to 0-100', () => {
		const ledger = createAutoRunProgrammeLedger({
			kind: 'goal-driven',
			title: 'Make CI green',
			agentType: 'codex',
		});
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 40.4 });
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 140 });
		expect(ledger.toRecord()!.acts).toEqual([
			{ name: 'Pass 1', elapsedMs: MIN, tasksCompleted: 40, tasksTotal: 100 },
			{ name: 'Pass 2', elapsedMs: MIN, tasksCompleted: 100, tasksTotal: 100 },
		]);
	});
});

describe('buildAutoRunProgramme', () => {
	it('returns null for an entry without a programme (a run from before programmes)', () => {
		expect(buildAutoRunProgramme(entryWith(undefined))).toBeNull();
		expect(
			buildAutoRunProgramme(
				entryWith({ kind: 'spec-driven', title: 'x', agentType: 'claude-code', acts: [] })
			)
		).toBeNull();
	});

	it('prints three acts, names the one undone task, and gives the footer', () => {
		const ledger = documentLedger();
		ledger.recordDocument('Schema', { elapsedMs: 38 * MIN, tasksCompleted: 12, undoneTasks: [] });
		ledger.recordDocument('Endpoints', {
			elapsedMs: 40 * MIN,
			tasksCompleted: 8,
			undoneTasks: [],
		});
		ledger.recordDocument('Release', {
			elapsedMs: 24 * MIN,
			tasksCompleted: 4,
			undoneTasks: ['Publish the changelog'],
		});
		const programme = buildAutoRunProgramme(
			entryWith(ledger.toRecord(), {
				elapsedTimeMs: 102 * MIN,
				usageStats: { totalCostUsd: 6.18 } as HistoryEntry['usageStats'],
			})
		)!;

		expect(programme.title).toBe('Ship the Billing API');
		expect(programme.subtitle).toBe('An Auto Run in three acts');
		expect(programme.acts.map((a) => [a.numeral, a.name, a.tally])).toEqual([
			['I', 'Schema', '12 of 12'],
			['II', 'Endpoints', '8 of 8'],
			['III', 'Release', '4 of 5'],
		]);
		expect(programme.acts[0].time).toBe(formatDurationCompact(38 * MIN));
		expect(programme.undoneLine).toBe(
			'One task in Act III was left undone: "Publish the changelog".'
		);
		expect(programme.conductor).toBe('Claude Code');
		expect(programme.runningTime).toBe(formatDurationCompact(102 * MIN));
		expect(programme.boxOffice).toBe('$6.18');
		expect(programme.tasksRemain).toBe(true);
		expect(programme.remainingDocuments).toEqual(['Release']);
		expect(programme.folderPath).toBe('/repo/.maestro/playbooks');
		expect(programme.sessionId).toBe('agent-1');
	});

	it('prints no undone line and offers no finish when every task is done', () => {
		const ledger = documentLedger();
		ledger.recordDocument('Only', { elapsedMs: MIN, tasksCompleted: 3, undoneTasks: [] });
		const programme = buildAutoRunProgramme(entryWith(ledger.toRecord()))!;
		expect(programme.undoneLine).toBeUndefined();
		expect(programme.tasksRemain).toBe(false);
		expect(programme.remainingDocuments).toEqual([]);
		expect(programme.subtitle).toBe('An Auto Run in one act');
	});

	it('names the count and the first undone task when several are left', () => {
		const ledger = documentLedger();
		ledger.recordDocument('Done', { elapsedMs: MIN, tasksCompleted: 2, undoneTasks: [] });
		ledger.recordDocument('Half', {
			elapsedMs: MIN,
			tasksCompleted: 1,
			undoneTasks: ['Wire the webhook', 'Write the docs'],
		});
		ledger.recordDocument('Late', { elapsedMs: MIN, tasksCompleted: 0, undoneTasks: ['Ship'] });
		const programme = buildAutoRunProgramme(entryWith(ledger.toRecord()))!;
		expect(programme.undoneLine).toBe(
			'Three tasks were left undone, the first in Act II: "Wire the webhook".'
		);
		expect(programme.remainingDocuments).toEqual(['Half', 'Late']);
	});

	it('omits the box office when the cost is unknown or zero', () => {
		const ledger = documentLedger();
		ledger.recordDocument('Only', { elapsedMs: MIN, tasksCompleted: 1, undoneTasks: [] });
		const record = ledger.toRecord();
		expect(buildAutoRunProgramme(entryWith(record))!.boxOffice).toBeUndefined();
		expect(
			buildAutoRunProgramme(
				entryWith(record, { usageStats: { totalCostUsd: 0 } as HistoryEntry['usageStats'] })
			)!.boxOffice
		).toBeUndefined();
	});

	it('prints a goal run as passes, says where the goal stopped, and never offers finish', () => {
		const ledger = createAutoRunProgrammeLedger({
			kind: 'goal-driven',
			title: 'Make CI green',
			agentType: 'codex',
		});
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 30 });
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 80 });
		const programme = buildAutoRunProgramme(entryWith(ledger.toRecord()))!;
		expect(programme.acts.map((a) => [a.numeral, a.name, a.tally])).toEqual([
			['I', 'Pass 1', '30%'],
			['II', 'Pass 2', '80%'],
		]);
		expect(programme.undoneLine).toBe('The goal stopped at 80%.');
		expect(programme.tasksCompleted).toBe(80);
		expect(programme.tasksTotal).toBe(100);
		expect(programme.tasksRemain).toBe(false);
		expect(programme.remainingDocuments).toEqual([]);
	});

	it('counts the acts the record could not store in the subtitle', () => {
		const programme = buildAutoRunProgramme(
			entryWith({
				kind: 'spec-driven',
				title: 'Big',
				agentType: 'claude-code',
				acts: [{ name: 'A', elapsedMs: 1, tasksCompleted: 1, tasksTotal: 1 }],
				omittedActs: 20,
			})
		)!;
		expect(programme.omittedActs).toBe(20);
		expect(programme.subtitle).toBe('An Auto Run in 21 acts');
	});
});

describe('programme helpers', () => {
	it('writes roman numerals for every act a record can hold', () => {
		expect([1, 3, 4, 9, 14, 40, 99, 100].map(toRomanNumeral)).toEqual([
			'I',
			'III',
			'IV',
			'IX',
			'XIV',
			'XL',
			'XCIX',
			'C',
		]);
	});

	it('finds the newest entry with a programme, whatever the order', () => {
		const record: AutoRunProgrammeRecord = {
			kind: 'spec-driven',
			title: 't',
			agentType: 'claude-code',
			acts: [{ name: 'A', elapsedMs: 1, tasksCompleted: 1, tasksTotal: 1 }],
		};
		const older = entryWith(record, { id: 'old', timestamp: 1 });
		const newer = entryWith(record, { id: 'new', timestamp: 5 });
		const plain = entryWith(undefined, { id: 'plain', timestamp: 9 });
		expect(findLatestProgrammeEntry([older, plain, newer])?.id).toBe('new');
		expect(findLatestProgrammeEntry([plain])).toBeUndefined();
		expect(hasAutoRunProgramme(plain)).toBe(false);
		expect(hasAutoRunProgramme(older)).toBe(true);
	});

	it('names the saved image after the title', () => {
		expect(programmeImageFileName({ title: 'Ship the Billing API!' })).toBe(
			'maestro-programme-ship-the-billing-api.png'
		);
		expect(programmeImageFileName({ title: '***' })).toBe('maestro-programme.png');
	});
});
