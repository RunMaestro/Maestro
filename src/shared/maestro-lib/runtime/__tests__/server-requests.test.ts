/**
 * The host's request handler, message by message: what `maestro-cli` sends a desktop, answered by a
 * host. The rule under test is the same for each: a request is applied, or it is refused with the
 * reason. It is never answered with success for work that did not happen.
 *
 * Config updates run against a real runtime on a temp data directory, since the answer is what
 * lands in the agent record. Auto Run and dispatch run against a recording client, so nothing here
 * starts a provider.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGENT_EDITABLE_KEYS, DEFAULT_TAB_DEFAULTS } from '../../agents/rules';
import type {
	ClientError,
	ClientResult,
	MaestroClient,
	TurnInput,
	TurnSendReceipt,
} from '../../client/types';
import { createMaestroRuntime, type MaestroRuntime, type RuntimeDeps } from '../index';
import { createRequestHandler, type RequestHandler } from '../server-requests';
import type { WatchDirectory } from '../settings-watch';

const ok = <T>(value: T): ClientResult<T> => ({ ok: true, value });
const fail = (code: ClientError['code'], message: string): ClientResult<never> => ({
	ok: false,
	error: { code, message, method: 'turns.send' },
});

describe('update_session_config', () => {
	let dir: string;
	let runtime: MaestroRuntime;
	let handle: RequestHandler;

	const watchDirectory: WatchDirectory = () => ({ close: () => undefined });

	function deps(): Partial<RuntimeDeps> {
		let id = 0;
		let now = 1_000;
		return {
			pid: 100,
			now: () => 5_000,
			bootTime: () => 1_000,
			isPidAlive: (pid) => pid === 100,
			hostname: () => 'testhost',
			rules: { newId: () => `id-${++id}`, now: () => ++now, random: () => 0 },
			checkCwd: () => null,
			readTabDefaults: async () => DEFAULT_TAB_DEFAULTS,
			watchDirectory,
			probeBinary: async (binaryName) => ({ exists: true, path: `/fake/bin/${binaryName}` }),
		};
	}

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-requests-'));
		fs.writeFileSync(
			path.join(dir, 'maestro-sessions.json'),
			JSON.stringify({
				sessions: [
					{
						id: 'a1',
						name: 'Alpha',
						toolType: 'codex',
						cwd: dir,
						projectRoot: dir,
						aiTabs: [{ id: 't1', agentSessionId: null, name: null, logs: [] }],
						activeTabId: 't1',
						unifiedTabOrder: [{ type: 'ai', id: 't1' }],
					},
				],
				activeSessionId: 'a1',
			})
		);
		const started = await createMaestroRuntime({ dataDir: dir, mode: 'host', deps: deps() });
		if (!started.ok) throw new Error(`refused: ${started.refusal.message}`);
		runtime = started.runtime;
		handle = createRequestHandler(runtime);
	});

	afterEach(async () => {
		await runtime.connection.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const update = (configPatch: Record<string, unknown>) =>
		handle({ type: 'update_session_config', sessionId: 'a1', configPatch });
	const stored = async (): Promise<Record<string, unknown>> => {
		const agent = await runtime.agents.get('a1');
		if (!agent.ok) throw new Error(agent.error.message);
		return agent.value;
	};

	it('refuses tab-provider mutations through generic patches and the retired quick-switch verb', async () => {
		for (const patch of [
			{ tabId: 't1', tabProvider: 'claude-code', customModel: 'opus' },
			{ tabId: 't1', tabProviderSelection: { provider: 'claude-code' } },
		]) {
			expect(await update(patch)).toMatchObject({
				success: false,
				error: expect.stringContaining('parking operation'),
			});
		}
		expect(
			await handle({ type: 'tab_provider', sessionId: 'a1', tabId: 't1', provider: 'claude-code' })
		).toMatchObject({ success: false, error: expect.stringContaining('has been removed') });
		expect((await stored()).toolType).toBe('codex');
	});

	/** A value each allowlisted key accepts. A key added to the allowlist without one fails the test below. */
	const SAMPLE: Record<string, unknown> = {
		autoDrive: { enabled: true, instructions: 'Say yes to a push.' },
		nudgeMessage: 'keep going',
		newSessionMessage: 'hello',
		customPath: '/opt/bin/codex',
		customArgs: '--flag',
		customEnvVars: { A: '1' },
		customModel: 'gpt-x',
		customEffort: 'high',
		customContextWindow: 123456,
		contextWindowSource: 'user-edited',
		enableMaestroP: true,
		maestroPMode: 'dynamic',
		maestroPPath: '/opt/bin/maestro-p',
		codexTransport: 'app-server',
		harnessControlMode: 'native',
		bookmarked: true,
		// The peer grants, as the Peers tab saves them (read back in that shape).
		peerAgents: [{ sessionId: 'peer-1', read: true, write: false }],
		groupPeerAccess: { read: true, write: true },
		worktreePeerAccess: { read: true, write: false },
		allPeerAccess: { read: true, write: false },
		peerDescription: 'builds the release',
		sessionKind: 'conversation',
		remoteBrowserTunnel: false,
		additionalDirectories: [{ path: '/srv/extra', access: 'read' }],
		retryOnAvailabilityErrors: false,
		retryOnTokenExhaustion: false,
		codexAutoResetOnExhaustion: true,
		cyberAccessProgram: 'daybreak_blue',
	};

	it('applies every allowlisted key it is sent on its own, or says why not', async () => {
		expect(Object.keys(SAMPLE).sort()).toEqual([...AGENT_EDITABLE_KEYS].sort());
		for (const key of AGENT_EDITABLE_KEYS) {
			const reply = await update({ [key]: SAMPLE[key] });
			expect(reply, key).toMatchObject({ type: 'update_session_config_result', success: true });
			expect((await stored())[key], key).toEqual(SAMPLE[key]);
		}
	});

	it('hands a tab the provider session a wizard that ran elsewhere started', async () => {
		expect(await update({ tabId: 't1', agentSessionId: 'wizard-session' })).toMatchObject({
			type: 'update_session_config_result',
			success: true,
		});
		const tabs = (await stored()).aiTabs as Array<{ id: string; agentSessionId: string | null }>;
		expect(tabs.find((tab) => tab.id === 't1')?.agentSessionId).toBe('wizard-session');
	});

	it("holds a merge's context on the tab for its next turn", async () => {
		expect(await update({ tabId: 't1', pendingMergedContext: 'Additional context' })).toMatchObject(
			{ type: 'update_session_config_result', success: true }
		);
		const tabs = (await stored()).aiTabs as Array<{ id: string; pendingMergedContext?: string }>;
		expect(tabs.find((tab) => tab.id === 't1')?.pendingMergedContext).toBe('Additional context');
	});

	it('keeps the env vars a conductor could not read, and replaces the map without a keep list', async () => {
		await update({ customEnvVars: { A: '1', HIDDEN: 'h', API_TOKEN: 'sk-1' } });
		expect(
			await update({ customEnvVars: { A: '2' }, customEnvVarsKeep: ['HIDDEN'] })
		).toMatchObject({ success: true });
		expect((await stored()).customEnvVars).toEqual({ A: '2', HIDDEN: 'h', API_TOKEN: 'sk-1' });
		await update({ customEnvVars: { A: '3' } });
		expect((await stored()).customEnvVars).toEqual({ A: '3' });
	});

	it('clears every allowlisted key on null', async () => {
		for (const key of AGENT_EDITABLE_KEYS) {
			expect(await update({ [key]: SAMPLE[key] }), key).toMatchObject({ success: true });
			expect(await update({ [key]: null }), key).toMatchObject({ success: true });
			expect(key in (await stored()), key).toBe(false);
		}
	});

	it('takes only a known Codex transport, and stores exec as an explicit field', async () => {
		expect(await update({ codexTransport: 'app-server' })).toMatchObject({ success: true });
		expect((await stored()).codexTransport).toBe('app-server');

		expect(await update({ codexTransport: 'websocket' })).toEqual({
			type: 'update_session_config_result',
			success: false,
			error: "Invalid value for field 'codexTransport'",
		});
		expect((await stored()).codexTransport).toBe('app-server');

		expect(await update({ codexTransport: 'exec' })).toMatchObject({ success: true });
		expect((await stored()).codexTransport).toBe('exec');
	});

	it('refuses a patch with nothing a client may write, instead of answering success', async () => {
		const before = await stored();
		for (const configPatch of [{}, { state: 'busy' }, { aiTabs: [], cwd: '/elsewhere' }]) {
			expect(await update(configPatch)).toEqual({
				type: 'update_session_config_result',
				success: false,
				error: 'No editable config fields in patch',
			});
		}
		expect(await stored()).toEqual(before);
	});

	it.each(['plan', 'apply', 'status', 'recover', 'rollback'])(
		'refuses provider translation %s without switching the provider or editing settings',
		async (migrationAction) => {
			const before = await stored();
			expect(
				await update({ toolType: 'claude-code', customModel: 'opus', migrationAction })
			).toEqual({
				type: 'update_session_config_result',
				success: false,
				error:
					'Provider translation requires the desktop app; the headless host cannot migrate native conversations.',
			});
			expect(await stored()).toEqual(before);
		}
	);
});

