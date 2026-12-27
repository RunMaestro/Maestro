/** Which transcripts a start-context report reads, and what one bad file costs it. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
	collectStartContext,
	START_CONTEXT_MAX_FILES,
	type StartContextTarget,
} from '../../main/start-context';
import { runTranscriptParseTask } from '../../main/transcript-parse/transcript-parse-tasks';
import { encodeClaudeProjectPath } from '../../shared/pathUtils';
import { freshSession } from '../helpers/startContextTranscript';

const NOW = Date.UTC(2026, 11, 27, 12);
const DAY = 86_400_000;

let accountDir: string;
let folder: string;
let target: StartContextTarget;

beforeEach(async () => {
	accountDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-start-context-'));
	target = { toolType: 'claude-code', cwd: '/work/project', accountDir };
	folder = path.join(accountDir, 'projects', encodeClaudeProjectPath(target.cwd));
	await fs.mkdir(folder, { recursive: true });
});
afterEach(() => fs.rm(accountDir, { recursive: true, force: true }));

async function transcript(name: string, startedAt: number, changedAt = startedAt) {
	const file = path.join(folder, `${name}.jsonl`);
	await fs.writeFile(file, freshSession({ at: startedAt }).join('\n'));
	await fs.utimes(file, changedAt / 1000, changedAt / 1000);
}

const collect = (over: Partial<StartContextTarget> = {}, parse = runTranscriptParseTask) =>
	collectStartContext({ ...target, ...over }, { parse: parse as never, now: NOW });

describe('collectStartContext', () => {
	it('counts the sessions that started in the window, not old ones that are still running', async () => {
		await transcript('recent', NOW - DAY);
		await transcript('long-running', NOW - 20 * DAY, NOW - DAY);
		await transcript('old', NOW - 20 * DAY);
		await expect(collect()).resolves.toMatchObject({ state: 'measured', sessions: 1 });
	});

	it('counts a transcript it cannot read and keeps the others', async () => {
		await transcript('good', NOW - DAY);
		await transcript('bad', NOW - DAY);
		const parse = vi.fn(async (task: { filePath: string }) => {
			if (task.filePath.endsWith('bad.jsonl')) throw new Error('worker died');
			return runTranscriptParseTask({ kind: 'claude-start-context', filePath: task.filePath });
		});
		await expect(collect({}, parse as never)).resolves.toMatchObject({
			sessions: 1,
			unreadableFiles: 1,
		});
	});

	it('reads the newest transcripts up to the bound and says how many it left out', async () => {
		for (let index = 0; index < START_CONTEXT_MAX_FILES + 2; index++) {
			await transcript(`s${index}`, NOW - DAY - index * 1000);
		}
		await expect(collect()).resolves.toMatchObject({
			sessions: START_CONTEXT_MAX_FILES,
			omittedFiles: 2,
		});
	});

	it.each([
		['another provider', { toolType: 'codex' }, /Claude Code only/],
		['an SSH agent', { remote: true }, /SSH remote/],
		['an unknown account', { accountDir: undefined }, /account folder is not known/],
		['a folder with no sessions', { cwd: '/work/other' }, /No Claude Code session/],
	])('answers with the reason for %s, and parses nothing', async (_name, over, reason) => {
		const parse = vi.fn();
		const result = await collect(over, parse as never);
		expect(result).toMatchObject({ state: 'unavailable', reason: expect.stringMatching(reason) });
		expect(parse).not.toHaveBeenCalled();
	});
});
