import { describe, expect, it } from 'vitest';
import { browserRouteKey, browserRouteOf, runsOnAnotherMachine } from '../../shared/browserTunnel';
import { browserPartitionAgentKey, getBrowserTabPartition } from '../../shared/browserTabPartition';

const ssh = { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } };
const lifted = {
	...ssh,
	liftedTo: { peer: 'studio', agentId: 'h1', at: 1, hostRemoteId: 'r2' },
};

describe('browserRouteOf', () => {
	it('tunnels an SSH agent saved before the setting existed, and a hosted one to its host', () => {
		expect(browserRouteOf(ssh)).toEqual({ kind: 'remote', remoteId: 'r1' });
		expect(browserRouteOf(lifted)).toEqual({ kind: 'remote', remoteId: 'r2' });
	});

	it('loads from this machine for a local agent and for one switched off', () => {
		expect(browserRouteOf({})).toEqual({ kind: 'local' });
		expect(browserRouteOf({ sessionSshRemoteConfig: { enabled: false, remoteId: 'r1' } })).toEqual({
			kind: 'local',
		});
		const off = { ...ssh, remoteBrowserTunnel: false };
		expect(browserRouteOf(off)).toEqual({ kind: 'local' });
		// The switch still has to be offered.
		expect(runsOnAnotherMachine(off)).toBe(true);
	});

	it('keeps two machines apart by key', () => {
		const keys = [{}, ssh, lifted].map((agent) => browserRouteKey(browserRouteOf(agent)));
		expect(new Set(keys).size).toBe(3);
	});
});

describe('browserPartitionAgentKey', () => {
	it('reads the agent from both minted shapes and from nothing else', () => {
		expect(browserPartitionAgentKey(getBrowserTabPartition('agent-1'))).toBe('agent-1');
		expect(browserPartitionAgentKey('maestro-ephemeral-agent-1-a1b2c3d4')).toBe('agent-1');
		expect(browserPartitionAgentKey('persist:evil')).toBeUndefined();
		expect(browserPartitionAgentKey('')).toBeUndefined();
	});
});