describe('import_agent', () => {
	let dir: string;
	let workDir: string;
	let configDir: string;
	let runtime: MaestroRuntime;
	let handle: RequestHandler;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-import-'));
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-import-cwd-'));
		configDir = path.join(workDir, '.claude-work');
		fs.mkdirSync(configDir);
		let id = 0;
		const started = await createMaestroRuntime({
			dataDir: dir,
			mode: 'host',
			// No `checkCwd` seam: the import must apply the runtime's real directory check.
			deps: {
				pid: 100,
				now: () => 5_000,
				bootTime: () => 1_000,
				isPidAlive: (pid) => pid === 100,
				hostname: () => 'testhost',
				rules: { newId: () => `id-${++id}`, now: () => 2_000, random: () => 0 },
				readTabDefaults: async () => DEFAULT_TAB_DEFAULTS,
				watchDirectory: () => ({ close: () => undefined }),
				probeBinary: async (binaryName) => ({ exists: true, path: `/fake/bin/${binaryName}` }),
			},
		});
		if (!started.ok) throw new Error(`refused: ${started.refusal.message}`);
		runtime = started.runtime;
		handle = createRequestHandler(runtime);
	});

	afterEach(async () => {
		await runtime.connection.close();
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(workDir, { recursive: true, force: true });
	});

	const logs = [
		{ id: 'l1', timestamp: 10, source: 'user', text: 'first' },
		{ id: 'l2', timestamp: 11, source: 'ai', text: 'answer' },
	];
	const message = (overrides: Record<string, unknown> = {}) => ({
		type: 'import_agent',
		agent: {
			name: 'Lifted',
			toolType: 'claude-code',
			cwd: workDir,
			customModel: 'opus',
			customEffort: 'high',
			customArgs: '--verbose',
			customEnvVars: { CLAUDE_CONFIG_DIR: configDir },
		},
		tabs: [
			{ id: 't1', name: 'Main', starred: true, agentSessionId: 'sess-1', logs },
			{ id: 't2', agentSessionId: 'sess-2', logs: [], customModel: 'sonnet', readOnlyMode: true },
		],
		activeTabId: 't2',
		...overrides,
	});

	it('creates the agent with every tab, its transcript, and the same provider session ids', async () => {
		const reply = await handle(message());
		expect(reply).toMatchObject({ type: 'import_agent_result', success: true, queued: 0 });
		const agentId = (reply as { sessionId: string }).sessionId;

		const agent = await runtime.agents.get(agentId);
		if (!agent.ok) throw new Error(agent.error.message);
		expect(agent.value).toMatchObject({
			name: 'Lifted',
			toolType: 'claude-code',
			cwd: workDir,
			customModel: 'opus',
			customEffort: 'high',
			customArgs: '--verbose',
			customEnvVars: { CLAUDE_CONFIG_DIR: configDir },
			activeTabId: 't2',
			unifiedTabOrder: [
				{ type: 'ai', id: 't1' },
				{ type: 'ai', id: 't2' },
			],
		});
		expect(agent.value).not.toHaveProperty('sessionSshRemoteConfig');

		const tabs = await runtime.tabs.list(agentId);
		if (!tabs.ok) throw new Error(tabs.error.message);
		expect(tabs.value).toEqual([
			expect.objectContaining({
				id: 't1',
				name: 'Main',
				starred: true,
				agentSessionId: 'sess-1',
				state: 'idle',
			}),
			expect.objectContaining({
				id: 't2',
				agentSessionId: 'sess-2',
				customModel: 'sonnet',
				readOnlyMode: true,
				state: 'idle',
			}),
		]);
		expect(await runtime.tabs.transcript(agentId, 't1')).toEqual({ ok: true, value: logs });
	});

	it.each([
		['hermes', 'native', 'native'],
		['hermes', 'current', undefined],
		['codex', 'native', undefined],
	])(
		'create_session for %s with Control Mode %s stores %s, as New Agent does',
		async (toolType, harnessControlMode, expected) => {
			const reply = await handle({
				type: 'create_session',
				name: 'Made headless',
				toolType,
				cwd: workDir,
				harnessControlMode,
			});
			expect(reply).toMatchObject({ type: 'create_session_result', success: true });
			const agent = await runtime.agents.get((reply as { sessionId: string }).sessionId);
			if (!agent.ok) throw new Error(agent.error.message);
			expect(agent.value.harnessControlMode).toBe(expected);
		}
	);

	it('refuses a working directory that does not exist on the host, and creates nothing', async () => {
		const missing = path.join(workDir, 'gone');
		const reply = await handle(
			message({ agent: { name: 'Lifted', toolType: 'claude-code', cwd: missing } })
		);
		expect(reply).toEqual({
			type: 'import_agent_result',
			success: false,
			error: `Working directory does not exist: ${missing}`,
		});
		expect(await runtime.agents.list()).toEqual({ ok: true, value: [] });
	});

	it('refuses a session-dir selector naming a directory the host lacks, and creates nothing', async () => {
		const missing = path.join(workDir, '.claude-gone');
		const reply = await handle(
			message({
				agent: {
					name: 'Lifted',
					toolType: 'claude-code',
					cwd: workDir,
					customEnvVars: { CLAUDE_CONFIG_DIR: missing },
				},
			})
		);
		expect(reply).toMatchObject({ type: 'import_agent_result', success: false });
		const error = (reply as { error: string }).error;
		expect(error).toContain(
			`The provider session directory set by CLAUDE_CONFIG_DIR does not exist: ${missing}`
		);
		expect(error).toContain('start a new session');
		expect(await runtime.agents.list()).toEqual({ ok: true, value: [] });
	});

	it('imports an agent with no session-dir selector: the provider default dir is the SSH one', async () => {
		const reply = await handle(
			message({ agent: { name: 'Lifted', toolType: 'claude-code', cwd: workDir } })
		);
		expect(reply).toMatchObject({ type: 'import_agent_result', success: true });
	});

	it.each([
		['no tabs', { tabs: [] }, 'An imported agent needs at least one tab.'],
		['a tab without an id', { tabs: [{ logs: [] }] }, 'Every imported tab needs an id.'],
		['a tab without a transcript', { tabs: [{ id: 't1' }] }, 'Imported tab t1 has no transcript.'],
		[
			'a queued message for a tab it does not bring',
			{ queue: [{ tabId: 'tX', text: 'next' }] },
			'A queued message is for tab tX, which is not imported.',
		],
		[
			'an SSH remote',
			{
				agent: {
					name: 'Lifted',
					toolType: 'claude-code',
					cwd: '/x',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
				},
			},
			'An imported agent runs on this host, so it cannot carry an SSH remote. Send it without one.',
		],
	])('refuses %s', async (_label, overrides, error) => {
		expect(await handle(message(overrides))).toEqual({
			type: 'import_agent_result',
			success: false,
			error,
		});
		expect(await runtime.agents.list()).toEqual({ ok: true, value: [] });
	});

	it('refuses a name another agent on the host already has', async () => {
		expect(await handle(message())).toMatchObject({ success: true });
		expect(await handle(message())).toEqual({
			type: 'import_agent_result',
			success: false,
			error: 'An agent named "Lifted" already exists',
		});
	});
});

