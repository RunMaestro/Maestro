import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeAcpTabMode, readAcpTabMode } from '../../../main/agents/acp-tab-mode';
import { warmAcpSessionManager } from '../../../main/process-manager/spawners/WarmAcpSessionManager';
import {
	acpSnapshotKey,
	setAcpRecordSource,
	type AcpCapabilityRecord,
} from '../../../shared/acp/capabilities';

const AGENT = { id: 'agent-1', toolType: 'acp', customPath: 'gemini' };
const MODES = [
	{ id: 'ask', name: 'Ask' },
	{ id: 'plan', name: 'Plan' },
];
const flags = vi.hoisted(() => ({ acpAgents: true }));

vi.mock('../../../main/stores/getters', () => ({
	getLiveSessions: () => [AGENT],
	getSettingsStore: () => ({ get: () => flags }),
}));

/** What the last session of the agent offered. */
const offered = (modes?: typeof MODES) =>
	setAcpRecordSource((key) =>
		key === acpSnapshotKey(AGENT)
			? ({ observed: { modes } } as unknown as AcpCapabilityRecord)
			: undefined
	);

describe('the mode of an ACP tab with no session open', () => {
	beforeEach(() => {
		flags.acpAgents = true;
		offered(MODES);
	});
	afterEach(async () => {
		setAcpRecordSource(undefined);
		await warmAcpSessionManager.closeTab('tab-1');
	});

	it('lists what the last session offered, and holds the pick for the next one', async () => {
		expect(readAcpTabMode('agent-1', 'tab-1')).toEqual({ modes: MODES, current: null });
		await expect(changeAcpTabMode('agent-1', 'tab-1', 'plan')).resolves.toEqual({
			modes: MODES,
			current: 'plan',
		});
		expect(readAcpTabMode('agent-1', 'tab-2').current).toBeNull();
	});

	it('shows no modes while the feature is off', () => {
		flags.acpAgents = false;
		expect(readAcpTabMode('agent-1', 'tab-1')).toEqual({ modes: [], current: null });
	});

	it.each([
		['the mode is not offered', () => {}, /does not offer the mode "code". It offers: ask, plan/],
		['the agent has shown no modes', () => offered(), /send it a message first/],
		['the feature is off', () => (flags.acpAgents = false), /ACP Agents is turned off/],
	])('refuses when %s', async (_name, arrange, reason) => {
		arrange();
		await expect(changeAcpTabMode('agent-1', 'tab-1', 'code')).rejects.toThrow(reason);
		expect(readAcpTabMode('agent-1', 'tab-1').current).toBeNull();
	});
});
