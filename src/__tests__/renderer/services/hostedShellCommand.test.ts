/**
 * A hosted agent's `!command` runs on its host: asked for once, followed to its end over a link that
 * may drop, and never run here or over SSH when the host cannot.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatShellCommandRequest, ChatShellRun } from '../../../shared/chatShellCommands';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { MirroredActionAnswer } from '../../../renderer/services/peerMirror';
import {
	cancelShellCommand,
	hasActiveShellCommands,
	isShellCommandRunning,
	runShellCommand,
} from '../../../renderer/services/shellCommand';
import { startHostedShellFollowing } from '../../../renderer/services/hostedShellCommand';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { LogEntry } from '../../../renderer/types';
import { resetStores } from '../../helpers/resetStores';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const maestro = window.maestro as unknown as Record<string, unknown>;
const act = vi.fn();
type Verb = Omit<ChatShellCommandRequest, 'sessionId'>;
type Answer = Partial<ChatShellRun> | Extract<MirroredActionAnswer, { ok: false }>;

/** What the host answers per verb: a run's fields, or a failure. */
let host: Record<Verb['action'], (request: Verb) => Answer>;

const setLink = (connection: 'connected' | 'lost') => {
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[{ id: 'h1', name: 'Docs', toolType: 'claude-code', cwd: '/srv/app', aiTabs: [{ id: 't1' }] }],
		[],
		1
	);
	usePeerMirrorStore.getState().hydrate([{ ...peer, connection }]);
};
const card = (): LogEntry => useSessionStore.getState().sessions[0].aiTabs[0].logs[0];
const verbs = (action: Verb['action']): Verb[] =>
	act.mock.calls.map((call) => call[2] as Verb).filter((request) => request.action === action);
const run = (extra: Partial<Parameters<typeof runShellCommand>[0]> = {}) =>
	runShellCommand({
		session: useSessionStore.getState().sessions[0],
		tabId: 't1',
		command: 'make',
		logId: 'r1',
		reveal: false,
		...extra,
	});

