/**
 * @file goalPlanCycle.test.ts
 * @description Tests for the per-iteration Plan Doc cycle shared by both goal
 * runners (src/shared/goalDriven/goalPlanCycle.ts): `beginIteration` reads the
 * effective config from the file, `endIteration` merges the agent's plan
 * block, stamps the front matter and appends the Iteration Log line.
 */

import { describe, it, expect } from 'vitest';
import { evaluateGoalExit } from '../../../shared/goalDriven/goalExitEvaluator';
import { parseGoalMarkers } from '../../../shared/goalDriven/goalMarkers';
import {
	createGoalPlanDoc,
	parseGoalPlanDoc,
	renderGoalPlanDoc,
} from '../../../shared/goalDriven/goalPlan';
import {
	beginIteration,
	endIteration,
	finishGoalPlan,
	formatGoalPlanHistoryLink,
	formatGoalPlanNotes,
	goalPlanFileName,
	goalPlanStatusForExit,
	isGoalPlanPath,
} from '../../../shared/goalDriven/goalPlanCycle';
import type { GoalIterationRecord, GoalRunConfig } from '../../../shared/goalDriven/types';

const CONFIG: GoalRunConfig = {
	goal: 'Move authentication onto the new data layer',
	exitCriteria: 'All auth tests pass against the new data layer.',
	maxIterations: 10,
};

const START = new Date('2026-11-12T15:00:00.000Z');
const LATER = new Date('2026-11-12T15:10:00.000Z');

/** A fresh Plan Doc's text, as the runner writes it at run start. */
function freshText(config: GoalRunConfig = CONFIG): string {
	return renderGoalPlanDoc(createGoalPlanDoc(config, 'run-1', START));
}

/** Run `endIteration` with the markers parsed from `agentText`. */
function finish(
	base: ReturnType<typeof beginIteration>['base'],
	oursText: string,
	agentText: string,
	iteration: number
) {
	return endIteration({
		base,
		oursText,
		agentText,
		iteration,
		markers: parseGoalMarkers(agentText),
		now: LATER,
	});
}

function record(iteration: number, progress: number): GoalIterationRecord {
	return {
		iteration,
		progress,
		rationale: null,
		complete: false,
		deadlock: false,
		deadlockReason: null,
	};
}

describe('beginIteration', () => {
	it('reads the goal, exit criteria and cap from the file', () => {
		const text = freshText()
			.replace(CONFIG.goal, 'Move auth AND billing onto the new data layer')
			.replace(CONFIG.exitCriteria, 'Auth and billing tests pass.')
			.replace('max-iterations: 10', 'max-iterations: 4');
		const { effectiveConfig, base } = beginIteration(text, CONFIG);
		expect(effectiveConfig).toEqual({
			goal: 'Move auth AND billing onto the new data layer',
			exitCriteria: 'Auth and billing tests pass.',
			maxIterations: 4,
		});
		expect(base.goal).toBe('Move auth AND billing onto the new data layer');
	});

	it('reads an explicit max-iterations: null as no cap', () => {
		const text = freshText().replace('max-iterations: 10', 'max-iterations: null');
		expect(beginIteration(text, CONFIG).effectiveConfig.maxIterations).toBeNull();
	});

	it('falls back to the config for an emptied section or a deleted cap', () => {
		const text = freshText()
			.replace(`## Goal\n${CONFIG.goal}`, '## Goal')
			.replace(`## Exit Criteria\n${CONFIG.exitCriteria}`, '## Exit Criteria')
			.replace('max-iterations: 10\n', '');
		expect(beginIteration(text, CONFIG).effectiveConfig).toEqual(CONFIG);
	});

	it('falls back to the config entirely for an empty file', () => {
		expect(beginIteration('', CONFIG).effectiveConfig).toEqual(CONFIG);
	});

	it('returns the canonical text, assigning ids to lines the human typed', () => {
		const fresh = freshText();
		expect(beginIteration(fresh, CONFIG).text).toBe(fresh);

		const typed = fresh.replace('## Plan\n', '## Plan\n- [ ] Keep the public API stable\n');
		const start = beginIteration(typed, CONFIG);
		expect(start.text).not.toBe(typed);
		expect(start.text).toContain('- [ ] Keep the public API stable <!-- id:h1 by:human -->');
		expect(start.base.items.map((item) => item.id)).toEqual(['h1']);
	});
});

