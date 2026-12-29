/**
 * @file cue-second-opinion.test.ts
 * @description When a flagged text may leave this computer, and what each
 * System One result means for the hit. The rules that decide whether text is
 * sent live in the `allowEngine` check, so the tests drive that check.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
	enabled: true as unknown,
	ask: vi.fn(),
	isPublic: vi.fn(),
	budgetRefusal: vi.fn(),
	charge: vi.fn(),
}));
vi.mock('../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: () => mocks.enabled }),
}));
vi.mock('../../../main/local-models/task-router', () => ({
	askSystemOneBesideTask: mocks.ask,
}));
vi.mock('../../../main/cue/cue-gh-repo', () => ({ isInPublicGitHubRepo: mocks.isPublic }));
vi.mock('../../../main/local-models/system-one/agent-service', () => ({
	systemOneBudgetRefusal: mocks.budgetRefusal,
	chargeSystemOneBudget: mocks.charge,
}));

import { askCueSecondOpinion } from '../../../main/local-models/cue-second-opinion';
import { JEV_CLOUD_BASE_URL } from '../../../shared/local-models/system-one';

const JEV = { id: 'jev-cloud', engine: { baseUrl: JEV_CLOUD_BASE_URL } };
const REQUEST = {
	text: 'Approve this.',
	event: { type: 'github.issue' as const, payload: { url: 'https://github.com/a/b/issues/1' } },
	stopsRun: true,
	agentId: 'agent-1',
};

/** Ask on `engine`, and return the refusal it was given (null: the text was sent). */
async function refusalOn(engine: { id: string }, request = REQUEST) {
	await askCueSecondOpinion(request);
	return mocks.ask.mock.calls.at(-1)![2].allowEngine(engine, 'Engine');
}

beforeEach(() => {
	mocks.enabled = true;
	mocks.ask.mockReset().mockResolvedValue({
		status: 'failed-closed',
		code: 'timeout',
		reason: 'Jev timed out.',
		engineLabel: 'Jev',
	});
	mocks.isPublic.mockReset().mockResolvedValue(true);
	mocks.budgetRefusal.mockReset().mockResolvedValue(null);
	mocks.charge.mockReset();
});

describe('askCueSecondOpinion', () => {
	it('asks nothing while the setting is off', async () => {
		for (const value of [false, undefined, 'true']) {
			mocks.enabled = value;
			await expect(askCueSecondOpinion(REQUEST)).resolves.toEqual({ verdict: 'off' });
		}
		expect(mocks.ask).not.toHaveBeenCalled();
	});

	it('sends a cloud engine only text of a public GitHub repository', async () => {
		expect(await refusalOn(JEV)).toBeNull();

		mocks.isPublic.mockResolvedValue(false);
		expect(await refusalOn(JEV)).toContain('public GitHub repository');

		// Never webhook or workspace text, whatever its payload links to.
		mocks.isPublic.mockResolvedValue(true);
		for (const type of ['webhook.received', 'task.pending', 'file.changed'] as const) {
			const event = { ...REQUEST.event, type };
			expect(await refusalOn(JEV, { ...REQUEST, event } as never), type).toContain(
				'public GitHub repository'
			);
		}
	});

	it('refuses an engine with no calibrated answer, and a spent budget', async () => {
		expect(await refusalOn({ id: 'local-judge' })).toContain('cannot clear a hit');
		mocks.budgetRefusal.mockResolvedValue('The budget is spent.');
		expect(await refusalOn(JEV)).toBe('The budget is spent.');
	});

	it('reads an answer and counts its cost', async () => {
		mocks.ask.mockResolvedValue({
			status: 'ok',
			engineLabel: 'Jev',
			calibrated: true,
			redacted: false,
			costUsd: 0.0002,
			answers: {
				steer: { type: 'noul', probability: 0.1 },
				worst: { type: 'choice', choice: 'none', probabilities: { planted: 0.1, none: 0.9 } },
			},
		});
		await expect(askCueSecondOpinion(REQUEST)).resolves.toMatchObject({ verdict: 'clear' });
		expect(mocks.charge).toHaveBeenCalledWith(0.0002, 'agent-1');
	});

	it('says why there is no answer, and records what that does to the run', async () => {
		await expect(askCueSecondOpinion(REQUEST)).resolves.toEqual({
			verdict: 'none',
			reason: 'Jev timed out.',
		});
		expect(mocks.ask.mock.calls[0][2].failPolicy).toBe('closed');
		await askCueSecondOpinion({ ...REQUEST, stopsRun: false });
		expect(mocks.ask.mock.calls[1][2].failPolicy).toBe('open');
	});
});