describe('import_agent queued messages', () => {
	it('hands the queue to the client with the agent, and replies with what was queued', async () => {
		let received: unknown;
		const client = {
			agents: {
				import: async (input: unknown) => {
					received = input;
					return ok({
						agentId: 'host-1',
						queued: 1,
						notices: ['one was not queued'],
						refusedQueue: [1],
					});
				},
			},
		} as unknown as MaestroClient;
		const reply = await createRequestHandler(client)({
			type: 'import_agent',
			agent: { name: 'A', toolType: 'codex', cwd: '/w' },
			tabs: [{ id: 't1', logs: [] }],
			queue: [
				{ tabId: 't1', text: 'one', images: ['data:image/png;base64,AA'] },
				{ tabId: 't1', text: 'two' },
			],
		});
		expect(reply).toEqual({
			type: 'import_agent_result',
			success: true,
			sessionId: 'host-1',
			queued: 1,
			notices: ['one was not queued'],
			refusedQueue: [1],
		});
		expect(received).toMatchObject({
			agent: { name: 'A', provider: 'codex', cwd: '/w' },
			tabs: [{ id: 't1', logs: [] }],
			queue: [
				{ tabId: 't1', text: 'one', images: ['data:image/png;base64,AA'] },
				{ tabId: 't1', text: 'two' },
			],
		});
	});

	it('refuses a queued message that does not name its tab, before importing anything', async () => {
		let called = false;
		const client = {
			agents: {
				import: async () => {
					called = true;
					return ok({ agentId: 'x', queued: 0 });
				},
			},
		} as unknown as MaestroClient;
		expect(
			await createRequestHandler(client)({
				type: 'import_agent',
				agent: { name: 'A', toolType: 'codex', cwd: '/w' },
				tabs: [{ id: 't1', logs: [] }],
				queue: [{ text: 'orphan' }],
			})
		).toEqual({
			type: 'import_agent_result',
			success: false,
			error: 'Every queued message needs the tab it is for.',
		});
		expect(called).toBe(false);
	});
});

/** A client that records what it is asked and answers from a script. Only what these messages reach exists. */
function recordingClient(
	options: {
		activeTabId?: string;
		tabs?: string[];
		send?: (agentId: string, tabId: string, input: TurnInput) => ClientResult<TurnSendReceipt>;
		launch?: () => ClientResult<void>;
		/** False: a client with no `tabs.deleteMessage`, as an older host has. */
		deleteMessage?: boolean;
	} = {}
) {
	const calls: Array<{ method: string; args: unknown[] }> = [];
	const note = (method: string, ...args: unknown[]): void => void calls.push({ method, args });
	let created = 0;
	const client = {
		agents: {
			get: async (agentId: string) => {
				if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
				return ok({
					id: 'a1',
					name: 'Alpha',
					toolType: 'claude-code',
					...(options.activeTabId !== undefined ? { activeTabId: options.activeTabId } : {}),
				});
			},
		},
		tabs: {
			list: async () => ok((options.tabs ?? []).map((id) => ({ id }))),
			create: async (agentId: string) => {
				note('tabs.create', agentId);
				if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
				created += 1;
				return ok({ tabId: `new-${created}` });
			},
			...(options.deleteMessage === false
				? {}
				: {
						deleteMessage: async (agentId: string, tabId: string, messageId: string) => {
							note('tabs.deleteMessage', agentId, tabId, messageId);
							if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
							return ok({ removedIds: [messageId, `${messageId}-reply`] });
						},
					}),
		},
		turns: {
			send: async (agentId: string, tabId: string, input: TurnInput) => {
				note('turns.send', agentId, tabId, input);
				return options.send?.(agentId, tabId, input) ?? ok({ status: 'started' as const });
			},
		},
		autoRun: {
			launch: async (agentId: string, input: unknown) => {
				note('autoRun.launch', agentId, input);
				return options.launch?.() ?? ok(undefined);
			},
		},
		history: {
			list: async (agentId: string, listOptions?: unknown) => {
				note('history.list', agentId, listOptions);
				if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
				return ok([{ id: 'h1', type: 'USER', timestamp: 1, summary: 's', projectPath: '/p' }]);
			},
			remove: async (agentId: string, entryId: string) => {
				note('history.remove', agentId, entryId);
				if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
				return ok({ removed: entryId === 'h1' });
			},
		},
		consults: {
			ask: async (input: unknown) => {
				note('consults.ask', input);
				return ok({ answer: 'yes' });
			},
		},
	};
	const handle = createRequestHandler(client as unknown as MaestroClient);
	const named = (method: string) => calls.filter((call) => call.method === method);
	return { handle, calls, named };
}