describe('endIteration', () => {
	it('merges the plan block and stamps the front matter and log', () => {
		const { base } = beginIteration(freshText(), CONFIG);
		const agentText = [
			'Mapped the flow.',
			'<!-- maestro:plan -->',
			'- [x] Map the current auth flow <!-- id:new -->',
			'- [ ] Migrate the data layer <!-- id:new -->',
			'<!-- /maestro:plan -->',
			'<!-- maestro:progress 20 | auth flow\n  mapped -->',
		].join('\n');
		const end = finish(base, renderGoalPlanDoc(base), agentText, 1);
		expect(end.conflicts).toEqual([]);
		expect(end.warnings).toEqual([]);
		expect(end.planProgress).toEqual({ checked: 1, total: 2 });

		const doc = parseGoalPlanDoc(end.text);
		expect(doc.frontMatter).toEqual({
			goalRun: 'run-1',
			status: 'running',
			iteration: 1,
			maxIterations: 10,
			progress: 20,
			updated: LATER.toISOString(),
		});
		expect(doc.items.map((item) => [item.id, item.text, item.checked, item.iteration])).toEqual([
			['a1', 'Map the current auth flow', true, 1],
			['a2', 'Migrate the data layer', false, 1],
		]);
		expect(doc.iterationLog).toEqual(['it:1 20% auth flow mapped']);
	});

	it('keeps the Plan untouched and warns when there is no plan block', () => {
		const seeded = freshText().replace('## Plan\n', '## Plan\n- [ ] Map the current auth flow\n');
		const { base, text } = beginIteration(seeded, CONFIG);
		const end = finish(base, text, 'No plan this time.\n<!-- maestro:progress 15 -->', 1);
		expect(end.warnings).toHaveLength(1);
		expect(end.warnings[0]).toContain('no readable maestro:plan block');

		const doc = parseGoalPlanDoc(end.text);
		expect(doc.items).toEqual(base.items);
		expect(doc.iterationLog).toEqual(['it:1 15%']);
	});

	it('carries progress forward when the agent reports none', () => {
		const first = beginIteration(freshText(), CONFIG);
		const end1 = finish(first.base, first.text, '<!-- maestro:progress 30 | half -->', 1);
		const second = beginIteration(end1.text, CONFIG);
		const end2 = finish(second.base, second.text, 'Silent iteration.', 2);
		const doc = parseGoalPlanDoc(end2.text);
		expect(doc.frontMatter.progress).toBe(30);
		expect(doc.iterationLog).toEqual(['it:1 30% half', 'it:2 30%']);
	});

	it('stamps done and deadlock from the markers', () => {
		const { base, text } = beginIteration(freshText(), CONFIG);
		expect(
			parseGoalPlanDoc(finish(base, text, '<!-- maestro:goal-complete -->', 1).text).frontMatter
				.status
		).toBe('done');
		expect(
			parseGoalPlanDoc(finish(base, text, '<!-- maestro:deadlock: no creds -->', 1).text)
				.frontMatter.status
		).toBe('deadlock');
	});

	it('overwrites human edits to engine keys but keeps human sections', () => {
		const { base, text } = beginIteration(freshText(), CONFIG);
		const ours = text
			.replace('goal-run: run-1', 'goal-run: tampered')
			.replace('iteration: 0', 'iteration: 99')
			.replace('## Conductor Notes\n', '## Conductor Notes\nPrefer small commits.\n');
		const doc = parseGoalPlanDoc(finish(base, ours, '<!-- maestro:progress 5 -->', 1).text);
		expect(doc.frontMatter.goalRun).toBe('run-1');
		expect(doc.frontMatter.iteration).toBe(1);
		expect(doc.conductorNotes).toBe('Prefer small commits.');
	});

	it('records a conflict when the agent drops a human item, and keeps it', () => {
		const typed = freshText().replace('## Plan\n', '## Plan\n- [ ] Keep the public API stable\n');
		const { base, text } = beginIteration(typed, CONFIG);
		const end = finish(
			base,
			text,
			'<!-- maestro:plan -->\n- [ ] Migrate <!-- id:new -->\n<!-- /maestro:plan -->',
			1
		);
		expect(end.conflicts.map((conflict) => conflict.id)).toEqual(['h1']);
		expect(end.text).toContain('- [ ] Keep the public API stable <!-- id:h1 by:human -->');
	});
});

