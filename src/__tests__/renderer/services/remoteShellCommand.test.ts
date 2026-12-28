/**
 * Tests for src/renderer/services/remoteShellCommand.ts - the renderer end of
 * `maestro-cli dispatch --shell` and `maestro-cli shell read / stop`.
 *
 * The real runner is used, with only the process bridge faked, so these cover
 * that a CLI run is the same card a typed `!command` makes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../renderer/services/agentNavigation', () => ({ jumpToAgent: vi.fn() }));
vi.mock('../../../renderer/services/transcriptScroll', () => ({
	requestTranscriptScrollToBottom: vi.fn(),
}));

import { runRemoteChatShellCommand } from '../../../renderer/services/remoteShellCommand';
import { buildShellRunSessionId } from '../../../renderer/services/shellCommand';
import { jumpToAgent } from '../../../renderer/services/agentNavigation';
import { requestTranscriptScrollToBottom } from '../../../renderer/services/transcriptScroll';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { ChatShellCommandRequest, ChatShellRun } from '../../../shared/chatShellCommands';
import type { AITab } from '../../../renderer/types';

type Listener = (sessionId: string, arg: never) => void;
let data: Listener[] = [];
let exits: Listener[] = [];
const runCommand = vi.fn();
const cancelCommand = vi.fn();

const subscribe = (pick: () => Listener[]) => (cb: Listener) => {
	pick().push(cb);
	return () => {};
};
const processId = () => runCommand.mock.calls.at(-1)?.[0].sessionId as string;
const emit = (text: string) => data.forEach((l) => l(processId(), text as never));
const exit = (code: number) => exits.forEach((l) => l(processId(), code as never));

function seed(tabs: AITab[]): void {
	useSessionStore.setState({
		sessions: [createMockSession({ id: 's1', cwd: '/repo', activeTabId: 't1', aiTabs: tabs })],
		activeSessionId: 's1',
	});
}

async function ok(request: Partial<ChatShellCommandRequest>): Promise<ChatShellRun> {
	const result = await runRemoteChatShellCommand({
		action: 'read',
		sessionId: 's1',
		...request,
	});
	if (!result.success) throw new Error(result.error);
	return result.run;
}

const start = (extra: Partial<ChatShellCommandRequest> = {}) =>
	ok({ action: 'run', command: 'git status', background: true, ...extra });

beforeEach(() => {
	vi.clearAllMocks();
	data = [];
	exits = [];
	// Never resolves: the exit event is what settles a run in these tests.
	runCommand.mockReturnValue(new Promise(() => {}));
	cancelCommand.mockResolvedValue(true);
	(window as unknown as { maestro: unknown }).maestro = {
		process: {
			runCommand,
			cancelCommand,
			onData: subscribe(() => data),
			onStderr: () => () => {},
			onCommandExit: subscribe(() => exits),
		},
	};
	vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
		cb(0);
		return 1;
	});
	vi.stubGlobal('cancelAnimationFrame', () => {});
	seed([createMockAITab({ id: 't1', logs: [] }), createMockAITab({ id: 't2', logs: [] })]);
});

afterEach(() => vi.unstubAllGlobals());

describe('run', () => {
	it('answers at once with the id of a live card in the named tab', async () => {
		const run = await start({ tabId: 't2' });
		const session = useSessionStore.getState().sessions[0];
		const card = session.aiTabs[1].logs[0];
		expect(run).toMatchObject({ tabId: 't2', command: 'git status', status: 'running' });
		expect(run.runId).toBe(card.id);
		expect(card.shellCommand?.command).toBe('git status');
		expect(session.aiTabs[0].logs).toHaveLength(0);
		expect(session.aiCommandHistory).toEqual(['!git status']);
		expect(processId().startsWith(buildShellRunSessionId('s1', ''))).toBe(true);
	});

	it('answers a run it already has instead of starting it twice (a lost first answer)', async () => {
		const sent = { runId: 'named', originHost: 'laptop' };
		// The second can come while the first is on its way, or for a card that landed in another tab.
		const [first, second] = await Promise.all([start(sent), start(sent)]);
		expect([first.runId, second.runId]).toEqual(['named', 'named']);
		expect(await start({ ...sent, tabId: 't2' })).toMatchObject({ tabId: 't1', status: 'running' });
		// Main adds the variables the sender sent, by this id.
		expect(runCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: 'named' }));
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toMatchObject([
			{ id: 'named', sentFrom: 'laptop' },
		]);
		emit('\u001b[32mone');
		expect((await ok({ runId: 'named', rawFrom: 5 })).raw).toBe('one');
	});

	it('leaves the view and the scroll position alone in the background', async () => {
		await start();
		expect(jumpToAgent).not.toHaveBeenCalled();
		expect(requestTranscriptScrollToBottom).not.toHaveBeenCalled();
	});

	it('takes the user there when asked for focus', async () => {
		await start({ background: false, tabId: 't2' });
		expect(jumpToAgent).toHaveBeenCalledWith('s1', { tabId: 't2' });
		expect(requestTranscriptScrollToBottom).toHaveBeenCalledWith('s1', 't2');
	});

	it('refuses an unknown tab instead of running in the active one', async () => {
		const result = await runRemoteChatShellCommand({
			action: 'run',
			sessionId: 's1',
			tabId: 'gone',
			command: 'ls',
		});
		expect(result).toMatchObject({ success: false, code: 'TAB_NOT_FOUND' });
		expect(runCommand).not.toHaveBeenCalled();
	});

	it('refuses a wizard tab, whose transcript would hide the card', async () => {
		seed([
			createMockAITab({
				id: 't1',
				wizardState: { isActive: true } as AITab['wizardState'],
			}),
		]);
		const result = await runRemoteChatShellCommand({
			action: 'run',
			sessionId: 's1',
			command: 'ls',
		});
		expect(result).toMatchObject({ success: false, code: 'DISPATCH_REFUSED' });
		expect(runCommand).not.toHaveBeenCalled();
	});
});

describe('read', () => {
	it('returns plain text while running, then the exit code', async () => {
		const { runId } = await start();
		emit('\u001b[32mone\u001b[0m\ntwo\n');
		expect(await ok({ runId })).toMatchObject({
			status: 'running',
			output: 'one\ntwo',
			totalLines: 2,
		});
		exit(3);
		expect(await ok({ runId })).toMatchObject({ status: 'finished', exitCode: 3 });
	});

	it('keeps the last lines and reports the full count', async () => {
		const { runId } = await start();
		emit('a\nb\nc\n');
		expect(await ok({ runId, tail: 2 })).toMatchObject({ output: 'b\nc', totalLines: 3 });
	});

	it('finds a run by id in another tab, and the newest run without one', async () => {
		const first = await start({ tabId: 't2' });
		const second = await start({ tabId: 't2', command: 'ls' });
		expect((await ok({ runId: first.runId })).tabId).toBe('t2');
		expect((await ok({ tabId: 't2' })).runId).toBe(second.runId);
	});

	it('reports a card left running by a restart as interrupted', async () => {
		seed([
			createMockAITab({
				id: 't1',
				logs: [
					{
						id: 'old',
						timestamp: 1,
						source: 'stdout',
						text: 'partial',
						shellCommand: { command: 'sleep 99', cwd: '/repo', status: 'running' },
					},
				],
			}),
		]);
		expect(await ok({ runId: 'old' })).toMatchObject({ status: 'interrupted', output: 'partial' });
	});

	it('finds an old run in a parked transcript without loading the tab', async () => {
		const readParkedTranscript = vi.fn().mockResolvedValue({
			ok: true,
			rows: [
				{
					id: 'old',
					timestamp: 1,
					source: 'stdout',
					text: 'kept',
					shellCommand: { command: 'ls', cwd: '/repo', status: 'finished', exitCode: 0 },
				},
			],
		});
		Object.assign(window.maestro, { sessions: { readParkedTranscript } });
		const parked = createMockAITab({ id: 't2', logs: [], parkedTranscript: { v: 1 } as never });
		seed([createMockAITab({ id: 't1', logs: [] }), parked]);
		expect(await ok({ runId: 'old' })).toMatchObject({ tabId: 't2', output: 'kept', exitCode: 0 });
		expect(useSessionStore.getState().sessions[0].aiTabs[1]).toBe(parked);

		readParkedTranscript.mockResolvedValue({ ok: false, code: 'missing', message: 'Missing' });
		expect(
			await runRemoteChatShellCommand({ action: 'read', sessionId: 's1', runId: 'old' })
		).toMatchObject({ success: false, error: expect.stringContaining('could not be read') });
	});

	it('says so when nothing has run', async () => {
		expect(await runRemoteChatShellCommand({ action: 'read', sessionId: 's1' })).toMatchObject({
			success: false,
			code: 'RUN_NOT_FOUND',
		});
	});
});

describe('stop', () => {
	it('kills the process behind the card, and refuses one that has finished', async () => {
		const { runId } = await start();
		await ok({ action: 'stop', runId });
		expect(cancelCommand).toHaveBeenCalledWith(processId());
		exit(143);
		expect((await ok({ runId })).status).toBe('cancelled');
		expect(
			await runRemoteChatShellCommand({ action: 'stop', sessionId: 's1', runId })
		).toMatchObject({ success: false });
	});
});