describe('configure_auto_run', () => {
	const documents = [{ filename: '/docs/plan.md', resetOnCompletion: true }];
	const base = { type: 'configure_auto_run', sessionId: 'a1', documents };

	it('launches when asked to, with the prompt and the run-scoped settings', async () => {
		const host = recordingClient();
		const reply = await host.handle({
			...base,
			launch: true,
			prompt: 'Do exactly one task.',
			loopEnabled: true,
			maxLoops: 2,
			model: 'opus',
			effort: 'high',
			ignoreModelHints: true,
		});
		expect(reply).toEqual({ type: 'configure_auto_run_result', success: true });
		expect(host.named('autoRun.launch')).toEqual([
			{
				method: 'autoRun.launch',
				args: [
					'a1',
					{
						documents: [{ file: '/docs/plan.md', resetOnCompletion: true }],
						loop: true,
						maxLoops: 2,
						prompt: 'Do exactly one task.',
						model: 'opus',
						effort: 'high',
						ignoreModelHints: true,
					},
				],
			},
		]);
	});

	it('passes the task selection mode and auto-resume fields on to the launch', async () => {
		const host = recordingClient();
		await host.handle({
			...base,
			launch: true,
			taskSelectionMode: 'document',
			autoResumeOnError: false,
			autoResumeAfterMin: 5,
			maxAutoResumes: 2,
		});
		expect(host.named('autoRun.launch')[0].args[1]).toMatchObject({
			taskSelectionMode: 'document',
			autoResumeOnError: false,
			autoResumeAfterMin: 5,
			maxAutoResumes: 2,
		});
	});

	it('refuses to configure without launching, since a host has no panel to fill', async () => {
		for (const launch of [undefined, false]) {
			const host = recordingClient();
			const reply = await host.handle({ ...base, ...(launch === undefined ? {} : { launch }) });
			expect(reply).toEqual({
				type: 'configure_auto_run_result',
				success: false,
				error:
					'A headless host has no Auto Run panel to configure. Pass --launch to start the run.',
			});
			expect(host.calls).toEqual([]);
		}
	});

	it('refuses to save a playbook, and launches nothing', async () => {
		for (const launch of [undefined, true]) {
			const host = recordingClient();
			const reply = await host.handle({ ...base, launch, saveAsPlaybook: 'Nightly' });
			expect(reply).toMatchObject({ type: 'configure_auto_run_result', success: false });
			expect(String(reply?.error)).toContain('cannot save a playbook');
			expect(String(reply?.error)).toContain('Nothing was saved or launched');
			expect(reply).not.toHaveProperty('playbookId');
			expect(host.calls).toEqual([]);
		}
	});

	it('refuses a worktree run rather than running in the main checkout', async () => {
		const host = recordingClient();
		const reply = await host.handle({
			...base,
			launch: true,
			worktree: { enabled: true, path: '/wt', branchName: 'feat/x', baseBranch: '' },
		});
		expect(reply).toMatchObject({ type: 'configure_auto_run_result', success: false });
		expect(String(reply?.error)).toContain('cannot run Auto Run in a worktree');
		expect(host.calls).toEqual([]);
	});

	it('answers a launch the runtime refuses with its reason', async () => {
		const host = recordingClient({ launch: () => fail('rejected', 'The agent is busy.') });
		expect(await host.handle({ ...base, launch: true })).toEqual({
			type: 'configure_auto_run_result',
			success: false,
			error: 'The agent is busy.',
		});
	});
});

