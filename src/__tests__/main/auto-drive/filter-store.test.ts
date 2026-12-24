/**
 * Tests for src/main/auto-drive/filter-store.ts: a filter is used only for the
 * text it was written for, and only once it passed its checks.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const answerHelperTask = vi.hoisted(() => vi.fn());
vi.mock('../../../main/local-models/helper-answer', () => ({ answerHelperTask }));
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: (id: string) => `PROMPT:${id}` }));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createAutoDriveFilters } from '../../../main/auto-drive/filter-store';
import type { ProviderAnswerDependencies } from '../../../main/local-models/provider-answer';
import { PR_FILTER, PR_INSTRUCTIONS } from '../../helpers/autoDriveFilterFixture';

const deps = {} as ProviderAnswerDependencies;
const request = {
	agentId: 'agent-1',
	instructions: PR_INSTRUCTIONS,
	launch: { agentType: 'claude-code', cwd: '/work' },
};
const answer = (json: unknown) => ({ status: 'ok', json, text: JSON.stringify(json) });
const REFUSED = { ...PR_FILTER, patterns: [{ id: 'slow', when: 'always', regex: '(a+)+$' }] };

let dir: string;
const file = () => path.join(dir, 'filters.json');

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-drive-filters-'));
	answerHelperTask.mockReset().mockResolvedValue(answer(PR_FILTER));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe('createAutoDriveFilters', () => {
	it('writes with the agent model once, and keeps the filter across a restart', async () => {
		const filters = createAutoDriveFilters(file);
		await Promise.all([filters.write(request, deps), filters.write(request, deps)]);
		await filters.write(request, deps);
		expect(answerHelperTask).toHaveBeenCalledTimes(1);
		expect(answerHelperTask.mock.calls[0][0]).toMatchObject({
			system: 'PROMPT:auto-drive-filter',
			assignment: { type: 'agent-model' },
		});

		const restarted = createAutoDriveFilters(file);
		expect((await restarted.compiled(PR_INSTRUCTIONS))?.filter).toEqual(PR_FILTER);
	});

	it('has no filter for changed instructions, whatever is stored for the old ones', async () => {
		const filters = createAutoDriveFilters(file);
		await filters.write(request, deps);
		expect(await filters.compiled(`${PR_INSTRUCTIONS} Then wait.`)).toBeNull();
	});

	it('shows a refused answer to the model, and uses the next one that passes', async () => {
		answerHelperTask.mockResolvedValueOnce(answer(REFUSED));
		const filters = createAutoDriveFilters(file);
		await filters.write(request, deps);
		expect(answerHelperTask.mock.calls[1][0].prompt).toContain('"slow" was refused');
		expect(await filters.compiled(PR_INSTRUCTIONS)).not.toBeNull();
	});

	it('gives up after three refused answers, and waits before the next try', async () => {
		answerHelperTask.mockResolvedValue(answer(REFUSED));
		const filters = createAutoDriveFilters(file);
		await filters.write(request, deps);
		await filters.write(request, deps);
		expect(answerHelperTask).toHaveBeenCalledTimes(3);
		expect(await filters.compiled(PR_INSTRUCTIONS)).toBeNull();
		expect(await filters.state(PR_INSTRUCTIONS)).toEqual({
			writing: false,
			problem: expect.stringContaining('3 tries'),
		});
	});

	it('keeps the filter in use when another is asked for and does not pass', async () => {
		const filters = createAutoDriveFilters(file);
		await filters.write(request, deps);
		answerHelperTask.mockResolvedValue({ status: 'unavailable', reason: 'Claude Code is down.' });
		await filters.write({ ...request, replace: true }, deps);
		expect(await filters.state(PR_INSTRUCTIONS)).toMatchObject({
			filter: PR_FILTER,
			writing: false,
			problem: 'Claude Code is down.',
		});
	});

	it('says it is writing, and tells when that is over', async () => {
		let finish = (_answer: unknown) => {};
		answerHelperTask.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const filters = createAutoDriveFilters(file);
		const changed = vi.fn();
		filters.onChanged(changed);
		const written = filters.write(request, deps);
		await vi.waitFor(() => expect(answerHelperTask).toHaveBeenCalled(), { interval: 5 });
		expect(await filters.state(PR_INSTRUCTIONS)).toEqual({ writing: true });
		changed.mockClear();
		finish(answer(PR_FILTER));
		await written;
		expect(changed).toHaveBeenCalled();
		expect((await filters.state(PR_INSTRUCTIONS)).writing).toBe(false);
	});

	it('checks a stored filter again: one edited on disk to hang is not used', async () => {
		await createAutoDriveFilters(file).write(request, deps);
		const stored = JSON.parse(await fs.readFile(file(), 'utf8'));
		for (const entry of Object.values(stored) as { filter: unknown }[]) entry.filter = REFUSED;
		await fs.writeFile(file(), JSON.stringify(stored));
		expect(await createAutoDriveFilters(file).compiled(PR_INSTRUCTIONS)).toBeNull();
	});
});
