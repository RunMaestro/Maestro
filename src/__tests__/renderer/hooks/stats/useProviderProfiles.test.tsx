/**
 * Tests for useProviderProfiles: which account a hosted agent is filed under.
 *
 * Its host runs the turns with the host's own provider-level variables, so this
 * computer's `CLAUDE_CONFIG_DIR` (or default account) must never name it.
 */

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProviderProfiles } from '../../../../renderer/hooks/stats/useProviderProfiles';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { Session } from '../../../../renderer/types';
import { createMockSession, pairedStationFields } from '../../../helpers/mockSession';

vi.mock('../../../../renderer/utils/homeDir', () => ({
	getHomeDir: () => '/home/tester',
	getHomeDirAsync: () => Promise.resolve('/home/tester'),
}));

const lifted: Partial<Session> = {
	sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
	liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
} as Partial<Session>;

async function profilesOf(overrides: Partial<Session>) {
	const sessions = [createMockSession({ id: 'a', toolType: 'claude-code', ...overrides })];
	const { result } = renderHook(() => useProviderProfiles(sessions));
	await waitFor(() => expect(result.current.ready).toBe(true), { interval: 5 });
	return result.current.profiles;
}

beforeEach(() => {
	useSettingsStore.setState({ federationHostedAgents: true });
	window.maestro.agents.getCustomEnvVars = vi
		.fn()
		.mockResolvedValue({ CLAUDE_CONFIG_DIR: '/home/tester/.claude-here' });
});

describe('useProviderProfiles for a hosted agent', () => {
	it.each([
		['lifted over SSH', lifted],
		['on a paired station', pairedStationFields()],
	])('withholds the account of an agent %s that names none', async (_label, fields) => {
		expect(await profilesOf(fields)).toEqual([]);
	});

	it("files an account its own record names under the host, not this computer's", async () => {
		const [profile] = await profilesOf({
			...pairedStationFields(),
			customEnvVars: { CLAUDE_CONFIG_DIR: '/home/tester/.claude-smash' },
		});
		expect(profile).toMatchObject({
			accountKey: '/home/tester/.claude-smash',
			sshRemoteId: 'paired:st1',
		});
		expect(profile.shortLabel).toContain('@ station');
	});

	it('follows the provider-level account again while hosting is off', async () => {
		useSettingsStore.setState({ federationHostedAgents: false });
		const [profile] = await profilesOf(lifted);
		expect(profile.accountKey).toBe('/home/tester/.claude-here');
	});
});
