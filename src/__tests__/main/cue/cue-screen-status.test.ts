/**
 * Tests for the reader behind the Safety tab and `cue quarantine status`: it
 * must describe what the Cue scorer does, which screens with every installed
 * classifier while the task itself is Off.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
	resolveTaskReadiness: vi.fn(),
	resolveSusFactorFailMode: vi.fn(),
}));
vi.mock('../../../main/local-models/task-readiness', () => ({
	resolveTaskReadiness: mocks.resolveTaskReadiness,
}));
vi.mock('../../../main/cue/policy/cue-policy-runtime', () => ({
	ensureDesktopCuePolicyService: async () => ({
		resolveSusFactorFailMode: mocks.resolveSusFactorFailMode,
	}),
}));

import { readCueScreenStatus } from '../../../main/cue/cue-screen-status';

const engine = { countSusFactorAgents: () => 2 };

describe('readCueScreenStatus', () => {
	beforeEach(() => {
		mocks.resolveTaskReadiness.mockReset();
		mocks.resolveSusFactorFailMode.mockReturnValue({ failMode: 'open', required: false });
	});

	it('reports the assigned source, and how many agents turned SusFactor on', async () => {
		mocks.resolveTaskReadiness.mockResolvedValue({ state: 'ready', detail: 'Runs on X.' });
		await expect(readCueScreenStatus(engine)).resolves.toEqual({
			injection: { state: 'ready', detail: 'Runs on X.' },
			susFactor: { enabledAgents: 2, required: false, failMode: 'open' },
		});
	});

	it('reports an assigned source that cannot answer as unavailable, not off', async () => {
		mocks.resolveTaskReadiness.mockResolvedValue({
			state: 'unavailable',
			detail: 'X is not installed.',
			suggestedAction: 'Download it.',
		});
		await expect(readCueScreenStatus(null)).resolves.toMatchObject({
			injection: { state: 'unavailable', suggestedAction: 'Download it.' },
			susFactor: { enabledAgents: 0 },
		});
	});

	it('reports an Off task as ready while a classifier is installed', async () => {
		mocks.resolveTaskReadiness
			.mockResolvedValueOnce({ state: 'off', detail: 'Off.' })
			.mockResolvedValueOnce({ state: 'ready', detail: 'Runs on every installed classifier.' });
		const { injection } = await readCueScreenStatus(engine);
		expect(injection).toEqual({ state: 'ready', detail: 'Runs on every installed classifier.' });
	});

	it('says events run unscreened when the task is Off and nothing is installed', async () => {
		mocks.resolveTaskReadiness
			.mockResolvedValueOnce({ state: 'off', detail: 'Off.' })
			.mockResolvedValueOnce({ state: 'unavailable', detail: 'None installed.' });
		const { injection } = await readCueScreenStatus(engine);
		expect(injection.state).toBe('off');
		expect(injection.detail).toContain('run unscreened');
	});
});
