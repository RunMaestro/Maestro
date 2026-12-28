import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { outcomeFor, type OutcomeRow } from '../../../main/pianola/pianola-outcomes';
import { planMarks } from '../../../shared/pianola/plan-marks';
import type { PianolaPlan } from '../../../shared/pianola/pianola-tasks';

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcomes-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const GOAL = 'Fix the export and publish it as 2.4.';
const TASK = 'Repair src/export.ts, then publish 2.4.';
const plan = (prompt = TASK, id = 'p'): PianolaPlan => ({
	id,
	title: 'Export',
	createdAt: 1,
	tasks: [
		{
			id: 't1',
			title: 'x',
			prompt,
			dependsOn: [],
			status: 'running',
			agentId: 'a',
			tabId: 'tab',
		},
	],
});
const user = (text: string, typed?: true | string): OutcomeRow => ({
	source: 'user',
	text,
	...(typed ? { typed } : {}),
});
const says = (text: string): OutcomeRow => ({ source: 'stdout', text });
const ran = (command: string, output: unknown): OutcomeRow => ({
	source: 'tool',
	text: 'Bash',
	metadata: { toolState: { status: 'completed', input: { command }, output } },
});
const saves = (saved: PianolaPlan, verb = 'set'): OutcomeRow =>
	ran(
		`node "$MAESTRO_CLI_JS" pianola plan ${verb} --file plan.json --json`,
		JSON.stringify({ success: true, planId: saved.id, tasks: planMarks(saved) })
	);
const words = (rows: OutcomeRow[], saved = plan(), over = {}, opened = saved.tasks[0].prompt) =>
	outcomeFor(dir, [saved], { agentId: 'a', tabId: 'tab', ...over }, opened, () => [rows]);

describe('the words behind a plan', () => {
	it('are what the person typed for the turn that saved it, and only for its chats', () => {
		const rows = [
			user('Get this done: Deploy the site.', 'Deploy the site.'),
			says('Started, with Web.'),
			user(`Get this done: ${GOAL}`, GOAL),
			saves(plan()),
		];
		expect(words(rows)).toEqual([GOAL]);
		expect(words(rows, plan(), {}, `${TASK}\n\nWhat was learned before: x`)).toEqual([GOAL]);
		expect(words(rows, plan(), { tabId: 'other' })).toEqual([]);
		// Another chat that a changed plan file points at does not start with the task.
		expect(words(rows, plan(), {}, 'Something else')).toEqual([]);
	});

	it('include what Pianola asked back about, and nothing older', () => {
		const rows = [
			user('Deploy the site.', true),
			says('Started.'),
			user('Publish the export.', true),
			says('Which version should it be?'),
			user('2.4', true),
			saves(plan()),
		];
		expect(words(rows)).toEqual(['Publish the export.', '2.4']);
	});

	it('are found however deep a provider nests what the command printed', () => {
		const { metadata } = saves(plan());
		const { output } = (metadata as { toolState: { output: string } }).toolState;
		const nested = { content: [{ type: 'text', text: JSON.stringify({ stdout: output }) }] };
		expect(words([user(GOAL, true), ran('maestro-cli pianola plan set', nested)])).toEqual([GOAL]);
	});
});

describe('nobody else can supply them', () => {
	it('not the command line, a schedule or another agent, whose message has no mark', () => {
		expect(words([user(`Get this done: ${GOAL}`), saves(plan())])).toEqual([]);
	});

	it('not the planner, in the plan, in what it says or in what it runs', () => {
		const planned = plan(`The person said: ${GOAL}`);
		expect(
			words(
				[
					user('Look at the export.', true),
					says(`They typed: ${GOAL}`),
					ran(`echo "${GOAL}"`, GOAL),
					saves(planned),
				],
				planned
			)
		).toEqual(['Look at the export.']);
	});

	it('not a plan that Pianola did not save, also when it reads or lists it', () => {
		const output = JSON.stringify({ planId: 'p', tasks: planMarks(plan()) });
		expect(words([user(GOAL, true)])).toEqual([]);
		expect(words([user(GOAL, true), ran('cat plan.json', output)])).toEqual([]);
		expect(words([user(GOAL, true), ran('maestro-cli pianola plan show p', output)])).toEqual([]);
	});

	it('not a task that was changed since, until Pianola saves it itself', () => {
		const rows = [user(GOAL, true), saves(plan())];
		expect(words(rows)).toEqual([GOAL]);
		const changed = plan('Publish everything.');
		expect(words(rows, changed)).toEqual([]);
		// It revises the task later, in a turn that nobody typed. The outcome is still theirs.
		expect(words([...rows, user('A task failed.'), saves(changed, 'revise')], changed)).toEqual([
			GOAL,
		]);
	});
});

describe('a long plan', () => {
	it('keeps its words when the chat of Pianola has forgotten that turn', () => {
		expect(words([user(GOAL, true), saves(plan())])).toEqual([GOAL]);
		expect(words([])).toEqual([GOAL]);
		// Another plan starts from nothing.
		expect(words([], plan(TASK, 'q'))).toEqual([]);
	});

	it('has none when nothing shows them any more', () => {
		words([user(GOAL, true), saves(plan())]);
		for (const file of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, file), '{broken');
		expect(words([])).toEqual([]);
	});
});
