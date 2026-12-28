/**
 * A saved profile goes to the agent chosen at start as a new background tab
 * carrying the analysis prompt, and a failed delivery is reported, never thrown:
 * the bundle on disk is the result either way.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { handOffProfileToAgent } from '../../../main/profiling/handoff';

const target = { agentId: 'agent-1', agentName: 'Maestro' };
const bundle = '/Users/me/Desktop/maestro-profile-2026-12-19T21-50-35.zip';

describe('handOffProfileToAgent', () => {
	it('opens a background tab on the target with a prompt naming the bundle', async () => {
		const send = vi.fn().mockResolvedValue({ success: true, tabId: 't1' });

		const result = await handOffProfileToAgent(bundle, target, send);

		expect(result).toEqual({ ...target, delivered: true });
		expect(send).toHaveBeenCalledWith('agent-1', expect.any(String), true);
		const prompt = send.mock.calls[0][1] as string;
		expect(prompt).toContain(`Analyze this Maestro performance profile: ${bundle}.`);
		expect(prompt).toContain(`node scripts/analyze-perf-trace.mjs ${bundle}`);
	});

	it('reports a refusal (the agent is gone) without throwing', async () => {
		const send = vi.fn().mockResolvedValue({ success: false, error: 'Agent not found: agent-1' });

		await expect(handOffProfileToAgent(bundle, target, send)).resolves.toEqual({
			...target,
			delivered: false,
			error: 'Agent not found: agent-1',
		});
	});

	it('reports a sender that throws', async () => {
		const send = vi.fn().mockRejectedValue(new Error('window closed'));

		await expect(handOffProfileToAgent(bundle, target, send)).resolves.toEqual({
			...target,
			delivered: false,
			error: 'window closed',
		});
	});
});