describe('dispatch messages', () => {
	const queued = (): ClientResult<TurnSendReceipt> =>
		ok({ status: 'queued', itemId: 'q1', position: 2, queueLength: 2 });

	describe('enqueue_command', () => {
		const base = { type: 'enqueue_command', sessionId: 'a1', command: 'hello', inputMode: 'ai' };

		it('sends to the agent’s active tab when none is named', async () => {
			const host = recordingClient({ activeTabId: 't-active' });
			expect(await host.handle(base)).toEqual({
				type: 'enqueue_command_result',
				success: true,
				sessionId: 'a1',
				tabId: 't-active',
				queued: false,
			});
			expect(host.named('turns.send')[0].args).toEqual(['a1', 't-active', { text: 'hello' }]);
		});

		it('sends to the named tab, and reports a place in line', async () => {
			const host = recordingClient({ activeTabId: 't-active', send: queued });
			expect(await host.handle({ ...base, tabId: 't2' })).toEqual({
				type: 'enqueue_command_result',
				success: true,
				sessionId: 'a1',
				tabId: 't2',
				queued: true,
				itemId: 'q1',
				queuePosition: 2,
				queueLength: 2,
			});
			expect(host.named('turns.send')[0].args.slice(0, 2)).toEqual(['a1', 't2']);
		});

		it.each(['enqueue_command', 'send_command'])(
			'%s: says a command the host ran (`/skills`, `/history`) started no turn, as a desktop host says (M13)',
			async (type) => {
				const host = recordingClient({
					activeTabId: 't-active',
					send: () => ok({ status: 'ran' as const }),
				});
				expect(await host.handle({ ...base, type, command: '/skills' })).toMatchObject({
					success: true,
					tabId: 't-active',
					queued: false,
					ran: true,
				});
			}
		);

		it('falls back to the first tab of an agent with no active tab, and says when there is none', async () => {
			const withTabs = recordingClient({ tabs: ['t1', 't2'] });
			expect(await withTabs.handle(base)).toMatchObject({ success: true, tabId: 't1' });

			const none = recordingClient();
			expect(await none.handle(base)).toMatchObject({ success: false, reason: 'no-ai-tabs' });
			expect(none.named('turns.send')).toEqual([]);
		});

		it('queues a held message paused, as a desktop host does (M3)', async () => {
			const host = recordingClient({ activeTabId: 't-active', send: queued });
			const reply = await host.handle({ ...base, held: true });
			expect(reply).toMatchObject({
				type: 'enqueue_command_result',
				success: true,
				queued: true,
				itemId: 'q1',
			});
			expect(host.named('turns.send')[0].args).toEqual([
				'a1',
				't-active',
				{ text: 'hello', held: true },
			]);
		});

		it('words a missing agent and a missing tab the way the CLI maps to its codes', async () => {
			const host = recordingClient({
				activeTabId: 't-active',
				send: () => fail('not-found', 'No tab gone.'),
			});
			expect(await host.handle({ ...base, sessionId: 'nobody' })).toMatchObject({
				success: false,
				error: 'Session not found',
				reason: 'session-not-found',
			});
			expect(await host.handle({ ...base, tabId: 'gone' })).toMatchObject({
				success: false,
				error: 'Tab not found: gone',
				reason: 'tab-not-found',
			});
		});
	});

	describe('send_command', () => {
		const base = { type: 'send_command', sessionId: 'a1', command: 'hello', inputMode: 'ai' };

		it('sends to the active tab and answers with command_result', async () => {
			const host = recordingClient({ activeTabId: 't-active' });
			expect(await host.handle({ ...base, background: true })).toEqual({
				type: 'command_result',
				success: true,
				sessionId: 'a1',
				tabId: 't-active',
				queued: false,
			});
			expect(host.named('turns.send')[0].args).toEqual(['a1', 't-active', { text: 'hello' }]);
		});

		it('sends to the named tab, and says when a busy agent queued it', async () => {
			const host = recordingClient({ activeTabId: 't-active', send: queued });
			expect(await host.handle({ ...base, tabId: 't2', force: true })).toMatchObject({
				type: 'command_result',
				success: true,
				tabId: 't2',
				queued: true,
				itemId: 'q1',
			});
		});

		it('answers a send the runtime refuses with its reason', async () => {
			const host = recordingClient({
				activeTabId: 't-active',
				send: () => fail('unsupported', 'Images cannot be sent from here yet.'),
			});
			expect(await host.handle({ ...base, images: ['data:image/png;base64,AAAA'] })).toEqual({
				type: 'command_result',
				success: false,
				error: 'Images cannot be sent from here yet.',
				sessionId: 'a1',
			});
			expect(host.named('turns.send')[0].args[2]).toEqual({
				text: 'hello',
				images: ['data:image/png;base64,AAAA'],
			});
		});

		// M12: nothing on the wire is dropped quietly. The runtime's `admitTurnImages()` refuses the
		// whole send with the reason (see turns.test.ts), so the list reaches it as sent.
		it.each([
			['a value that is not a list', 'data:image/png;base64,AAAA'],
			['a list with a non-string entry', [42, 'data:image/png;base64,AAAA']],
		])('hands %s to the runtime whole, never a text-only send', async (_label, images) => {
			const host = recordingClient({
				activeTabId: 't-active',
				send: () =>
					fail('invalid', 'An attached image could not be read. Remove it and send again.'),
			});
			expect(await host.handle({ ...base, images })).toMatchObject({
				type: 'command_result',
				success: false,
				error: 'An attached image could not be read. Remove it and send again.',
			});
			expect(host.named('turns.send')[0].args[2]).toEqual({ text: 'hello', images });
		});

		it('refuses a terminal command and a completion callback before sending anything', async () => {
			const host = recordingClient({ activeTabId: 't-active' });
			const terminal = await host.handle({ ...base, inputMode: 'terminal' });
			expect(terminal).toMatchObject({ type: 'command_result', success: false });
			expect(String(terminal?.error)).toContain('no terminal');

			const callback = await host.handle({ ...base, tabId: 't1', notifyOnComplete: 'a2' });
			expect(callback).toMatchObject({ type: 'command_result', success: false });
			expect(String(callback?.error)).toContain('cannot arm a completion callback');
			expect(callback).not.toHaveProperty('callbackId');
			expect(host.calls).toEqual([]);
		});

		it('refuses a mention routing it has no consults to apply to, on every dispatch path', async () => {
			const host = recordingClient({ activeTabId: 't-active' });
			for (const message of [
				{ ...base, command: 'tell @b', mentionRouting: 'handoff' },
				{ type: 'enqueue_command', sessionId: 'a1', command: 'tell @b', mentionRouting: 'only' },
				{
					type: 'new_ai_tab_with_prompt',
					sessionId: 'a1',
					prompt: 'tell @b',
					mentionRouting: 'parallel',
				},
			]) {
				const reply = await host.handle(message);
				expect(reply).toMatchObject({ success: false });
				expect(String(reply?.error)).toContain('--routing');
			}
			// Nothing was sent and no tab was created.
			expect(host.calls).toEqual([]);
		});
	});

	describe('new_ai_tab_with_prompt', () => {
		const base = { type: 'new_ai_tab_with_prompt', sessionId: 'a1', prompt: 'start here' };

		it('creates a tab, sends the prompt to it, and answers with its id', async () => {
			const host = recordingClient({ activeTabId: 't-active' });
			expect(await host.handle({ ...base, background: true, hidden: true })).toEqual({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				sessionId: 'a1',
				tabId: 'new-1',
			});
			expect(host.calls).toEqual([
				{ method: 'tabs.create', args: ['a1'] },
				{ method: 'turns.send', args: ['a1', 'new-1', { text: 'start here' }] },
			]);
		});

		it('says when the prompt waits behind a running turn', async () => {
			const host = recordingClient({ send: queued });
			expect(await host.handle(base)).toMatchObject({
				success: true,
				tabId: 'new-1',
				queued: true,
			});
		});

		it('creates no tab for a request it will refuse', async () => {
			const host = recordingClient();
			expect(await host.handle({ ...base, prompt: '  ' })).toMatchObject({
				success: false,
				error: 'Missing sessionId or prompt',
			});
			const callback = await host.handle({ ...base, notifyOnComplete: 'a2' });
			expect(callback).toMatchObject({ type: 'new_ai_tab_with_prompt_result', success: false });
			expect(host.calls).toEqual([]);

			expect(await host.handle({ ...base, sessionId: 'nobody' })).toMatchObject({
				success: false,
				error: 'Session not found',
			});
			expect(host.named('turns.send')).toEqual([]);
		});

		it('reports a prompt that could not start with the tab it was created for', async () => {
			const host = recordingClient({
				send: () => fail('failed', 'The provider is not installed.'),
			});
			expect(await host.handle(base)).toEqual({
				type: 'new_ai_tab_with_prompt_result',
				success: false,
				error: 'The provider is not installed.',
				sessionId: 'a1',
				tabId: 'new-1',
			});
		});
	});
});

describe('origin host on a send', () => {
	it('passes a trimmed originHost to turns.send on every dispatch path', async () => {
		const host = recordingClient({ activeTabId: 't-active' });
		await host.handle({
			type: 'enqueue_command',
			sessionId: 'a1',
			command: 'one',
			inputMode: 'ai',
			originHost: ' laptop.local ',
		});
		await host.handle({
			type: 'send_command',
			sessionId: 'a1',
			command: 'two',
			inputMode: 'ai',
			originHost: 'laptop.local',
		});
		await host.handle({
			type: 'new_ai_tab_with_prompt',
			sessionId: 'a1',
			prompt: 'three',
			originHost: 'laptop.local',
		});
		expect(host.named('turns.send').map((call) => call.args[2])).toEqual([
			{ text: 'one', originHost: 'laptop.local' },
			{ text: 'two', originHost: 'laptop.local' },
			{ text: 'three', originHost: 'laptop.local' },
		]);
	});

	it('passes the automated mark of a dispatch to turns.send on every dispatch path', async () => {
		const host = recordingClient({ activeTabId: 't-active' });
		const mark = { sessionId: 'a1', automated: true };
		await host.handle({ type: 'enqueue_command', command: 'one', inputMode: 'ai', ...mark });
		await host.handle({ type: 'send_command', command: 'two', inputMode: 'ai', ...mark });
		await host.handle({ type: 'new_ai_tab_with_prompt', prompt: 'three', ...mark });
		expect(host.named('turns.send').map((call) => call.args[2])).toEqual([
			{ text: 'one', automated: true },
			{ text: 'two', automated: true },
			{ text: 'three', automated: true },
		]);
	});

	it('passes the consult chain of a dispatch to turns.send on every dispatch path', async () => {
		const host = recordingClient({ activeTabId: 't-active' });
		const consultChain = { chainId: '11111111-1111-4111-8111-111111111111', depth: 2 };
		const mark = { sessionId: 'a1', consultChain };
		await host.handle({ type: 'enqueue_command', command: 'one', inputMode: 'ai', ...mark });
		await host.handle({ type: 'send_command', command: 'two', inputMode: 'ai', ...mark });
		await host.handle({ type: 'new_ai_tab_with_prompt', prompt: 'three', ...mark });
		await host.handle({
			type: 'send_command',
			command: 'four',
			inputMode: 'ai',
			sessionId: 'a1',
			consultChain: { chainId: '../escape', depth: 2 },
		});
		expect(host.named('turns.send').map((call) => call.args[2])).toEqual([
			{ text: 'one', consultChain },
			{ text: 'two', consultChain },
			{ text: 'three', consultChain },
			{ text: 'four' },
		]);
	});

	it('leaves out an originHost that is not a printable hostname', async () => {
		const host = recordingClient({ activeTabId: 't-active' });
		for (const originHost of [42, '', '   ', 'a\u0001b', 'x'.repeat(254)]) {
			await host.handle({
				type: 'enqueue_command',
				sessionId: 'a1',
				command: 'hi',
				inputMode: 'ai',
				originHost,
			});
		}
		for (const call of host.named('turns.send')) {
			expect(call.args[2]).toEqual({ text: 'hi' });
		}
	});
});

