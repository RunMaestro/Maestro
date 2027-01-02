import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCapabilitySnapshotStore } from '../../../../renderer/stores/capabilitySnapshotStore';
import { acpSnapshotKey } from '../../../../shared/acp/capabilities';
import type { AgentCapabilitiesSnapshot } from '../../../../shared/agentCapabilities';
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

	it('shows what one ACP agent offered, as soon as it offers it', () => {
		const agent = { toolType: 'acp', customPath: 'gemini', customArgs: '--acp' };
		vi.mocked(window.maestro.agents.getModels).mockClear();
		useCapabilitySnapshotStore.setState({
			capabilitySnapshots: {},
			capabilitySnapshotsLoaded: true,
		});
		const { result } = renderHook(() => useAgentModelEffortOptions('acp', undefined, agent));
		expect(result.current).toMatchObject({ loaded: true, models: [], modelStatus: 'unavailable' });

		act(() =>
			useCapabilitySnapshotStore.setState({
				capabilitySnapshots: {
					[acpSnapshotKey(agent)!]: {
						acp: { observed: { models: ['fast', 'smart'], efforts: ['low'] } },
					} as unknown as AgentCapabilitiesSnapshot,
				},
			})
		);
		expect(result.current).toMatchObject({
			models: ['fast', 'smart'],
			efforts: ['low'],
			modelStatus: 'discovered',
		});
		expect(window.maestro.agents.getModels).not.toHaveBeenCalled();
	});
});