describe('a hosted shell command', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetStores(usePeerMirrorStore, useSessionStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		setLink('connected');
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'row',
					cwd: '/srv/app',
					liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
					sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
					activeTabId: 't1',
					aiTabs: [createMockAITab({ id: 't1', logs: [] })],
				}),
			],
		});
		host = {
			run: () => ({ status: 'running' }),
			read: () => ({ status: 'running', raw: '' }),
			stop: () => ({ status: 'running' }),
		};
		act.mockReset();
		act.mockImplementation(async (_peer: unknown, _agent: string, request: Verb) => {
			const answer = host[request.action](request);
			if ('ok' in answer) return answer;
			return {
				ok: true,
				result: {
					kind: 'chat-shell',
					run: { runId: 'r1', tabId: 't1', command: 'make', cwd: '/srv/app', ...answer },
				},
			};
		});
		maestro.federation = { act };
		vi.mocked(window.maestro.process.runCommand).mockClear();
	});

	afterEach(() => {
		expect(window.maestro.process.runCommand).not.toHaveBeenCalled();
		vi.useRealTimers();
		delete maestro.federation;
		useSettingsStore.setState({ federationHostedAgents: false });
	});

	it('streams the output into the card and ends it as the host says', async () => {
		let output = 'one\n';
		let status: ChatShellRun['status'] = 'running';
		host.read = ({ rawFrom }) => ({
			status,
			raw: output.slice(rawFrom),
			...(status === 'finished' ? { exitCode: 2 } : {}),
		});
		const done = run({ originHost: 'phone' });
		expect(card()).toMatchObject({
			id: 'r1',
			sentFrom: 'phone',
			shellCommand: { status: 'running' },
		});
		await vi.advanceTimersByTimeAsync(300);
		expect(card().text).toBe('one\n');
		expect(isShellCommandRunning('r1')).toBe(true);
		// It goes on when this app quits, so it never holds a quit or an update.
		expect(hasActiveShellCommands()).toBe(false);

		output += 'two\n';
		status = 'finished';
		await vi.advanceTimersByTimeAsync(2_000);
		await done;
		expect(card()).toMatchObject({
			text: 'one\ntwo\n',
			shellCommand: { status: 'finished', exitCode: 2 },
		});
		expect(verbs('run')).toEqual([
			expect.objectContaining({ command: 'make', runId: 'r1', tabId: 't1', originHost: 'phone' }),
		]);
		expect(isShellCommandRunning('r1')).toBe(false);
	});

	it('finds the run again after the link dropped on its answer, and never asks for it twice', async () => {
		host.run = () => ({ ok: false, code: 'host-lost', error: 'lost' });
		const done = run();
		await vi.advanceTimersByTimeAsync(0);
		setLink('lost');
		await vi.advanceTimersByTimeAsync(60_000);
		// A host that is down is left to the peer mirror: a read would dial it past its backoff.
		expect(verbs('read')).toHaveLength(0);

		setLink('connected');
		host.read = () => ({ status: 'finished', exitCode: 0, raw: 'built\n' });
		await vi.advanceTimersByTimeAsync(6_000);
		await done;
		expect(card()).toMatchObject({ text: 'built\n', shellCommand: { exitCode: 0 } });
		expect(verbs('run')).toHaveLength(1);
	});

	it('says the command did not run when the host never got it', async () => {
		host.run = () => ({ ok: false, code: 'timeout', error: 'no answer from the host' });
		host.read = () => ({ ok: false, code: 'not-found', error: 'no run' });
		const done = run();
		await vi.advanceTimersByTimeAsync(20_000);
		await done;
		expect(card()).toMatchObject({
			text: expect.stringContaining('no answer from the host'),
			shellCommand: { status: 'finished', exitCode: 1 },
		});
		expect(verbs('run')).toHaveLength(1);
	});

	it('shows the refusal of a host too old to run it, and runs it nowhere else', async () => {
		host.run = () => ({ ok: false, code: 'unsupported', error: 'Update Maestro on it.' });
		await run();
		expect(card()).toMatchObject({
			text: expect.stringContaining('Update Maestro on it.'),
			shellCommand: { status: 'finished', exitCode: 1 },
		});
		expect(verbs('read')).toHaveLength(0);
	});

	it('stops the command on its host', async () => {
		let stopped = false;
		host.stop = () => ((stopped = true), { status: 'running' });
		host.read = () => (stopped ? { status: 'cancelled', exitCode: 137 } : { status: 'running' });
		const done = run();
		await vi.advanceTimersByTimeAsync(300);
		const stop = cancelShellCommand('r1');
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await stop).toBe(true);
		await done;
		expect(verbs('stop')).toEqual([expect.objectContaining({ runId: 'r1', tabId: 't1' })]);
		expect(card().shellCommand?.status).toBe('cancelled');
	});

	it('gives up on a run the host never confirms, and says it may have run', async () => {
		host.run = () => ({ ok: false, code: 'timeout', error: 'no answer from the host' });
		host.read = () => ({ ok: false, code: 'timeout', error: 'no answer from the host' });
		const done = run();
		await vi.advanceTimersByTimeAsync(90_000);
		await done;
		expect(card()).toMatchObject({
			text: expect.stringContaining('may or may not have run'),
			shellCommand: { status: 'cancelled' },
		});
	});

	it('keeps following a confirmed run while its host has no window to answer from', async () => {
		let answers: Answer = { status: 'running', raw: 'up\n' };
		host.read = () => answers;
		const done = run();
		await vi.advanceTimersByTimeAsync(300);
		answers = { ok: false, code: 'rejected', error: 'Maestro window is not available' };
		await vi.advanceTimersByTimeAsync(120_000);
		expect(card().shellCommand?.status).toBe('running');
		answers = { status: 'finished', exitCode: 0, raw: 'end\n' };
		await vi.advanceTimersByTimeAsync(6_000);
		await done;
		expect(card()).toMatchObject({ text: 'up\nend\n', shellCommand: { status: 'finished' } });
	});

	it('writes nothing and reads less often while the command is quiet', async () => {
		let printed = '';
		host.read = ({ rawFrom }) => ({ status: 'running', raw: printed.slice(rawFrom) });
		const done = run();
		await vi.advanceTimersByTimeAsync(20_000);
		const before = useSessionStore.getState().sessions;
		const reads = verbs('read').length;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(useSessionStore.getState().sessions).toBe(before);
		expect(verbs('read').length - reads).toBe(4);

		printed = 'late\n';
		await vi.advanceTimersByTimeAsync(5_000);
		expect(card().text).toBe('late\n');
		host.read = () => ({ status: 'finished', exitCode: 0 });
		await vi.advanceTimersByTimeAsync(5_000);
		await done;
	});

	it('follows a running card nobody here follows once its host is connected', async () => {
		setLink('lost');
		useSessionStore.getState().updateAiTab('row', 't1', (tab) => ({
			...tab,
			logs: [
				{
					id: 'r1',
					timestamp: 1,
					source: 'stdout',
					text: 'one\n',
					shellCommand: { command: 'make', cwd: '/srv/app', status: 'running' },
				},
			],
		}));
		host.read = ({ rawFrom }) => ({
			status: 'finished',
			exitCode: 0,
			raw: 'one\ntwo\n'.slice(rawFrom),
		});
		const stop = startHostedShellFollowing();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(act).not.toHaveBeenCalled();
		setLink('connected');
		await vi.advanceTimersByTimeAsync(1_000);
		stop();
		expect(card()).toMatchObject({ text: 'one\ntwo\n', shellCommand: { status: 'finished' } });
		expect(verbs('run')).toHaveLength(0);
	});

	it('stops a card another computer started, and follows it to its end', async () => {
		useSessionStore.getState().updateAiTab('row', 't1', (tab) => ({
			...tab,
			logs: [
				{
					id: 'r1',
					timestamp: 1,
					source: 'stdout',
					text: '',
					sentFrom: 'phone',
					shellCommand: { command: 'make', cwd: '/srv/app', status: 'running' },
				},
			],
		}));
		host.read = () => ({ status: 'cancelled', exitCode: 137, raw: 'half\n' });
		const stop = cancelShellCommand('r1');
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await stop).toBe(true);
		expect(card()).toMatchObject({ text: 'half\n', shellCommand: { status: 'cancelled' } });
	});
});
