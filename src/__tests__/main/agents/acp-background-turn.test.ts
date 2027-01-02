/**
 * The one launch of every `acp` turn outside a chat. Each surface tests that it uses it.
 */
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
	settings: {} as Record<string, unknown>,
	sessions: [] as Array<Record<string, unknown>>,
}));
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback: unknown) => stores.settings[key] ?? fallback,
	}),
	getSessionsStore: () => ({
		get: (key: string, fallback: unknown) => (key === 'sessions' ? stores.sessions : fallback),
	}),
}));
vi.mock('../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: async () => 'ssh',
}));
const mockRecord = vi.hoisted(() => vi.fn());
vi.mock('../../../main/agents/acp-capabilities', () => ({ recordAcpCapabilities: mockRecord }));

import {
	acpSpawnAudience,
	planAcpBackgroundTurn,
	type AcpBackgroundTurnInput,
} from '../../../main/agents/acp-background-turn';
import { ACP_PRESETS } from '../../../shared/acp/presets';
import { ACP_NO_COMMAND_MESSAGE } from '../../../shared/maestro-lib/harness/acp/failure';
import { sshUnresolvedRemoteMessage } from '../../../shared/maestro-lib/launch/ssh-spawn-wrapper';

// Absent on purpose: a command that is not found is passed on as typed.
const COMMAND = path.join(path.sep, 'no-such-dir', 'agent');
const preset = ACP_PRESETS.find((candidate) => candidate.readOnlyModeId)!;
const SAVED = {
	id: 'agent-1',
	toolType: 'acp',
	customPath: path.join(path.sep, 'no-such-dir', 'saved-agent'),
	customModel: 'saved-model',
	customEffort: 'high',
	acpPresetId: preset.id,
};

const FEATURE_ON = { encoreFeatures: { acpAgents: true } };
const GONE = { enabled: true, remoteId: 'gone' };
const REMOTE = {
	id: 'r1',
	name: 'Big Box',
	host: 'box.example',
	port: 22,
	username: 'me',
	privateKeyPath: '',
	enabled: true,
};

const input = (overrides: Partial<AcpBackgroundTurnInput> = {}): AcpBackgroundTurnInput => ({
	sessionId: 'groomer-1',
	cwd: '/project',
	prompt: 'Summarize this',
	command: COMMAND,
	args: ['--acp'],
	permissionMode: 'readonly',
	audience: 'maestro',
	...overrides,
});

async function configOf(overrides: Partial<AcpBackgroundTurnInput> = {}) {
	const planned = await planAcpBackgroundTurn(input(overrides));
	if (!planned.ok) throw new Error(planned.error);
	return planned.config;
}

beforeEach(() => {
	mockRecord.mockClear();
	stores.settings = { ...FEATURE_ON };
	stores.sessions = [];
});

