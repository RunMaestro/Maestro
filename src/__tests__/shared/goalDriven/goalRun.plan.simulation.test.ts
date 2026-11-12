/**
 * Narrative simulation of the live Plan Doc across goal iterations: the
 * prompt the agent reads, the plan block it writes back, and the prompt the
 * next iteration renders from the merged Plan.
 *
 * Each step uses the real pieces: the shipped `autorun-goal.md` template,
 * `substituteTemplateVariables`, `parseGoalMarkers`, `parsePlanMarker` and
 * `mergeGoalPlan`. Only the runner glue (file IO, front matter bookkeeping)
 * is stubbed here; the runners themselves wire it in phase 04.
 *
 * @file src/prompts/autorun-goal.md + src/shared/goalDriven/goalPlan.ts
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { parseGoalMarkers } from '../../../shared/goalDriven/goalMarkers';
import {
	createGoalPlanDoc,
	mergeGoalPlan,
	parseGoalPlanDoc,
	parsePlanMarker,
	renderGoalPlanDoc,
} from '../../../shared/goalDriven/goalPlan';
import type {
	GoalPlanDoc,
	GoalPlanMergeResult,
	GoalRunConfig,
} from '../../../shared/goalDriven/types';
import { substituteTemplateVariables } from '../../../shared/templateVariables';
import type { TemplateContext } from '../../../shared/templateVariables';

// A Windows checkout gives the file CRLF line endings.
const GOAL_PROMPT = readFileSync(
	path.join(__dirname, '../../../prompts/autorun-goal.md'),
	'utf-8'
).replace(/\r\n/g, '\n');

const CONFIG: GoalRunConfig = {
	goal: 'Move authentication onto the new data layer',
	exitCriteria: 'All auth tests pass against the new data layer.',
	maxIterations: 10,
};

const PLAN_PATH = '/Users/dev/playbooks/Goals/2026-11-12-move-auth.plan.md';
const START = new Date('2026-11-12T15:00:00.000Z');

/** The Plan Doc body as `{{GOAL_PLAN}}` carries it: front matter removed. */
function planBody(doc: GoalPlanDoc): string {
	return renderGoalPlanDoc(doc).replace(/^---\n[\s\S]*?\n---\n\n/, '');
}

/** Render the goal prompt for one iteration from the Plan Doc it starts with. */
function renderPrompt(doc: GoalPlanDoc): string {
	const context: TemplateContext = {
		session: { id: 'agent-1', name: 'Goal Agent', toolType: 'claude-code', cwd: '/repo' },
		goal: doc.goal,
		goalExitCriteria: doc.exitCriteria,
		goalPlan: planBody(doc),
		goalPlanPath: PLAN_PATH,
	};
	return substituteTemplateVariables(GOAL_PROMPT, context);
}

/**
 * End one iteration the way the runner will: read the agent's markers and
 * plan block, merge the block into the file the human may have edited, and
 * write the result back as the next iteration's Plan Doc text.
 */
function endIteration(
	base: GoalPlanDoc,
	oursText: string,
	agentText: string,
	iteration: number
): { text: string; merge: GoalPlanMergeResult } {
	const ours = parseGoalPlanDoc(oursText);
	const markers = parseGoalMarkers(agentText);
	const theirs = parsePlanMarker(agentText, [
		...base.items.map((item) => item.id),
		...ours.items.map((item) => item.id),
	]);
	const merge = mergeGoalPlan(base, ours, theirs, { iteration });
	const doc: GoalPlanDoc = {
		...merge.doc,
		frontMatter: {
			...merge.doc.frontMatter,
			iteration,
			progress: markers.progress ?? merge.doc.frontMatter.progress,
		},
	};
	return { text: renderGoalPlanDoc(doc), merge };
}