describe('a human max-iterations edit mid-run', () => {
	it('lowers the cap at the next iteration boundary and stops the run', () => {
		const history: GoalIterationRecord[] = [];

		// Iteration 1 runs under the configured cap of 10.
		const start1 = beginIteration(freshText(), CONFIG);
		expect(start1.effectiveConfig.maxIterations).toBe(10);

		// While the agent works, the human lowers the cap to 2 in the editor.
		const ours1 = start1.text.replace('max-iterations: 10', 'max-iterations: 2');
		const end1 = finish(start1.base, ours1, '<!-- maestro:progress 20 | started -->', 1);
		history.push(record(1, 20));
		expect(parseGoalPlanDoc(end1.text).frontMatter.maxIterations).toBe(2);

		// Iteration 2 reads the lowered cap; the evaluator stops on it.
		const start2 = beginIteration(end1.text, CONFIG);
		expect(start2.effectiveConfig.maxIterations).toBe(2);
		expect(evaluateGoalExit(history, start2.effectiveConfig)).toEqual({ action: 'continue' });

		finish(start2.base, start2.text, '<!-- maestro:progress 40 | more -->', 2);
		history.push(record(2, 40));
		expect(evaluateGoalExit(history, start2.effectiveConfig)).toMatchObject({
			action: 'stop',
			reason: 'max-iterations',
		});
		// Under the run-start config the same history would have kept going.
		expect(evaluateGoalExit(history, CONFIG)).toEqual({ action: 'continue' });
	});

	it('keeps the cap when the file lost its front matter', () => {
		const { base, text } = beginIteration(freshText(), CONFIG);
		const ours = text.replace(/^---\n[\s\S]*?\n---\n\n/, '');
		const doc = parseGoalPlanDoc(finish(base, ours, '<!-- maestro:progress 5 -->', 1).text);
		expect(doc.frontMatter.maxIterations).toBe(10);
	});
});

describe('beginIteration body', () => {
	it('is the {{GOAL_PLAN}} value: the doc without its front matter', () => {
		const { body, text } = beginIteration(freshText(), CONFIG);
		expect(body.startsWith('## Goal\n')).toBe(true);
		expect(body).not.toContain('goal-run:');
		expect(text.endsWith(body)).toBe(true);
	});
});

describe('goalPlanFileName', () => {
	// Local noon, so the local calendar day is the 12th in every time zone.
	const NOON = new Date(2026, 10, 12, 12, 0, 0);

	it('names the file Goals/<date>-<goal-slug>.plan.md', () => {
		expect(goalPlanFileName('Ship the Auth refactor!', NOON, [])).toBe(
			'Goals/2026-11-12-ship-the-auth-refactor.plan.md'
		);
	});

	it('slugs only the first line and caps it at a word boundary', () => {
		const goal = `${'implement the new data layer for every service '.repeat(3)}\nsecond line`;
		const name = goalPlanFileName(goal, NOON, []);
		const slug = name.replace(/^Goals\/2026-11-12-/, '').replace(/\.plan\.md$/, '');
		expect(slug.length).toBeLessThanOrEqual(48);
		expect(slug.endsWith('-')).toBe(false);
		expect(name).not.toContain('second');
	});

	it('falls back to "goal" when nothing sluggable is left', () => {
		expect(goalPlanFileName('!!!', NOON, [])).toBe('Goals/2026-11-12-goal.plan.md');
	});

	it('adds -2, -3 on a collision and keeps old files (listDocs form, any case)', () => {
		const existing = ['Goals/2026-11-12-ship-it.plan', 'goals/2026-11-12-ship-it-2.PLAN.md'];
		expect(goalPlanFileName('Ship it', NOON, existing)).toBe('Goals/2026-11-12-ship-it-3.plan.md');
	});
});

