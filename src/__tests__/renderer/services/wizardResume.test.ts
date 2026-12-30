/**
 * Both wizards continue the provider session of the previous message instead of
 * sending the whole conversation again (#2451).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { conversationManager } from '../../../renderer/components/Wizard/services/conversationManager';
import {
	sendWizardMessage,
	startInlineWizardConversation,
	type InlineWizardConversationSession,
} from '../../../renderer/services/inlineWizardConversation';

type Listener = (...args: any[]) => void;
type Entry = { role: 'user' | 'assistant'; content: string };
type Turn = {
	id?: string;
	reply?: string;
	fail?: string;
	stderr?: boolean;
	/** The turn answers, and still ends badly. */
	error?: string;
	code?: number;
	signal?: number;
	beforeExit?: () => void;
};

const maestro = window.maestro as any;
let listeners: Record<string, Set<Listener>>;
let turns: Turn[];
const emit = (event: string, ...args: unknown[]) =>
	[...listeners[event]].forEach((l) => l(...args));
const spawns = () => maestro.process.spawn.mock.calls.map(([config]: any[]) => config);
const answer = (message: string) => JSON.stringify({ confidence: 50, ready: false, message });

/** One wizard: send a message with the history the screen shows. */
interface Driver {
	settings: Record<string, any>;
	send: (text: string, history: Entry[]) => Promise<{ success: boolean; error?: string }>;
	/** What the user's Stop does: the Setup Wizard ends the conversation, the inline one the message. */
	stop: () => void;
}

function setupWizard(): Driver {
	const settings: Record<string, any> = {
		agentType: 'codex',
		directoryPath: '/p',
		projectName: 'P',
	};
	return {
		settings,
		send: async (text, history) => {
			// The screen starts the conversation again before every message.
			await conversationManager.startConversation(settings as any);
			return conversationManager.sendMessage(text, history as any);
		},
		stop: () => void conversationManager.endConversation(),
	};
}

function inlineWizard(): Driver {
	const settings: Record<string, any> = {
		agentType: 'codex',
		directoryPath: '/p',
		projectName: 'P',
		mode: 'new',
		autoRunFolderPath: '/p/docs',
	};
	let session: InlineWizardConversationSession | undefined;
	let stopped = false;
	return {
		settings,
		send: async (text, history) => {
			session ??= startInlineWizardConversation(settings as any);
			Object.assign(session, {
				agentType: settings.agentType,
				directoryPath: settings.directoryPath,
				sessionCustomPath: settings.sessionCustomPath,
				sessionCustomArgs: settings.sessionCustomArgs,
				sessionCustomEnvVars: settings.sessionCustomEnvVars,
				sessionCustomModel: settings.model,
				sessionCustomEffort: settings.sessionCustomEffort,
				sessionClaudeTokenSource: settings.claudeTokenSource,
				sessionSshRemoteConfig: settings.sshRemoteConfig,
			});
			stopped = false;
			return sendWizardMessage(session, text, history as any, { isCanceled: () => stopped });
		},
		stop: () => {
			stopped = true;
		},
	};
}

const user = (content: string): Entry => ({ role: 'user', content });
const assistant = (content: string): Entry => ({ role: 'assistant', content });

