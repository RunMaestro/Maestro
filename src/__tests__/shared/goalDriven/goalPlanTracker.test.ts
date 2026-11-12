/**
 * @file goalPlanTracker.test.ts
 * @description Tests for the Plan Doc file lifecycle shared by both goal
 * runners (src/shared/goalDriven/goalPlanTracker.ts), driven through an
 * in-memory port: create, read the human's edits at each boundary, merge the
 * agent's plan block, stamp the final status, and fall back to the in-memory
 * copy when the file cannot be read or written.
 */

import { describe, it, expect, vi } from 'vitest';
import { parseGoalMarkers } from '../../../shared/goalDriven/goalMarkers';
import { parseGoalPlanDoc } from '../../../shared/goalDriven/goalPlan';
import { openGoalPlan, type GoalPlanFilePort } from '../../../shared/goalDriven/goalPlanTracker';
import type { GoalRunConfig } from '../../../shared/goalDriven/types';

const CONFIG: GoalRunConfig = {
	goal: 'Ship it',
	exitCriteria: 'Tests pass.',
	maxIterations: 5,
};

// Local noon, so the file name's local calendar day is the 12th everywhere.
const NOW = new Date(2026, 10, 12, 12, 0, 0);
const PATH = 'Goals/2026-11-12-ship-it.plan.md';

/** An in-memory Auto Run folder. `fail` makes the named operations throw. */
function memoryPort(initial: Record<string, string> = {}) {
	const files = new Map(Object.entries(initial));
	const fail = { list: false, read: false, write: false };
	const port: GoalPlanFilePort = {
		list: vi.fn(async () => {
			if (fail.list) throw new Error('list failed');
			return [...files.keys()];
		}),
		read: vi.fn(async (relPath: string) => {
			if (fail.read) throw new Error('read failed');
			return files.get(relPath) ?? null;
		}),
		write: vi.fn(async (relPath: string, text: string) => {
			if (fail.write) throw new Error('write failed');
			files.set(relPath, text);
		}),
	};
	return { port, files, fail };
}

async function open(port: GoalPlanFilePort, log = { warn: vi.fn() }) {
	return openGoalPlan({ port, config: CONFIG, runId: 'run-1', folderPath: '/auto', now: NOW, log });
}

function end(tracker: Awaited<ReturnType<typeof open>>, agentText: string, iteration: number) {
	return tracker.end({ agentText, iteration, markers: parseGoalMarkers(agentText), now: NOW });
}

describe('openGoalPlan', () => {
	it('creates the Plan Doc at Goals/<date>-<slug>.plan.md under the Auto Run folder', async () => {
		const { port, files } = memoryPort();
		const tracker = await open(port);
		expect(tracker.relPath).toBe(PATH);
		expect(tracker.absPath).toBe(`/auto/${PATH}`);
		const doc = parseGoalPlanDoc(files.get(PATH)!);
		expect(doc.goal).toBe('Ship it');
		expect(doc.frontMatter).toMatchObject({ goalRun: 'run-1', status: 'running', iteration: 0 });
	});

	it('never overwrites an older run with the same name', async () => {
		const { port, files } = memoryPort({ [PATH]: 'old run' });
		const tracker = await open(port);
		expect(tracker.relPath).toBe('Goals/2026-11-12-ship-it-2.plan.md');
		expect(files.get(PATH)).toBe('old run');
	});

	it('uses the base name when the folder cannot be listed', async () => {
		const { port, fail } = memoryPort();
		fail.list = true;
		const log = { warn: vi.fn() };
		const tracker = await open(port, log);
		expect(tracker.relPath).toBe(PATH);
		expect(log.warn).toHaveBeenCalled();
	});
});

