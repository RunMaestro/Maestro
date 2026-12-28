/**
 * Tests for shared/autoRunProgramme.ts: the record the runners write and the
 * programme every surface (modal, PNG, `maestro-cli autorun programme`) reads.
 */

import { describe, it, expect } from 'vitest';
import {
	MAX_ACT_HIGHLIGHTS,
	MAX_PROGRAMME_ACTS,
	MAX_UNDONE_TASKS,
	buildAutoRunProgramme,
	createAutoRunProgrammeLedger,
	findLatestProgrammeEntry,
	hasAutoRunProgramme,
	programmeAgentLine,
	programmeHeadline,
	programmeImageFileName,
	programmeProse,
	programmeRunWindow,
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

	it("keeps each act's heading and the summaries of the tasks it finished", () => {
		const ledger = documentLedger();
		ledger.recordDocument('Phase-01', {
			elapsedMs: MIN,
			tasksCompleted: 2,
			undoneTasks: [],
			heading: '  Schema First  ',
			highlights: ['Added the users table.', '  ', 'Added the orders table.'],
		});
		expect(ledger.toRecord()!.acts[0]).toMatchObject({
			heading: 'Schema First',
			highlights: ['Added the users table.', 'Added the orders table.'],
		});
	});

	it('keeps how a long act opened and how it ended when it finished many tasks', () => {
		const ledger = documentLedger();
		const summaries = Array.from({ length: 5 }, (_, i) => `Task ${i + 1} done.`);
		ledger.recordDocument('Loop', {
			elapsedMs: 1,
			tasksCompleted: 5,
			undoneTasks: ['next'],
			highlights: summaries,
		});
		// The same document again in a loop: its summaries follow the first pass's.
		ledger.recordDocument('Loop', {
			elapsedMs: 1,
			tasksCompleted: 1,
			undoneTasks: [],
			heading: 'Loop, renamed',
			highlights: ['Task 6 done.'],
		});
		const [act] = ledger.toRecord()!.acts;
		expect(act.highlights).toHaveLength(MAX_ACT_HIGHLIGHTS);
		expect(act.highlights).toEqual([
			'Task 1 done.',
			'Task 2 done.',
			'Task 5 done.',
			'Task 6 done.',
		]);
		expect(act.heading).toBe('Loop, renamed');
	});

	it("keeps a goal pass's synopsis as its highlight", () => {
		const ledger = createAutoRunProgrammeLedger({
			kind: 'goal-driven',
			title: 'Make CI green',
			agentType: 'codex',
		});
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 50, highlight: 'Fixed the flaky test.' });
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 60 });
		const [first, second] = ledger.toRecord()!.acts;
		expect(first.highlights).toEqual(['Fixed the flaky test.']);
		expect(second.highlights).toBeUndefined();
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
			'One task in Act III was left undone: “Publish the changelog”'
		);
		// No agent name recorded or given: the provider stands in as the Conductor.
		expect(programme.conductor).toBe('Claude Code');
		expect(programme.provider).toBe('Claude Code');
		expect(programme.agentName).toBeUndefined();
		expect(programme.outcome).toBe('incomplete');
		expect(programme.runningTime).toBe(formatDurationCompact(102 * MIN));
		expect(programme.boxOffice).toBe('$6.18');
		expect(programme.tasksRemain).toBe(true);
		expect(programme.remainingDocuments).toEqual(['Release']);
		expect(programme.folderPath).toBe('/repo/.maestro/playbooks');
		expect(programme.sessionId).toBe('agent-1');
	});

	it('fits acts recorded longer than the run inside its running time (Bench-Lab)', () => {
		// Recorded before acts read the run's clock: Act II counted ~10h parked on
		// a usage limit, so the acts (14h 6m) outgrew the 4h 4m run.
		const ledger = documentLedger();
		ledger.recordDocument('Setup', { elapsedMs: 58 * MIN, tasksCompleted: 5, undoneTasks: [] });
		ledger.recordDocument('Bench', { elapsedMs: 786 * MIN, tasksCompleted: 9, undoneTasks: [] });
		ledger.recordDocument('Report', { elapsedMs: 2 * MIN, tasksCompleted: 1, undoneTasks: [] });
		const programme = buildAutoRunProgramme(
			entryWith(ledger.toRecord(), { elapsedTimeMs: 244 * MIN })
		)!;

		expect(programme.acts.map((a) => a.time)).toEqual(['58m', '3h 4m', '2m']);
		const actsMs = programme.acts.reduce((sum, a) => sum + a.elapsedMs, 0);
		expect(actsMs).toBeLessThanOrEqual(programme.runningTimeMs);
		expect(programme.runningTime).toBe('4h 4m');
	});

	it('holds every swollen act under one ceiling and leaves acts that fit untouched', () => {
		const ledger = documentLedger();
		ledger.recordDocument('A', { elapsedMs: 300 * MIN, tasksCompleted: 1, undoneTasks: [] });
		ledger.recordDocument('B', { elapsedMs: 10 * MIN, tasksCompleted: 1, undoneTasks: [] });
		ledger.recordDocument('C', { elapsedMs: 200 * MIN, tasksCompleted: 1, undoneTasks: [] });
		const swollen = buildAutoRunProgramme(
			entryWith(ledger.toRecord(), { elapsedTimeMs: 110 * MIN })
		)!;
		expect(swollen.acts.map((a) => a.elapsedMs)).toEqual([50 * MIN, 10 * MIN, 50 * MIN]);

		const fits = buildAutoRunProgramme(entryWith(ledger.toRecord(), { elapsedTimeMs: 600 * MIN }))!;
		expect(fits.acts.map((a) => a.elapsedMs)).toEqual([300 * MIN, 10 * MIN, 200 * MIN]);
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
			'Three tasks were left undone, the first in Act II: “Wire the webhook”'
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

/** A document run that only knew its Auto Run folder, as runs without a playbook name do. */
function folderRecord(acts: AutoRunProgrammeRecord['acts']): AutoRunProgrammeRecord {
	return {
		kind: 'spec-driven',
		title: 'playbooks',
		agentType: 'codex',
		folderPath: '/repo/.maestro/playbooks',
		acts,
	};
}

const actRecord = (
	name: string,
	over: Partial<AutoRunProgrammeRecord['acts'][number]> = {}
): AutoRunProgrammeRecord['acts'][number] => ({
	name,
	elapsedMs: MIN,
	tasksCompleted: 1,
	tasksTotal: 1,
	...over,
});

describe('programme title and act names', () => {
	it('names a folder-only run after the subfolder its documents share', () => {
		const programme = buildAutoRunProgramme(
			entryWith(
				folderRecord([
					actRecord('2026-12-14-Bench-Coverage-Deepening/BENCH-COVERAGE-01'),
					actRecord('2026-12-14-Bench-Coverage-Deepening/BENCH-COVERAGE-02'),
				])
			)
		)!;
		expect(programme.title).toBe('Bench Coverage Deepening');
		// Without a heading an act is billed by its file name; the record name stays for actions.
		expect(programme.acts[0].name).toBe('BENCH-COVERAGE-01');
		expect(programme.acts[0].document).toBe(
			'2026-12-14-Bench-Coverage-Deepening/BENCH-COVERAGE-01'
		);
	});

	it("names a one-document run after the document's heading, markdown dropped", () => {
		const programme = buildAutoRunProgramme(
			entryWith(
				folderRecord([
					actRecord('SEO-WEEKLY-01', { heading: 'SEO Weekly: research, draft, **stage**' }),
				])
			)
		)!;
		expect(programme.title).toBe('SEO Weekly: research, draft, stage');
		expect(programme.acts[0].name).toBe('SEO Weekly: research, draft, stage');
	});

	it('names top-level documents by the stem they share, without the running number', () => {
		const programme = buildAutoRunProgramme(
			entryWith(
				folderRecord([actRecord('PERSHING-GROUNDWORK-01'), actRecord('PERSHING-GROUNDWORK-02')])
			)
		)!;
		expect(programme.title).toBe('Pershing Groundwork');
	});

	it('bills unrelated documents by name when they share nothing', () => {
		const programme = buildAutoRunProgramme(
			entryWith(folderRecord([actRecord('setup'), actRecord('Deploy', { heading: 'Ship it' })]))
		)!;
		expect(programme.title).toBe('setup and Ship it');
	});

	it('keeps a playbook name and a goal as given', () => {
		const named = buildAutoRunProgramme(
			entryWith({ ...folderRecord([actRecord('2026-01-01-X/DOC-01')]), title: 'Billing API' })
		)!;
		expect(named.title).toBe('Billing API');
		const goal = buildAutoRunProgramme(
			entryWith({
				kind: 'goal-driven',
				title: 'playbooks',
				agentType: 'codex',
				folderPath: '/repo/playbooks',
				acts: [actRecord('Pass 1', { tasksCompleted: 40, tasksTotal: 100 })],
			})
		)!;
		expect(goal.title).toBe('playbooks');
	});
});

describe('programme notes', () => {
	it('quotes the first and last summary per act, trimmed of the check-off boilerplate', () => {
		const programme = buildAutoRunProgramme(
			entryWith(
				folderRecord([
					actRecord('A', {
						tasksCompleted: 5,
						tasksTotal: 5,
						highlights: [
							'Documented the B012 scoring deep dive in [B012.md](/Users/me/repo/notes/B012.md) and checked off its playbook task.',
							'Wrote the B013 deep dive, then marked the task complete.',
							'Documented `B014` at revision e5d7aa02c4c0c29a90e4789034b45e0cb7488e89',
						],
					}),
					actRecord('B'),
					actRecord('C', { highlights: ['[C] Task completed'] }),
				])
			)
		)!;
		expect(programme.notes).toEqual([
			{
				act: 'Act I',
				text: 'Documented the B012 scoring deep dive in B012.md. Documented B014 at revision e5d7aa0. Three further tasks besides.',
			},
		]);
	});

	it('speaks for a goal run as a whole, from its passes', () => {
		const programme = buildAutoRunProgramme(
			entryWith({
				kind: 'goal-driven',
				title: 'Make CI green',
				agentType: 'codex',
				acts: [
					actRecord('Pass 1', { tasksCompleted: 40, tasksTotal: 100, highlights: ['Fixed lint.'] }),
					actRecord('Pass 2', { tasksCompleted: 90, tasksTotal: 100, highlights: ['Fixed tests'] }),
				],
			})
		)!;
		expect(programme.notes).toEqual([{ text: 'Fixed lint. Fixed tests.' }]);
	});

	it("reads an older run's notes from its own turns in History", () => {
		const finalEntry = entryWith(
			folderRecord([actRecord('DOC-01', { tasksCompleted: 4, tasksTotal: 4 })]),
			{ id: 'final', timestamp: 100 * MIN, elapsedTimeMs: 30 * MIN }
		);
		const turn = (id: string, minute: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
			id,
			type: 'AUTO',
			timestamp: minute * MIN,
			summary: `Did ${id}.`,
			projectPath: '/repo',
			sessionId: 'agent-1',
			success: true,
			completedTaskCount: 1,
			...over,
		});
		const runEntries: HistoryEntry[] = [
			finalEntry,
			// An earlier run of the same agent ends the search.
			entryWith(folderRecord([actRecord('OLD')]), { id: 'earlier-run', timestamp: 60 * MIN }),
			turn('before-earlier-run', 59),
			turn('first', 75),
			turn('user-turn', 76, { type: 'USER', completedTaskCount: undefined }),
			turn('failed', 77, { success: false }),
			turn('loop-summary', 78, { completedTaskCount: undefined }),
			turn('other-agent', 79, { sessionId: 'agent-2' }),
			turn('second', 80),
			turn('last', 95),
			turn('after', 101),
		];
		const programme = buildAutoRunProgramme(finalEntry, runEntries)!;
		expect(programme.notes).toEqual([
			{ text: 'Did first. Did second. Did last. One further task besides.' },
		]);
		// Recorded highlights win over History.
		const recorded = buildAutoRunProgramme(
			entryWith(folderRecord([actRecord('DOC-01', { highlights: ['Kept.'] })]), {
				timestamp: 100 * MIN,
			}),
			runEntries
		)!;
		expect(recorded.notes).toEqual([{ act: 'Act I', text: 'Kept.' }]);
	});

	it('cleans the undone task it names: no markdown, no long hash, no open aside', () => {
		const programme = buildAutoRunProgramme(
			entryWith(
				folderRecord([
					actRecord('DOC-01', {
						tasksCompleted: 0,
						tasksTotal: 2,
						undoneTasks: [
							'Deep-dive `H028` at frozen revision `e5d7aa02c4c0c29a90e4789034b45e0cb7488e89` (current snapshot: operator notes and more words to cut here)',
						],
					}),
				])
			)
		)!;
		expect(programme.undoneLine).toBe(
			'Two tasks were left undone, the first in Act I: “Deep-dive H028 at frozen revision e5d7aa0…”'
		);
	});
});

describe('the Conductor and the outcome', () => {
	function finishedLedger(agentName?: string, left = 0) {
		const ledger = createAutoRunProgrammeLedger({
			kind: 'spec-driven',
			title: 'Ship it',
			agentType: 'claude-code',
			...(agentName !== undefined ? { agentName } : {}),
		});
		ledger.recordDocument('Plan', {
			elapsedMs: MIN,
			tasksCompleted: 2,
			undoneTasks: Array.from({ length: left }, (_, i) => `Task ${i}`),
		});
		return ledger.toRecord();
	}

	it("records the agent's name, and leaves a blank one out", () => {
		expect(finishedLedger('Ped-Proxmox')?.agentName).toBe('Ped-Proxmox');
		expect(finishedLedger('   ')).not.toHaveProperty('agentName');
	});

	it("names the agent as the Conductor: the recorded name first, then the caller's", () => {
		const recorded = buildAutoRunProgramme(entryWith(finishedLedger('Ped-Proxmox')), [], {
			agentName: 'Renamed',
		})!;
		expect(recorded.conductor).toBe('Ped-Proxmox');
		expect(recorded.agentName).toBe('Ped-Proxmox');
		expect(recorded.provider).toBe('Claude Code');

		const older = buildAutoRunProgramme(entryWith(finishedLedger()), [], { agentName: 'Renamed' })!;
		expect(older.conductor).toBe('Renamed');
		expect(programmeAgentLine(older)).toBe('on Renamed');
		expect(programmeAgentLine(buildAutoRunProgramme(entryWith(finishedLedger()))!)).toBeNull();
	});

	it('reads how the run ended from its tasks and its History entry', () => {
		const done = buildAutoRunProgramme(entryWith(finishedLedger()))!;
		expect(done.outcome).toBe('complete');
		expect(programmeHeadline(done)).toBe('Auto Run complete');

		const left = buildAutoRunProgramme(entryWith(finishedLedger(undefined, 3)))!;
		expect(left.outcome).toBe('incomplete');
		expect(programmeHeadline(left)).toBe('Auto Run stopped - 3 tasks left');

		const stopped = buildAutoRunProgramme(
			entryWith(finishedLedger(undefined, 1), { success: false })
		)!;
		expect(stopped.outcome).toBe('failed');
		expect(programmeHeadline(stopped)).toBe('Auto Run aborted - 1 task left');

		const failedClean = buildAutoRunProgramme(entryWith(finishedLedger(), { success: false }))!;
		expect(programmeHeadline(failedClean)).toBe('Auto Run aborted');
	});

	it('gives a goal run its progress, not a task count', () => {
		const ledger = createAutoRunProgrammeLedger({
			kind: 'goal-driven',
			title: 'Make it fast',
			agentType: 'codex',
		});
		ledger.recordGoalPass({ elapsedMs: MIN, progress: 60 });
		const programme = buildAutoRunProgramme(entryWith(ledger.toRecord()))!;
		expect(programme.outcome).toBe('incomplete');
		expect(programmeHeadline(programme)).toBe('Auto Run stopped - goal at 60%');
	});
});

describe('programme helpers', () => {
	it('turns run text into programme prose', () => {
		expect(programmeProse('Edited [`a.ts`](/Users/me/repo/src/a.ts) in ~/x/y/z.md', 80)).toBe(
			'Edited a.ts in z.md'
		);
		// A long number with no letters is not a hash.
		expect(programmeProse('Ran 1234567890123 checks', 80)).toBe('Ran 1234567890123 checks');
	});

	it("bounds a run's own turns by its running time and its acts", () => {
		const entry = entryWith(folderRecord([actRecord('A', { elapsedMs: 50 * MIN })]), {
			timestamp: 100 * MIN,
			elapsedTimeMs: 20 * MIN,
		});
		expect(programmeRunWindow(entry)).toEqual({ sinceMs: 40 * MIN, untilMs: 100 * MIN });
		expect(programmeRunWindow(entryWith(undefined))).toBeNull();
	});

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
