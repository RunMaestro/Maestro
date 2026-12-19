import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useAgentModelEffortOptions } from '../../../../renderer/hooks/agent/useAgentModelEffortOptions';

vi.mock('../../../../renderer/stores/centerFlashStore', () => ({
	notifyCenterFlash: vi.fn(),
}));

describe('useAgentModelEffortOptions', () => {
	it('keeps a Refresh result when the slower first discovery lands after it', async () => {
		let finishInitial: (models: string[]) => void = () => {};
		vi.mocked(window.maestro.agents.getModels).mockImplementation(
			(_agentId: string, force?: boolean) =>
				force
					? Promise.resolve(['fresh-model'])
					: new Promise<string[]>((resolve) => {
							finishInitial = resolve;
						})
		);

		const { result } = renderHook(() => useAgentModelEffortOptions('claude-code'));

		await act(async () => {
			await result.current.refreshModels();
		});
		// The lists stay hidden until the first discovery resolves (they may
		// still belong to the previous agent), so the check comes after it lands.
		expect(result.current.loaded).toBe(false);

		await act(async () => {
			finishInitial(['stale-model']);
		});
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current.models).toEqual(['fresh-model']);
	});
});
