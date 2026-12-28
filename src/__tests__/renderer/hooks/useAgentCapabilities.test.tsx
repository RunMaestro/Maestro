import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearCapabilitiesCache,
	getCachedCapabilities,
	hasCapabilityCached,
	setCapabilitiesCache,
	useAgentCapabilities,
} from '../../../renderer/hooks/agent/useAgentCapabilities';
import { useCapabilitiesPriming } from '../../../renderer/hooks/agent/useCapabilitiesPriming';
import { useCapabilitySnapshotStore } from '../../../renderer/stores/capabilitySnapshotStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	acpLaunchId,
	deriveAcpCapabilities,
	type AcpObservedSession,
} from '../../../shared/acp/capabilities';
import type { SnapshotUpdatedPayload } from '../../../shared/agentCapabilities';
import { getAgentCapabilities } from '../../../shared/maestro-lib/providers/capabilities';
import { COPILOT_INITIALIZE, OPENCODE_INITIALIZE } from '../../fixtures/acp-handshakes';
import { resetStore } from '../../helpers/resetStores';

const OPENCODE = { toolType: 'acp', customPath: 'opencode', customArgs: 'acp' };
const COPILOT = { toolType: 'acp', customPath: 'copilot', customArgs: '--acp' };

/** The event main sends when this agent reports what it can do. */
function reported(
	agent: typeof OPENCODE,
	initializeResult: unknown,
	observed: AcpObservedSession = {}
): SnapshotUpdatedPayload {
	const key = acpLaunchId(agent);
	return {
		key,
		agentId: key,
		snapshot: {
			status: 'ok',
			lastProbedAt: 1,
			acp: { negotiated: deriveAcpCapabilities(initializeResult, observed), observed },
		},
	};
}

describe('useAgentCapabilities', () => {
	let send: (payload: SnapshotUpdatedPayload) => void;

	beforeEach(async () => {
		clearCapabilitiesCache();
		resetStore(useCapabilitySnapshotStore);
		for (const id of ['acp', 'claude-code']) setCapabilitiesCache(id, getAgentCapabilities(id));
		Object.assign(window.maestro.agents, {
			getCapabilities: vi.fn(async (id: string) => getAgentCapabilities(id)),
			getAllSnapshots: vi.fn().mockResolvedValue({}),
			onSnapshotUpdated: vi.fn((listener: typeof send) => {
				send = listener;
				return vi.fn();
			}),
		});
		await useCapabilitySnapshotStore.getState().loadCapabilitySnapshots();
	});

	afterEach(() => clearCapabilitiesCache());

	it('keeps two ACP agents apart, in the hook and in the cached check', () => {
		act(() => {
			send(reported(OPENCODE, OPENCODE_INITIALIZE));
			send(reported(COPILOT, COPILOT_INITIALIZE));
		});

		const { result, rerender } = renderHook(({ agent }) => useAgentCapabilities(agent), {
			initialProps: { agent: OPENCODE },
		});
		expect(result.current.hasCapability('supportsAdditionalDirectories')).toBe(true);
		rerender({ agent: COPILOT });
		expect(result.current.hasCapability('supportsAdditionalDirectories')).toBe(false);

		expect(hasCapabilityCached(OPENCODE, 'supportsAdditionalDirectories')).toBe(true);
		expect(hasCapabilityCached(COPILOT, 'supportsAdditionalDirectories')).toBe(false);
		// Neither reached the shared provider entry.
		expect(hasCapabilityCached('acp', 'supportsAdditionalDirectories')).toBe(false);
	});

	it('refreshes when main reports a new snapshot, with no request of its own', () => {
		const { result } = renderHook(() => useAgentCapabilities(OPENCODE));
		expect(result.current.hasCapability('supportsSlashCommands')).toBe(false);

		act(() => send(reported(OPENCODE, OPENCODE_INITIALIZE, { commands: true })));
		expect(result.current.hasCapability('supportsSlashCommands')).toBe(true);

		act(() => send({ ...reported(OPENCODE, {}), snapshot: null }));
		expect(result.current.hasCapability('supportsSlashCommands')).toBe(false);
		expect(window.maestro.agents.getCapabilities).not.toHaveBeenCalled();
	});

	it('gives another provider its cached entry and does not re-render it for a snapshot', () => {
		const claude = { toolType: 'claude-code', customPath: 'opencode', customArgs: 'acp' };
		let renders = 0;
		const { result } = renderHook(() => {
			renders++;
			return useAgentCapabilities(claude);
		});
		const before = renders;
		act(() => send(reported(OPENCODE, OPENCODE_INITIALIZE)));

		expect(renders).toBe(before);
		expect(result.current.capabilities).toBe(getCachedCapabilities('claude-code'));
		expect(window.maestro.agents.getCapabilities).not.toHaveBeenCalled();
	});

	it('asks main for the provider only when nothing is cached', async () => {
		clearCapabilitiesCache();
		const { result } = renderHook(() => useAgentCapabilities(OPENCODE));
		await waitFor(() => expect(result.current.loading).toBe(false), { interval: 5 });
		expect(window.maestro.agents.getCapabilities).toHaveBeenCalledExactlyOnceWith('acp');
	});
});

describe('loadCapabilitySnapshots', () => {
	it('subscribes before it fetches, so an update in between is not lost', async () => {
		const order: string[] = [];
		Object.assign(window.maestro.agents, {
			getAllSnapshots: vi.fn(async () => {
				order.push('fetch');
				return {};
			}),
			onSnapshotUpdated: vi.fn(() => {
				order.push('subscribe');
				return vi.fn();
			}),
		});
		await useCapabilitySnapshotStore.getState().loadCapabilitySnapshots();
		expect(order).toEqual(['subscribe', 'fetch']);
	});
});

describe('useCapabilitiesPriming', () => {
	afterEach(() => resetStore(useSettingsStore));

	it('mirrors the snapshots only while ACP Agents is on', () => {
		const getAllSnapshots = vi.fn().mockResolvedValue({});
		Object.assign(window.maestro.agents, {
			getAllSnapshots,
			onSnapshotUpdated: vi.fn(() => vi.fn()),
		});
		renderHook(() => useCapabilitiesPriming());
		expect(getAllSnapshots).not.toHaveBeenCalled();

		act(() =>
			useSettingsStore.setState((s) => ({
				encoreFeatures: { ...s.encoreFeatures, acpAgents: true },
			}))
		);
		expect(getAllSnapshots).toHaveBeenCalledTimes(1);
	});
});
