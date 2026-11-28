/**
 * The desktop's host check (Edit Agent > SSH > Hosted agent): the same report as
 * `maestro-cli remote-host status`, never a dial to a remote that is disabled or opted out.
 */

import { describe, expect, it, vi } from 'vitest';
import { hostStatusFromDesktop } from '../../../main/federation/host-status';
import type { PeerMirrorService } from '../../../main/federation/peer-mirror-service';
import {
	RemoteDiscoveryError,
	type RemoteHostDiscovery,
} from '../../../shared/maestro-lib/client/remote-discovery';
import { MIN_HOSTED_AGENT_HOST_VERSION } from '../../../shared/maestro-lib/client/remote-host-status';
import type { SshRemoteConfig } from '../../../shared/types';

const remote = { id: 'r1', name: 'build', host: 'build', enabled: true } as SshRemoteConfig;

function deps(
	remotes: SshRemoteConfig[],
	discover: () => Promise<RemoteHostDiscovery>,
	service: PeerMirrorService | null = null
) {
	return {
		readRemotes: () => remotes,
		service: () => service,
		localVersion: () => '1.1.3-RC',
		discover: vi.fn(discover),
	};
}

describe('hostStatusFromDesktop', () => {
	it('reports a running host new enough for hosted agents', async () => {
		const d = deps([remote], async () => ({
			installed: true,
			running: true,
			launcher: 'path',
			cliVersion: '1.1.3-RC',
			endpoint: { version: '1.1.3-RC', pid: 1, port: 2 } as never,
		}));
		const answer = await hostStatusFromDesktop('r1', d);
		expect(answer).toMatchObject({
			ok: true,
			report: {
				running: true,
				hostVersion: '1.1.3-RC',
				skew: 'none',
				hostedAgents: 'supported',
				minHostVersion: MIN_HOSTED_AGENT_HOST_VERSION,
			},
		});
	});

	it('names a host older than the minimum, and a remote with no Maestro', async () => {
		const old = await hostStatusFromDesktop(
			'r1',
			deps([remote], async () => ({
				installed: true,
				running: false,
				launcher: 'path',
				cliVersion: '1.0.4',
			}))
		);
		expect(old).toMatchObject({ ok: true, report: { hostedAgents: 'too-old' } });
		const none = await hostStatusFromDesktop(
			'r1',
			deps([remote], async () => ({ installed: false, fix: 'Install it.' }))
		);
		expect(none).toMatchObject({ ok: true, report: { hostedAgents: 'not-installed' } });
	});

	it('never dials a disabled or opted-out remote', async () => {
		const disabled = deps([{ ...remote, enabled: false }], async () => {
			throw new Error('dialed');
		});
		expect(await hostStatusFromDesktop('r1', disabled)).toMatchObject({
			ok: false,
			code: 'REMOTE_DISABLED',
		});
		const optedOut = deps([{ ...remote, federation: false }], async () => {
			throw new Error('dialed');
		});
		expect(await hostStatusFromDesktop('r1', optedOut)).toMatchObject({
			ok: false,
			code: 'PEER_FEDERATION_OFF',
		});
		expect(disabled.discover).not.toHaveBeenCalled();
		expect(optedOut.discover).not.toHaveBeenCalled();
	});

	it('answers an ssh failure, and runs inside the mirror queue when the mirror runs', async () => {
		const exclusive = vi.fn(<T>(task: () => Promise<T>) => task());
		const service = { exclusive } as unknown as PeerMirrorService;
		const d = deps(
			[remote],
			async () => {
				throw new RemoteDiscoveryError('ssh-failed', 'Could not reach build.');
			},
			service
		);
		expect(await hostStatusFromDesktop('r1', d)).toEqual({
			ok: false,
			code: 'ssh-failed',
			error: 'Could not reach build.',
		});
		expect(exclusive).toHaveBeenCalledTimes(1);
	});
});
