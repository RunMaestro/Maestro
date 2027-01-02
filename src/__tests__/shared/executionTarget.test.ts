import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	getSessionExecutionTarget,
	isPairedStationRemoteId,
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
	PAIRED_STATION_REMOTE_PREFIX,
	turnHostPointer,
} from '../../shared/executionTarget';
import {
	buildSharedHistoryContext,
	getSessionSshRemoteId,
	isSessionRemote,
} from '../../renderer/utils/sessionHelpers';
import { buildHostedAgentSession } from '../../renderer/services/hostedAgents';
import {
	fileOpRemoteId,
	PairedStationRemoteError,
	pathPickerRemoteId,
	pickDirectory,
	pickFile,
	usePathPickerStore,
} from '../../renderer/services/pathPicker';
import { spawnPtyForTab } from '../../renderer/services/terminalSpawn';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { Session, TerminalTab } from '../../renderer/types';

describe('turnHostPointer', () => {
	const lifted = (extra: Record<string, unknown> = {}) => ({
		liftedTo: { peer: 'tome', agentId: 'a1', at: 1, ...extra },
	});

	it('names the host of a lifted agent only while hosted agents are on', () => {
		expect(turnHostPointer(lifted(), true)?.peer).toBe('tome');
		expect(turnHostPointer(lifted(), false)).toBeUndefined();
	});

	it('names no host for an agent that was never lifted', () => {
		expect(turnHostPointer({}, true)).toBeUndefined();
	});

	it('always names the host of a paired station, whatever the setting says', () => {
		expect(turnHostPointer(lifted({ stationRemoteId: 'paired:st-1' }), false)?.peer).toBe('tome');
	});
});

describe('executionTarget classification', () => {
	it('identifies paired station remote IDs by prefix', () => {
		expect(PAIRED_STATION_REMOTE_PREFIX).toBe('paired:');
		expect(isPairedStationRemoteId('paired:station-1')).toBe(true);
		expect(isPairedStationRemoteId('paired:')).toBe(true);
		expect(isPairedStationRemoteId('remote-ssh-1')).toBe(false);
		expect(isPairedStationRemoteId('')).toBe(false);
		expect(isPairedStationRemoteId(null)).toBe(false);
		expect(isPairedStationRemoteId(undefined)).toBe(false);
	});

	it('classifies local, ssh, and paired sessions accurately', () => {
		const local = {};
		const sshByConfig = { sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-1' } };
		const sshBySpawn = { sshRemoteId: 'ssh-1' };
		const sshDisabledWithStaleId = {
			sshRemoteId: 'ssh-1',
			sessionSshRemoteConfig: { enabled: false, remoteId: 'ssh-1' },
		};
		const sshHostedStation = {
			liftedTo: { peer: 'tome', agentId: 'a1', at: 1, stationRemoteId: 'ssh-1' },
			sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-1' },
		};
		const pairedStation = {
			liftedTo: { peer: 'tome', agentId: 'a1', at: 1, stationRemoteId: 'paired:st-1' },
		};
		const pairedHost = {
			liftedTo: { peer: 'tome', agentId: 'a1', at: 1, hostRemoteId: 'paired:st-2' },
		};
		const pairedBySshField = {
			sessionSshRemoteConfig: { enabled: true, remoteId: 'paired:st-3' },
		};
		const pairedByDisabledSshField = {
			sessionSshRemoteConfig: { enabled: false, remoteId: 'paired:st-4' },
		};

		expect(getSessionExecutionTarget(null)).toBe('local');
		expect(getSessionExecutionTarget(undefined)).toBe('local');
		expect(getSessionExecutionTarget(local)).toBe('local');
		expect(getSessionExecutionTarget(sshDisabledWithStaleId)).toBe('local');

		expect(getSessionExecutionTarget(sshByConfig)).toBe('ssh');
		expect(getSessionExecutionTarget(sshBySpawn)).toBe('ssh');
		expect(getSessionExecutionTarget(sshHostedStation)).toBe('ssh');

		expect(getSessionExecutionTarget(pairedStation)).toBe('paired');
		expect(getSessionExecutionTarget(pairedHost)).toBe('paired');
		expect(getSessionExecutionTarget(pairedBySshField)).toBe('paired');
		expect(getSessionExecutionTarget(pairedByDisabledSshField)).toBe('paired');

		expect(isPairedStationSession(pairedStation)).toBe(true);
		expect(isPairedStationSession(pairedHost)).toBe(true);
		expect(isPairedStationSession(pairedBySshField)).toBe(true);
		expect(isPairedStationSession(sshHostedStation)).toBe(false);
		expect(isPairedStationSession({ liftedTo: 'malformed' })).toBe(false);
	});
});

describe('sessionHelpers paired station guards', () => {
	it('treats paired station sessions as non-SSH and never leaks paired:* remote IDs', () => {
		const pairedSession = {
			liftedTo: { peer: 'mac', agentId: 'a1', at: 1, stationRemoteId: 'paired:mac-1' },
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'paired:mac-1',
				shareHistoryToProjectDir: true,
			},
			cwd: '/Users/dev/project',
		};
		expect(isSessionRemote(pairedSession)).toBe(false);
		expect(getSessionSshRemoteId(pairedSession)).toBeUndefined();
		expect(buildSharedHistoryContext(pairedSession)).toBeUndefined();

		const sshSession = {
			liftedTo: { peer: 'box', agentId: 'a2', at: 1, stationRemoteId: 'remote-box' },
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'remote-box',
				shareHistoryToProjectDir: true,
			},
			cwd: '/srv/project',
		};
		expect(isSessionRemote(sshSession)).toBe(true);
		expect(getSessionSshRemoteId(sshSession)).toBe('remote-box');
		expect(buildSharedHistoryContext(sshSession)).toEqual({
			sshRemoteId: 'remote-box',
			remoteCwd: '/srv/project',
		});
	});
});