describe('goal-driven run simulation: the live Plan Doc', () => {
	it('carries the merged plan, human edits included, into the iteration 2 prompt', () => {
		// Iteration 1 starts from a fresh Plan Doc with an empty Plan.
		const base1 = createGoalPlanDoc(CONFIG, 'run-1', START);
		const prompt1 = renderPrompt(base1);
		expect(prompt1).toContain(`## Goal\n${CONFIG.goal}`);
		expect(prompt1).toContain(`The Plan Doc lives at \`${PLAN_PATH}\``);
		expect(prompt1).not.toContain('goal-run: run-1');
		expect(prompt1).not.toContain('{{GOAL_PLAN}}');

		// While the agent works, the conductor adds a step and a note in the editor.
		const oursText1 = renderGoalPlanDoc(base1)
			.replace('## Plan\n', '## Plan\n- [ ] Keep the public API stable\n')
			.replace(
				'## Conductor Notes\n',
				'## Conductor Notes\nRun the auth tests before each commit.\n'
			);

		const agentOutput1 = [
			'Mapped the auth flow and sketched the migration.',
			'<!-- maestro:plan -->',
			'- [x] Map the current auth flow <!-- id:new -->',
			'- [ ] Migrate the data layer <!-- id:new -->',
			'  - [ ] Write the migration test first <!-- id:new -->',
			'<!-- /maestro:plan -->',
			'<!-- maestro:progress 20 | auth flow mapped -->',
		].join('\n');

		const proposed = parsePlanMarker(agentOutput1);
		expect(proposed?.map((item) => [item.id, item.checked, item.depth])).toEqual([
			['a1', true, 0],
			['a2', false, 0],
			['a3', false, 1],
		]);

		const end1 = endIteration(base1, oursText1, agentOutput1, 1);
		expect(end1.merge.conflicts).toEqual([]);
		expect(end1.merge.warnings).toEqual([]);

		// Iteration 2 reads the written file back and renders from it.
		const base2 = parseGoalPlanDoc(end1.text);
		expect(base2.frontMatter.progress).toBe(20);
		const prompt2 = renderPrompt(base2);
		expect(prompt2).toContain('- [x] Map the current auth flow <!-- id:a1 by:agent it:1 -->');
		expect(prompt2).toContain('- [ ] Migrate the data layer <!-- id:a2 by:agent it:1 -->');
		expect(prompt2).toContain(
			'  - [ ] Write the migration test first <!-- id:a3 by:agent it:1 -->'
		);
		expect(prompt2).toContain('- [ ] Keep the public API stable <!-- id:h1 by:human -->');
		expect(prompt2).toContain('## Conductor Notes\nRun the auth tests before each commit.');
		expect(prompt2).not.toContain('goal-run: run-1');
	});

	it('keeps a human item the agent tries to drop, and says so', () => {
		const base1 = createGoalPlanDoc(CONFIG, 'run-2', START);
		const oursText1 = renderGoalPlanDoc(base1).replace(
			'## Plan\n',
			'## Plan\n- [ ] Keep the public API stable\n'
		);
		const end1 = endIteration(
			base1,
			oursText1,
			'<!-- maestro:plan -->\n- [ ] Migrate the data layer <!-- id:new -->\n<!-- /maestro:plan -->\n<!-- maestro:progress 10 | started -->',
			1
		);

		// Iteration 2: the agent lists only its own item, dropping h1.
		const base2 = parseGoalPlanDoc(end1.text);
		const end2 = endIteration(
			base2,
			end1.text,
			'<!-- maestro:plan -->\n- [x] Migrate the data layer <!-- id:a1 -->\n<!-- /maestro:plan -->\n<!-- maestro:progress 60 | data layer migrated -->',
			2
		);
		expect(end2.merge.conflicts.map((conflict) => conflict.id)).toEqual(['h1']);

		const prompt3 = renderPrompt(parseGoalPlanDoc(end2.text));
		expect(prompt3).toContain('- [x] Migrate the data layer <!-- id:a1 by:agent it:1 -->');
		expect(prompt3).toContain('- [ ] Keep the public API stable <!-- id:h1 by:human -->');
	});

	it('leaves the plan unchanged in the next prompt when the agent writes no plan block', () => {
		const base1 = createGoalPlanDoc(CONFIG, 'run-3', START);
		const seeded = parseGoalPlanDoc(
			renderGoalPlanDoc(base1).replace('## Plan\n', '## Plan\n- [ ] Map the current auth flow\n')
		);
		const seededText = renderGoalPlanDoc(seeded);

		const end1 = endIteration(
			seeded,
			seededText,
			'Worked without a plan block.\n<!-- maestro:progress 15 | partial map -->',
			1
		);
		expect(end1.merge.warnings).toHaveLength(1);
		expect(end1.merge.warnings[0]).toContain('no readable maestro:plan block');

		const next = parseGoalPlanDoc(end1.text);
		expect(next.items).toEqual(seeded.items);
		expect(planBody(next)).toBe(planBody(seeded));
	});
});