describe('cross_agent_ask', () => {
	it('passes a /btw side question and its tab to the runtime, which decides on it', async () => {
		const host = recordingClient();
		await host.handle({
			type: 'cross_agent_ask',
			sessionId: 'a1',
			question: 'which file?',
			sideQuestion: true,
			targetTabId: 't1',
		});
		await host.handle({ type: 'cross_agent_ask', sessionId: 'a1', question: 'plain' });
		expect(host.named('consults.ask').map((call) => call.args[0])).toEqual([
			expect.objectContaining({ question: 'which file?', sideQuestion: true, targetTabId: 't1' }),
			expect.not.objectContaining({ sideQuestion: true }),
		]);
	});

	it('hands an agent run over whole, and refuses one it cannot read instead of consulting', async () => {
		const host = recordingClient();
		const agentRun = { permissionMode: 'standard', querySource: 'cue', resumeSessionId: 's1' };
		await host.handle({ type: 'cross_agent_ask', sessionId: 'a1', question: 'go', agentRun });
		expect(host.named('consults.ask').map((call) => call.args[0])).toEqual([
			expect.objectContaining({ question: 'go', agentRun }),
		]);

		const refused = await host.handle({
			type: 'cross_agent_ask',
			sessionId: 'a1',
			question: 'go',
			agentRun: { permissionMode: 'everything' },
		});
		expect(refused).toMatchObject({ success: false });
		expect(host.named('consults.ask')).toHaveLength(1);
	});
});

describe("a sender's turn overrides on a send", () => {
	it('hands the cleaned turnOverrides to turns.send on enqueue_command and send_command', async () => {
		const host = recordingClient({ activeTabId: 't-active' });
		await host.handle({
			type: 'enqueue_command',
			sessionId: 'a1',
			command: 'one',
			inputMode: 'ai',
			turnOverrides: { model: ' opus ', effort: 'high', readOnly: true, saveToHistory: false },
		});
		await host.handle({
			type: 'send_command',
			sessionId: 'a1',
			command: 'two',
			inputMode: 'ai',
			turnOverrides: { readOnly: false },
		});
		expect(host.named('turns.send').map((call) => call.args[2])).toEqual([
			{
				text: 'one',
				overrides: { model: 'opus', effort: 'high', readOnly: true, saveToHistory: false },
			},
			{ text: 'two', overrides: { readOnly: false } },
		]);
	});

	it('leaves out overrides that carry nothing well-formed', async () => {
		const host = recordingClient({ activeTabId: 't-active' });
		for (const turnOverrides of [
			undefined,
			null,
			'opus',
			[],
			{},
			{ model: '  ', readOnly: 'yes' },
		]) {
			await host.handle({
				type: 'enqueue_command',
				sessionId: 'a1',
				command: 'hi',
				inputMode: 'ai',
				turnOverrides,
			});
		}
		for (const call of host.named('turns.send')) {
			expect(call.args[2]).toEqual({ text: 'hi' });
		}
	});
});

describe('get_history', () => {
	it('answers the agent History, with a whole limit when one is given', async () => {
		const host = recordingClient();
		expect(await host.handle({ type: 'get_history', sessionId: 'a1', limit: 5.7 })).toEqual({
			type: 'get_history_result',
			success: true,
			entries: [{ id: 'h1', type: 'USER', timestamp: 1, summary: 's', projectPath: '/p' }],
		});
		await host.handle({ type: 'get_history', sessionId: 'a1' });
		await host.handle({ type: 'get_history', sessionId: 'a1', limit: -1 });
		await host.handle({ type: 'get_history', sessionId: 'a1', limit: 'ten' });
		await host.handle({ type: 'get_history', sessionId: 'a1', limit: Number.POSITIVE_INFINITY });
		expect(host.named('history.list').map((call) => call.args)).toEqual([
			['a1', { limit: 5 }],
			['a1', {}],
			['a1', {}],
			['a1', {}],
			['a1', {}],
		]);
	});

	it('answers an unknown agent as a failure with the reason', async () => {
		const host = recordingClient();
		expect(await host.handle({ type: 'get_history', sessionId: 'nobody' })).toEqual({
			type: 'get_history_result',
			success: false,
			error: 'Not found: No agent nobody.',
		});
	});
});

describe('host_capabilities (M16)', () => {
	it('names what this host does beyond the base protocol, as a desktop host does', async () => {
		const host = recordingClient();
		expect(await host.handle({ type: 'host_capabilities' })).toEqual({
			type: 'host_capabilities_result',
			success: true,
			capabilities: [
				'turn-agent-text',
				'import-held',
				'import-durable',
				'scoped-tab-reopen',
				'auto-drive-mark',
				'agent-run',
				'agent-run-images',
				'shell-command',
				'message-pins',
				'agent-run-settings',
				'goal-verify',
			],
		});
	});
});

describe('delete_history_entry', () => {
	it('deletes an entry and answers whether one was removed', async () => {
		const host = recordingClient();
		expect(
			await host.handle({ type: 'delete_history_entry', sessionId: 'a1', entryId: 'h1' })
		).toEqual({ type: 'delete_history_entry_result', success: true, removed: true });
		expect(
			await host.handle({ type: 'delete_history_entry', sessionId: 'a1', entryId: 'ghost' })
		).toEqual({ type: 'delete_history_entry_result', success: true, removed: false });
		expect(host.named('history.remove').map((call) => call.args)).toEqual([
			['a1', 'h1'],
			['a1', 'ghost'],
		]);
	});

	it('answers an unknown agent as a failure with the reason', async () => {
		const host = recordingClient();
		expect(
			await host.handle({ type: 'delete_history_entry', sessionId: 'nobody', entryId: 'h1' })
		).toMatchObject({ type: 'delete_history_entry_result', success: false });
	});
});