describe.each<[string, () => Driver]>([
	['Setup Wizard', setupWizard],
	['inline wizard', inlineWizard],
])('%s', (_name, create) => {
	let wizard: Driver;

	beforeEach(() => {
		vi.clearAllMocks();
		listeners = {};
		for (const event of ['onData', 'onExit', 'onSessionId', 'onAgentError', 'onStderr']) {
			listeners[event] = new Set();
			maestro.process[event] = vi.fn((listener: Listener) => {
				listeners[event].add(listener);
				return () => listeners[event].delete(listener);
			});
		}
		maestro.process.kill = vi.fn(async () => true);
		maestro.process.spawn = vi.fn(async ({ sessionId }: { sessionId: string }) => {
			const turn = turns.shift()!;
			setTimeout(() => {
				emit('onSessionId', 'another-process', 'not-ours');
				emit('onAgentError', 'another-process', { type: 'session_not_found', message: '' });
				if (turn.id) emit('onSessionId', sessionId, turn.id);
				if (turn.fail) {
					// Only some providers have their stderr passed on; all have it classified.
					if (turn.stderr) emit('onStderr', sessionId, turn.fail);
					const type = /no rollout found/.test(turn.fail) ? 'session_not_found' : 'network_error';
					emit('onAgentError', sessionId, { type, message: turn.fail });
				} else emit('onData', sessionId, answer(turn.reply ?? 'ok'));
				if (turn.error) {
					emit('onAgentError', sessionId, { type: 'network_error', message: turn.error });
				}
				turn.beforeExit?.();
				emit('onExit', sessionId, turn.code ?? (turn.fail ? 1 : 0), turn.signal);
			}, 0);
			return { success: true };
		});
		maestro.agents.get = vi.fn(async (id: string) => ({
			id,
			available: true,
			command: id,
			args: [],
			capabilities: { supportsResume: id !== 'hermes' },
		}));
		wizard = create();
	});

	it('continues the session and sends only the new message', async () => {
		turns = [{ id: 's1', reply: 'r1' }, { id: 's1', reply: 'r2' }, { id: 's1' }];
		await wizard.send('first', []);
		await wizard.send('second', [user('first'), assistant('r1')]);
		await wizard.send('third', [user('first'), assistant('r1'), user('second'), assistant('r2')]);

		expect(spawns().map((s: any) => s.agentSessionId)).toEqual([undefined, 's1', 's1']);
		const [first, second, third] = spawns().map((s: any) => s.prompt as string);
		expect(first).toContain('## Current Message');
		expect(second.startsWith('second')).toBe(true);
		expect(second).toContain('JSON');
		expect(third.startsWith('third')).toBe(true);
		expect(third).not.toMatch(/first|Previous Conversation/);
	});

	it('continues past the greeting the provider was never sent', async () => {
		turns = [{ id: 's1' }, { id: 's1' }];
		await wizard.send('first', []);
		await wizard.send('second', [assistant('Hello!'), user('first'), assistant('ok')]);
		expect(spawns()[1].agentSessionId).toBe('s1');
	});

	it('follows a provider that moves the conversation to a new session', async () => {
		turns = [{ id: 's1' }, { id: 's2' }, { id: 's2' }];
		await wizard.send('a', []);
		await wizard.send('b', [user('a'), assistant('ok')]);
		await wizard.send('c', [user('a'), assistant('ok'), user('b'), assistant('ok')]);
		expect(spawns()[2].agentSessionId).toBe('s2');
	});

	it('keeps the session when a resumed turn does not name it again', async () => {
		turns = [{ id: 's1' }, {}, {}];
		await wizard.send('a', []);
		await wizard.send('b', [user('a'), assistant('ok')]);
		await wizard.send('c', [user('a'), assistant('ok'), user('b'), assistant('ok')]);
		expect(spawns()[2].agentSessionId).toBe('s1');
	});

	it.each<[string, Entry[]]>([
		['was edited', [user('changed'), assistant('ok')]],
		['has no reply', [user('a')]],
		['ends in a message the session never saw', [user('a'), user('x')]],
		['holds more than the session saw', [user('a'), assistant('ok'), user('x'), assistant('y')]],
		['was cleared', []],
	])('sends the whole conversation when the history %s', async (_how, history) => {
		turns = [{ id: 's1' }, { id: 's2' }];
		await wizard.send('a', []);
		await wizard.send('b', history);
		expect(spawns()[1].agentSessionId).toBeUndefined();
		expect(spawns()[1].prompt).toContain('## Current Message');
		for (const { content } of history) expect(spawns()[1].prompt).toContain(content);
	});

	it.each<[string, Record<string, unknown>]>([
		['agent', { agentType: 'claude-code' }],
		['folder', { directoryPath: '/other' }],
		['path', { sessionCustomPath: '/bin/codex-2' }],
		['arguments', { sessionCustomArgs: '--search' }],
		['environment', { sessionCustomEnvVars: { CODEX_HOME: '/account-2' } }],
		['model', { model: 'other-model' }],
		['effort', { sessionCustomEffort: 'high' }],
		['token source', { claudeTokenSource: { enableMaestroP: true } }],
		['SSH host', { sshRemoteConfig: { enabled: true, remoteId: 'box' } }],
	])('sends the whole conversation after the %s changed', async (_what, change) => {
		turns = [{ id: 's1' }, { id: 's2' }];
		await wizard.send('a', []);
		Object.assign(wizard.settings, change);
		await wizard.send('b', [user('a'), assistant('ok')]);
		expect(spawns()[1].agentSessionId).toBeUndefined();
		expect(spawns()[1].prompt).toContain('User: a');
	});

	it.each<[string, Record<string, unknown>, string | undefined]>([
		['continues after the same', { effort: 'low', model: 'gpt-a' }, 's1'],
		['starts over after a changed model in the', { model: 'gpt-b', effort: 'low' }, undefined],
		['starts over after a changed effort in the', { model: 'gpt-a', effort: 'high' }, undefined],
		['starts over after cleared', {}, undefined],
	])('%s settings of the provider, which the launch falls back to', async (_what, saved, id) => {
		turns = [{ id: 's1' }, { id: 's2' }];
		maestro.agents.getConfig.mockResolvedValueOnce({ model: 'gpt-a', effort: 'low' });
		await wizard.send('a', []);
		maestro.agents.getConfig.mockResolvedValueOnce(saved);
		await wizard.send('b', [user('a'), assistant('ok')]);
		expect(maestro.agents.getConfig).toHaveBeenLastCalledWith('codex');
		expect(spawns()[1].agentSessionId).toBe(id);
	});

	it.each(['hermes', 'grok'])('never resumes %s', async (agentType) => {
		wizard.settings.agentType = agentType;
		turns = [{ id: 's1' }, { id: 's1' }];
		await wizard.send('a', []);
		await wizard.send('b', [user('a'), assistant('ok')]);
		expect(spawns()).toHaveLength(2);
		expect(spawns()[1].agentSessionId).toBeUndefined();
	});

	it('starts over once when the provider no longer has the session', async () => {
		const gone = 'thread/resume failed: no rollout found for thread id s1';
		turns = [{ id: 's1' }, { fail: gone }, { id: 's2' }, { id: 's2' }];
		await wizard.send('a', []);
		expect(await wizard.send('b', [user('a'), assistant('ok')])).toMatchObject({ success: true });
		expect(spawns().map((s: any) => s.agentSessionId)).toEqual([undefined, 's1', undefined]);
		expect(spawns()[2].prompt).toContain('User: a');

		await wizard.send('c', [user('a'), assistant('ok'), user('b'), assistant('ok')]);
		expect(spawns()[3].agentSessionId).toBe('s2');
		for (const event of Object.keys(listeners)) expect(listeners[event].size).toBe(0);
	});

	it('reports why the second try failed, not that the session was gone', async () => {
		turns = [
			{ id: 's1' },
			{ fail: 'no rollout found for thread id s1', stderr: true },
			{ fail: 'disk is full' },
		];
		await wizard.send('a', []);
		const result = await wizard.send('b', [user('a'), assistant('ok')]);
		expect(result.success).toBe(false);
		expect(result.error).not.toMatch(/session|rollout/i);
		expect(spawns()).toHaveLength(3);
	});

	it('does not start over when the user stops the message', async () => {
		const gone = 'no rollout found for thread id s1';
		turns = [{ id: 's1' }, { fail: gone, beforeExit: () => wizard.stop() }, { id: 's2' }];
		await wizard.send('a', []);
		expect(await wizard.send('b', [user('a'), assistant('ok')])).toMatchObject({ success: false });
		expect(spawns()).toHaveLength(2);
	});

	it('starts no process for a message stopped before its launch', async () => {
		const lookUp = maestro.agents.get;
		maestro.agents.get = vi.fn((id: string) => {
			wizard.stop();
			return lookUp(id);
		});
		turns = [{ id: 's1' }];
		expect(await wizard.send('a', [])).toMatchObject({ success: false });
		expect(spawns()).toHaveLength(0);
	});

	it('does not continue a session whose answer came after the user stopped it', async () => {
		turns = [{ id: 's1' }, { id: 's2' }];
		const launch = maestro.process.spawn.getMockImplementation();
		maestro.process.spawn.mockImplementationOnce((config: unknown) => {
			const started = launch(config);
			wizard.stop();
			return started;
		});
		await wizard.send('a', []);
		await wizard.send('b', [user('a')]);
		expect(spawns()).toHaveLength(2);
		expect(spawns()[1].agentSessionId).toBeUndefined();
		expect(spawns()[1].prompt).toContain('User: a');
	});

	it.each<[string, Partial<Turn>]>([
		['the provider reported an error', { error: 'stream disconnected' }],
		['it reported an error and exited with a failure', { error: 'stream disconnected', code: 1 }],
		['it exited with a failure', { code: 1 }],
		['a signal ended it', { signal: 15 }],
	])('shows an answer but does not continue its session when %s', async (_how, ending) => {
		turns = [{ id: 's1' }, { id: 's1', reply: 'r2', ...ending }, { id: 's2' }];
		await wizard.send('a', []);
		const history = [user('a'), assistant('ok')];
		expect(await wizard.send('b', history)).toMatchObject({ success: true });
		await wizard.send('c', [...history, user('b'), assistant('r2')]);

		expect(spawns().map((s: any) => s.agentSessionId)).toEqual([undefined, 's1', undefined]);
		for (const content of ['User: a', 'User: b', 'r2']) {
			expect(spawns()[2].prompt).toContain(content);
		}
	});

	it('does not run a failed turn twice, and sends the whole conversation next time', async () => {
		turns = [{ id: 's1' }, { id: 's1', fail: 'stream disconnected' }, { id: 's2' }];
		await wizard.send('a', []);
		expect(await wizard.send('b', [user('a'), assistant('ok')])).toMatchObject({ success: false });
		expect(spawns()).toHaveLength(2);
		await wizard.send('b', [user('a'), assistant('ok')]);
		expect(spawns()[2].agentSessionId).toBeUndefined();
	});
});
