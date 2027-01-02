/**
 * An agent as a group chat resolves an `@mention` to it (`toGroupChatSessionInfo`).
 */
import { describe, expect, it } from 'vitest';

import {
	groupChatGroupLookup,
	toGroupChatSessionInfo,
	type MentionableSession,
} from '../session-info';

const session = (overrides: Partial<MentionableSession> = {}): MentionableSession => ({
	id: 'a1',
	name: 'Alpha',
	toolType: 'claude-code',
	cwd: '/work/alpha',
	...overrides,
});

const context = (overrides = {}) => ({
	sshRemoteName: (id: string) => (id === 'r1' ? 'Box' : undefined),
	isBusy: false,
	homeDir: '/home/me',
	...overrides,
});

describe('toGroupChatSessionInfo', () => {
	it('carries what a participant needs to launch as its agent would', () => {
		const info = toGroupChatSessionInfo(
			session({
				customPath: '/opt/bin/claude',
				customArgs: '--foo',
				customEnvVars: { A: '1' },
				customModel: 'opus',
				customEffort: 'high',
				enableMaestroP: true,
				maestroPMode: 'dynamic',
				maestroPPath: '/p.js',
				autoRunFolderPath: '/runs',
			}),
			context({ isBusy: true })
		);

		expect(info).toEqual({
			id: 'a1',
			name: 'Alpha',
			toolType: 'claude-code',
			cwd: '/work/alpha',
			customPath: '/opt/bin/claude',
			customArgs: '--foo',
			customEnvVars: { A: '1' },
			customModel: 'opus',
			customEffort: 'high',
			enableMaestroP: true,
			maestroPMode: 'dynamic',
			maestroPPath: '/p.js',
			sshRemoteName: undefined,
			sshRemoteConfig: undefined,
			autoRunFolderPath: '/runs',
			isBusy: true,
		});
	});

	it('falls back from the working directory to the full path to the home directory', () => {
		expect(toGroupChatSessionInfo(session({ cwd: '', fullPath: '/full' }), context()).cwd).toBe(
			'/full'
		);
		expect(toGroupChatSessionInfo(session({ cwd: undefined }), context()).cwd).toBe('/home/me');
	});

	it('names an enabled SSH remote for the participant’s card, and keeps the whole config', () => {
		const ssh = { enabled: true, remoteId: 'r1' };
		const info = toGroupChatSessionInfo(session({ sessionSshRemoteConfig: ssh }), context());
		expect(info.sshRemoteName).toBe('Box');
		expect(info.sshRemoteConfig).toEqual(ssh);
	});

	it('names no remote for a disabled config, or one that no longer exists', () => {
		const off = { enabled: false, remoteId: 'r1' };
		expect(
			toGroupChatSessionInfo(session({ sessionSshRemoteConfig: off }), context()).sshRemoteName
		).toBeUndefined();
		const gone = { enabled: true, remoteId: 'zzz' };
		expect(
			toGroupChatSessionInfo(session({ sessionSshRemoteConfig: gone }), context()).sshRemoteName
		).toBeUndefined();
	});
});

describe('groupChatGroupLookup', () => {
	const groups = [
		{ id: 'g1', name: 'Platform', leadAgentId: 'lead' },
		{ id: 'g2', name: 'Parked', hidden: true },
		{ id: 'g3', name: 'Parked Child', parentGroupId: 'g2' },
		{ id: 'g4', name: 'Stale Lead', leadAgentId: 'moved' },
	];
	const agents = [
		{ id: 'lead', groupId: 'g1' },
		{ id: 'member', groupId: 'g1' },
		{ id: 'parked', groupId: 'g3' },
		{ id: 'moved', groupId: 'g1' },
		{ id: 'loose' },
	];
	const groupOf = groupChatGroupLookup(groups, agents);

	it('names the group and marks its lead', () => {
		expect(groupOf(agents[0])).toEqual({ groupName: 'Platform', isGroupLead: true });
		expect(groupOf(agents[1])).toEqual({ groupName: 'Platform' });
	});

	it('marks an agent hidden when its group inherits the hidden flag from a parent', () => {
		expect(groupOf(agents[2])).toEqual({ groupName: 'Parked Child', groupHidden: true });
	});

	it('honors a lead only while it is a member of the group it leads', () => {
		expect(groupOf(agents[3])).toEqual({ groupName: 'Platform' });
	});

	it('adds nothing for an agent with no group', () => {
		expect(groupOf(agents[4])).toEqual({});
	});

	it('carries the placement onto the session info', () => {
		const info = toGroupChatSessionInfo(
			session({ id: 'lead', groupId: 'g1' }),
			context({ group: groupOf({ id: 'lead', groupId: 'g1' }) })
		);
		expect(info).toMatchObject({ groupName: 'Platform', isGroupLead: true });
		expect(info.groupHidden).toBeUndefined();
	});
});