describe('delete_message', () => {
	const request = { type: 'delete_message', sessionId: 'a1', tabId: 't1', messageId: 'm1' };

	it('deletes the message and answers the ids it took out of the tab', async () => {
		const host = recordingClient();
		expect(await host.handle(request)).toEqual({
			type: 'delete_message_result',
			success: true,
			sessionId: 'a1',
			tabId: 't1',
			removedIds: ['m1', 'm1-reply'],
		});
		expect(host.named('tabs.deleteMessage').map((call) => call.args)).toEqual([['a1', 't1', 'm1']]);
	});

	it('answers an unknown agent as a failure with the reason', async () => {
		const host = recordingClient();
		expect(await host.handle({ ...request, sessionId: 'nobody' })).toMatchObject({
			type: 'delete_message_result',
			success: false,
			error: expect.stringContaining('No agent nobody.'),
		});
	});

	it.each([
		['sessionId', 'Deleting a message requires a sessionId'],
		['tabId', 'Deleting a message requires a tabId'],
		['messageId', 'Deleting a message requires a messageId'],
	])('refuses a request with no %s and deletes nothing', async (field, error) => {
		const host = recordingClient();
		expect(await host.handle({ ...request, [field]: '  ' })).toEqual({
			type: 'delete_message_result',
			success: false,
			error,
		});
		expect(host.named('tabs.deleteMessage')).toEqual([]);
	});

	it('refuses on a client that cannot delete a message, rather than answering success', async () => {
		const host = recordingClient({ deleteMessage: false });
		expect(await host.handle(request)).toEqual({
			type: 'delete_message_result',
			success: false,
			error: 'This host cannot delete a message.',
		});
	});
});