describe('isGoalPlanPath', () => {
	it('matches Plan Docs with or without .md, in any case', () => {
		expect(isGoalPlanPath('Goals/2026-11-12-ship-it.plan.md')).toBe(true);
		expect(isGoalPlanPath('Goals/2026-11-12-ship-it.plan')).toBe(true);
		expect(isGoalPlanPath('Goals/X.PLAN.MD')).toBe(true);
	});

	it('leaves ordinary playbooks alone', () => {
		expect(isGoalPlanPath('plan')).toBe(false);
		expect(isGoalPlanPath('plan.md')).toBe(false);
		expect(isGoalPlanPath('Goals/planning')).toBe(false);
		expect(isGoalPlanPath('Goals/the-plan-doc.md')).toBe(false);
	});

	it('matches every name goalPlanFileName produces', () => {
		expect(
			isGoalPlanPath(
				goalPlanFileName('Ship it', new Date(2026, 10, 12, 12), ['Goals/2026-11-12-ship-it.plan'])
			)
		).toBe(true);
	});
});

describe('goalPlanStatusForExit', () => {
	it('maps every exit reason to a Plan Doc status', () => {
		expect(goalPlanStatusForExit('completed')).toBe('done');
		expect(goalPlanStatusForExit('deadlock')).toBe('deadlock');
		expect(goalPlanStatusForExit('stalled')).toBe('stalled');
		expect(goalPlanStatusForExit('max-iterations')).toBe('stopped');
		expect(goalPlanStatusForExit('stopped-by-user')).toBe('stopped');
	});
});

describe('finishGoalPlan', () => {
	it('stamps status and updated, and keeps the human edits', () => {
		const edited = freshText().replace('## Plan', '## Plan\n- [ ] Human step');
		const doc = parseGoalPlanDoc(finishGoalPlan(edited, 'done', LATER));
		expect(doc.frontMatter.status).toBe('done');
		expect(doc.frontMatter.updated).toBe(LATER.toISOString());
		expect(doc.items.map((item) => item.text)).toEqual(['Human step']);
	});
});

describe('formatGoalPlanNotes', () => {
	it('is empty when the merge had nothing to report', () => {
		expect(formatGoalPlanNotes([], [])).toBe('');
	});

	it('lists conflicts, then warnings', () => {
		const notes = formatGoalPlanNotes([{ id: 'h1', reason: 'kept' }], ['no plan block']);
		expect(notes).toBe('**Plan Doc**\n\n- Conflict (h1): kept\n- Warning: no plan block');
	});
});

describe('formatGoalPlanHistoryLink', () => {
	it('links the Plan Doc by name with an angle-bracket destination', () => {
		expect(formatGoalPlanHistoryLink('/Users/me/Auto Run/Goals/2026-11-12-auth.plan.md')).toBe(
			'- **Plan Doc:** [2026-11-12-auth.plan.md](</Users/me/Auto Run/Goals/2026-11-12-auth.plan.md>)'
		);
	});

	it('escapes brackets in the link text', () => {
		expect(formatGoalPlanHistoryLink('/a/Goals/x[1].plan.md')).toBe(
			'- **Plan Doc:** [x\\[1\\].plan.md](</a/Goals/x[1].plan.md>)'
		);
	});

	it('writes a path markdown cannot hold as a destination out plain', () => {
		expect(formatGoalPlanHistoryLink('/a/<odd>/Goals/x.plan.md')).toBe(
			'- **Plan Doc:** /a/<odd>/Goals/x.plan.md'
		);
	});
});
