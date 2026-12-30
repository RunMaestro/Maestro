import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentModelEffortOptions } from '../../../renderer/hooks/agent/useAgentModelEffortOptions';

const LEVELS: Record<string, string[]> = { 'synthetic/ergo': ['', 'low', 'max'] };

describe('useAgentModelEffortOptions with OpenCode', () => {
	beforeEach(() => {
		vi.mocked(window.maestro.agents.getConfigOptions).mockImplementation(
			async (_agentId, optionKey, _force, model) =>
				optionKey === 'reasoningEffort' ? (LEVELS[model ?? ''] ?? []) : []
		);
	});

	it('follows the model, and keeps a leftover effort on the list so it can be cleared', async () => {
		const { result, rerender } = renderHook(
			({ tab }) => useAgentModelEffortOptions('opencode', null, tab),
			{ initialProps: { tab: { customModel: 'synthetic/ergo', customEffort: '' } } }
		);
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current.efforts).toEqual(['', 'low', 'max']);

		rerender({ tab: { customModel: 'ollama/gemma4', customEffort: '' } });
		await waitFor(() => expect(result.current.efforts).toEqual([]));

		rerender({ tab: { customModel: 'ollama/gemma4', customEffort: 'max' } });
		expect(result.current.efforts).toEqual(['', 'max']);
	});
});