describe('GoalPlanTracker iteration cycle', () => {
	it('picks up a human edit at the next boundary and merges the agent plan', async () => {
		const { port, files } = memoryPort();
		const tracker = await open(port);

		const turn1 = await tracker.begin();
		expect(turn1.effectiveConfig).toEqual(CONFIG);
		expect(turn1.goalEdited).toBe(false);
		const end1 = await end(
			tracker,
			'<!-- maestro:progress 20 | started -->\n<!-- maestro:plan -->\n- [ ] Write code\n<!-- /maestro:plan -->',
			1
		);
		expect(end1.planProgress).toEqual({ checked: 0, total: 1 });

		// The human adds a step and lowers the cap between iterations.
		files.set(
			PATH,
			files
				.get(PATH)!
				.replace('max-iterations: 5', 'max-iterations: 2')
				.replace(/(## Plan\n[^\n]*\n)/, '$1- [ ] Human step\n')
		);

		const turn2 = await tracker.begin();
		expect(turn2.effectiveConfig.maxIterations).toBe(2);
		expect(turn2.body).toContain('Human step');
		expect(turn2.body).toContain('Write code');
		expect(turn2.goalEdited).toBe(false);
		// The new line got an id on disk before the agent runs.
		expect(files.get(PATH)).toMatch(/Human step <!-- id:h\d+/);

		const doc1 = parseGoalPlanDoc(files.get(PATH)!);
		expect(doc1.frontMatter.iteration).toBe(1);
		expect(doc1.frontMatter.progress).toBe(20);
		expect(doc1.iterationLog).toEqual(['it:1 20% started']);
	});

	it('records a conflict and keeps the item when the agent deletes a human step', async () => {
		const { port, files } = memoryPort();
		const tracker = await open(port);
		await tracker.begin();
		await end(tracker, '<!-- maestro:progress 10 -->', 1);
		files.set(PATH, files.get(PATH)!.replace('## Plan', '## Plan\n- [ ] Keep me'));

		await tracker.begin();
		const result = await end(
			tracker,
			'<!-- maestro:progress 30 -->\n<!-- maestro:plan -->\n- [ ] Agent step\n<!-- /maestro:plan -->',
			2
		);
		expect(result.conflicts).toHaveLength(1);
		expect(parseGoalPlanDoc(files.get(PATH)!).items.map((item) => item.text)).toContain('Keep me');
	});

	it('reports a Goal edit once, at the boundary it appears', async () => {
		const { port, files } = memoryPort();
		const tracker = await open(port);
		await tracker.begin();
		await end(tracker, '<!-- maestro:progress 10 -->', 1);
		files.set(PATH, files.get(PATH)!.replace('## Goal\nShip it', '## Goal\nShip it twice'));

		const turn2 = await tracker.begin();
		expect(turn2.goalEdited).toBe(true);
		expect(turn2.effectiveConfig.goal).toBe('Ship it twice');
		await end(tracker, '<!-- maestro:progress 5 -->', 2);
		expect((await tracker.begin()).goalEdited).toBe(false);
	});

	it('warns and keeps the Plan when the agent sends no plan block', async () => {
		const { port } = memoryPort();
		const tracker = await open(port);
		await tracker.begin();
		const result = await end(tracker, '<!-- maestro:progress 10 -->', 1);
		expect(result.conflicts).toEqual([]);
		expect(result.warnings.join(' ')).toContain('no readable maestro:plan block');
	});

	it('finishes with the exit status and keeps human edits', async () => {
		const { port, files } = memoryPort();
		const tracker = await open(port);
		await tracker.begin();
		await end(tracker, '<!-- maestro:progress 100 -->', 1);
		files.set(PATH, files.get(PATH)!.replace('## Conductor Notes', '## Conductor Notes\nNice.'));
		await tracker.finish('completed', NOW);
		const doc = parseGoalPlanDoc(files.get(PATH)!);
		expect(doc.frontMatter.status).toBe('done');
		expect(doc.conductorNotes).toBe('Nice.');
	});
});

describe('GoalPlanTracker file failures never fail the run', () => {
	it('falls back to the in-memory copy when every read and write fails', async () => {
		const { port, fail } = memoryPort();
		fail.read = true;
		fail.write = true;
		const log = { warn: vi.fn() };
		const tracker = await open(port, log);

		const turn = await tracker.begin();
		expect(turn.effectiveConfig).toEqual(CONFIG);
		await end(
			tracker,
			'<!-- maestro:progress 40 -->\n<!-- maestro:plan -->\n- [ ] Step\n<!-- /maestro:plan -->',
			1
		);
		const next = await tracker.begin();
		// The in-memory copy carries the merged plan into the next prompt.
		expect(next.body).toContain('Step');
		await expect(tracker.finish('stalled', NOW)).resolves.toBeUndefined();
		expect(log.warn).toHaveBeenCalled();
	});

	it('recreates a Plan Doc the human deleted mid-run', async () => {
		const { port, files } = memoryPort();
		const tracker = await open(port);
		await tracker.begin();
		await end(tracker, '<!-- maestro:progress 10 -->', 1);
		files.delete(PATH);

		const turn = await tracker.begin();
		expect(turn.effectiveConfig).toEqual(CONFIG);
		await end(tracker, '<!-- maestro:progress 20 -->', 2);
		expect(parseGoalPlanDoc(files.get(PATH)!).iterationLog).toEqual(['it:1 10%', 'it:2 20%']);
	});
});
