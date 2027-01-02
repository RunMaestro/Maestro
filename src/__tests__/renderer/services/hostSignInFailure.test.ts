/**
 * Tests for `services/hostSignInFailure.ts`: an agent only a Federation host knows fails on expired
 * credentials, and the sign-in is asked for on the computer the person uses.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { noteHostSignInFailure } from '../../../renderer/services/hostSignInFailure';
import {
	providerKeyForSession,
	resolveAuthOutage,
	useAuthOutageStore,
} from '../../../renderer/stores/authOutageStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	createMirroredPeer,
	replacePeerAgents,
	type MirrorPush,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AgentErrorType } from '../../../shared/types';
import { createMockSession } from '../../helpers/mockSession';

let at = 0;

/** The host reports that a turn of `agentId` failed. Each call is a new failure unless `timestamp` is given. */
function failure(
	agentId: string,
	{ type = 'auth_expired' as AgentErrorType, timestamp = ++at } = {}
): MirrorPush {
	return {
		peerId: 'box',
		event: {
			type: 'turn',
			agentId,
			tabId: 't1',
			event: {
				kind: 'error',
				at: timestamp,
				error: {
					type,
					message: 'Authentication failed.',
					recoverable: true,
					agentId: 'claude-code',
					timestamp,
				},
			},
		},
	};
}

const outages = () => Object.values(useAuthOutageStore.getState().outages);
const reauthOpen = () => useModalStore.getState().isOpen('reauth');

beforeEach(() => {
	useAuthOutageStore.setState({ outages: {} });
	useModalStore.getState().closeModal('reauth');
	useSettingsStore.setState({ federationHostedAgents: true });
	useSessionStore.setState({ sessions: [] });
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[
			{
				id: 'h1',
				name: 'Mail Watch',
				toolType: 'claude-code',
				cwd: '/srv/vault',
				customEnvVars: { CLAUDE_CONFIG_DIR: '/srv/.claude', SSH_ASKPASS: '/srv/run-me' },
				customEnvVarsWithheld: ['ANTHROPIC_API_KEY'],
			},
			{ id: 'h2', name: 'Docs', toolType: 'claude-code' },
			{ id: 'h3', name: 'Site', toolType: 'claude-code' },
		],
		[],
		1
	);
	usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
});

describe('noteHostSignInFailure', () => {
	it("opens the sign-in on the host, with the failed agent's account", () => {
		noteHostSignInFailure(failure('h1'));

		expect(reauthOpen()).toBe(true);
		expect(outages()).toHaveLength(1);
		expect(outages()[0].sshRemoteId).toBe('r1');
		expect(outages()[0].blocked[0].hostAgent).toMatchObject({
			name: 'Mail Watch',
			onHost: 'Box',
			customEnvVars: { CLAUDE_CONFIG_DIR: '/srv/.claude' },
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
		});
	});

	// The ssh client of the login runs on this computer.
	it('gives the login shell no variable of the host but the account', () => {
		noteHostSignInFailure(failure('h1'));
		const { hostAgent } = outages()[0].blocked[0];
		expect(hostAgent?.customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '/srv/.claude' });
		expect(hostAgent?.hostEnv).toMatchObject({ ANTHROPIC_API_KEY: 'withheld' });
	});

	it('joins the outage of the same host and account, and no other account', () => {
		const local = createMockSession({
			id: 'row',
			toolType: 'claude-code',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
		});
		const named = { ...local, customEnvVars: { CLAUDE_CONFIG_DIR: '/srv/.claude' } };
		for (const id of ['h1', 'h2', 'h3']) noteHostSignInFailure(failure(id));
		expect(
			outages().map(({ providerKey, blocked }) => [providerKey, blocked.map((b) => b.sessionId)])
		).toEqual([
			[providerKeyForSession(named), ['h1']],
			[providerKeyForSession(local), ['h2', 'h3']],
		]);
	});

	it('leaves an agent with a record here to the hosted-agent sync', () => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'row', liftedTo: { peer: 'box', agentId: 'h1', at: 1 } })],
		});
		noteHostSignInFailure(failure('h1'));
		expect(outages()).toEqual([]);
	});

	it('asks again for a new failure, not for one a reconnect repeats', () => {
		const first = failure('h1');
		noteHostSignInFailure(first);
		resolveAuthOutage(outages()[0].providerKey, false);
		noteHostSignInFailure(first);
		expect(outages()).toEqual([]);
		noteHostSignInFailure(failure('h1'));
		expect(outages()).toHaveLength(1);
	});

	it('ignores another kind of failure', () => {
		noteHostSignInFailure(failure('h1', { type: 'network_error' }));
		expect(outages()).toEqual([]);
	});
});
