import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	getAcpCapabilityRecord,
	installAcpRecordSource,
	recordAcpCapabilities,
} from '../../../main/agents/acp-capabilities';
import { discoverAgentModels } from '../../../main/agents/model-discovery';
import { ACP_MODELS_REFRESH_MESSAGE } from '../../../shared/agentModelsRefresh';
import { capabilitySnapshots } from '../../../main/agents/capability-snapshot';
import { getAgentCapabilities } from '../../../main/agents/capabilities';
import { acpLaunchId, setAcpRecordSource } from '../../../shared/acp/capabilities';
import type { AgentCapabilitiesSnapshotMap } from '../../../shared/agentCapabilities';
import { COPILOT_INITIALIZE, OPENCODE_INITIALIZE } from '../../fixtures/acp-handshakes';

vi.mock('../../../main/utils/sentry', () => ({
	captureMessage: vi.fn(),
	captureException: vi.fn(),
}));

const OPENCODE = { customPath: 'opencode', customArgs: 'acp' };
const COPILOT = { customPath: 'copilot', customArgs: '--acp' };

describe('recordAcpCapabilities', () => {
	let saved: AgentCapabilitiesSnapshotMap;
	const broadcast = vi.fn();
	const store = {
		get: () => saved,
		set: (_key: 'snapshots', value: AgentCapabilitiesSnapshotMap) => {
			saved = structuredClone(value);
		},
	};

	beforeEach(() => {
		saved = {};
		broadcast.mockReset();
		capabilitySnapshots.__resetForTests();
		capabilitySnapshots.init(store, broadcast);
	});

	it('keeps each agent and each SSH remote apart', () => {
		recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE);
		recordAcpCapabilities(COPILOT, COPILOT_INITIALIZE);

		expect(getAcpCapabilityRecord(OPENCODE)?.negotiated.supportsAdditionalDirectories).toBe(true);
		expect(getAcpCapabilityRecord(COPILOT)?.negotiated.supportsAdditionalDirectories).toBe(false);
		expect(getAcpCapabilityRecord(OPENCODE, 'remote-1')).toBeUndefined();
		expect(capabilitySnapshots.get('acp')).toBeUndefined();
	});

	it('answers a capability check for the agent that negotiated it, and for no other', () => {
		installAcpRecordSource();
		try {
			const ssh = { sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' } };
			recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE, {}, 'remote-1');

			const directories = (agent: object) =>
				getAgentCapabilities({ toolType: 'acp', ...agent }).supportsAdditionalDirectories;
			expect(directories({ ...OPENCODE, ...ssh })).toBe(true);
			expect(directories(OPENCODE)).toBe(false);
			expect(directories({ ...COPILOT, ...ssh })).toBe(false);
		} finally {
			setAcpRecordSource(undefined);
		}
	});

	it('lists the models each agent offered, and never probes for them', async () => {
		installAcpRecordSource();
		try {
			const getAgentDetector = vi.fn(() => null);
			const list = (agent?: object, forceRefresh = false) =>
				discoverAgentModels(
					{ getAgentDetector, getSshRemote: () => undefined },
					{ agentId: 'acp', forceRefresh, agent: agent && { toolType: 'acp', ...agent } }
				);
			recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE, { models: ['fast', 'smart'] });

			await expect(list(OPENCODE)).resolves.toEqual(['fast', 'smart']);
			await expect(list(COPILOT)).resolves.toEqual([]);
			await expect(list()).rejects.toThrow(/Name the agent/);
			await expect(list(OPENCODE, true)).rejects.toThrow(ACP_MODELS_REFRESH_MESSAGE);
			expect(getAgentDetector).not.toHaveBeenCalled();
		} finally {
			setAcpRecordSource(undefined);
		}
	});

	it('survives a restart, and saves no argument or environment value', () => {
		const settings = {
			customPath: 'agent',
			customArgs: '--token s3cret-arg',
			customEnvVars: { API_KEY: 's3cret-env' },
		};
		const record = recordAcpCapabilities(settings, OPENCODE_INITIALIZE, {}, 'remote-1');
		expect(JSON.stringify(saved)).not.toContain('s3cret');

		capabilitySnapshots.__resetForTests();
		capabilitySnapshots.init(store);
		expect(getAcpCapabilityRecord(settings, 'remote-1')).toEqual(record);
	});

	it('keeps what an earlier session showed when a new handshake arrives', () => {
		recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE, { usage: true });
		const next = recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE, {
			commands: true,
			usage: undefined,
		});

		expect(next.observed).toEqual({ usage: true, commands: true });
		expect(next.negotiated.supportsUsageStats).toBe(true);
	});

	it('withdraws Read-Only when a later session does not report the mode', () => {
		const settings = { customPath: 'codex-acp', acpPresetId: 'codex-acp' };
		recordAcpCapabilities(settings, {}, { modes: [{ id: 'read-only', name: 'Read Only' }] });
		const next = recordAcpCapabilities(settings, {}, { usage: true });
		expect(next.negotiated.supportsReadOnlyMode).toBe(false);
		expect(next.observed.modes).toBeUndefined();
	});

	it('drops a capability that a new handshake no longer reports', () => {
		recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE);
		const next = recordAcpCapabilities(OPENCODE, { protocolVersion: 1, agentCapabilities: {} });
		expect(next.negotiated.supportsResume).toBe(false);
	});

	it('renews the time of a record that a handshake repeats, once an hour', () => {
		const readAt = () => capabilitySnapshots.get(acpLaunchId(OPENCODE))?.lastProbedAt;
		vi.useFakeTimers({ now: 1_000 });
		try {
			recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE);
			vi.advanceTimersByTime(59 * 60_000);
			recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE);
			expect(readAt()).toBe(1_000);

			vi.advanceTimersByTime(60_000);
			recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE);
			expect(readAt()).toBe(1_000 + 60 * 60_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it('broadcasts a change once, and nothing for a repeat', () => {
		recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE, { usage: true });
		recordAcpCapabilities(OPENCODE, OPENCODE_INITIALIZE, { usage: true });

		expect(broadcast).toHaveBeenCalledTimes(1);
		expect(broadcast.mock.calls[0][0]).toMatchObject({
			key: acpLaunchId(OPENCODE),
			snapshot: { status: 'ok', acp: { observed: { usage: true } } },
		});
	});

	it('reads the read-only mode from the preset', () => {
		const settings = { customPath: 'codex-acp', acpPresetId: 'codex-acp' };
		const modes = [
			{ id: 'read-only', name: 'Read Only' },
			{ id: 'auto', name: 'Auto' },
		];
		expect(recordAcpCapabilities(settings, {}, { modes }).negotiated.supportsReadOnlyMode).toBe(
			true
		);
		expect(
			recordAcpCapabilities({ customPath: 'codex-acp' }, {}, { modes }).negotiated
				.supportsReadOnlyMode
		).toBe(false);
	});
});