describe('planAcpBackgroundTurn', () => {
	// A caller that spawns after this would wait for an exit that never comes.
	it('refuses before anything starts while the feature is off', async () => {
		stores.settings = {};
		await expect(planAcpBackgroundTurn(input())).resolves.toEqual({
			ok: false,
			error: expect.stringContaining('ACP Agents'),
		});
	});

	it('plans a native one-shot turn with the arguments and variables of the agent', async () => {
		stores.settings = { ...FEATURE_ON, shellEnvVars: { SHARED: 'settings' } };
		expect(await configOf({ customEnvVars: { OWN: 'agent' }, modelId: 'fast' })).toMatchObject({
			sessionId: 'groomer-1',
			toolType: 'acp',
			cwd: '/project',
			command: COMMAND,
			args: [],
			nativeAcpArgs: ['--acp'],
			prompt: 'Summarize this',
			shellEnvVars: { SHARED: 'settings' },
			customEnvVars: { OWN: 'agent' },
			modelId: 'fast',
			harnessControlMode: 'native',
			permissionMode: 'readonly',
			acpTurnAudience: 'maestro',
		});
	});

	it('names no earlier session, keeps no process and gives no MCP servers', async () => {
		stores.sessions = [{ ...SAVED, agentSessionId: 'the-users-session' }];
		const config = await configOf({ ownerAgentId: 'agent-1' });
		expect(config.agentSessionId).toBeUndefined();
		expect(config.persistentNativeProcess).toBeUndefined();
		expect(JSON.stringify(config)).not.toMatch(/the-users-session|mcp/i);
	});

	it('takes what the caller does not have from the saved agent', async () => {
		stores.sessions = [SAVED];
		expect(await configOf({ ownerAgentId: 'agent-1', command: undefined })).toMatchObject({
			command: SAVED.customPath,
			modelId: 'saved-model',
			effort: 'high',
			acpPresetId: preset.id,
		});
		expect(await configOf({ ownerAgentId: 'agent-1', modelId: 'fast' })).toMatchObject({
			command: COMMAND,
			modelId: 'fast',
		});
	});

	it('records what the session shows under the saved agent, and nothing without one', async () => {
		stores.sessions = [SAVED];
		const config = await configOf({ ownerAgentId: 'agent-1' });
		config.onAcpSession?.({ agentCapabilities: {} }, { commands: true });
		expect(mockRecord).toHaveBeenCalledWith(
			SAVED,
			{ agentCapabilities: {} },
			{ commands: true },
			undefined
		);
		expect((await configOf()).onAcpSession).toBeUndefined();
	});

	it('runs on the remote of the agent with the command as typed, and records what it can do there', async () => {
		stores.settings = {
			...FEATURE_ON,
			sshRemotes: [REMOTE],
			shellEnvVars: { SHARED: 'settings', OWN: 'x' },
		};
		stores.sessions = [{ ...SAVED, customPath: 'remote-agent' }];
		const config = await configOf({
			ownerAgentId: 'agent-1',
			command: undefined,
			cwd: '~/project',
			customEnvVars: { OWN: 'agent' },
			sshRemoteConfig: { enabled: true, remoteId: 'r1' },
			querySource: 'cue',
		});
		expect(config).toMatchObject({
			command: 'ssh',
			nativeAcpArgs: config.acpSsh!.args,
			prompt: 'Summarize this',
			sshRemoteId: 'r1',
			sshRemoteHost: 'box.example',
			acpSsh: { agentCommand: 'remote-agent', cwd: '~/project' },
		});
		// They are in the line that goes to the remote, and nowhere the local spawn can use them.
		expect(config.shellEnvVars).toBeUndefined();
		expect(config.customEnvVars).toBeUndefined();
		const { stdinPrelude } = config.acpSsh!;
		expect(stdinPrelude).toContain("SHARED='settings'");
		expect(stdinPrelude).toContain("OWN='agent'");
		expect(stdinPrelude).toContain("MAESTRO_QUERY_SOURCE='cue'");

		config.onAcpSession?.({ agentCapabilities: {} }, {});
		expect(mockRecord.mock.calls[0][3]).toBe('r1');
	});

	it('takes nothing from an owner that runs another provider', async () => {
		stores.sessions = [{ ...SAVED, toolType: 'claude-code' }];
		const config = await configOf({ ownerAgentId: 'agent-1' });
		expect(config.modelId).toBeUndefined();
		expect(config.acpPresetId).not.toBe(preset.id);
	});

	it.each([
		['a remote that is gone', { sshRemoteConfig: GONE }, sshUnresolvedRemoteMessage(GONE)],
		['no command', { command: '  ' }, ACP_NO_COMMAND_MESSAGE],
	] as const)('refuses a turn with %s', async (_label, overrides, error) => {
		await expect(planAcpBackgroundTurn(input(overrides))).resolves.toEqual({ ok: false, error });
	});
});

describe('acpSpawnAudience', () => {
	it.each([
		['a chat turn', 'tab-1', 'user', SAVED, 'user'],
		// Its agent may not be stored yet, and the user still sits in front of it.
		['a chat turn of an agent that is not saved', 'tab-1', 'user', undefined, 'user'],
		['an automated turn in a tab', 'tab-1', 'auto', SAVED, 'background'],
		['a synopsis or a batch turn', undefined, 'user', SAVED, 'background'],
		['a wizard turn', undefined, 'user', undefined, 'maestro'],
	] as const)('%s', (_label, tabId, querySource, savedAgent, audience) => {
		expect(acpSpawnAudience({ tabId, querySource, savedAgent })).toBe(audience);
	});
});
