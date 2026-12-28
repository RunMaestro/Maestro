/**
 * Tests for the window side of Move to Host (FED-SSH-06): pending writes flush before main reads
 * the agent, the plan is a dry run, a lift toasts where to send next, and a lifted agent's pointer
 * opens the mirrored agent (or says why it cannot).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: vi.fn(),
}));
const flush = vi.fn(async () => undefined);
vi.mock('../../../renderer/services/sessionPersistenceFlush', () => ({
	flushSessionPersistenceNow: () => flush(),
}));

import {
	moveAgentToHost,
	notifyMovedToHost,
	offlineMoveBackPrompt,
	planMoveToHost,
	requestMoveBackFromHost,
	requestMoveToHost,
	setupRemoteHostFromWindow,
	startPeerHost,
	turnOnHostingForRemote,
} from '../../../renderer/services/agentLift';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { resetStores } from '../../helpers';

const lift = vi.fn();
const setupHost = vi.fn();
const unlift = vi.fn();

const okAnswer = {
	ok: true,
	planText: 'Lifting "Docs"',
	result: {
		dryRun: false,
		plan: { agent: { name: 'Docs' }, peer: 'box', remote: { id: 'r1', name: 'box' } },
		target: 'box:h1',
		notices: ['image refs stayed'],
	},
};

beforeEach(() => {
	resetStores(usePeerMirrorStore, useModalStore);
	vi.mocked(notifyToast).mockClear();
	flush.mockClear();
	lift.mockReset();
	setupHost.mockReset();
	unlift.mockReset();
	(window as unknown as { maestro: Record<string, unknown> }).maestro = {
		...(window as unknown as { maestro?: Record<string, unknown> }).maestro,
		federation: { lift, setupHost, unlift },
	};
});

describe('planMoveToHost / moveAgentToHost', () => {
	it('flushes pending writes, then asks main for a dry run', async () => {
		lift.mockResolvedValue({ ok: true, planText: 'Would lift', result: { dryRun: true } });
		const answer = await planMoveToHost('s1', true);
		expect(flush).toHaveBeenCalledBefore(lift);
		expect(lift).toHaveBeenCalledWith('s1', { dryRun: true, withEnv: true });
		expect(answer).toMatchObject({ ok: true, planText: 'Would lift' });
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('lifts, and leaves showing the outcome to the caller', async () => {
		lift.mockResolvedValue(okAnswer);
		const answer = await moveAgentToHost('s1', false);
		expect(lift).toHaveBeenCalledWith('s1', { dryRun: false, withEnv: false });
		expect(answer.ok).toBe(true);
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('pops the notices and the move up only when the window is gone', () => {
		const result = okAnswer.result as unknown as Parameters<typeof notifyMovedToHost>[0];
		for (const popup of [true, false]) {
			vi.mocked(notifyToast).mockClear();
			notifyMovedToHost(result, { popup });
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					color: 'yellow',
					message: 'image refs stayed',
					historyOnly: !popup,
				})
			);
			expect(notifyToast).toHaveBeenLastCalledWith(
				expect.objectContaining({
					color: 'green',
					message: expect.stringContaining('keeps working'),
					historyOnly: !popup,
					flashWhenToastsOff: true,
				})
			);
		}
	});

	it('answers a refusal and a rejected IPC call without a success toast', async () => {
		lift.mockResolvedValueOnce({ ok: false, code: 'LIFT_BUSY', error: 'busy' });
		expect(await moveAgentToHost('s1', false)).toEqual({
			ok: false,
			code: 'LIFT_BUSY',
			error: 'busy',
		});
		lift.mockRejectedValueOnce(new Error('ipc down'));
		expect(await moveAgentToHost('s1', false)).toMatchObject({ ok: false, code: 'LIFT_FAILED' });
		expect(notifyToast).not.toHaveBeenCalled();
	});
});

describe('requestMoveBackFromHost', () => {
	const confirmModal = () =>
		useModalStore.getState().modals.get('confirm')?.data as
			| { message: string; onConfirm: () => void }
			| undefined;

	it("offers this machine's copy when the host reports a turn no Stop here can end", async () => {
		unlift
			.mockResolvedValueOnce({
				ok: false,
				code: 'RETURN_BUSY',
				error: '"Archer" is running a turn on its host (tab "Cue Model", started 2 days ago).',
			})
			.mockResolvedValueOnce({
				ok: true,
				result: { agent: { name: 'Archer' }, from: 'box:h1', tabs: 0, newTabs: 0 },
			});
		requestMoveBackFromHost('s1', 'Archer', 'box');
		confirmModal()!.onConfirm();
		await vi.waitFor(() => expect(confirmModal()?.message).toContain('started 2 days ago'), {
			interval: 5,
		});
		expect(unlift).toHaveBeenLastCalledWith('s1', { offline: false });
		confirmModal()!.onConfirm();
		await vi.waitFor(() => expect(unlift).toHaveBeenLastCalledWith('s1', { offline: true }), {
			interval: 5,
		});
	});

	it('warns when another computer moved the agent there and this one only added it', () => {
		const agent = (added?: true) =>
			({
				id: 's1',
				liftedTo: { peer: 'box', agentId: 'h1', at: 1, ...(added && { added }) },
			}) as never;
		useSessionStore.setState({ sessions: [agent()] });
		requestMoveBackFromHost('s1', 'Archer', 'box');
		expect(confirmModal()!.message).not.toContain('other computers');
		useSessionStore.setState({ sessions: [agent(true)] });
		requestMoveBackFromHost('s1', 'Archer', 'box');
		expect(confirmModal()!.message).toContain('other computers that use "Archer" on box lose it');
	});

	it('offers no fallback for a refusal an offline return cannot help', () => {
		expect(offlineMoveBackPrompt({ code: 'RETURN_NOT_HOSTED', error: 'no' }, 'A', 'box')).toBe(
			undefined
		);
		expect(
			offlineMoveBackPrompt({ code: 'LIFT_HOST_FAILED', error: 'window gone.' }, 'A', 'box')
		).toContain('box could not hand "A" over: window gone.');
		expect(offlineMoveBackPrompt({ code: 'PEER_NOT_CONNECTED', error: 'x' }, 'A', 'box')).toContain(
			'box cannot be reached.'
		);
	});
});

describe('requestMoveToHost', () => {
	it('opens the Move to Host modal for the agent', () => {
		requestMoveToHost('s1');
		const modal = useModalStore.getState().modals.get('moveToHost');
		expect(modal).toMatchObject({ open: true, data: { sessionId: 's1' } });
	});
});

describe('setupRemoteHostFromWindow / startPeerHost', () => {
	const started = { ok: true, result: { cli: 'installed' }, peer: { peerId: 'box' } };

	it('asks main to set the host up with the options given', async () => {
		setupHost.mockResolvedValue(started);
		expect(await setupRemoteHostFromWindow('r1', { restart: true })).toEqual(started);
		expect(setupHost).toHaveBeenCalledWith('r1', { restart: true });
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('toasts a refusal unless the caller shows it itself', async () => {
		setupHost.mockResolvedValue({ ok: false, code: 'foreign-cli', error: 'Not ours.' });
		await setupRemoteHostFromWindow('r1');
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'red', message: 'Not ours.' })
		);
		vi.mocked(notifyToast).mockClear();
		await setupRemoteHostFromWindow('r1', {}, { toastOnError: false });
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('answers a rejected IPC call as a failure', async () => {
		setupHost.mockRejectedValue(new Error('main went away'));
		expect(await setupRemoteHostFromWindow('r1', {}, { toastOnError: false })).toMatchObject({
			ok: false,
			code: 'SETUP_FAILED',
		});
	});

	it('Start Host says it is starting, then that the host runs', async () => {
		setupHost.mockResolvedValue(started);
		expect(await startPeerHost('r1', 'box')).toBe(true);
		expect(vi.mocked(notifyToast).mock.calls.map((call) => call[0].title)).toEqual([
			'Starting the host on box',
			'Host running on box',
		]);
	});
});

describe('turnOnHostingForRemote', () => {
	const remote = {
		id: 'r1',
		name: 'box',
		host: 'box.local',
		port: 22,
		username: 'me',
		privateKeyPath: '',
		enabled: true,
		sshOptions: { ServerAliveInterval: '30' },
	};
	const settingsSet = vi.fn(async () => undefined);
	const getConfigs = vi.fn();
	const saveConfig = vi.fn();

	beforeEach(() => {
		useSettingsStore.setState({ federationHostedAgents: false });
		settingsSet.mockClear();
		getConfigs.mockReset();
		saveConfig.mockReset();
		const maestro = (window as unknown as { maestro: Record<string, unknown> }).maestro;
		maestro.settings = { ...(maestro.settings as object), set: settingsSet };
		maestro.sshRemote = { getConfigs, saveConfig };
	});

	it('turns hosted agents on and the remote back into Federation, keeping its other fields', async () => {
		getConfigs.mockResolvedValue({ success: true, configs: [{ ...remote, federation: false }] });
		saveConfig.mockResolvedValue({ success: true, config: remote });
		expect(await turnOnHostingForRemote('r1')).toEqual({ ok: true });
		expect(useSettingsStore.getState().federationHostedAgents).toBe(true);
		expect(settingsSet).toHaveBeenCalledWith('federationHostedAgents', true);
		expect(saveConfig).toHaveBeenCalledWith({ ...remote, enabled: true, federation: undefined });
	});

	it('enables a disabled remote', async () => {
		getConfigs.mockResolvedValue({ success: true, configs: [{ ...remote, enabled: false }] });
		saveConfig.mockResolvedValue({ success: true, config: remote });
		await turnOnHostingForRemote('r1');
		expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1', enabled: true }));
	});

	it('writes nothing that is already on', async () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		getConfigs.mockResolvedValue({ success: true, configs: [remote] });
		expect(await turnOnHostingForRemote('r1')).toEqual({ ok: true });
		expect(settingsSet).not.toHaveBeenCalled();
		expect(saveConfig).not.toHaveBeenCalled();
	});

	it('answers a missing remote or a refused save as a failure', async () => {
		getConfigs.mockResolvedValue({ success: true, configs: [] });
		expect(await turnOnHostingForRemote('r1')).toEqual({
			ok: false,
			error: 'SSH remote not found',
		});
		getConfigs.mockResolvedValue({ success: true, configs: [{ ...remote, federation: false }] });
		saveConfig.mockResolvedValue({ success: false, error: 'Invalid configuration' });
		expect(await turnOnHostingForRemote('r1')).toEqual({
			ok: false,
			error: 'Invalid configuration',
		});
	});
});
