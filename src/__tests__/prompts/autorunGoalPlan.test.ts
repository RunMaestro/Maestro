/**
 * Integrity check for the Plan Doc briefing in src/prompts/autorun-goal.md.
 *
 * The goal runner injects the live Plan Doc as {{GOAL_PLAN}} and reads the
 * agent's proposed Plan back out of a `<!-- maestro:plan -->` block. This test
 * is the tripwire for an edit that drops the injection, stops telling the
 * agent the file is read-only, or ships an example block the engine's own
 * parser cannot read.
 */

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { parsePlanMarker } from '../../shared/goalDriven/goalPlan';

const PROMPT_PATH = path.join(__dirname, '../../prompts/autorun-goal.md');
// A Windows checkout gives the file CRLF line endings.
const prompt = readFileSync(PROMPT_PATH, 'utf-8').replace(/\r\n/g, '\n');

describe('autorun-goal.md Plan Doc briefing', () => {
	test('injects the Plan Doc after the goal and before the handoff', () => {
		const goal = prompt.indexOf('{{GOAL_EXIT_CRITERIA}}');
		const plan = prompt.indexOf('{{GOAL_PLAN}}');
		const handoff = prompt.indexOf('{{PREDECESSOR_HANDOFF}}');
		expect(goal).toBeGreaterThan(-1);
		expect(plan).toBeGreaterThan(goal);
		expect(handoff).toBeGreaterThan(plan);
	});

	test('ranks the Plan Doc above the handoff note', () => {
		expect(prompt).toContain(
			'Treat the Plan Doc below as the current truth; it overrides anything in the handoff note.'
		);
	});

	test('names the Plan Doc path as read-only for the agent', () => {
		expect(prompt).toContain('`{{GOAL_PLAN_PATH}}`');
		expect(prompt).toContain('**read-only for you**');
	});

	test('the plan step sits in How Goal-Driven Mode Works before the progress step', () => {
		const section = prompt.indexOf('## How Goal-Driven Mode Works');
		const planStep = prompt.indexOf('**Propose the updated plan.**');
		const progressStep = prompt.indexOf('**Report your progress honestly (REQUIRED).**');
		expect(section).toBeGreaterThan(-1);
		expect(planStep).toBeGreaterThan(section);
		expect(progressStep).toBeGreaterThan(planStep);
	});

	test('states the ownership rules the merge enforces', () => {
		expect(prompt).toContain('Keep every existing `id:` comment');
		expect(prompt).toContain('Use `id:new` for each item you add.');
		expect(prompt).toContain('Never remove or reword an item marked `by:human`.');
		expect(prompt).toContain('`## Conductor Notes`');
	});

	test('the example plan block parses with the engine parser', () => {
		const items = parsePlanMarker(prompt, ['a1', 'a2', 'h1']);
		expect(items).not.toBeNull();
		expect(items!.map((item) => [item.id, item.checked, item.depth, item.author])).toEqual([
			['a1', true, 0, 'agent'],
			['a2', false, 0, 'agent'],
			['a3', false, 1, 'agent'],
			['h1', false, 0, 'human'],
		]);
	});

	test('the steering step points at the deadlock step by its number', () => {
		const deadlockStep = prompt.match(
			/^(\d+)\. \*\*Declare a deadlock only for a true blocker\.\*\*/m
		);
		expect(deadlockStep).not.toBeNull();
		expect(prompt).toContain(`the deadlock marker from step ${deadlockStep![1]}`);
	});
});