describe('buildHostedAgentSession for paired vs SSH peers', () => {
	const hostAgent: AgentRecord = {
		id: 'agent-1',
		name: 'Builder',
		toolType: 'claude-code',
		cwd: '/srv/builder',
		aiTabs: [{ id: 'tab-1' }],
	};

	it('attaches sessionSshRemoteConfig for SSH peers', () => {
		const session = buildHostedAgentSession(
			{ peerId: 'gpu-box', remoteId: 'remote-gpu' },
			hostAgent,
			{ station: true }
		);
		expect(session.sessionSshRemoteConfig).toEqual({ enabled: true, remoteId: 'remote-gpu' });
		expect(getSessionExecutionTarget(session)).toBe('ssh');
		expect(isSessionRemote(session)).toBe(true);
		expect(getSessionSshRemoteId(session)).toBe('remote-gpu');
	});

	it('omits sessionSshRemoteConfig for paired Zero-SSH peers', () => {
		const session = buildHostedAgentSession(
			{ peerId: 'studio-mac', remoteId: 'paired:studio-mac' },
			hostAgent,
			{ station: true }
		);
		expect(session.sessionSshRemoteConfig).toBeUndefined();
		expect(session.liftedTo).toMatchObject({
			peer: 'studio-mac',
			agentId: 'agent-1',
			stationRemoteId: 'paired:studio-mac',
		});
		expect(isPairedStationSession(session)).toBe(true);
		expect(getSessionExecutionTarget(session)).toBe('paired');
		expect(isSessionRemote(session)).toBe(false);
		expect(getSessionSshRemoteId(session)).toBeUndefined();
	});
});

describe('wrong-machine execution guards for paired station sessions', () => {
	const pairedSession = {
		id: 'sess-paired-1',
		name: 'Paired Agent',
		toolType: 'claude-code',
		cwd: '/remote/repo',
		projectRoot: '/remote/repo',
		liftedTo: { peer: 'station', agentId: 'a1', at: 1, stationRemoteId: 'paired:st-1' },
	} as unknown as Session;

	beforeEach(() => {
		usePathPickerStore.setState({ request: null });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('prevents pathPicker from opening the hub-local OS dialog for paired sessions or paired:* IDs', async () => {
		const selectFolder = vi.fn().mockResolvedValue('/hub/local/dir');
		const selectFile = vi.fn().mockResolvedValue('/hub/local/file.txt');
		vi.stubGlobal('window', {
			maestro: {
				dialog: { selectFolder, selectFile },
			},
		});

		const remoteId = pathPickerRemoteId(pairedSession);
		expect(remoteId).toBe('paired:st-1');
		expect(() => fileOpRemoteId(remoteId)).toThrow(PairedStationRemoteError);
		expect(() => fileOpRemoteId(remoteId)).toThrow(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);

		await expect(pickDirectory({ sshRemoteId: remoteId })).resolves.toBeNull();
		await expect(pickFile({ sshRemoteId: remoteId })).resolves.toBeNull();
		await expect(pickDirectory({ session: pairedSession })).resolves.toBeNull();
		await expect(pickFile({ session: pairedSession })).resolves.toBeNull();

		expect(selectFolder).not.toHaveBeenCalled();
		expect(selectFile).not.toHaveBeenCalled();
		expect(usePathPickerStore.getState().request).toBeNull();
	});

	it('refuses terminal PTY spawns for paired station sessions without calling process.spawnTerminalTab', async () => {
		const spawnTerminalTab = vi.fn();
		vi.stubGlobal('window', {
			maestro: {
				process: { spawnTerminalTab },
			},
		});

		const onPid = vi.fn();
		const onSpawnFailure = vi.fn();
		const tab = {
			id: 'term-1',
			name: 'Shell',
			pid: 0,
			ptyInitialized: false,
			state: 'idle',
		} as unknown as TerminalTab;

		await spawnPtyForTab({
			session: pairedSession,
			tab,
			onPid,
			onSpawnFailure,
		});

		expect(spawnTerminalTab).not.toHaveBeenCalled();
		expect(onPid).not.toHaveBeenCalled();
		expect(onSpawnFailure).toHaveBeenCalledWith(
			'term-1',
			expect.stringMatching(/paired with this computer without SSH.*cannot open a terminal/)
		);
	});
});
