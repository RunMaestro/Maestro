/**
 * @file token-trial-tasks.test.ts
 *
 * The tasks of the token savings trial, without a provider: each check accepts
 * the solution and refuses the untouched project and a plausible mistake, each
 * output is of a size the proxy can act on, and a detail a task says is buried
 * really is left out of what the proxy sends on.
 */

import { cpSync, mkdtempSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { createCompressionCache } from '../../../../main/local-models/proxy/compression-cache';
import { compressRequestBody } from '../../../../main/local-models/proxy/compress';
import { FIXTURE_ENV } from '../../../fixtures/token-trial/create-shop';
import {
	answerOf,
	FIXED_COMMANDS,
	FREE_TASKS,
	LONG_SESSIONS,
	TRIAL_TASKS,
} from '../../../fixtures/token-trial/tasks';
import { runProviderCli } from '../../../helpers/providerCli';

/** Above this Claude Code swaps a result for a preview; below the first the proxy leaves it alone. */
const MIN_OUTPUT_CHARS = 4_000;
const MAX_OUTPUT_CHARS = 30_000;

// The commands are POSIX, like the machines the trial runs on.
describe.skipIf(process.platform === 'win32')('token trial tasks', () => {
	let root: string;
	let dir: string;

	beforeEach(() => {
		root = mkdtempSync(path.join(os.tmpdir(), 'token-trial-tasks-'));
		dir = mkdtempSync(path.join(root, 'work-'));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const run = (command: string) =>
		runProviderCli('/bin/sh', ['-c', command], { cwd: dir, env: FIXTURE_ENV, timeoutMs: 20_000 });

	/** What `compress-early` with the retrieve tool sends on for a fresh result. */
	async function sentOn(command: string, output: string): Promise<string> {
		const body = JSON.stringify({
			model: 'claude-opus-5-6',
			messages: [
				{ role: 'user', content: 'go' },
				{
					role: 'assistant',
					content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }],
				},
				{
					role: 'user',
					content: [{ type: 'tool_result', tool_use_id: 't1', content: output }],
				},
			],
		});
		const result = await compressRequestBody('anthropic-messages', body, {
			cache: createCompressionCache({ dir: () => root }),
			early: true,
			recovery: { kind: 'mcp-retrieve-tool' },
		});
		return JSON.parse(result.body).messages[2].content[0].content;
	}

	it('has twelve free tasks, five or more with a buried detail, and twelve sessions of them', () => {
		expect(FREE_TASKS).toHaveLength(12);
		expect(LONG_SESSIONS).toHaveLength(12);
		expect(FREE_TASKS.filter((task) => task.buried).length).toBeGreaterThanOrEqual(5);
		expect(new Set(TRIAL_TASKS.map((task) => task.id)).size).toBe(TRIAL_TASKS.length);
		// `--allowedTools` gets them as one comma list.
		expect(TRIAL_TASKS.flatMap((task) => task.allowedTools).join('')).not.toContain(',');
	});

	describe.each(FREE_TASKS.map((task) => [task.id, task] as const))('%s', (_id, task) => {
		let project: string;
		beforeAll(() => {
			project = mkdtempSync(path.join(os.tmpdir(), 'token-trial-project-'));
			task.setup(project);
		});
		afterAll(() => rmSync(project, { recursive: true, force: true }));
		beforeEach(() => cpSync(project, dir, { recursive: true }));
		const check = (reply: string) => task.check({ dir, replies: [reply], toolCalls: [[]] });

		it('accepts the reference solution', async () => {
			expect(await check(await task.reference(dir))).toBeNull();
		});

		it('refuses the untouched project', async () => {
			expect(await check('Done.')).toEqual(expect.any(String));
		});

		it('refuses a plausible mistake', async () => {
			expect(await check(await task.wrong(dir))).toEqual(expect.any(String));
		});

		it.runIf(task.buried)('needs a detail that the proxy leaves out', async () => {
			const { command, detail } = task.buried!;
			const { code, stdout } = await run(command);
			expect(code).toBe(0);
			expect(stdout).toContain(detail);
			expect(stdout.length).toBeLessThan(MAX_OUTPUT_CHARS);
			const sent = await sentOn(command, stdout);
			expect(sent).toMatch(/\[maestro: .*omitted\]/);
			expect(sent).not.toContain(detail);
		});
	});

	describe.each(LONG_SESSIONS.map((task) => [task.id, task] as const))('%s', (_id, task) => {
		const check = (replies: string[]) =>
			task.check({ dir, replies, toolCalls: replies.map(() => []) });

		it('accepts every step done in turn, and names each one that is not', async () => {
			task.setup(dir);
			const untouched = await check(task.prompts.map(() => 'Done.'));
			expect(untouched?.split('; ')).toHaveLength(task.prompts.length);

			const replies = await task.reference(dir);
			expect(replies).toHaveLength(task.prompts.length);
			expect(await check(replies)).toBeNull();
			expect(await check([...replies.slice(1), replies[0]])).toEqual(expect.any(String));
		});

		it('refuses a wrong answer about the output it read at the start', async () => {
			task.setup(dir);
			expect(await check(await task.wrong(dir))).toMatch(/^look-back: the answer is "[^;]*$/);
		});
	});

	describe('fixed-session', () => {
		const task = TRIAL_TASKS.find(({ id }) => id === 'fixed-session')!;
		const turns = [...FIXED_COMMANDS.map((command) => [command]), [], []];
		const check = (commands: string[][], replies = commands.map(() => 'ok')) =>
			task.check({
				dir,
				replies,
				toolCalls: commands.map((turn) =>
					turn.map((command) => ({ name: 'Bash', input: { command } }))
				),
			});

		it('prints outputs the proxy can act on, the same in every run', async () => {
			task.setup(dir);
			for (const command of FIXED_COMMANDS) {
				const [{ code, stdout }, again] = await Promise.all([run(command), run(command)]);
				expect(code, command).toBe(0);
				expect(again.stdout, command).toBe(stdout);
				expect(stdout.length, command).toBeGreaterThan(MIN_OUTPUT_CHARS);
				expect(stdout.length, command).toBeLessThan(MAX_OUTPUT_CHARS);
			}
		});

		it('passes only a session that ran each command once and nothing else', async () => {
			expect(task.prompts).toHaveLength(turns.length);
			expect(await check(turns)).toBeNull();
			expect(await check([])).toMatch(/^turn 1 ran/);
			expect(await check(turns.with(1, ['npm test', 'npm test | tail']))).toMatch(/^turn 2 ran/);
			expect(await check(turns.with(9, ['ls']))).toMatch(/^turn 10 ran/);
			expect(await check(turns, turns.map(() => 'ok').with(3, 'Here is a list'))).toMatch(
				/^turn 4 does not answer/
			);
		});
	});

	it('reads the last answer line, whatever markdown is around it', () => {
		expect(answerOf('ANSWER: 3\n\n**ANSWER: `src/a.js`**')).toBe('src/a.js');
		expect(answerOf('ANSWER: 7.')).toBe('7');
		expect(answerOf('I found seven.')).toBeNull();
	});
});