describe('live tab state and the host queue', () => {
	const stored = {
		id: 'a1',
		name: 'Alpha',
		toolType: 'claude-code',
		state: 'idle' as const,
		aiTabs: [
			{ id: 't1', state: 'idle' as const },
			{ id: 't2', state: 'busy' as const, thinkingStartTime: 1 },
		],
	};

	/** A client with one stored agent and a queue that knows item `q1`. */
	function hostClient() {
		const setPausedCalls: unknown[][] = [];
		const mergeCalls: unknown[][] = [];
		const editCalls: unknown[][] = [];
		const moveCalls: unknown[][] = [];
		const client = {
			agents: { list: async () => ok([stored]) },
			tabs: { list: async () => ok(stored.aiTabs) },
			turns: {
				queue: {
					setPaused: async (agentId: string, itemId: string, paused: boolean) => {
						setPausedCalls.push([agentId, itemId, paused]);
						if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
						return ok({ found: itemId === 'q1', paused });
					},
					edit: async (agentId: string, itemId: string, edit: unknown) => {
						editCalls.push([agentId, itemId, edit]);
						if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
						return ok({ found: itemId === 'q1' });
					},
					move: async (agentId: string, itemId: string, toIndex: number, tabId?: string) => {
						moveCalls.push([agentId, itemId, toIndex, tabId]);
						if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
						return ok({ moved: itemId === 'q1' });
					},
					sendNow: async (agentId: string, itemId: string) => {
						if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
						return ok({ sent: itemId === 'q1' });
					},
					merge: async (agentId: string, itemId: string) => {
						mergeCalls.push([agentId, itemId]);
						if (agentId !== 'a1') return fail('not-found', `No agent ${agentId}.`);
						return ok(itemId === 'q2' ? { merged: true, mergedIntoId: 'q1' } : { merged: false });
					},
					steer: async (agentId: string) =>
						agentId === 'a1'
							? ok({ outcome: 'delivered', verdict: 'delivered' })
							: fail('unsupported', 'This host cannot steer a running turn.'),
				},
			},
		} as unknown as MaestroClient;
		return { client, setPausedCalls, mergeCalls, editCalls, moveCalls };
	}

	const liveTabs = (agentId: string) =>
		new Map<string, number>(agentId === 'a1' ? [['t1', 500]] : []);

	it('sends sessions:getBootstrap with each tab busy only while it runs', async () => {
		const handle = createRequestHandler(hostClient().client, { liveTabs });
		const reply = await handle({ type: 'bridge.invoke', channel: 'sessions:getBootstrap' });
		expect(reply).toEqual({
			type: 'bridge.response',
			ok: true,
			result: [
				{
					...stored,
					state: 'busy',
					aiTabs: [
						{ id: 't1', state: 'busy', thinkingStartTime: 500 },
						{ id: 't2', state: 'idle' },
					],
				},
			],
		});
	});

	it('sends sessions:getBootstrap as stored without liveTabs', async () => {
		const handle = createRequestHandler(hostClient().client);
		const reply = await handle({ type: 'bridge.invoke', channel: 'sessions:getBootstrap' });
		expect(reply).toMatchObject({ ok: true, result: [stored] });
	});

	it('projects get_sessions from the live overlay, with the turn start time', async () => {
		const handle = createRequestHandler(hostClient().client, { liveTabs });
		const reply = (await handle({ type: 'get_sessions' })) as {
			sessions: Array<Record<string, unknown>>;
		};
		expect(reply.sessions[0]).toMatchObject({ id: 'a1', state: 'busy' });
		// Each tab also carries its provider projection (provider, model, model source).
		expect(reply.sessions[0].aiTabs).toEqual([
			expect.objectContaining({
				id: 't1',
				agentSessionId: null,
				name: null,
				state: 'busy',
				thinkingStartTime: 500,
				hidden: false,
			}),
			expect.objectContaining({
				id: 't2',
				agentSessionId: null,
				name: null,
				state: 'idle',
				hidden: false,
			}),
		]);
		expect((reply.sessions[0].aiTabs as unknown[])[1]).not.toHaveProperty('thinkingStartTime');
	});

	it('reports worktree placement in the projected headless roster', async () => {
		const { client } = hostClient();
		const placement = { groupId: 'g1', parentSessionId: 'a1', worktreeBranch: 'feature/tree' };
		const child = { ...stored, id: 'a2', ...placement };
		const handle = createRequestHandler({
			...client,
			agents: { ...client.agents, list: async () => ok([stored, child]) },
		});
		const reply = (await handle({ type: 'get_sessions' })) as {
			sessions: Array<Record<string, unknown>>;
		};
		expect(reply.sessions[0]).toMatchObject({ parentSessionId: null, worktreeBranch: null });
		expect(reply.sessions[1]).toMatchObject(placement);
	});

	it('sends no tab list for an agent whose tabs could not be listed, never an empty one', async () => {
		const { client } = hostClient();
		const failing = {
			...client,
			tabs: { list: async () => fail('failed', 'The store could not be read.') },
		} as unknown as MaestroClient;
		const reply = (await createRequestHandler(failing, { liveTabs })({
			type: 'get_sessions',
		})) as { sessions: Array<Record<string, unknown>> };
		expect(reply.sessions[0]).toMatchObject({ id: 'a1' });
		expect(reply.sessions[0]).not.toHaveProperty('aiTabs');
	});

	it('holds and releases a waiting message with set_queue_item_paused', async () => {
		const { client, setPausedCalls } = hostClient();
		const handle = createRequestHandler(client);
		const base = { type: 'set_queue_item_paused', sessionId: 'a1', itemId: 'q1' };
		expect(await handle({ ...base, paused: true })).toEqual({
			type: 'set_queue_item_paused_result',
			success: true,
			found: true,
			paused: true,
		});
		expect(await handle({ ...base, itemId: 'gone', paused: false })).toEqual({
			type: 'set_queue_item_paused_result',
			success: true,
			found: false,
			paused: false,
		});
		expect(setPausedCalls).toEqual([
			['a1', 'q1', true],
			['a1', 'gone', false],
		]);
		expect(await handle({ ...base, sessionId: 'nobody', paused: true })).toMatchObject({
			success: false,
		});
	});

	it('merges a waiting message into the one above it with merge_queue_item', async () => {
		const { client, mergeCalls } = hostClient();
		const handle = createRequestHandler(client);
		const base = { type: 'merge_queue_item', sessionId: 'a1' };
		expect(await handle({ ...base, itemId: 'q2' })).toEqual({
			type: 'merge_queue_item_result',
			success: true,
			merged: true,
			mergedIntoId: 'q1',
		});
		expect(await handle({ ...base, itemId: 'q1' })).toEqual({
			type: 'merge_queue_item_result',
			success: true,
			merged: false,
		});
		expect(await handle({ ...base, sessionId: 'nobody', itemId: 'q2' })).toMatchObject({
			success: false,
		});
		expect(mergeCalls).toEqual([
			['a1', 'q2'],
			['a1', 'q1'],
			['nobody', 'q2'],
		]);
	});

	it("answers steer_queue_item with the client's outcome, or its refusal", async () => {
		const { client } = hostClient();
		const handle = createRequestHandler(client);
		expect(await handle({ type: 'steer_queue_item', sessionId: 'a1', itemId: 'q1' })).toEqual({
			type: 'steer_queue_item_result',
			success: true,
			result: { outcome: 'delivered', verdict: 'delivered' },
		});
		expect(
			await handle({ type: 'steer_queue_item', sessionId: 'other', itemId: 'q1' })
		).toMatchObject({
			type: 'steer_queue_item_result',
			success: false,
			error: expect.stringContaining('cannot steer'),
		});
	});

	it('edits a waiting message with edit_queue_item, and refuses a malformed edit', async () => {
		const { client, editCalls } = hostClient();
		const handle = createRequestHandler(client);
		const base = { type: 'edit_queue_item', sessionId: 'a1' };
		expect(
			await handle({ ...base, itemId: 'q1', text: 'new', turnSettings: { model: 'm', effort: '' } })
		).toEqual({ type: 'edit_queue_item_result', success: true, found: true });
		expect(await handle({ ...base, itemId: 'q9', text: 'new' })).toEqual({
			type: 'edit_queue_item_result',
			success: true,
			found: false,
		});
		expect(await handle({ ...base, itemId: 'q1', text: '  ' })).toMatchObject({
			success: false,
			found: false,
			error: 'Missing text',
		});
		expect(await handle({ ...base, itemId: 'q1', text: 'x', images: [1] })).toMatchObject({
			success: false,
			error: 'images must be a list of strings',
		});
		// An image-only message keeps its empty text through an Edit, over the wire too.
		const png = 'data:image/png;base64,iVBORw0KGgo=';
		expect(await handle({ ...base, itemId: 'q1', text: '', images: [png] })).toEqual({
			type: 'edit_queue_item_result',
			success: true,
			found: true,
		});
		expect(await handle({ ...base, itemId: 'q1', text: '', images: [] })).toMatchObject({
			success: false,
			error: 'Missing text',
		});
		// The refusals never reached the queue; an empty effort is dropped, not sent.
		expect(editCalls).toEqual([
			['a1', 'q1', { text: 'new', turnSettings: { model: 'm' } }],
			['a1', 'q9', { text: 'new' }],
			['a1', 'q1', { text: '', images: [png] }],
		]);
	});

	it('moves a waiting message with move_queue_item, and refuses a bad place', async () => {
		const { client, moveCalls } = hostClient();
		const handle = createRequestHandler(client);
		const base = { type: 'move_queue_item', sessionId: 'a1' };
		expect(await handle({ ...base, itemId: 'q1', toIndex: 0, tabId: 't1' })).toEqual({
			type: 'move_queue_item_result',
			success: true,
			moved: true,
		});
		expect(await handle({ ...base, itemId: 'q9', toIndex: 2 })).toEqual({
			type: 'move_queue_item_result',
			success: true,
			moved: false,
		});
		for (const toIndex of [-1, 1.5, '1', undefined]) {
			expect(await handle({ ...base, itemId: 'q1', toIndex })).toMatchObject({
				success: false,
				moved: false,
				error: 'toIndex must be a whole number, 0 or more',
			});
		}
		// The refusals never reached the queue.
		expect(moveCalls).toEqual([
			['a1', 'q1', 0, 't1'],
			['a1', 'q9', 2, undefined],
		]);
	});

	it('sends a waiting message now with send_queue_item_now', async () => {
		const handle = createRequestHandler(hostClient().client);
		const base = { type: 'send_queue_item_now', sessionId: 'a1' };
		expect(await handle({ ...base, itemId: 'q1' })).toEqual({
			type: 'send_queue_item_now_result',
			success: true,
			sent: true,
		});
		expect(await handle({ ...base, itemId: 'q9' })).toEqual({
			type: 'send_queue_item_now_result',
			success: true,
			sent: false,
		});
	});

	it('refuses set_queue_item_paused without a boolean paused, and changes nothing', async () => {
		const { client, setPausedCalls } = hostClient();
		const handle = createRequestHandler(client);
		expect(
			await handle({ type: 'set_queue_item_paused', sessionId: 'a1', itemId: 'q1', paused: 'yes' })
		).toEqual({
			type: 'set_queue_item_paused_result',
			success: false,
			error: 'Missing sessionId, itemId, or paused',
			found: false,
		});
		expect(setPausedCalls).toEqual([]);
	});

	it('returns raw projected sessions on get_sessions and delegates versioning/ifNoneMatchVersion to server transport', async () => {
		const { client } = hostClient();
		const handle = createRequestHandler(client);
		const first = (await handle({ type: 'get_sessions' })) as {
			type: string;
			sessions?: unknown[];
			version?: string;
			unchanged?: boolean;
		};
		expect(first.type).toBe('sessions_list');
		expect(Array.isArray(first.sessions)).toBe(true);
		expect(first.version).toBeUndefined();
		expect(first.unchanged).toBeUndefined();

		const second = (await handle({
			type: 'get_sessions',
			ifNoneMatchVersion: 'some-version',
		})) as {
			type: string;
			sessions?: unknown[];
			version?: string;
			unchanged?: boolean;
		};
		expect(second.type).toBe('sessions_list');
		expect(second.sessions).toEqual(first.sessions);
		expect(second.version).toBeUndefined();
		expect(second.unchanged).toBeUndefined();
	});

	it('returns all non-empty agent queues in one list_queue call when sessionId is omitted', async () => {
		const { client } = hostClient();
		(client.turns.queue as any).list = async (agentId: string) =>
			agentId === 'a1'
				? ok([
						{
							itemId: 'q1',
							tabId: 't1',
							queuedAt: 1000,
							kind: 'message',
							text: 'queued prompt',
							paused: false,
						},
					])
				: ok([]);
		const handle = createRequestHandler(client);
		const reply = (await handle({ type: 'list_queue', inlineImages: true })) as {
			type: string;
			success: boolean;
			queues: Array<{ sessionId: string; items: unknown[] }>;
		};
		expect(reply.type).toBe('list_queue_result');
		expect(reply.success).toBe(true);
		expect(reply.queues).toHaveLength(1);
		expect(reply.queues[0].sessionId).toBe('a1');
		expect(reply.queues[0].items.length).toBeGreaterThan(0);
	});
});
