import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentModelEffortOptions } from '../../../renderer/hooks/agent/useAgentModelEffortOptions';

const LEVELS: Record<string, string[]> = {
	'synthetic/ergo': ['', 'low', 'max'],
	'synthetic/nano': ['', 'high'],
};

/** Every `forceRefresh` value sent with an effort read of `model`, oldest first. */
const forcedReads = (model: string) =>
	vi
		.mocked(window.maestro.agents.getConfigOptions)
		.mock.calls.filter(([, key, , asked]) => key === 'reasoningEffort' && asked === model)
		.map(([, , force]) => force);

describe('useAgentModelEffortOptions with OpenCode', () => {
	beforeEach(() => {
		vi.mocked(window.maestro.agents.getConfigOptions)
			.mockReset()
			.mockImplementation(async (_agentId, optionKey, _force, model) =>
				optionKey === 'reasoningEffort' ? (LEVELS[model ?? ''] ?? []) : []
			);
	});

	const setup = (inForce: { model?: string; effort?: string }, agent = {}) =>
		renderHook(
			({ inForce }) => useAgentModelEffortOptions('opencode', undefined, undefined, agent, inForce),
			{ initialProps: { inForce } }
		);

	it('follows the model, and keeps a leftover effort on the list so it can be cleared', async () => {
		const { result, rerender } = setup({ model: 'synthetic/ergo' });
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current.efforts).toEqual(['', 'low', 'max']);

		rerender({ inForce: { model: 'ollama/gemma4' } });
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current.efforts).toEqual([]);

		rerender({ inForce: { model: 'ollama/gemma4', effort: 'max' } });
		expect(result.current.efforts).toEqual(['', 'max']);
	});

	it('never shows the previous model levels while the new ones load', async () => {
		const { result, rerender } = setup({ model: 'synthetic/ergo' });
		await waitFor(() => expect(result.current.loaded).toBe(true));

		rerender({ inForce: { model: 'synthetic/nano' } });
		expect(result.current.loaded).toBe(false);
		expect(result.current.efforts).toEqual([]);
		await waitFor(() => expect(result.current.efforts).toEqual(['', 'high']));
	});

	it('forces one read per Refresh, not every read after it', async () => {
		const { result, rerender } = setup({ model: 'synthetic/ergo' });
		await waitFor(() => expect(result.current.loaded).toBe(true));
		await act(() => result.current.refreshModels());
		await waitFor(() => expect(forcedReads('synthetic/ergo')).toEqual([false, true]));

		rerender({ inForce: { model: 'synthetic/nano' } });
		await waitFor(() => expect(result.current.efforts).toEqual(['', 'high']));
		expect(forcedReads('synthetic/nano')).toEqual([false]);
	});

	it('offers no levels to an agent on an SSH host, where a turn is sent without one', async () => {
		const { result } = setup(
			{ model: 'synthetic/ergo' },
			{ sessionSshRemoteConfig: { enabled: true } }
		);
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current.efforts).toEqual([]);
		expect(forcedReads('synthetic/ergo')).toEqual([]);
	});
});
