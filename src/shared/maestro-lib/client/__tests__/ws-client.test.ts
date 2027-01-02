import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { importInputFromMessage } from '../../runtime/server-requests';
import { createWsMaestroClient } from '../ws-client';
import { TRANSCRIPT_CHANGED_CHANNEL } from '../bridge-frames';
import { normalizeOriginHost } from '../types';
import type {
	MaestroClient,
	MaestroEvent,
	TurnEvent,
	WsMaestroClientTransportOptions,
} from '../types';
import { CLI_SECRET, FakeBridge, TOKEN, agentRecord, tabProcessId, type Frame } from './fakeBridge';
import { SlowLink } from './slowLink';

const A1 = 'a1';
const A1_TAB = 'a1-t1';
const PID = tabProcessId(A1, A1_TAB);
const reopenBinding = {
	version: 1,
	state: 'bound',
	provider: 'grok',
	nativeSessionId: 'native',
	accountRef: 'account-a',
	host: { kind: 'local', identity: 'test-host' },
	cwd: '/host/work',
} as const;

/** Message types that would move the desktop's view (CO-4) or narrow the client's stream. */
const NEVER_SENT = [
	'select_session',
	'select_tab',
	'switch_mode',
	'subscribe',
	'open_file_tab',
	'open_browser_tab',
	'open_terminal_tab',
	'open_modal',
	'open_document_graph',
	'reorder_tab',
	'toggle_bookmark',
	'send_command',
];

const reply =
	(type: string, fields: Frame = {}) =>
	() => ({ type, success: true, ...fields });

describe('createWsMaestroClient', () => {
	let bridge: FakeBridge;
	let client: MaestroClient;
	let events: MaestroEvent[];
	let agents: Frame[];
	let groups: Frame[];

	const types = () => events.map((event) => event.type);
	const turnEvents = (): TurnEvent[] =>
		events.flatMap((event) => (event.type === 'turn' ? [event.event] : []));
	const turnKinds = () => turnEvents().map((event) => event.kind);
	const setReply = (reqType: string, fields: Frame = {}, resType = `${reqType}_result`) =>
		bridge.typed.set(reqType, reply(resType, fields));
	const setFail = (reqType: string, fields: Frame = {}, resType = `${reqType}_result`) =>
		bridge.typed.set(reqType, () => ({ type: resType, success: false, ...fields }));

	// The explicit-endpoint path is covered in src/__tests__/shared/maestro-lib/client/ws-client-endpoint.test.ts.
	function makeClient(options: WsMaestroClientTransportOptions = {}) {
		const created = createWsMaestroClient({
			userDataDir: bridge.dataDir,
			requestTimeoutMs: 1000,
			reconcileIntervalMs: 0,
			heartbeatIntervalMs: 60_000,
			reconnect: { initialDelayMs: 10, maxDelayMs: 40 },
			...options,
		});
		created.events.subscribe((event) => events.push(event));
		return created;
	}

	async function connect(): Promise<void> {
		const result = await client.connection.connect();
		expect(result.ok).toBe(true);
		bridge.clearReceived();
		events.length = 0;
	}

	beforeEach(async () => {
		bridge = await FakeBridge.start();
		agents = [agentRecord(A1), agentRecord('a2')];
		groups = [{ id: 'g1', name: 'Group' }];
		bridge.invokes.set('sessions:getBootstrap', () => agents);
		bridge.invokes.set('groups:getAll', () => groups);
		events = [];
		client = makeClient();
	});

	afterEach(async () => {
		await client.connection.close();
		await bridge.stop();
	});

	// -----------------------------------------------------------------------

	describe('scoped tab reopen', () => {
		it.each([
			{ capabilities: undefined },
			{ capabilities: ['turn-agent-text'] },
			{ capabilities: 'malformed' },
		])(
			'never dispatches scoped reopen on an unproven host (%j) and keeps legacy reopen',
			async ({ capabilities }) => {
				if (capabilities !== undefined) setReply('host_capabilities', { capabilities });
				setReply('closed_tab_command', { tabId: 'old', tabType: 'ai' });
				await connect();
				expect(await client.tabs.reopen?.(A1, { tabId: 'old' })).toMatchObject({ ok: true });
				expect(bridge.sent('host_capabilities')).toHaveLength(0);
				bridge.clearReceived();
				expect(
					await client.tabs.reopen?.(A1, {
						tabId: 'old',
						expectedNativeSessionBinding: reopenBinding,
					})
				).toMatchObject({ ok: false, error: { code: 'unsupported', method: 'tabs.reopen' } });
				expect(bridge.sent('closed_tab_command')).toHaveLength(0);
			}
		);

		it('sends an exact retained tab ID with the binding and preserves a host refusal', async () => {
			setReply('host_capabilities', { capabilities: ['scoped-tab-reopen'] });
			bridge.typed.set('closed_tab_command', (request) =>
				request.tabId === 'evicted'
					? {
							type: 'closed_tab_command_result',
							success: false,
							error: 'No closed tab with id evicted',
						}
					: { type: 'closed_tab_command_result', success: true, tabId: 'old', tabType: 'ai' }
			);
			await connect();
			const target = { expectedNativeSessionBinding: reopenBinding };
			expect(await client.tabs.reopen?.(A1, { ...target, tabId: 'old' })).toMatchObject({
				ok: true,
			});
			expect(await client.tabs.reopen?.(A1, { ...target, tabId: 'evicted' })).toMatchObject({
				ok: false,
				error: { message: 'No closed tab with id evicted' },
			});
			expect(bridge.sent('host_capabilities')).toHaveLength(1);
			expect(bridge.sent('closed_tab_command')).toEqual(
				['old', 'evicted'].map((tabId) =>
					expect.objectContaining({ tabId, ...target, background: true })
				)
			);
			for (const request of bridge.sent('closed_tab_command')) {
				expect(request).not.toHaveProperty('index');
			}
		});
	});

	describe('connection', () => {
		it('discovers a live host without opening a socket', async () => {
			expect(await client.connection.discover()).toEqual({
				ok: true,
				value: {
					kind: 'desktop',
					pid: process.pid,
					version: '9.9.9',
					startedAt: 1_700_000_000_000,
					label: `desktop pid ${process.pid}`,
				},
			});
			expect(bridge.connections).toHaveLength(0);
		});

		it('labels a detached host by what wrote the file', async () => {
			bridge.writeDiscovery({ hostKind: 'headless' });
			expect(await client.connection.discover()).toMatchObject({
				ok: true,
				value: { kind: 'headless', label: `headless pid ${process.pid}` },
			});
		});

		it('says why no host was found: no file, then a stale pid', async () => {
			bridge.removeDiscovery();
			const missing = await client.connection.discover();
			expect(missing).toMatchObject({
				ok: false,
				error: { code: 'host-unavailable', method: 'connection.discover' },
			});
			bridge.writeDiscovery({ pid: 2 ** 22 + 12345 });
			const stale = await client.connection.discover();
			expect(stale).toMatchObject({ ok: false, error: { code: 'host-unavailable' } });
			expect(!stale.ok && stale.error.message).toMatch(/is not running/);
		});

		it('connects with the CLI secret on 127.0.0.1, as a dashboard client', async () => {
			const result = await client.connection.connect();
			expect(result).toMatchObject({ ok: true, value: { label: `desktop pid ${process.pid}` } });
			expect(bridge.connections[0].headers['x-maestro-cli-secret']).toBe(CLI_SECRET);
			// No sessionId: a subscription would narrow session_output and user_input. It says it reads
			// a desktop host's queue changes (M28).
			expect(bridge.connections[0].url).toBe(`/${TOKEN}/ws?queueChanges=1`);
			expect(client.connection.state()).toBe('connected');
			expect(client.connection.host()?.label).toBe(`desktop pid ${process.pid}`);
		});

		it('emits host.connected, then the whole snapshot, and serves lists from it', async () => {
			await client.connection.connect();
			expect(types().slice(0, 2)).toEqual(['host.connected', 'snapshot']);
			expect(events[0]).toMatchObject({ resumed: false });
			const snapshot = events[1];
			expect(snapshot).toMatchObject({ type: 'snapshot', groups });
			expect(snapshot.type === 'snapshot' && snapshot.agents.map((a) => a.id)).toEqual([A1, 'a2']);

			const list = await client.agents.list();
			expect(list.ok && list.value.map((a) => a.id)).toEqual([A1, 'a2']);
			expect(await client.groups.list()).toEqual({ ok: true, value: groups });
		});

		it('is the idle no-op when already connected, and reports host-unavailable before connecting', async () => {
			expect(await client.agents.list()).toMatchObject({
				ok: false,
				error: { code: 'host-unavailable', method: 'agents.list' },
			});
			await client.connection.connect();
			const again = await client.connection.connect();
			expect(again.ok).toBe(true);
			expect(bridge.connections).toHaveLength(1);
		});

		it.each([
			[
				'refuses a host that predates bridge.invoke (version floor)',
				() => {
					bridge.supportsInvoke = false;
				},
				'unsupported',
				/too old/,
			],
			[
				'refuses a host without the snapshot channels (version floor)',
				() => {
					bridge.invokes.delete('sessions:getBootstrap');
				},
				'unsupported',
				null,
			],
			[
				'reports unauthorized when the host closes with the Web Login code',
				() => {
					bridge.closeWith = 4401;
				},
				'unauthorized',
				null,
			],
		] as const)('%s', async (_label, configure, code, messageRe) => {
			configure();
			const result = await client.connection.connect();
			expect(result).toMatchObject({ ok: false, error: { code } });
			if (messageRe) expect(!result.ok && result.error.message).toMatch(messageRe);
			expect(client.connection.state()).toBe('idle');
		});

		it('never puts the token or the secret in an error message', async () => {
			bridge.invokes.set('sessions:getBootstrap', () => {
				throw new Error(`boom ${TOKEN} ${CLI_SECRET}`);
			});
			const result = await client.connection.connect();
			expect(result.ok).toBe(false);
			const text = JSON.stringify(result);
			expect(text).not.toContain(TOKEN);
			expect(text).not.toContain(CLI_SECRET);
		});

		it('ends calls in flight with host-lost when closed (the host may have acted), and refuses new ones', async () => {
			await connect();
			bridge.typed.set('rename_session', () => 'silent');
			const pending = client.agents.rename(A1, 'New');
			await vi.waitFor(() => expect(bridge.sent('rename_session')).toHaveLength(1));
			await client.connection.close();
			expect(await pending).toMatchObject({ ok: false, error: { code: 'host-lost' } });
			expect(client.connection.state()).toBe('idle');
			expect(await client.agents.list()).toMatchObject({
				ok: false,
				error: { code: 'host-unavailable' },
			});
			await client.connection.close();
		});

		it('turns silence into a timeout', async () => {
			client = makeClient({ requestTimeoutMs: 60 });
			await connect();
			bridge.typed.set('rename_session', () => 'silent');
			expect(await client.agents.rename(A1, 'New')).toMatchObject({
				ok: false,
				error: { code: 'timeout', method: 'agents.rename' },
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('agents', () => {
		beforeEach(connect);

		it('creates an agent with the host field names, dropping blank env values', async () => {
			bridge.typed.set(
				'create_session',
				reply('create_session_result', { sessionId: 'new-agent' })
			);
			const result = await client.agents.create({
				name: ' Builder ',
				provider: 'codex',
				cwd: '/work/x',
				groupId: 'g1',
				model: 'gpt-x',
				effort: 'high',
				contextWindow: 128000,
				customPath: '/opt/codex',
				customArgs: '--flag',
				env: { KEEP: '1', BLANK: '   ' },
				ssh: { enabled: true, remoteId: 'r1' },
				autoRunFolderPath: '/work/x/pb',
				nudgeMessage: 'nudge',
				newSessionMessage: 'hello',
			});
			expect(result).toEqual({ ok: true, value: { agentId: 'new-agent' } });
			expect(bridge.sent('create_session')[0]).toMatchObject({
				name: 'Builder',
				toolType: 'codex',
				cwd: '/work/x',
				groupId: 'g1',
				customModel: 'gpt-x',
				customEffort: 'high',
				customContextWindow: 128000,
				contextWindowSource: 'user-edited',
				customPath: '/opt/codex',
				customArgs: '--flag',
				customEnvVars: { KEEP: '1' },
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
				autoRunFolderPath: '/work/x/pb',
				nudgeMessage: 'nudge',
				newSessionMessage: 'hello',
				background: true,
			});
		});

		it('sends the Control Mode the caller chose', async () => {
			bridge.typed.set('create_session', reply('create_session_result', { sessionId: 'n' }));
			await client.agents.create({
				name: 'A',
				provider: 'hermes',
				cwd: '/x',
				harnessControlMode: 'native',
			});
			expect(bridge.sent('create_session')[0]).toMatchObject({ harnessControlMode: 'native' });
		});

		it('omits provenance and empty env when there is nothing to describe', async () => {
			bridge.typed.set('create_session', reply('create_session_result', { sessionId: 'n' }));
			await client.agents.create({ name: 'A', provider: 'claude-code', cwd: '/x', env: { B: '' } });
			const sent = bridge.sent('create_session')[0];
			expect(sent).not.toHaveProperty('contextWindowSource');
			expect(sent).not.toHaveProperty('customEnvVars');
		});

		it.each([
			['a blank name', { name: '  ', provider: 'codex', cwd: '/x' }],
			['the terminal provider', { name: 'A', provider: 'terminal', cwd: '/x' }],
			['an unknown provider', { name: 'A', provider: 'nope', cwd: '/x' }],
			['a missing cwd', { name: 'A', provider: 'codex', cwd: ' ' }],
		])('refuses %s without sending anything', async (_label, input) => {
			const result = await client.agents.create(input);
			expect(result).toMatchObject({ ok: false, error: { code: 'invalid' } });
			expect(bridge.sent('create_session')).toHaveLength(0);
		});

		it('reports a host refusal', async () => {
			bridge.typed.set('create_session', () => ({ type: 'create_session_result', success: false }));
			expect(await client.agents.create({ name: 'A', provider: 'codex', cwd: '/x' })).toMatchObject(
				{ ok: false, error: { code: 'failed', method: 'agents.create' } }
			);
		});

		describe('import', () => {
			const logs = [{ id: 'l1', timestamp: 1, source: 'user', text: 'hi' }];
			const input = {
				agent: { name: ' Lifted ', provider: 'claude-code', cwd: '/srv/app', model: 'opus' },
				tabs: [
					{ id: 't1', name: 'Main', agentSessionId: 'sess-1', logs, model: 'sonnet' },
					{ id: 't2', logs: [] },
				],
				activeTabId: 't2',
				queue: [{ tabId: 't1', text: 'next' }],
			};

			it('sends the agent in create spelling, the tabs in record spelling, and the queue', async () => {
				bridge.typed.set(
					'import_agent',
					reply('import_agent_result', { sessionId: 'host-agent', queued: 1 })
				);
				expect(await client.agents.import(input)).toEqual({
					ok: true,
					value: { agentId: 'host-agent', queued: 1 },
				});
				expect(bridge.sent('import_agent')[0]).toMatchObject({
					agent: { name: 'Lifted', toolType: 'claude-code', cwd: '/srv/app', customModel: 'opus' },
					tabs: [
						{ id: 't1', name: 'Main', agentSessionId: 'sess-1', logs, customModel: 'sonnet' },
						{ id: 't2', logs: [] },
					],
					activeTabId: 't2',
					queue: [{ tabId: 't1', text: 'next' }],
				});
			});

			it('names the copy the import replaces, and reads it back on the host (T5)', async () => {
				bridge.typed.set(
					'import_agent',
					reply('import_agent_result', { sessionId: 'host-agent', queued: 0 })
				);
				await client.agents.import({ ...input, replacesAgentId: 'stale-1' });
				const sent = bridge.sent('import_agent')[0];
				expect(sent).toMatchObject({ replacesAgentId: 'stale-1' });
				const read = importInputFromMessage(sent as never);
				expect(read.ok && read.input.replacesAgentId).toBe('stale-1');
				// An absent or blank id replaces nothing.
				const plain = importInputFromMessage({ ...sent, replacesAgentId: '' } as never);
				expect(plain.ok).toBe(true);
				if (plain.ok) expect(plain.input).not.toHaveProperty('replacesAgentId');
			});

			// Parity R50: a held queued message stays held across the wire, to both host kinds.
			it('carries a held queued message held to the host (R50)', async () => {
				bridge.typed.set(
					'import_agent',
					reply('import_agent_result', { sessionId: 'h', queued: 2 })
				);
				await client.agents.import({
					...input,
					queue: [
						{ tabId: input.tabs[0].id, text: 'ready' },
						{ tabId: input.tabs[0].id, text: 'held', held: true },
					],
				});
				const read = importInputFromMessage(bridge.sent('import_agent')[0] as never);
				expect(read.ok && read.input.queue).toEqual([
					{ tabId: input.tabs[0].id, text: 'ready' },
					{ tabId: input.tabs[0].id, text: 'held', held: true },
				]);
			});

			it('passes on the notices for queued messages the host did not accept', async () => {
				bridge.typed.set(
					'import_agent',
					reply('import_agent_result', {
						sessionId: 'h',
						queued: 0,
						notices: ['not queued'],
						refusedQueue: [0, 'x'],
					})
				);
				expect(await client.agents.import(input)).toEqual({
					ok: true,
					value: { agentId: 'h', queued: 0, notices: ['not queued'], refusedQueue: [0] },
				});
			});

			it.each([
				['no tabs', { ...input, tabs: [] }],
				['two tabs with one id', { ...input, tabs: [input.tabs[0], input.tabs[0]] }],
				[
					'a queued message for a tab it does not bring',
					{ ...input, queue: [{ tabId: 'tX', text: 'x' }] },
				],
				[
					'an SSH remote',
					{ ...input, agent: { ...input.agent, ssh: { enabled: true, remoteId: 'r' } } },
				],
			])('refuses %s without sending anything', async (_label, bad) => {
				expect(await client.agents.import(bad as never)).toMatchObject({
					ok: false,
					error: { code: 'invalid', method: 'agents.import' },
				});
				expect(bridge.sent('import_agent')).toHaveLength(0);
			});

			it('reports a host refusal with its reason', async () => {
				bridge.typed.set('import_agent', () => ({
					type: 'import_agent_result',
					success: false,
					error: 'Working directory does not exist: /srv/app',
				}));
				expect(await client.agents.import(input)).toMatchObject({
					ok: false,
					error: { method: 'agents.import', message: 'Working directory does not exist: /srv/app' },
				});
			});
		});

		it('adds an agent the host announces through sessions:lifecycleSync, and removes one', async () => {
			bridge.pushBridgeEvent('sessions:lifecycleSync', {
				added: [agentRecord('a3')],
				removedIds: ['a2'],
			});
			await vi.waitFor(() => expect(types()).toContain('agent.removed'));
			expect(events).toContainEqual(expect.objectContaining({ type: 'agent.added' }));
			expect(events).toContainEqual({ type: 'agent.removed', agentId: 'a2' });
			const list = await client.agents.list();
			expect(list.ok && list.value.map((a) => a.id)).toEqual([A1, 'a3']);
		});

		it('folds the agents a desktop host lists as updated, so a settings change made there arrives', async () => {
			bridge.pushBridgeEvent('sessions:lifecycleSync', {
				added: [],
				removedIds: [],
				updated: [agentRecord(A1, { customModel: 'opus', nudgeMessage: 'be brief' })],
				baselines: [agentRecord(A1)],
			});
			await vi.waitFor(() => expect(types()).toContain('agent.updated'));
			const read = await client.agents.list();
			const updated = read.ok ? read.value.find((agent) => agent.id === A1) : undefined;
			expect(updated).toMatchObject({ customModel: 'opus', nudgeMessage: 'be brief' });
			// The baseline is the desktop windows' merge input, never a record to fold in.
			expect(read.ok && read.value.map((a) => a.id)).toEqual([A1, 'a2']);
		});

		it("keeps a desktop host's env report over a stripped change, and takes a new one", async () => {
			const read = async (id: string) => {
				const list = await client.agents.list();
				return list.ok ? list.value.find((agent) => agent.id === id) : undefined;
			};
			bridge.pushBridgeEvent('sessions:agentEnv', {
				agents: [{ id: A1, customEnvVars: { A: '1' }, customEnvVarsWithheld: ['API_TOKEN'] }],
			});
			// The lifecycle frame every client gets has no env, which is not the same as none set.
			bridge.pushBridgeEvent('sessions:lifecycleSync', {
				updated: [agentRecord(A1, { customModel: 'opus' })],
			});
			await vi.waitFor(async () => expect(await read(A1)).toMatchObject({ customModel: 'opus' }));
			expect(await read(A1)).toMatchObject({
				customEnvVars: { A: '1' },
				customEnvVarsWithheld: ['API_TOKEN'],
			});

			bridge.pushBridgeEvent('sessions:agentEnv', {
				agents: [{ id: A1, customEnvVarsWithheld: [] }],
			});
			await vi.waitFor(async () =>
				expect(await read(A1)).toMatchObject({ customEnvVarsWithheld: [] })
			);
			expect((await read(A1))?.customEnvVars).toBeUndefined();
		});

		it('reads one agent fresh from the host and folds the read into the mirror', async () => {
			agents = [agentRecord(A1, { name: 'Renamed on the desktop' }), agentRecord('a2')];
			const result = await client.agents.get(A1);
			expect(result.ok && result.value.name).toBe('Renamed on the desktop');
			expect(types()).toContain('agent.updated');
			expect(await client.agents.get('nope')).toMatchObject({
				ok: false,
				error: { code: 'not-found' },
			});
		});

		it('renames with a length check, then merges the name at once', async () => {
			bridge.typed.set('rename_session', reply('rename_session_result'));
			expect(await client.agents.rename(A1, '')).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
			expect(await client.agents.rename(A1, 'x'.repeat(101))).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
			expect(bridge.sent('rename_session')).toHaveLength(0);

			expect(await client.agents.rename(A1, ' New name ')).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('rename_session')[0]).toMatchObject({
				sessionId: A1,
				newName: 'New name',
			});
			expect(events).toContainEqual(
				expect.objectContaining({
					type: 'agent.updated',
					agent: expect.objectContaining({ name: 'New name' }),
				})
			);
		});

		it('reads an agent busy from the live get_sessions projection while its stored record reads idle (T8)', async () => {
			agents = [
				agentRecord(A1, { state: 'idle', aiTabs: [{ id: A1_TAB, state: 'idle' }] }),
				agentRecord('a2'),
			];
			bridge.typed.set('get_sessions', () => ({
				type: 'sessions_list',
				sessions: [
					{ id: A1, state: 'busy' },
					{ id: 'a2', state: 'idle' },
				],
			}));
			const result = await client.agents.get(A1);
			expect(result.ok && result.value.state).toBe('busy');
			const list = await client.agents.list();
			expect(list.ok && list.value.map((a) => a.id)).toEqual([A1, 'a2']);
		});

		it('stops a busy tab process before deleting the agent (gap G6)', async () => {
			agents = [
				agentRecord(A1, {
					aiTabs: [
						{ id: A1_TAB, state: 'busy' },
						{ id: 'a1-t2', state: 'idle' },
					],
				}),
				agentRecord('a2'),
			];
			await client.agents.get(A1);
			bridge.clearReceived();
			bridge.invokes.set('process:kill', () => true);
			bridge.typed.set('delete_session', reply('delete_session_result'));

			expect(await client.agents.remove(A1)).toEqual({ ok: true, value: undefined });
			expect(bridge.invoked('process:kill').map((m) => m.args)).toEqual([[PID]]);
			expect(bridge.sent('delete_session')[0]).toMatchObject({ sessionId: A1 });
			const order = bridge.received.map((m) => (m.type === 'bridge.invoke' ? m.channel : m.type));
			expect(order).toEqual(['process:kill', 'delete_session']);
		});

		describe('update', () => {
			const ok = (type: string) => bridge.typed.set(type, reply(type));

			beforeEach(() => {
				for (const type of [
					'update_session_cwd_result',
					'update_session_ssh_result',
					'update_session_config_result',
					'rename_session_result',
					'move_session_to_group_result',
					'set_auto_run_folder_result',
				]) {
					ok(type.replace(/_result$/, ''));
				}
			});

			it('applies cwd first, then ssh, config, name, group, and Auto Run folder', async () => {
				const result = await client.agents.update(A1, {
					autoRunFolderPath: '/pb',
					groupId: null,
					name: 'Renamed',
					model: null,
					env: { A: '1', B: ' ' },
					contextWindow: 5000,
					ssh: { enabled: false },
					cwd: '/new',
					bookmarked: true,
				});
				expect(result).toEqual({
					ok: true,
					value: {
						applied: [
							'cwd',
							'ssh',
							'model',
							'contextWindow',
							'env',
							'bookmarked',
							'name',
							'groupId',
							'autoRunFolderPath',
						],
					},
				});
				const order = bridge.received.map((m) => (m.type === 'bridge.invoke' ? m.channel : m.type));
				expect(order).toEqual([
					'update_session_cwd',
					'update_session_ssh',
					'update_session_config',
					'rename_session',
					'move_session_to_group',
					'set_auto_run_folder',
					'sessions:getBootstrap',
				]);
				expect(bridge.sent('update_session_cwd')[0]).toMatchObject({ newCwd: '/new' });
				expect(bridge.sent('update_session_ssh')[0]).toMatchObject({
					sshPatch: { enabled: false },
				});
				expect(bridge.sent('update_session_config')[0]).toMatchObject({
					sessionId: A1,
					configPatch: {
						customModel: null,
						customContextWindow: 5000,
						contextWindowSource: 'user-edited',
						customEnvVars: { A: '1' },
						bookmarked: true,
					},
				});
				expect(bridge.sent('move_session_to_group')[0]).toMatchObject({ groupId: null });
			});

			it('clears the context window and its provenance together', async () => {
				await client.agents.update(A1, { contextWindow: null });
				expect(bridge.sent('update_session_config')[0]).toMatchObject({
					configPatch: { customContextWindow: null, contextWindowSource: null },
				});
			});

			it('swaps the provider in a message of its own, before the other config fields', async () => {
				bridge.typed.set(
					'update_session_config',
					reply('update_session_config', { notices: ['Queued turns lost their model.', 7] })
				);
				const result = await client.agents.update(A1, { provider: 'codex', model: 'm', name: 'X' });
				expect(result).toEqual({
					ok: true,
					value: {
						applied: ['provider', 'model', 'name'],
						notices: ['Queued turns lost their model.'],
					},
				});
				const configs = bridge.sent('update_session_config');
				expect(configs).toHaveLength(2);
				expect(configs[0]).toMatchObject({ sessionId: A1, configPatch: { toolType: 'codex' } });
				expect(Object.keys((configs[0] as { configPatch: object }).configPatch)).toEqual([
					'toolType',
				]);
				expect(configs[1]).toMatchObject({ configPatch: { customModel: 'm' } });
				expect(
					(configs[1] as { configPatch: Record<string, unknown> }).configPatch.toolType
				).toBeUndefined();
			});

			it('omits notices when the host reports nothing to park', async () => {
				const result = await client.agents.update(A1, { provider: 'codex' });
				expect(result).toEqual({ ok: true, value: { applied: ['provider'] } });
			});

			it('sends nothing for the provider the agent is already on', async () => {
				const result = await client.agents.update(A1, { provider: 'claude-code' });
				expect(result).toEqual({ ok: true, value: { applied: [] } });
				expect(bridge.sent('update_session_config')).toHaveLength(0);
			});

			it.each([
				['the terminal provider', 'terminal'],
				['an unknown id', 'nope'],
			])('refuses %s before sending anything', async (_label, provider) => {
				const result = await client.agents.update(A1, { provider, name: 'X' });
				expect(result).toMatchObject({ ok: false, error: { code: 'invalid' } });
				expect(bridge.received).toHaveLength(0);
			});

			it('reports a refused swap with nothing applied', async () => {
				setFail('update_session_config', { error: "Unknown provider 'codex'" });
				const result = await client.agents.update(A1, { provider: 'codex', name: 'X' });
				expect(result).toMatchObject({ ok: false });
				expect(!result.ok && result.error.appliedFields).toBeUndefined();
				expect(bridge.sent('rename_session')).toHaveLength(0);
			});

			it('stops at a cwd refusal as rejected, with nothing else applied', async () => {
				setFail('update_session_cwd', { error: 'The agent has a live process.' });
				const result = await client.agents.update(A1, { cwd: '/new', name: 'X' });
				expect(result).toMatchObject({
					ok: false,
					error: { code: 'rejected', message: 'The agent has a live process.' },
				});
				expect(!result.ok && result.error.appliedFields).toBeUndefined();
				expect(bridge.received.map((m) => m.type)).toEqual(['update_session_cwd']);
			});

			it('reports the fields applied before a later failure', async () => {
				setFail('rename_session', { error: 'boom' });
				const result = await client.agents.update(A1, { cwd: '/new', model: 'm', name: 'X' });
				expect(result).toMatchObject({
					ok: false,
					error: { code: 'failed', message: 'boom', appliedFields: ['cwd', 'model'] },
				});
			});

			it('validates before sending', async () => {
				expect(await client.agents.update(A1, { name: ' ' })).toMatchObject({
					ok: false,
					error: { code: 'invalid' },
				});
				expect(await client.agents.update(A1, { cwd: '' })).toMatchObject({
					ok: false,
					error: { code: 'invalid' },
				});
				expect(bridge.received).toHaveLength(0);
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('groups', () => {
		beforeEach(connect);

		it('creates a group, validating the emoji first and refreshing the list after', async () => {
			bridge.typed.set('create_group', reply('create_group_result', { groupId: 'g2' }));
			groups = [
				{ id: 'g1', name: 'Group' },
				{ id: 'g2', name: 'New', emoji: '🔥' },
			];
			const result = await client.groups.create({ name: 'New', emoji: '🔥', parentGroupId: 'g1' });
			expect(result).toEqual({ ok: true, value: { groupId: 'g2' } });
			expect(bridge.sent('create_group')[0]).toMatchObject({
				name: 'New',
				emoji: '🔥',
				parentGroupId: 'g1',
			});
			expect(events).toContainEqual({ type: 'groups.changed', groups });
		});

		it('refuses an empty name', async () => {
			expect(await client.groups.create({ name: ' ' })).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
			expect(bridge.sent('create_group')).toHaveLength(0);
		});

		it('renames and removes, re-reading groups and agents after a remove', async () => {
			bridge.typed.set('rename_group', reply('rename_group_result'));
			bridge.typed.set('delete_group', reply('delete_group_result'));
			expect(await client.groups.rename('g1', ' Renamed ')).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('rename_group')[0]).toMatchObject({ groupId: 'g1', name: 'Renamed' });

			bridge.clearReceived();
			expect(await client.groups.remove('g1')).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('delete_group')[0]).toMatchObject({ groupId: 'g1' });
			expect(bridge.invoked('groups:getAll')).toHaveLength(1);
			expect(bridge.invoked('sessions:getBootstrap')).toHaveLength(1);
		});

		it('moves an agent, keeping the groupId key present for ungrouped', async () => {
			bridge.typed.set('move_session_to_group', reply('move_session_to_group_result'));
			expect(await client.groups.moveAgent(A1, 'g1')).toEqual({ ok: true, value: undefined });
			expect(events).toContainEqual(
				expect.objectContaining({
					type: 'agent.updated',
					agent: expect.objectContaining({ id: A1, groupId: 'g1' }),
				})
			);
			await client.groups.moveAgent(A1, null);
			const sent = bridge.sent('move_session_to_group')[1];
			expect(sent).toHaveProperty('groupId', null);
			expect(await client.agents.list()).toMatchObject({
				ok: true,
				value: expect.arrayContaining([expect.not.objectContaining({ groupId: 'g1' })]),
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('tabs', () => {
		beforeEach(async () => {
			agents = [
				agentRecord(A1, {
					aiTabs: [
						{ id: 'a1-t1', name: 'one', state: 'idle' },
						{ id: 'a1-t2', name: 'two', state: 'idle' },
						{ id: 'consult', hidden: true },
					],
					unifiedTabOrder: [
						{ type: 'file', id: 'f' },
						{ type: 'ai', id: 'a1-t2' },
						{ type: 'ai', id: 'a1-t1' },
					],
				}),
				agentRecord('a2'),
			];
			await connect();
		});

		it('lists the visible tabs in strip order, leaving hidden consult tabs out', async () => {
			const tabs = await client.tabs.list(A1);
			expect(tabs.ok && tabs.value.map((t) => t.id)).toEqual(['a1-t2', 'a1-t1']);
			expect(await client.tabs.list('nope')).toMatchObject({
				ok: false,
				error: { code: 'not-found' },
			});
		});

		it('creates a tab in the background, then reads the agent to get its record', async () => {
			bridge.typed.set('new_tab', reply('new_tab_result', { tabId: 'a1-t3' }));
			agents = [
				agentRecord(A1, {
					aiTabs: [
						{ id: 'a1-t1' },
						{ id: 'a1-t2' },
						{ id: 'consult', hidden: true },
						{ id: 'a1-t3' },
					],
				}),
				agentRecord('a2'),
			];
			expect(await client.tabs.create(A1)).toEqual({ ok: true, value: { tabId: 'a1-t3' } });
			expect(bridge.sent('new_tab')[0]).toMatchObject({ sessionId: A1, background: true });
			expect(events).toContainEqual(
				expect.objectContaining({
					type: 'tab.added',
					agentId: A1,
					tab: expect.objectContaining({ id: 'a1-t3' }),
				})
			);
		});

		it('renames, stars, and closes a tab, merging each result', async () => {
			bridge.typed.set('rename_tab', reply('rename_tab_result'));
			bridge.typed.set('star_tab', reply('star_tab_result'));
			bridge.typed.set('close_tab', reply('close_tab_result'));

			await client.tabs.rename(A1, 'a1-t1', 'Renamed');
			expect(bridge.sent('rename_tab')[0]).toMatchObject({
				sessionId: A1,
				tabId: 'a1-t1',
				newName: 'Renamed',
			});
			await client.tabs.star(A1, 'a1-t1', true);
			expect(bridge.sent('star_tab')[0]).toMatchObject({ starred: true });
			await client.tabs.close(A1, 'a1-t2');
			expect(bridge.sent('close_tab')[0]).toMatchObject({ tabId: 'a1-t2' });

			const tabs = await client.tabs.list(A1);
			expect(tabs.ok && tabs.value).toEqual([
				expect.objectContaining({ id: 'a1-t1', name: 'Renamed', starred: true }),
			]);
			expect(types()).toEqual(expect.arrayContaining(['tab.updated', 'tab.removed']));
		});

		it('clears a tab name with an empty string', async () => {
			bridge.typed.set('rename_tab', reply('rename_tab_result'));
			await client.tabs.rename(A1, 'a1-t1', '');
			const tabs = await client.tabs.list(A1);
			expect(tabs.ok && tabs.value.find((t) => t.id === 'a1-t1')?.name).toBeNull();
		});

		it('maps a failed rename_tab and its silence', async () => {
			bridge.typed.set('rename_tab', () => ({
				type: 'rename_tab_result',
				success: false,
				error: 'Tab not found',
			}));
			expect(await client.tabs.rename(A1, 'zzz', 'x')).toMatchObject({
				ok: false,
				error: { code: 'not-found' },
			});
		});

		it('updates composer settings through the config patch, tab-scoped', async () => {
			bridge.typed.set('update_session_config', reply('update_session_config_result'));
			const result = await client.tabs.update(A1, 'a1-t1', {
				readOnly: true,
				thinking: 'sticky',
				model: null,
				enterToSend: false,
				agentSessionId: 'wizard-session',
			});
			expect(result).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('update_session_config')[0]).toMatchObject({
				sessionId: A1,
				configPatch: {
					tabId: 'a1-t1',
					readOnlyMode: true,
					showThinking: 'sticky',
					customModel: null,
					enterToSend: false,
					agentSessionId: 'wizard-session',
				},
			});
			expect(await client.tabs.update(A1, 'a1-t1', {})).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('update_session_config')).toHaveLength(1);
		});

		it('sends pins only to a host that keeps them, and says so without asking an older one', async () => {
			bridge.typed.set('update_session_config', reply('update_session_config_result'));
			setReply('host_capabilities', { capabilities: ['shell-command'] });
			expect(await client.tabs.update(A1, 'a1-t1', { pinnedMessages: [] })).toMatchObject({
				ok: false,
				error: { code: 'unsupported' },
			});
			expect(bridge.sent('update_session_config')).toHaveLength(0);
		});

		it('refuses a run setting for a host that would drop it and say it worked', async () => {
			bridge.typed.set('update_session_config', reply('update_session_config_result'));
			setReply('host_capabilities', { capabilities: ['message-pins'] });
			expect(
				await client.agents.update(A1, { model: 'opus', retryOnTokenExhaustion: false })
			).toMatchObject({ ok: false, error: { code: 'unsupported' } });
			expect(bridge.sent('update_session_config')).toHaveLength(0);
		});

		it('sends a cleared pin list as an empty one', async () => {
			bridge.typed.set('update_session_config', reply('update_session_config_result'));
			setReply('host_capabilities', { capabilities: ['message-pins'] });
			expect(await client.tabs.update(A1, 'a1-t1', { pinnedMessages: [] })).toMatchObject({
				ok: true,
			});
			expect(bridge.sent('update_session_config')[0]).toMatchObject({
				configPatch: { tabId: 'a1-t1', pinnedMessages: [] },
			});
		});

		describe('transcript', () => {
			const logs = [1, 2, 3, 4].map((n) => ({
				id: `e${n}`,
				timestamp: n * 100,
				source: 'user',
				text: `m${n}`,
			}));

			beforeEach(() => {
				bridge.invokes.set('sessions:getDeferredContent', () => ({
					logs: [...logs, { id: 'bad' }],
				}));
			});

			it('reads the persisted entries, skipping malformed ones', async () => {
				const result = await client.tabs.transcript(A1, 'a1-t1');
				expect(result.ok && result.value.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
				expect(bridge.invoked('sessions:getDeferredContent')[0].args).toEqual([A1, 'a1-t1', false]);
			});

			it('applies sinceMs then tail, with tail 0 returning none', async () => {
				const since = await client.tabs.transcript(A1, 'a1-t1', { sinceMs: 200 });
				expect(since.ok && since.value.map((e) => e.id)).toEqual(['e3', 'e4']);
				const tail = await client.tabs.transcript(A1, 'a1-t1', { tail: 2 });
				expect(tail.ok && tail.value.map((e) => e.id)).toEqual(['e3', 'e4']);
				const none = await client.tabs.transcript(A1, 'a1-t1', { tail: 0 });
				expect(none).toEqual({ ok: true, value: [] });
			});

			it('maps a missing tab to not-found', async () => {
				bridge.invokes.set('sessions:getDeferredContent', () => {
					throw new Error('Tab zzz no longer exists');
				});
				expect(await client.tabs.transcript(A1, 'zzz')).toMatchObject({
					ok: false,
					error: { code: 'not-found', method: 'tabs.transcript' },
				});
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('turns', () => {
		beforeEach(connect);

		it('sends through enqueue_command, in the background, and reports started', async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			const result = await client.turns.send(A1, A1_TAB, {
				text: 'hello',
				images: ['data:image/png;base64,AA=='],
			});
			expect(result).toEqual({ ok: true, value: { status: 'started' } });
			expect(bridge.sent('enqueue_command')[0]).toMatchObject({
				sessionId: A1,
				tabId: A1_TAB,
				command: 'hello',
				inputMode: 'ai',
				images: ['data:image/png;base64,AA=='],
				background: true,
			});
			expect(turnKinds()).toEqual(['started']);
		});

		it.each([
			[
				'reports ran, and begins no turn, when the host ran one of its own commands',
				{ ran: true },
				{ text: '/history' },
				'ran',
				{ command: '/history' },
			],
			[
				'reports answered, and begins no turn, when the host had already answered the message it names (R19)',
				{ answered: true },
				{ text: 'hello', entryId: 'u1' },
				'answered',
				{ entryId: 'u1' },
			],
			[
				"reports retrying, and begins no turn, when the host's own retry holds the message it names (R41)",
				{ answered: true, retrying: true },
				{ text: 'hello', entryId: 'u1' },
				'retrying',
				{ entryId: 'u1' },
			],
		] as const)('%s', async (_label, replyFields, sendInput, status, expectedFrame) => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false, ...replyFields });
			const result = await client.turns.send(A1, A1_TAB, sendInput);
			expect(result).toEqual({ ok: true, value: { status } });
			expect(bridge.sent('enqueue_command')[0]).toMatchObject(expectedFrame);
			expect(turnKinds()).toEqual([]);
		});

		it('reads a transcript-changed frame for an idle tab as a gap, so the tab is read again (M13)', async () => {
			bridge.pushBridgeEvent(TRANSCRIPT_CHANGED_CHANNEL, PID, A1, A1_TAB);
			await vi.waitFor(() => expect(turnKinds()).toEqual(['gap']));
			expect(turnEvents()[0]).toMatchObject({ kind: 'gap', transcriptChanged: true });
			expect(events.find((event) => event.type === 'turn')).toMatchObject({
				agentId: A1,
				tabId: A1_TAB,
			});
		});

		it('leaves a running turn alone on a transcript-changed frame, and ignores a malformed one (M13)', async () => {
			bridge.pushBridgeEvent('process:data', PID, 'partial');
			await vi.waitFor(() => expect(turnKinds()).toContain('text'));
			bridge.pushBridgeEvent(TRANSCRIPT_CHANGED_CHANNEL, PID);
			bridge.pushBridgeEvent(TRANSCRIPT_CHANGED_CHANNEL, 42);
			bridge.pushBridgeEvent(TRANSCRIPT_CHANGED_CHANNEL, 'not-a-tab-process');
			bridge.pushBridgeEvent('process:data', PID, ' more');
			await vi.waitFor(() => expect(turnKinds().filter((kind) => kind === 'text')).toHaveLength(2));
			expect(turnKinds()).not.toContain('gap');
		});

		it('sends the origin host on enqueue_command, trimmed, and leaves out one that is not a hostname', async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			await client.turns.send(A1, A1_TAB, {
				text: 'one',
				originHost: '  laptop.local ',
				automated: true,
			});
			await client.turns.send(A1, A1_TAB, { text: 'two', originHost: 'bad\nhost' });
			await client.turns.send(A1, A1_TAB, { text: 'three' });
			const sent = bridge.sent('enqueue_command');
			expect(sent[0]).toMatchObject({
				command: 'one',
				originHost: 'laptop.local',
				automated: true,
			});
			expect(sent[1]).not.toHaveProperty('originHost');
			expect(sent[1]).not.toHaveProperty('automated');
			expect(sent[2]).not.toHaveProperty('originHost');
		});

		it('marks every send as a hosted agent turn, so a desktop host stamps MAESTRO_HOSTED_TURN', async () => {
			bridge.typed.set(
				'enqueue_command',
				reply('enqueue_command_result', { tabId: A1_TAB, queued: false })
			);
			await client.turns.send(A1, A1_TAB, { text: 'one' });
			expect(bridge.sent('enqueue_command')[0]).toMatchObject({ hostedTurn: true });
		});

		it('sends the entry a message already is (entryId), and leaves out an id the host cannot take (R13)', async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			await client.turns.send(A1, A1_TAB, { text: 'one', entryId: 'u1' });
			await client.turns.send(A1, A1_TAB, { text: 'two', entryId: 'not an id' });
			const sent = bridge.sent('enqueue_command');
			expect(sent[0]).toMatchObject({ command: 'one', entryId: 'u1' });
			expect(sent[1]).not.toHaveProperty('entryId');
		});

		it("sends the sender's own tab choices as turnOverrides, cleaned, and only when there are some", async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			await client.turns.send(A1, A1_TAB, {
				text: 'one',
				overrides: { model: ' opus ', effort: 'high', readOnly: true, saveToHistory: false },
			});
			await client.turns.send(A1, A1_TAB, { text: 'two', overrides: {} });
			await client.turns.send(A1, A1_TAB, {
				text: 'three',
				overrides: { model: '  ', readOnly: 'yes' } as never,
			});
			await client.turns.send(A1, A1_TAB, { text: 'four' });
			const sent = bridge.sent('enqueue_command');
			expect(sent[0]).toMatchObject({
				command: 'one',
				turnOverrides: { model: 'opus', effort: 'high', readOnly: true, saveToHistory: false },
			});
			for (const message of sent.slice(1)) expect(message).not.toHaveProperty('turnOverrides');
		});

		it('sends an Auto Drive message only to a host that can mark it', async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			const input = { text: 'Go ahead.', overrides: { autoDrive: true as const } };
			expect(await client.turns.send(A1, A1_TAB, input)).toMatchObject({
				ok: false,
				error: { code: 'unsupported' },
			});
			expect(bridge.sent('enqueue_command')).toHaveLength(0);
		});

		it('gives a host that applies agent-only text the two fields, asking once per connection (M16)', async () => {
			setReply('host_capabilities', { capabilities: ['turn-agent-text', 'later-thing'] });
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			await client.turns.send(A1, A1_TAB, { text: 'plain' });
			expect(bridge.sent('host_capabilities')).toHaveLength(0);
			await client.turns.send(A1, A1_TAB, {
				text: 'Finish your answer.',
				agentContext: 'Replies:\nBackend: fine.',
			});
			await client.turns.send(A1, A1_TAB, { text: 'look', agentNotes: 'Consulting Backend.' });
			expect(bridge.sent('host_capabilities')).toHaveLength(1);
			const sent = bridge.sent('enqueue_command');
			expect(sent[1]).toMatchObject({
				command: 'Finish your answer.',
				agentContext: 'Replies:\nBackend: fine.',
			});
			expect(sent[2]).toMatchObject({ command: 'look', agentNotes: 'Consulting Backend.' });
		});

		// Parity R57: what the host does beyond the base protocol, for a lift to ask before it plans.
		it('answers the host capabilities it knows, asking once per connection (R57)', async () => {
			setReply('host_capabilities', { capabilities: ['import-held', 'later-thing'] });
			expect(await client.connection.capabilities?.()).toEqual({
				ok: true,
				value: ['import-held'],
			});
			await client.connection.capabilities?.();
			expect(bridge.sent('host_capabilities')).toHaveLength(1);
		});

		it('answers no capabilities for a host that echoes the ask (R57)', async () => {
			expect(await client.connection.capabilities?.()).toEqual({ ok: true, value: [] });
		});

		it('gives a host too old to know the fields the text in the message, never a turn without it (M16)', async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: false });
			const result = await client.turns.send(A1, A1_TAB, {
				text: 'Finish your answer.',
				agentContext: 'Replies:\nBackend: fine.',
				agentNotes: 'Your answer goes to Backend.',
			});
			expect(result).toEqual({ ok: true, value: { status: 'started' } });
			const [message] = bridge.sent('enqueue_command');
			expect(message.command).toBe(
				'Replies:\nBackend: fine.\n\n---\n\nFinish your answer.\n\n---\n\nYour answer goes to Backend.'
			);
			expect(message).not.toHaveProperty('agentContext');
			expect(message).not.toHaveProperty('agentNotes');
		});

		it('sends Queue Held as held: true, and leaves the field off a plain send', async () => {
			setReply('enqueue_command', { tabId: A1_TAB, queued: true });
			await client.turns.send(A1, A1_TAB, { text: 'later', held: true });
			await client.turns.send(A1, A1_TAB, { text: 'now' });
			const sent = bridge.sent('enqueue_command');
			expect(sent[0]).toMatchObject({ command: 'later', held: true });
			expect(sent[1]).not.toHaveProperty('held');
		});

		it('waits for a receipt a stalled link delivers after the request timeout', async () => {
			// The suite's own client would reconnect into the later tests once nothing closes it.
			await client.connection.close();
			client = makeClient({ requestTimeoutMs: 20 });
			await connect();
			let held: unknown;
			bridge.typed.set('enqueue_command', (message) => {
				held = message.requestId;
				return 'silent';
			});
			const pending = client.turns.send(A1, A1_TAB, { text: 'with an image' });
			await vi.waitFor(() => expect(held).toBeDefined(), { interval: 5 });
			await new Promise((resolve) => setTimeout(resolve, 60));
			bridge.push({
				type: 'enqueue_command_result',
				success: true,
				queued: false,
				requestId: held,
			});
			expect(await pending).toMatchObject({ ok: true, value: { status: 'started' } });
		});

		it('preserves managed unknown queue receipts and never emits a native start', async () => {
			const dispatchId = '22222222-2222-4222-8222-222222222222';
			const admission = { dispatchId, outcome: 'unknown' };
			setFail('enqueue_command', { unknown: true, dispatchId, admission });
			expect(await client.turns.send(A1, A1_TAB, { text: 'task', dispatchId })).toMatchObject({
				ok: false,
				error: { unknown: true, dispatchId, admission },
			});
			expect(bridge.sent('enqueue_command')).toHaveLength(1);
			expect(bridge.sent('enqueue_command')[0]).toMatchObject({ dispatchId });
			expect(turnKinds()).toEqual([]);
		});

		it('propagates a durable managed queue outcome without claiming a native start', async () => {
			const dispatchId = '22222222-2222-4222-8222-222222222222';
			const admission = { dispatchId, outcome: 'queued', supervision: 'unavailable' };
			setReply('enqueue_command', {
				queued: true,
				queuedAccepted: true,
				durable: true,
				unknown: false,
				itemId: dispatchId,
				dispatchId,
				admission,
			});
			expect(await client.turns.send(A1, A1_TAB, { text: 'task', dispatchId })).toMatchObject({
				ok: true,
				value: { status: 'queued', dispatchId, admission, durable: true, itemId: dispatchId },
			});
			expect(bridge.sent('enqueue_command')).toHaveLength(1);
			expect(turnKinds()).toEqual([]);
		});

		it('reports a queued message with its place in line', async () => {
			setReply('enqueue_command', {
				queued: true,
				itemId: 'q1',
				queuePosition: 2,
				queueLength: 3,
			});
			expect(await client.turns.send(A1, A1_TAB, { text: 'later' })).toEqual({
				ok: true,
				value: { status: 'queued', itemId: 'q1', position: 2, queueLength: 3 },
			});
			expect(turnKinds()).toEqual([]);
		});

		it('maps a missing agent or tab to not-found, and refuses an empty message', async () => {
			setFail('enqueue_command', { error: 'Tab not found: zzz' });
			expect(await client.turns.send(A1, 'zzz', { text: 'x' })).toMatchObject({
				ok: false,
				error: { code: 'not-found' },
			});
			expect(await client.turns.send(A1, A1_TAB, { text: '  ' })).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
		});

		it('interrupts the tab process by its id', async () => {
			bridge.invokes.set('process:interrupt', (args) => args[0] === PID);
			expect(await client.turns.interrupt(A1, A1_TAB)).toEqual({
				ok: true,
				value: { stopped: true },
			});
			expect(bridge.invoked('process:interrupt').map((m) => m.args)).toEqual([[PID]]);
		});

		it('retries the legacy id for the active tab, and reports nothing running otherwise', async () => {
			bridge.invokes.set('process:interrupt', (args) => args[0] === `${A1}-ai`);
			expect(await client.turns.interrupt(A1, A1_TAB)).toEqual({
				ok: true,
				value: { stopped: true },
			});
			expect(bridge.invoked('process:interrupt').map((m) => m.args)).toEqual([[PID], [`${A1}-ai`]]);

			bridge.invokes.set('process:interrupt', () => false);
			expect(await client.turns.interrupt(A1, 'not-active')).toEqual({
				ok: true,
				value: { stopped: false },
			});
		});

		it("stops a desktop host's tab through the host's own Stop, which names the queue item it ended (M27)", async () => {
			bridge.typed.set(
				'interrupt_turn',
				reply('interrupt_turn_result', {
					success: true,
					stoppedTabIds: [A1_TAB],
					// Only bounded strings are kept: anything else off the wire goes.
					stoppedItemIds: ['q-9', 7, 'x'.repeat(201)],
				})
			);
			expect(await client.turns.interrupt(A1, A1_TAB)).toEqual({
				ok: true,
				value: { stopped: true, stoppedItemIds: ['q-9'] },
			});
			expect(bridge.sent('interrupt_turn')).toMatchObject([{ sessionId: A1, tabId: A1_TAB }]);
			expect(bridge.invoked('process:interrupt')).toEqual([]);
		});

		it('takes the process signal from a desktop host too old for its own Stop, and names nothing (M27)', async () => {
			// No responder: the host echoes `interrupt_turn`, as a build without it does.
			bridge.invokes.set('process:interrupt', (args) => args[0] === PID);
			expect(await client.turns.interrupt(A1, A1_TAB)).toEqual({
				ok: true,
				value: { stopped: true },
			});
			expect(bridge.sent('interrupt_turn')).toHaveLength(1);
			expect(bridge.invoked('process:interrupt').map((m) => m.args)).toEqual([[PID]]);
		});

		it("never signals the tab's process after a desktop host's own Stop failed once it may have signalled (CodeRabbit on #2160)", async () => {
			bridge.invokes.set('process:interrupt', () => true);
			bridge.typed.set(
				'interrupt_turn',
				reply('interrupt_turn_result', {
					success: false,
					code: 'RENDERER_TIMEOUT',
					error: 'The Maestro window did not answer the interrupt in time',
				})
			);
			expect(await client.turns.interrupt(A1, A1_TAB)).toMatchObject({
				ok: false,
				error: { message: 'The Maestro window did not answer the interrupt in time' },
			});
			bridge.typed.set(
				'interrupt_turn',
				reply('interrupt_turn_result', { success: false, code: 'TAB_NOT_FOUND' })
			);
			expect(await client.turns.interrupt(A1, A1_TAB)).toEqual({
				ok: true,
				value: { stopped: false },
			});
			expect(bridge.invoked('process:interrupt')).toEqual([]);
			// No window owns the agent: nothing was signalled, so the process signal goes.
			bridge.typed.set(
				'interrupt_turn',
				reply('interrupt_turn_result', { success: false, code: 'RENDERER_UNAVAILABLE' })
			);
			expect(await client.turns.interrupt(A1, A1_TAB)).toEqual({
				ok: true,
				value: { stopped: true },
			});
			expect(bridge.invoked('process:interrupt')).toHaveLength(1);
		});

		it('lists and removes queued items', async () => {
			bridge.typed.set(
				'list_queue',
				reply('list_queue_result', {
					queues: [
						{
							sessionId: A1,
							name: 'Agent',
							state: 'busy',
							items: [
								{ id: 'q1', timestamp: 5, tabId: A1_TAB, type: 'message', text: 'hi' },
								{
									id: 'q3',
									timestamp: 7,
									tabId: A1_TAB,
									type: 'message',
									text: 'ro',
									readOnly: true,
									readOnlyChoice: 'sender',
									saveToHistory: false,
								},
								{
									id: 'q2',
									timestamp: 6,
									tabId: A1_TAB,
									type: 'command',
									command: '/clear',
									commandArgs: 'x',
									paused: true,
								},
							],
						},
					],
				})
			);
			bridge.typed.set('remove_queue_item', reply('remove_queue_item_result', { removed: true }));

			expect(await client.turns.queue.list(A1)).toEqual({
				ok: true,
				value: [
					// No read-only field: an older host, so it stays unknown.
					{ itemId: 'q1', tabId: A1_TAB, queuedAt: 5, kind: 'message', text: 'hi', paused: false },
					{
						itemId: 'q3',
						tabId: A1_TAB,
						queuedAt: 7,
						kind: 'message',
						text: 'ro',
						paused: false,
						readOnly: true,
						readOnlyChoice: 'sender',
						saveToHistory: false,
					},
					{
						itemId: 'q2',
						tabId: A1_TAB,
						queuedAt: 6,
						kind: 'command',
						text: '/clear x',
						paused: true,
					},
				],
			});
			expect(await client.turns.queue.remove(A1, 'q1')).toEqual({
				ok: true,
				value: { removed: true },
			});
			expect(bridge.sent('remove_queue_item')[0]).toMatchObject({ sessionId: A1, itemId: 'q1' });
		});

		/** Reconnect as a headless host: only it serves `get_history` and its edits. */
		async function reconnectHeadless(): Promise<void> {
			await client.connection.close();
			bridge.writeDiscovery({ hostKind: 'headless' });
			client = makeClient();
			await connect();
		}

		describe('history.list', () => {
			const good = { id: 'h1', type: 'USER', timestamp: 5, summary: 's', projectPath: '/p' };

			describe('on a desktop host', () => {
				it("reads the host's own history:getAll for the agent and its project, never get_history", async () => {
					bridge.invokes.set('history:getAll', () => [good, { id: 'h3', timestamp: 6 }, good]);
					expect(await client.history.list(A1, { limit: 1 })).toEqual({
						ok: true,
						value: [good],
					});
					expect(bridge.invoked('history:getAll').map((m) => m.args)).toEqual([
						[`/work/${A1}`, A1],
					]);
					expect(bridge.sent('get_history')).toEqual([]);
				});

				it('reports a refused read as a failure of history.list', async () => {
					bridge.invokes.set('history:getAll', () => {
						throw new Error('disk gone');
					});
					const result = await client.history.list(A1);
					expect(result).toMatchObject({ ok: false, error: { method: 'history.list' } });
				});

				it('deletes through history:delete, agent id last', async () => {
					bridge.invokes.set('history:delete', () => true);
					expect(await client.history.remove(A1, 'h1')).toEqual({
						ok: true,
						value: { removed: true },
					});
					expect(bridge.invoked('history:delete').map((m) => m.args)).toEqual([['h1', A1]]);
					expect(bridge.sent('delete_history_entry')).toEqual([]);
				});
			});

			describe('on a headless host', () => {
				beforeEach(reconnectHeadless);

				it('reads get_history, with the limit when given, and keeps only well-formed entries', async () => {
					bridge.typed.set(
						'get_history',
						reply('get_history_result', {
							entries: [
								good,
								'not an entry',
								null,
								{ ...good, id: 7 },
								{ ...good, id: 'h2', timestamp: '5' },
								{ id: 'h3', timestamp: 6 },
								{ ...good, id: 'h4', hostname: 'laptop' },
							],
						})
					);
					expect(await client.history.list(A1, { limit: 10 })).toEqual({
						ok: true,
						value: [good, { ...good, id: 'h4', hostname: 'laptop' }],
					});
					await client.history.list(A1);
					expect(bridge.sent('get_history')).toEqual([
						expect.objectContaining({ type: 'get_history', sessionId: A1, limit: 10 }),
						expect.not.objectContaining({ limit: expect.anything() }),
					]);
				});

				it('answers an empty list for a reply with no entries array', async () => {
					bridge.typed.set('get_history', reply('get_history_result', { entries: 'nope' }));
					expect(await client.history.list(A1)).toEqual({ ok: true, value: [] });
				});

				it('reports a refused read as a failure', async () => {
					bridge.typed.set('get_history', () => ({
						type: 'get_history_result',
						success: false,
						error: 'No agent a1.',
					}));
					const result = await client.history.list(A1);
					expect(result.ok).toBe(false);
					expect(!result.ok && result.error.method).toBe('history.list');
				});

				it('answers unsupported from a host that does not know get_history', async () => {
					const result = await client.history.list(A1);
					expect(result).toMatchObject({ ok: false, error: { code: 'unsupported' } });
				});
			});
		});

		describe('inference', () => {
			it('sends the pool requests and answers unsupported from a host with no pool', async () => {
				await expect(client.inference!.offer()).resolves.toMatchObject({
					ok: false,
					error: { code: 'unsupported' },
				});
				const output = { kind: 'text-gen', text: 'hi' };
				bridge.typed.set('pool_run', reply('pool_run_result', { ok: true, output }));
				const job = {
					jobId: 'j1',
					model: 'm',
					digest: 'd',
					work: { kind: 'text-gen' as const, prompt: 'p', maxTokens: 4, temperature: 0 },
				};
				await expect(client.inference!.run(job)).resolves.toMatchObject({
					ok: true,
					value: { output },
				});
				expect(bridge.sent('pool_run')[0]).toMatchObject({ job });
			});
		});

		describe('usage.projectTokens', () => {
			const projects = [{ provider: 'claude-code', projectPath: '/srv/app' }];
			const record = {
				sessionId: 's1',
				agentType: 'claude-code',
				projectPath: '/srv/app',
				accountKey: 'default',
				timestampMs: 5,
				byModel: [],
				inputTokens: 3,
				outputTokens: 4,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				costUsd: 0,
				costEstimated: false,
				coverage: 'full',
			};

			it('sends get_project_token_usage and keeps only records that hold together', async () => {
				bridge.typed.set(
					'get_project_token_usage',
					reply('project_token_usage_result', {
						projects: [
							{
								status: 'read',
								breakdowns: [record, { ...record, sessionId: 's2', inputTokens: -1 }],
							},
						],
					})
				);
				expect(await client.usage!.projectTokens(projects)).toEqual({
					ok: true,
					value: { projects: [{ status: 'read', breakdowns: [record], complete: false }] },
				});
				expect(bridge.sent('get_project_token_usage')[0]).toMatchObject({ projects });
			});

			it('answers unsupported from a host that does not know the message', async () => {
				const result = await client.usage!.projectTokens(projects);
				expect(result).toMatchObject({
					ok: false,
					error: { code: 'unsupported', method: 'usage.projectTokens' },
				});
			});
		});

		describe('history.remove on a headless host', () => {
			beforeEach(reconnectHeadless);

			it('deletes with delete_history_entry and reads back whether one was removed', async () => {
				bridge.typed.set(
					'delete_history_entry',
					reply('delete_history_entry_result', { removed: true })
				);
				expect(await client.history.remove(A1, 'h1')).toEqual({
					ok: true,
					value: { removed: true },
				});
				expect(bridge.sent('delete_history_entry')[0]).toMatchObject({
					sessionId: A1,
					entryId: 'h1',
				});
			});

			it('reports a refused edit as a failure of its method', async () => {
				bridge.typed.set('delete_history_entry', () => ({
					type: 'delete_history_entry_result',
					success: false,
					error: 'No agent a1.',
				}));
				const result = await client.history.remove(A1, 'h1');
				expect(!result.ok && result.error.method).toBe('history.remove');
			});
		});

		it('holds and releases a queued item with set_queue_item_paused', async () => {
			bridge.typed.set('set_queue_item_paused', (message) => ({
				type: 'set_queue_item_paused_result',
				success: true,
				found: message.itemId === 'q1',
				paused: message.paused,
			}));

			expect(await client.turns.queue.setPaused(A1, 'q1', true)).toEqual({
				ok: true,
				value: { found: true, paused: true },
			});
			expect(await client.turns.queue.setPaused(A1, 'gone', false)).toEqual({
				ok: true,
				value: { found: false, paused: false },
			});
			expect(bridge.sent('set_queue_item_paused')).toEqual([
				expect.objectContaining({ sessionId: A1, itemId: 'q1', paused: true }),
				expect.objectContaining({ sessionId: A1, itemId: 'gone', paused: false }),
			]);
		});

		it.each([
			[
				'set_queue_item_paused',
				'Missing sessionId, itemId, or paused',
				() => client.turns.queue.setPaused(A1, 'q1', true),
			],
			[
				'merge_queue_item',
				'Merge queue item not configured',
				() => client.turns.queue.merge(A1, 'q2'),
			],
		] as const)('reports a refused %s as a failure', async (reqType, error, invoke) => {
			setFail(reqType, { error });
			expect((await invoke()).ok).toBe(false);
		});

		it('merges a queued item into the one above it with merge_queue_item', async () => {
			bridge.typed.set('merge_queue_item', (message) =>
				message.itemId === 'q2'
					? { type: 'merge_queue_item_result', success: true, merged: true, mergedIntoId: 'q1' }
					: { type: 'merge_queue_item_result', success: true, merged: false }
			);

			expect(await client.turns.queue.merge(A1, 'q2')).toEqual({
				ok: true,
				value: { merged: true, mergedIntoId: 'q1' },
			});
			expect(await client.turns.queue.merge(A1, 'q1')).toEqual({
				ok: true,
				value: { merged: false },
			});
			expect(bridge.sent('merge_queue_item')).toEqual([
				expect.objectContaining({ sessionId: A1, itemId: 'q2' }),
				expect.objectContaining({ sessionId: A1, itemId: 'q1' }),
			]);
		});

		it("steers a queued item with steer_queue_item and reads the host's outcome", async () => {
			bridge.typed.set('steer_queue_item', (message) =>
				message.itemId === 'q2'
					? {
							type: 'steer_queue_item_result',
							success: true,
							result: { outcome: 'delivered', verdict: 'delivered' },
						}
					: {
							type: 'steer_queue_item_result',
							success: true,
							result: { outcome: 'not-steerable', blockedReason: 'paused' },
						}
			);

			expect(await client.turns.queue.steer(A1, 'q2')).toEqual({
				ok: true,
				value: { outcome: 'delivered', verdict: 'delivered' },
			});
			expect(await client.turns.queue.steer(A1, 'q1')).toEqual({
				ok: true,
				value: { outcome: 'not-steerable', blockedReason: 'paused' },
			});
			expect(bridge.sent('steer_queue_item')).toEqual([
				expect.objectContaining({ sessionId: A1, itemId: 'q2' }),
				expect.objectContaining({ sessionId: A1, itemId: 'q1' }),
			]);
		});

		it('fails a steer the host refused or answered with no outcome', async () => {
			bridge.typed.set('steer_queue_item', (message) =>
				message.itemId === 'q2'
					? { type: 'steer_queue_item_result', success: false, error: 'Renderer did not respond' }
					: { type: 'steer_queue_item_result', success: true }
			);
			expect((await client.turns.queue.steer(A1, 'q2')).ok).toBe(false);
			expect((await client.turns.queue.steer(A1, 'q1')).ok).toBe(false);
		});

		it('edits a queued item with edit_queue_item, sending only what the edit names', async () => {
			bridge.typed.set('edit_queue_item', (message) => ({
				type: 'edit_queue_item_result',
				success: true,
				found: message.itemId === 'q1',
			}));
			expect(
				await client.turns.queue.edit(A1, 'q1', { text: 'new', turnSettings: { model: 'm' } })
			).toEqual({ ok: true, value: { found: true } });
			expect(await client.turns.queue.edit(A1, 'q9', { text: 'new' })).toEqual({
				ok: true,
				value: { found: false },
			});
			const sent = bridge.sent('edit_queue_item');
			expect(sent[0]).toMatchObject({
				sessionId: A1,
				itemId: 'q1',
				text: 'new',
				turnSettings: { model: 'm' },
			});
			expect(sent[1]).not.toHaveProperty('turnSettings');
			expect(sent[1]).not.toHaveProperty('images');
		});

		it('moves a queued item with move_queue_item, naming the tab only when given', async () => {
			bridge.typed.set('move_queue_item', (message) => ({
				type: 'move_queue_item_result',
				success: true,
				moved: message.itemId === 'q1',
			}));
			expect(await client.turns.queue.move(A1, 'q1', 0, 't1')).toEqual({
				ok: true,
				value: { moved: true },
			});
			expect(await client.turns.queue.move(A1, 'q9', 2)).toEqual({
				ok: true,
				value: { moved: false },
			});
			const sent = bridge.sent('move_queue_item');
			expect(sent[0]).toMatchObject({ sessionId: A1, itemId: 'q1', toIndex: 0, tabId: 't1' });
			expect(sent[1]).not.toHaveProperty('tabId');
		});

		it('sends a queued item now with send_queue_item_now', async () => {
			bridge.typed.set('send_queue_item_now', (message) => ({
				type: 'send_queue_item_now_result',
				success: true,
				sent: message.itemId === 'q1',
			}));
			expect(await client.turns.queue.sendNow(A1, 'q1')).toEqual({
				ok: true,
				value: { sent: true },
			});
			expect(await client.turns.queue.sendNow(A1, 'q9')).toEqual({
				ok: true,
				value: { sent: false },
			});
			expect(bridge.sent('send_queue_item_now')[0]).toMatchObject({ sessionId: A1, itemId: 'q1' });
		});

		it("reads a queued item's turn settings off the queue listing", async () => {
			bridge.typed.set('list_queue', () => ({
				type: 'list_queue_result',
				success: true,
				queues: [
					{
						sessionId: A1,
						items: [
							{
								id: 'q1',
								tabId: 't',
								timestamp: 1,
								type: 'message',
								text: 'a',
								turnSettings: { model: 'm', effort: 5 },
							},
							{ id: 'q2', tabId: 't', timestamp: 2, type: 'message', text: 'b' },
						],
					},
				],
			}));
			const listed = await client.turns.queue.list(A1);
			expect(listed.ok && listed.value.map((item) => item.turnSettings)).toEqual([
				{ model: 'm' },
				undefined,
			]);
		});

		it("asks for a queued item's images and keeps only the data URLs", async () => {
			setReply('list_queue', {
				queues: [
					{
						sessionId: A1,
						items: [
							{
								id: 'q1',
								tabId: 't',
								timestamp: 1,
								type: 'message',
								text: 'a',
								images: ['data:image/png;base64,AAAA', 'maestro-image://store/x.png', 7],
							},
							{ id: 'q2', tabId: 't', timestamp: 2, type: 'message', text: 'b', images: [] },
						],
					},
				],
			});
			const listed = await client.turns.queue.list(A1);
			expect(bridge.sent('list_queue')[0]).toMatchObject({ sessionId: A1, inlineImages: true });
			expect(listed.ok && listed.value.map((item) => item.images)).toEqual([
				['data:image/png;base64,AAAA'],
				undefined,
			]);
		});

		it("reads a headless host's queue_changed into queue.changed, and drops one it cannot read", async () => {
			await connect();
			bridge.push({
				type: 'queue_changed',
				sessionId: A1,
				items: [
					{ id: 'q1', timestamp: 5, tabId: A1_TAB, type: 'message', text: 'next', paused: true },
				],
			});
			bridge.push({ type: 'queue_changed', items: [] });
			bridge.push({ type: 'queue_changed', sessionId: A1, items: 'nope' });
			bridge.push({ type: 'queue_changed', sessionId: A1, items: [] });
			await vi.waitFor(() =>
				expect(events.filter((event) => event.type === 'queue.changed')).toHaveLength(2)
			);
			expect(events.filter((event) => event.type === 'queue.changed')).toEqual([
				{
					type: 'queue.changed',
					agentId: A1,
					items: [
						{
							itemId: 'q1',
							tabId: A1_TAB,
							queuedAt: 5,
							kind: 'message',
							text: 'next',
							paused: true,
						},
					],
				},
				{ type: 'queue.changed', agentId: A1, items: [] },
			]);
		});

		it("reads a desktop host's imagesKept on an item with no images, and never beside images (M26)", async () => {
			await connect();
			const item = { id: 'q1', timestamp: 5, tabId: A1_TAB, type: 'message', text: 'next' };
			bridge.push({
				type: 'queue_changed',
				sessionId: A1,
				items: [
					{ ...item, imagesKept: true },
					{ ...item, id: 'q2', imagesKept: true, images: ['data:image/png;base64,AAAA'] },
					{ ...item, id: 'q3', imagesKept: 'yes' },
				],
			});
			await vi.waitFor(() =>
				expect(events.filter((event) => event.type === 'queue.changed')).toHaveLength(1)
			);
			const read = { tabId: A1_TAB, queuedAt: 5, kind: 'message', text: 'next', paused: false };
			expect(events.find((event) => event.type === 'queue.changed')).toEqual({
				type: 'queue.changed',
				agentId: A1,
				items: [
					{ itemId: 'q1', ...read, imagesKept: true },
					{ itemId: 'q2', ...read, images: ['data:image/png;base64,AAAA'] },
					{ itemId: 'q3', ...read },
				],
			});
		});

		describe("a desktop host's queue changes (M28)", () => {
			const item = { id: 'q1', timestamp: 5, tabId: A1_TAB, type: 'message', text: 'next' };
			const read = { tabId: A1_TAB, queuedAt: 5, kind: 'message', text: 'next', paused: false };
			const image = 'data:image/png;base64,AAAA';
			const queueEvents = () => events.filter((event) => event.type === 'queue.changed');
			const listAt = (queueSeq: number, items: object[]) =>
				reply('list_queue_result', { queues: [{ sessionId: A1, items, queueSeq }] });

			it('applies a change over the queue it read, keeping the images it holds, and emits the whole list', async () => {
				await connect();
				bridge.typed.set('list_queue', listAt(3, [{ ...item, images: [image] }]));
				await client.turns.queue.list(A1);
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					namesExits: true,
					changes: { seq: 4, base: 3, order: ['q1', 'q2'], changed: [{ ...item, id: 'q2' }] },
				});
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(1));
				expect(queueEvents()[0]).toEqual({
					type: 'queue.changed',
					agentId: A1,
					items: [
						{ itemId: 'q1', ...read, images: [image] },
						{ itemId: 'q2', ...read },
					],
					namesExits: true,
				});
				// The next change chains from it.
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					namesExits: true,
					exit: { itemId: 'q1', exit: 'started' },
					changes: { seq: 5, base: 4, order: ['q2'], changed: [] },
				});
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(2));
				expect(queueEvents()[1]).toMatchObject({
					items: [{ itemId: 'q2' }],
					exit: { itemId: 'q1', exit: 'started' },
				});
				expect(bridge.sent('list_queue')).toHaveLength(1);
			});

			it('reads the queue whole once for a change that does not fit what it holds, and emits that read as a whole read', async () => {
				await connect();
				bridge.typed.set('list_queue', listAt(8, [{ ...item, images: [image] }]));
				// A change this client cannot apply (it never read the queue), then another before the read.
				const change = (seq: number) => ({
					type: 'queue_changed',
					sessionId: A1,
					namesExits: true,
					changes: { seq, base: seq - 1, order: ['q1'], changed: [] },
				});
				bridge.push(change(7));
				bridge.push(change(8));
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(1));
				// A whole read: no namesExits, so the mirror counts the gap.
				expect(queueEvents()[0]).toEqual({
					type: 'queue.changed',
					agentId: A1,
					items: [{ itemId: 'q1', ...read, images: [image] }],
				});
				expect(bridge.sent('list_queue')).toHaveLength(1);
				expect(bridge.sent('list_queue')[0]).toMatchObject({ inlineImages: true });
				// The read answered seq 8: the next change chains from it.
				bridge.push(change(9));
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(2));
				expect(queueEvents()[1]).toMatchObject({ namesExits: true, items: [{ itemId: 'q1' }] });
				expect(bridge.sent('list_queue')).toHaveLength(1);
			});

			it('applies the changes that came while its whole read was out over the answer, so the last list is at the newest change (CodeRabbit on #2162)', async () => {
				await connect();
				bridge.typed.set('list_queue', listAt(4, [item]));
				// A change this client cannot apply, then one sent while its read is out.
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					changes: { seq: 4, base: 3, order: ['q1'], changed: [] },
				});
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					namesExits: true,
					changes: { seq: 5, base: 4, order: ['q1', 'q2'], changed: [{ ...item, id: 'q2' }] },
				});
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(2));
				expect(queueEvents()[0]).toMatchObject({ items: [{ itemId: 'q1' }] });
				expect(queueEvents()[0]).not.toHaveProperty('namesExits');
				expect(queueEvents()[1]).toMatchObject({
					namesExits: true,
					items: [{ itemId: 'q1' }, { itemId: 'q2' }],
				});
				expect(bridge.sent('list_queue')).toHaveLength(1);
			});

			it('reads the queue again when more changes came during its read than it keeps, so an edit past the bound is not lost (CodeRabbit on #2162)', async () => {
				await connect();
				let reads = 0;
				bridge.typed.set('list_queue', () => {
					reads += 1;
					return reads === 1
						? {
								type: 'list_queue_result',
								success: true,
								queues: [{ sessionId: A1, items: [item], queueSeq: 4 }],
							}
						: {
								type: 'list_queue_result',
								success: true,
								queues: [{ sessionId: A1, items: [{ ...item, text: 'edited' }], queueSeq: 105 }],
							};
				});
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					changes: { seq: 4, base: 3, order: ['q1'], changed: [] },
				});
				// 101 changes while the read is out; the last one edits the item, and nothing follows.
				for (let seq = 5; seq <= 105; seq++) {
					bridge.push({
						type: 'queue_changed',
						sessionId: A1,
						changes: {
							seq,
							base: seq - 1,
							order: ['q1'],
							changed: seq === 105 ? [{ ...item, text: 'edited' }] : [],
						},
					});
				}
				await vi.waitFor(() =>
					expect(queueEvents().at(-1)).toMatchObject({ items: [{ itemId: 'q1', text: 'edited' }] })
				);
				expect(bridge.sent('list_queue')).toHaveLength(2);
			});

			it('emits the newest list it holds when a queue read while its own was out answered newer (CodeRabbit on #2162)', async () => {
				await connect();
				let recovery: unknown;
				bridge.typed.set('list_queue', (message) => {
					// The recovery read is held; the caller's read answers with the newer list.
					if (recovery === undefined) {
						recovery = message.requestId;
						return 'silent';
					}
					return {
						type: 'list_queue_result',
						success: true,
						queues: [{ sessionId: A1, items: [{ ...item, text: 'newer' }], queueSeq: 6 }],
					};
				});
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					changes: { seq: 4, base: 3, order: ['q1'], changed: [] },
				});
				await vi.waitFor(() => expect(bridge.sent('list_queue')).toHaveLength(1));
				await client.turns.queue.list(A1);
				bridge.push({
					type: 'list_queue_result',
					success: true,
					queues: [{ sessionId: A1, items: [item], queueSeq: 4 }],
					requestId: recovery,
				});
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(1));
				expect(queueEvents()[0]).toMatchObject({ items: [{ itemId: 'q1', text: 'newer' }] });
			});

			it("drops the queue it held for an agent the host removed, so that agent's restarted changes read the queue whole (CodeRabbit on #2162)", async () => {
				await connect();
				bridge.typed.set('list_queue', listAt(3, [item]));
				await client.turns.queue.list(A1);
				bridge.push({ type: 'session_removed', sessionId: A1 });
				// The agent comes back; its frames restart at seq 1.
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					changes: { seq: 1, base: 0, order: ['q1'], changed: [] },
				});
				await vi.waitFor(() => expect(bridge.sent('list_queue')).toHaveLength(2));
			});

			it('never lets a queue read answered after the agent was removed restore what it held (CodeRabbit on #2162)', async () => {
				await connect();
				let held: unknown;
				bridge.typed.set('list_queue', (message) => {
					if (held === undefined) {
						held = message.requestId;
						return 'silent';
					}
					return {
						type: 'list_queue_result',
						success: true,
						queues: [{ sessionId: A1, items: [item], queueSeq: 1 }],
					};
				});
				const pending = client.turns.queue.list(A1);
				await vi.waitFor(() => expect(bridge.sent('list_queue')).toHaveLength(1));
				bridge.push({ type: 'session_removed', sessionId: A1 });
				// The old answer lands after the removal, at seq 9.
				bridge.push({
					type: 'list_queue_result',
					success: true,
					queues: [{ sessionId: A1, items: [item], queueSeq: 9 }],
					requestId: held,
				});
				await pending;
				// The agent comes back; its first change (seq 1) does not fit, so the queue is read whole.
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					changes: { seq: 1, base: 0, order: ['q1'], changed: [] },
				});
				await vi.waitFor(() => expect(bridge.sent('list_queue')).toHaveLength(2));
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(1));
			});

			it('never applies a change from a frame it cannot read, and keeps reading whole frames', async () => {
				await connect();
				bridge.push({
					type: 'queue_changed',
					sessionId: A1,
					changes: { seq: 2, base: 2, order: ['q1'], changed: [] },
				});
				bridge.push({ type: 'queue_changed', sessionId: A1, items: [item] });
				await vi.waitFor(() => expect(queueEvents()).toHaveLength(1));
				expect(queueEvents()[0]).toMatchObject({ items: [{ itemId: 'q1' }] });
				expect(bridge.sent('list_queue')).toHaveLength(0);
			});
		});

		it('reads how an item left the queue, and that the host names every exit (M14)', async () => {
			await connect();
			bridge.push({
				type: 'queue_changed',
				sessionId: A1,
				items: [],
				namesExits: true,
				exit: { itemId: 'q1', exit: 'started' },
			});
			bridge.push({
				type: 'queue_changed',
				sessionId: A1,
				items: [],
				namesExits: true,
				exit: { itemId: 'q2', exit: 'removed' },
			});
			// A malformed exit is not passed on as one; an older host sends neither field.
			bridge.push({ type: 'queue_changed', sessionId: A1, items: [], exit: { itemId: 42 } });
			bridge.push({
				type: 'queue_changed',
				sessionId: A1,
				items: [],
				namesExits: 'yes',
				exit: { itemId: 'x'.repeat(201), exit: 'started' },
			});
			bridge.push({
				type: 'queue_changed',
				sessionId: A1,
				items: [],
				exit: { itemId: 'q3', exit: 'paused' },
			});
			await vi.waitFor(() =>
				expect(events.filter((event) => event.type === 'queue.changed')).toHaveLength(5)
			);
			expect(events.filter((event) => event.type === 'queue.changed')).toEqual([
				{
					type: 'queue.changed',
					agentId: A1,
					items: [],
					namesExits: true,
					exit: { itemId: 'q1', exit: 'started' },
				},
				{
					type: 'queue.changed',
					agentId: A1,
					items: [],
					namesExits: true,
					exit: { itemId: 'q2', exit: 'removed' },
				},
				{ type: 'queue.changed', agentId: A1, items: [] },
				{ type: 'queue.changed', agentId: A1, items: [] },
				{ type: 'queue.changed', agentId: A1, items: [] },
			]);
		});

		describe('event stream', () => {
			it('streams a whole turn: started, thinking, text, tool, usage, outcome', async () => {
				const seen: TurnEvent[] = [];
				client.turns.subscribe(A1, A1_TAB, (event) => seen.push(event));

				bridge.pushBridgeEvent('process:session-id', PID, 'provider-session-1');
				bridge.pushBridgeEvent('process:thinking-chunk', PID, 'pondering');
				bridge.pushBridgeEvent('process:tool-execution', PID, {
					toolName: 'Read',
					state: { status: 'completed' },
					toolCallId: 'c1',
				});
				bridge.pushBridgeEvent('process:data', PID, 'Hello ');
				bridge.pushBridgeEvent('process:data', PID, 'world');
				bridge.pushBridgeEvent('process:usage', PID, { inputTokens: 10, outputTokens: 5 });
				bridge.pushBridgeEvent('process:exit', PID, 0, null);

				await vi.waitFor(() => expect(seen.map((e) => e.kind)).toContain('outcome'));
				expect(seen.map((e) => e.kind)).toEqual([
					'started',
					'session',
					'thinking',
					'tool',
					'text',
					'text',
					'usage',
					'outcome',
				]);
				expect(seen.at(-1)).toMatchObject({ kind: 'outcome', outcome: 'completed', exitCode: 0 });
				expect(seen[3]).toMatchObject({ tool: { id: 'c1', name: 'Read', status: 'completed' } });
				expect(seen.every((e) => typeof e.at === 'number')).toBe(true);
			});

			it('marks the tab busy for the turn and idle at its end', async () => {
				bridge.pushBridgeEvent('process:data', PID, 'x');
				await vi.waitFor(() => expect(types()).toContain('tab.updated'));
				let tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('busy');
				bridge.pushBridgeEvent('process:exit', PID, 0, null);
				await vi.waitFor(() => expect(turnKinds()).toContain('outcome'));
				tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('idle');
			});

			// #2358: a desktop host stores every tab idle, and pushes those stored records mid-turn
			// (a usage or name write). The turn still running here keeps its tab busy until it ends.
			it('keeps a running turn busy through the stored records a desktop host pushes mid-turn', async () => {
				bridge.pushBridgeEvent('process:data', PID, 'x');
				await vi.waitFor(() => expect(types()).toContain('tab.updated'));

				const stored = agentRecord(A1, { name: 'Renamed mid-turn' });
				bridge.pushBridgeEvent('sessions:lifecycleSync', {
					added: [],
					updated: [stored],
					removedIds: [],
				});
				await vi.waitFor(() =>
					expect(events).toContainEqual(
						expect.objectContaining({
							type: 'agent.updated',
							agent: expect.objectContaining({ name: 'Renamed mid-turn' }),
						})
					)
				);
				let tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('busy');

				// A full read (here, for an agent the host just announced) folds the same stored records.
				agents = [stored, agentRecord('a2'), agentRecord('a3')];
				bridge.push({ type: 'session_added', session: { id: 'a3', name: 'Agent a3' } });
				await vi.waitFor(() => expect(types()).toContain('agent.added'));
				tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('busy');

				// `agents.get()` (and the reconcile poll) folds a `get_sessions` projection whose tab
				// states come from the same stored records, so it reads the running tab idle too.
				bridge.typed.set('get_sessions', () => ({
					type: 'sessions_list',
					sessions: [
						{ id: A1, state: 'busy', aiTabs: [{ id: A1_TAB, state: 'idle' }] },
						{ id: 'a2', state: 'idle' },
						{ id: 'a3', state: 'idle' },
					],
				}));
				const got = await client.agents.get(A1);
				expect(got.ok && got.value.aiTabs?.[0].state).toBe('busy');
				tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('busy');

				bridge.pushBridgeEvent('process:exit', PID, 0, null);
				await vi.waitFor(() => expect(turnKinds()).toContain('outcome'));
				tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('idle');
			});

			// CodeRabbit on #2359: a short turn can exit before its admission reply lands. The late
			// reply must not start that turn again, or the tab stays busy with no exit to come.
			it('leaves a tab idle when its turn exits before the admission reply lands', async () => {
				let held: unknown;
				bridge.typed.set('enqueue_command', (message) => {
					held = message.requestId;
					return 'silent';
				});
				const pending = client.turns.send(A1, A1_TAB, { text: 'quick' });
				await vi.waitFor(() => expect(bridge.sent('enqueue_command')).toHaveLength(1));

				bridge.pushBridgeEvent('process:data', PID, 'done');
				bridge.pushBridgeEvent('process:exit', PID, 0, null);
				await vi.waitFor(() => expect(turnKinds()).toContain('outcome'));

				bridge.push({
					type: 'enqueue_command_result',
					success: true,
					tabId: A1_TAB,
					queued: false,
					requestId: held,
				});
				expect(await pending).toEqual({ ok: true, value: { status: 'started' } });
				let tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('idle');

				// A stored record pushed afterwards keeps it idle: no running turn is left to re-mark it.
				bridge.pushBridgeEvent('sessions:lifecycleSync', {
					added: [],
					updated: [agentRecord(A1, { name: 'After the quick turn' })],
					removedIds: [],
				});
				await vi.waitFor(() =>
					expect(events).toContainEqual(
						expect.objectContaining({
							type: 'agent.updated',
							agent: expect.objectContaining({ name: 'After the quick turn' }),
						})
					)
				);
				tabs = await client.tabs.list(A1);
				expect(tabs.ok && tabs.value[0].state).toBe('idle');
				expect(turnKinds().filter((kind) => kind === 'started')).toHaveLength(1);
			});

			it('resolves the legacy process id to the agent active tab', async () => {
				bridge.pushBridgeEvent('process:data', `${A1}-ai`, 'legacy');
				await vi.waitFor(() => expect(turnKinds()).toContain('text'));
				expect(events).toContainEqual(
					expect.objectContaining({ type: 'turn', agentId: A1, tabId: A1_TAB })
				);
			});

			it('ignores Auto Run, synopsis, group chat, consult, and terminal processes', async () => {
				for (const pid of [
					`${A1}-batch-1700000000`,
					`${A1}-synopsis-1700000000`,
					'group-chat-x-moderator-1',
					'cross-agent-req_1',
					`${A1}-terminal-${A1_TAB}`,
					`${A1}-ai-${A1_TAB}-fp-2`,
				]) {
					bridge.pushBridgeEvent('process:data', pid, 'nope');
				}
				bridge.pushBridgeEvent('process:data', PID, 'yes');
				await vi.waitFor(() => expect(turnKinds()).toContain('text'));
				expect(turnEvents().filter((e) => e.kind === 'text')).toHaveLength(1);
			});

			it('resolves an interrupt this client asked for as interrupted', async () => {
				bridge.typed.set('enqueue_command', reply('enqueue_command_result', { queued: false }));
				bridge.invokes.set('process:interrupt', () => true);
				await client.turns.send(A1, A1_TAB, { text: 'go' });
				await client.turns.interrupt(A1, A1_TAB);
				bridge.pushBridgeEvent('process:exit', PID, 130, 'SIGINT');
				await vi.waitFor(() => expect(turnKinds()).toContain('outcome'));
				expect(turnEvents().at(-1)).toMatchObject({ kind: 'outcome', outcome: 'interrupted' });
			});

			it('resolves a turn that reported an error as crashed, carrying the error', async () => {
				const error = { type: 'rate_limited', message: 'slow down', recoverable: true };
				bridge.pushBridgeEvent('agent:error', PID, error);
				bridge.pushBridgeEvent('process:exit', PID, 1, null);
				await vi.waitFor(() => expect(turnKinds()).toContain('outcome'));
				expect(turnKinds()).toEqual(['started', 'error', 'outcome']);
				expect(turnEvents().at(-1)).toMatchObject({ outcome: 'crashed', exitCode: 1, error });
			});

			it('starts a fresh turn after an outcome', async () => {
				bridge.pushBridgeEvent('process:data', PID, 'one');
				bridge.pushBridgeEvent('process:exit', PID, 0, null);
				bridge.pushBridgeEvent('process:data', PID, 'two');
				await vi.waitFor(() => expect(turnKinds().filter((k) => k === 'started')).toHaveLength(2));
			});

			it('re-reads the agent after an outcome so the tab record carries the new totals', async () => {
				vi.useFakeTimers({ toFake: ['setTimeout'] });
				try {
					bridge.pushBridgeEvent('process:data', PID, 'x');
					bridge.pushBridgeEvent('process:exit', PID, 0, null);
					await vi.waitFor(() => expect(turnKinds()).toContain('outcome'), { interval: 5 });
					bridge.clearReceived();
					await vi.advanceTimersByTimeAsync(2600);
					await vi.waitFor(() => expect(bridge.invoked('sessions:getBootstrap')).toHaveLength(1), {
						interval: 5,
					});
				} finally {
					vi.useRealTimers();
				}
			});

			it('reports a user message accepted from any surface, but not terminal input', async () => {
				const entry = { id: 'e1', timestamp: 7, source: 'user', text: 'typed on the desktop' };
				bridge.pushBridgeEvent('process:user-input', {
					originId: 'o',
					sessionId: A1,
					tabId: A1_TAB,
					inputMode: 'terminal',
					entry,
				});
				bridge.pushBridgeEvent('process:user-input', {
					originId: 'o',
					sessionId: A1,
					tabId: A1_TAB,
					inputMode: 'ai',
					entry,
				});
				await vi.waitFor(() => expect(turnKinds()).toContain('user'));
				expect(turnEvents().filter((e) => e.kind === 'user')).toEqual([
					{ kind: 'user', at: expect.any(Number), entry },
				]);
			});

			it('delivers a turn for a tab the mirror lacks, and reads the agent', async () => {
				agents = [
					agentRecord(A1, { aiTabs: [{ id: A1_TAB }, { id: 'a1-new' }] }),
					agentRecord('a2'),
				];
				bridge.pushBridgeEvent('process:data', tabProcessId(A1, 'a1-new'), 'hi');
				await vi.waitFor(() =>
					expect(events).toContainEqual(expect.objectContaining({ type: 'tab.added', agentId: A1 }))
				);
				expect(events).toContainEqual(
					expect.objectContaining({
						type: 'turn',
						tabId: 'a1-new',
						event: expect.objectContaining({ kind: 'text' }),
					})
				);
			});

			it('filters a turn subscription to one tab and stops after unsubscribing', async () => {
				agents = [
					agentRecord(A1, { aiTabs: [{ id: A1_TAB }, { id: 'a1-t2' }] }),
					agentRecord('a2'),
				];
				await client.agents.get(A1);
				const seen: TurnEvent[] = [];
				const stop = client.turns.subscribe(A1, 'a1-t2', (event) => seen.push(event));
				bridge.pushBridgeEvent('process:data', PID, 'other tab');
				bridge.pushBridgeEvent('process:data', tabProcessId(A1, 'a1-t2'), 'this tab');
				await vi.waitFor(() => expect(seen.some((e) => e.kind === 'text')).toBe(true));
				expect(seen.filter((e) => e.kind === 'text')).toEqual([
					{ kind: 'text', at: expect.any(Number), text: 'this tab' },
				]);
				stop();
				bridge.pushBridgeEvent('process:data', tabProcessId(A1, 'a1-t2'), 'after');
				bridge.pushBridgeEvent('process:data', PID, 'sentinel');
				await vi.waitFor(() =>
					expect(turnEvents().filter((e) => e.kind === 'text')).toHaveLength(4)
				);
				expect(seen.filter((e) => e.kind === 'text')).toHaveLength(1);
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('live state', () => {
		beforeEach(connect);

		it('merges a session_state_change into agent.updated', async () => {
			bridge.push({
				type: 'session_state_change',
				sessionId: A1,
				state: 'busy',
				name: 'Busy one',
				cwd: '/elsewhere',
			});
			await vi.waitFor(() => expect(types()).toContain('agent.updated'));
			const list = await client.agents.list();
			expect(list.ok && list.value[0]).toMatchObject({
				state: 'busy',
				name: 'Busy one',
				cwd: '/elsewhere',
			});
		});

		it('merges tabs_changed, and reads the agent for a tab it does not know', async () => {
			bridge.push({
				type: 'tabs_changed',
				sessionId: A1,
				aiTabs: [{ id: A1_TAB, name: 'pushed', starred: true }],
				activeTabId: A1_TAB,
			});
			await vi.waitFor(() => expect(types()).toContain('tab.updated'));
			expect(events).toContainEqual(
				expect.objectContaining({
					type: 'tab.updated',
					tab: expect.objectContaining({ name: 'pushed', starred: true }),
				})
			);

			agents = [
				agentRecord(A1, { aiTabs: [{ id: A1_TAB }, { id: 'brand-new' }] }),
				agentRecord('a2'),
			];
			bridge.push({
				type: 'tabs_changed',
				sessionId: A1,
				aiTabs: [{ id: A1_TAB }, { id: 'brand-new' }],
				activeTabId: A1_TAB,
			});
			await vi.waitFor(() =>
				expect(events).toContainEqual(
					expect.objectContaining({
						type: 'tab.added',
						tab: expect.objectContaining({ id: 'brand-new' }),
					})
				)
			);
		});

		it('adds an agent announced by session_added with one read, and removes one on session_removed', async () => {
			agents = [agentRecord(A1), agentRecord('a2'), agentRecord('a3')];
			bridge.push({ type: 'session_added', session: { id: 'a3', name: 'Agent a3' } });
			await vi.waitFor(() => expect(types()).toContain('agent.added'));
			bridge.push({ type: 'session_removed', sessionId: 'a2' });
			await vi.waitFor(() => expect(types()).toContain('agent.removed'));
		});

		it('ignores frames that must not move or fill the client (CO-4)', async () => {
			bridge.push({ type: 'active_session_changed', sessionId: 'a2' });
			bridge.push({ type: 'session_output', sessionId: A1, data: 'x' });
			bridge.push({ type: 'session_state_change', sessionId: 'sentinel-missing', state: 'busy' });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(events).toEqual([]);
			expect(bridge.received).toEqual([]);
		});

		it('reports settings changes by diffing the snapshot, then themes and custom commands', async () => {
			const seen: Array<string[] | 'unknown'> = [];
			client.settings.subscribe(['activeThemeId', 'fontSize', 'customAICommands'], (change) =>
				seen.push(change.keys)
			);
			const only: Array<string[] | 'unknown'> = [];
			client.settings.subscribe(['shortcuts'], (change) => only.push(change.keys));

			bridge.push({ type: 'settings_changed', settings: { theme: 'dracula', fontSize: 14 } });
			bridge.push({ type: 'settings_changed', settings: { theme: 'nord', fontSize: 14 } });
			bridge.push({ type: 'settings_changed', settings: { theme: 'nord', fontSize: 14 } });
			bridge.push({ type: 'theme', theme: {} });
			bridge.push({ type: 'custom_commands', commands: [] });
			bridge.pushBridgeEvent('settings:externalChange', 'fontSize');
			await vi.waitFor(() => expect(seen).toHaveLength(5));
			expect(seen).toEqual([
				'unknown',
				['activeThemeId'],
				['activeThemeId'],
				['customAICommands'],
				'unknown',
			]);
			// A subscriber to other keys hears only the 'unknown' ones.
			expect(only).toEqual(['unknown', 'unknown']);
		});

		// L31: a desktop host says its History changed with the frames its own windows hear; a
		// headless host sends the same `history:externalChange` (server-frames).
		it('reports a History write a desktop host announces as history.changed for the agent', async () => {
			bridge.pushBridgeEvent('history:entryAdded', { id: 'h1', type: 'USER', timestamp: 1 }, A1);
			bridge.pushBridgeEvent('history:externalChange', A1);
			// No agent named: nothing to say.
			bridge.pushBridgeEvent('history:externalChange');
			bridge.pushBridgeEvent('settings:externalChange', 'fontSize');
			await vi.waitFor(() => expect(types()).toContain('settings.changed'));
			expect(events.filter((event) => event.type === 'history.changed')).toEqual([
				{ type: 'history.changed', agentId: A1 },
				{ type: 'history.changed', agentId: A1 },
			]);
		});
	});

	// -----------------------------------------------------------------------

	describe('reconcile poll', () => {
		it('reports what the bridge never pushes, and reads when the projection names something new', async () => {
			client = makeClient({ reconcileIntervalMs: 20 });
			let projection: Frame[] = [];
			bridge.typed.set('get_sessions', () => ({ type: 'sessions_list', sessions: projection }));
			await client.connection.connect();
			events.length = 0;

			projection = [
				{
					id: A1,
					name: 'Renamed in the desktop',
					state: 'idle',
					groupId: 'g1',
					aiTabs: [{ id: A1_TAB, name: 'main' }],
				},
				{ id: 'a2', name: 'Agent a2', state: 'idle' },
			];
			groups = [
				{ id: 'g1', name: 'Group' },
				{ id: 'g9', name: 'Made on the desktop' },
			];
			await vi.waitFor(() => expect(types()).toContain('groups.changed'));
			expect(events).toContainEqual(
				expect.objectContaining({
					type: 'agent.updated',
					agent: expect.objectContaining({ name: 'Renamed in the desktop', groupId: 'g1' }),
				})
			);

			events.length = 0;
			bridge.clearReceived();
			agents = [agentRecord(A1), agentRecord('a2'), agentRecord('a9')];
			projection = [...projection, { id: 'a9', name: 'Agent a9', state: 'idle' }];
			await vi.waitFor(() =>
				expect(events).toContainEqual(expect.objectContaining({ type: 'agent.added' }))
			);
			expect(bridge.invoked('sessions:getBootstrap').length).toBeGreaterThanOrEqual(1);
		});

		it('sends ifNoneMatchVersion on reconcile get_sessions and handles unchanged replies', async () => {
			client = makeClient({ reconcileIntervalMs: 20 });
			const seenVersions: Array<unknown> = [];
			bridge.typed.set('get_sessions', (msg) => {
				seenVersions.push(msg.ifNoneMatchVersion);
				if (msg.ifNoneMatchVersion === 'v1') {
					return { type: 'sessions_list', unchanged: true, version: 'v1' };
				}
				return {
					type: 'sessions_list',
					version: 'v1',
					sessions: [
						{
							id: A1,
							name: 'Agent 1',
							state: 'idle',
							groupId: 'g1',
							aiTabs: [{ id: A1_TAB, name: 'main' }],
						},
					],
				};
			});
			await client.connection.connect();
			await vi.waitFor(() => expect(seenVersions.length).toBeGreaterThanOrEqual(2));
			expect(seenVersions[0]).toBeUndefined();
			expect(seenVersions[1]).toBe('v1');
		});

		it('clears lastSessionsVersion when reconcile reports needsRead until a clean projection completes', async () => {
			client = makeClient({ reconcileIntervalMs: 20 });
			const seenVersions: Array<unknown> = [];
			let bootstrapCount = 0;
			const origBootstrap = bridge.invokes.get('sessions:getBootstrap')!;
			bridge.invokes.set('sessions:getBootstrap', (args) => {
				bootstrapCount += 1;
				// Bootstrap #1 (connect) and #2 (first repair attempt) only have A1 + a2;
				// bootstrap #3 adds a9 so the subsequent reconcile completes cleanly.
				if (bootstrapCount >= 3) {
					agents = [agentRecord(A1), agentRecord('a2'), agentRecord('a9')];
				}
				return origBootstrap(args);
			});
			bridge.typed.set('get_sessions', (msg) => {
				seenVersions.push(msg.ifNoneMatchVersion);
				if (msg.ifNoneMatchVersion === 'v-new') {
					return { type: 'sessions_list', unchanged: true, version: 'v-new' };
				}
				return {
					type: 'sessions_list',
					version: 'v-new',
					sessions: [
						{
							id: A1,
							name: 'Agent 1',
							state: 'idle',
							groupId: 'g1',
							aiTabs: [{ id: A1_TAB, name: 'main' }],
						},
						{ id: 'a2', name: 'Agent a2', state: 'idle' },
						{ id: 'a9', name: 'Agent a9', state: 'idle' },
					],
				};
			});
			await client.connection.connect();
			await vi.waitFor(() => expect(seenVersions.length).toBeGreaterThanOrEqual(4));
			// Reconcile 0: unknown a9 -> needsRead=true -> lastSessionsVersion cleared (bootstrap #2 still misses a9).
			expect(seenVersions[0]).toBeUndefined();
			// Reconcile 1: must NOT send ifNoneMatchVersion because previous reconcile needed repair;
			// bootstrap #3 now brings a9 in.
			expect(seenVersions[1]).toBeUndefined();
			// Reconcile 2: full projection reconciles cleanly with a9 already in mirror -> caches 'v-new'.
			expect(seenVersions[2]).toBeUndefined();
			// Reconcile 3: clean projection cached 'v-new', so now ifNoneMatchVersion is sent.
			expect(seenVersions[3]).toBe('v-new');
		});
	});

	// -----------------------------------------------------------------------

	describe('settings, providers, and the form reads', () => {
		beforeEach(connect);

		it('reads settings one key per call and leaves a missing key out', async () => {
			bridge.invokes.set('settings:get', (args) => (args[0] === 'fontSize' ? 14 : undefined));
			expect(await client.settings.get(['fontSize', 'missing'])).toEqual({
				ok: true,
				value: { fontSize: 14 },
			});
			expect(bridge.invoked('settings:get').map((m) => m.args)).toEqual([
				['fontSize'],
				['missing'],
			]);
		});

		it('lists the configured SSH remotes', async () => {
			bridge.invokes.set('ssh-remote:getConfigs', () => ({
				success: true,
				configs: [{ id: 'r1', name: 'Box' }],
			}));
			expect(await client.settings.sshRemotes()).toEqual({
				ok: true,
				value: [{ id: 'r1', name: 'Box' }],
			});
		});

		it('joins detection with the capability snapshots, dropping terminal', async () => {
			bridge.invokes.set('agents:detect', () => [
				{ id: 'claude-code', name: 'Claude Code', available: true, path: '/bin/claude' },
				{ id: 'codex', available: false, error: 'not found', snapshot: { version: '0.9.0' } },
				{ id: 'terminal', available: true },
			]);
			bridge.invokes.set('agents:getAllSnapshots', () => ({
				'claude-code': { status: 'ready', version: '2.1.0', lastProbedAt: 1 },
				'codex:r1': { status: 'ready', version: 'remote-only', lastProbedAt: 1 },
			}));
			expect(await client.providers.list()).toEqual({
				ok: true,
				value: [
					{
						id: 'claude-code',
						name: 'Claude Code',
						available: true,
						version: '2.1.0',
						path: '/bin/claude',
					},
					{
						id: 'codex',
						name: 'Codex',
						available: false,
						version: '0.9.0',
						unavailableReason: 'not found',
					},
				],
			});
			expect(bridge.invoked('agents:detect')[0].args).toEqual([]);

			await client.providers.list({ sshRemoteId: 'r1' });
			expect(bridge.invoked('agents:detect')[1].args).toEqual(['r1']);
		});

		it('normalizes model lists, passing the remote only when there is one', async () => {
			bridge.invokes.set('agents:getModels', () => ['m1', { id: 'm2' }, 7, '']);
			expect(await client.providers.models('codex', { refresh: true })).toEqual({
				ok: true,
				value: ['m1', 'm2'],
			});
			await client.providers.models('codex', { sshRemoteId: 'r1' });
			expect(bridge.invoked('agents:getModels').map((m) => m.args)).toEqual([
				['codex', true],
				['codex', false, 'r1'],
			]);
		});
	});

	// -----------------------------------------------------------------------

	describe('auto run (AR-4 to AR-7)', () => {
		const autoRunEvents = () =>
			events.flatMap((event) => (event.type === 'autorun' ? [event.event] : []));
		const batchId = `${A1}-batch-1712345678`;

		beforeEach(connect);

		it('launches a spec-driven run over absolute paths, in order, with the per-run overrides', async () => {
			setReply('configure_auto_run');
			const result = await client.autoRun.launch(A1, {
				documents: [
					{ file: '/work/a1/.maestro/playbooks/sub/second.md', resetOnCompletion: true },
					{ file: '/work/a1/.maestro/playbooks/first.md' },
				],
				loop: true,
				maxLoops: 3,
				model: 'opus',
				effort: 'high',
			});
			expect(result).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('configure_auto_run')).toEqual([
				expect.objectContaining({
					sessionId: A1,
					launch: true,
					documents: [
						{ filename: '/work/a1/.maestro/playbooks/sub/second.md', resetOnCompletion: true },
						{ filename: '/work/a1/.maestro/playbooks/first.md' },
					],
					loopEnabled: true,
					maxLoops: 3,
					model: 'opus',
					effort: 'high',
				}),
			]);
		});

		it('always launches, and never asks a host to save a playbook or run in a worktree (M8: the desktop does those itself)', async () => {
			setReply('configure_auto_run');
			await client.autoRun.launch(A1, {
				documents: [{ file: '/work/a1/.maestro/playbooks/first.md' }],
				saveAsPlaybook: 'Mine',
				worktree: { branchName: 'feat/x' },
			} as never);
			const message = bridge.sent('configure_auto_run')[0];
			expect(message).toMatchObject({ launch: true });
			expect(message).not.toHaveProperty('saveAsPlaybook');
			expect(message).not.toHaveProperty('worktree');
			expect(message).not.toHaveProperty('worktreeTarget');
		});

		it('sends only what was chosen', async () => {
			setReply('configure_auto_run');
			await client.autoRun.launch(A1, { documents: [{ file: '/p/a.md' }] });
			const message = bridge.sent('configure_auto_run')[0];
			for (const field of [
				'loopEnabled',
				'maxLoops',
				'model',
				'effort',
				'prompt',
				'ignoreModelHints',
				'taskSelectionMode',
				'autoResumeOnError',
				'autoResumeAfterMin',
				'maxAutoResumes',
			]) {
				expect(message).not.toHaveProperty(field);
			}
		});

		it("sends the run's own prompt and the skip-model-hints choice", async () => {
			setReply('configure_auto_run');
			await client.autoRun.launch(A1, {
				documents: [{ file: '/p/a.md' }],
				prompt: 'Do one task.\n  Then stop.',
				ignoreModelHints: true,
			});
			expect(bridge.sent('configure_auto_run')).toEqual([
				expect.objectContaining({
					prompt: 'Do one task.\n  Then stop.',
					ignoreModelHints: true,
				}),
			]);
		});

		it('sends the task selection mode and auto-resume fields under the names both hosts read', async () => {
			setReply('configure_auto_run');
			await client.autoRun.launch(A1, {
				documents: [{ file: '/p/a.md' }],
				taskSelectionMode: 'document',
				autoResumeOnError: false,
				autoResumeAfterMin: 5,
				maxAutoResumes: 2,
			});
			expect(bridge.sent('configure_auto_run')).toEqual([
				expect.objectContaining({
					taskSelectionMode: 'document',
					autoResumeOnError: false,
					autoResumeAfterMin: 5,
					maxAutoResumes: 2,
				}),
			]);
		});

		it('refuses a bad launch before sending, and an unknown agent', async () => {
			expect(await client.autoRun.launch(A1, { documents: [] })).toMatchObject({
				ok: false,
				error: { code: 'invalid', method: 'autoRun.launch' },
			});
			expect(await client.autoRun.launchGoal(A1, { goal: ' ', maxIterations: 3 })).toMatchObject({
				ok: false,
				error: { code: 'invalid', method: 'autoRun.launchGoal' },
			});
			expect(
				await client.autoRun.launch('nobody', { documents: [{ file: '/p/a.md' }] })
			).toMatchObject({ ok: false, error: { code: 'not-found' } });
			expect(bridge.sent('configure_auto_run')).toEqual([]);
			expect(bridge.sent('launch_goal_run')).toEqual([]);
		});

		it('reports a refusal on state as rejected, with the desktop words', async () => {
			setFail('configure_auto_run', { error: 'No Auto Run folder configured for this session' });
			expect(await client.autoRun.launch(A1, { documents: [{ file: '/p/a.md' }] })).toMatchObject({
				ok: false,
				error: { code: 'rejected', message: 'No Auto Run folder configured for this session' },
			});
		});

		it('launches a goal run, keeping a null iteration cap and returning the tab', async () => {
			setReply('launch_goal_run', { tabId: A1_TAB });
			const result = await client.autoRun.launchGoal(A1, {
				goal: ' Make the build green ',
				exitCriteria: 'CI passes',
				maxIterations: null,
				effort: 'low',
			});
			expect(result).toEqual({ ok: true, value: { tabId: A1_TAB } });
			const message = bridge.sent('launch_goal_run')[0];
			expect(message).toMatchObject({
				sessionId: A1,
				goal: 'Make the build green',
				exitCriteria: 'CI passes',
				maxIterations: null,
				effort: 'low',
			});
			expect(message).not.toHaveProperty('model');
			expect(message).not.toHaveProperty('persistHours');
		});

		it('sends a persistence window in hours', async () => {
			setReply('launch_goal_run', { tabId: A1_TAB });
			await client.autoRun.launchGoal(A1, { goal: 'g', persistHours: 168 });
			expect(bridge.sent('launch_goal_run')[0]).toMatchObject({ persistHours: 168 });
		});

		it('sends a verify command only to a host that runs one', async () => {
			setReply('launch_goal_run', { tabId: A1_TAB });
			setReply('host_capabilities', { capabilities: ['agent-run'] });
			const input = { goal: 'g', verifyCommand: 'npm test' };
			expect(await client.autoRun.launchGoal(A1, input)).toMatchObject({
				ok: false,
				error: { code: 'unsupported' },
			});
			expect(bridge.sent('launch_goal_run')).toHaveLength(0);
		});

		it('sends the verify command, next to the persistence window', async () => {
			setReply('launch_goal_run', { tabId: A1_TAB });
			setReply('host_capabilities', { capabilities: ['goal-verify'] });
			await client.autoRun.launchGoal(A1, {
				goal: 'g',
				verifyCommand: ' npm test ',
				persistHours: 6,
			});
			expect(bridge.sent('launch_goal_run')[0]).toMatchObject({
				verifyCommand: 'npm test',
				persistHours: 6,
			});
		});

		it('says a busy agent is rejected', async () => {
			setFail('launch_goal_run', {
				code: 'AGENT_BUSY',
				error: 'Agent "Alpha" already has an Auto Run in progress',
			});
			expect(await client.autoRun.launchGoal(A1, { goal: 'g' })).toMatchObject({
				ok: false,
				error: { code: 'rejected', message: expect.stringContaining('already has an Auto Run') },
			});
		});

		it.each([
			['stop', 'stop_auto_run'],
			['resume', 'resume_auto_run_error'],
			['skip', 'skip_auto_run_document'],
			['abort', 'abort_auto_run_error'],
		] as const)('%s asks the desktop with %s and answers on delivery', async (verb, type) => {
			setReply(type);
			expect(await client.autoRun[verb](A1)).toEqual({ ok: true, value: undefined });
			expect(bridge.sent(type)).toEqual([expect.objectContaining({ sessionId: A1 })]);

			setFail(type);
			expect(await client.autoRun[verb](A1)).toMatchObject({
				ok: false,
				error: { code: 'rejected', method: `autoRun.${verb}` },
			});
		});

		it("steers the host's run with the desktop's own message, and reads a refusal as its answer", async () => {
			const type = 'auto_run_steering_command';
			setReply(type, { note: { id: 'n1', text: 'Prefer the fixtures', timestamp: 5 } });
			expect(
				await client.autoRun.steer(A1, { action: 'send', text: 'Prefer the fixtures' })
			).toEqual({
				ok: true,
				value: { success: true, note: { id: 'n1', text: 'Prefer the fixtures', timestamp: 5 } },
			});
			expect(bridge.sent(type)).toEqual([
				expect.objectContaining({ sessionId: A1, action: 'send', text: 'Prefer the fixtures' }),
			]);

			setFail(type, { error: 'No Auto Run is active on this agent' });
			expect(await client.autoRun.steer(A1, { action: 'list' })).toEqual({
				ok: true,
				value: { success: false, error: 'No Auto Run is active on this agent' },
			});
		});

		it('turns the host state frames into autorun events, with the null that clears them', async () => {
			bridge.push({
				type: 'autorun_state',
				sessionId: A1,
				state: {
					isRunning: true,
					totalTasks: 2,
					completedTasks: 0,
					currentTaskIndex: 0,
					documents: ['one'],
					lockedDocuments: ['one', 7],
					initialCompletedTasks: 'x',
				},
				timestamp: 1,
			});
			bridge.push({ type: 'autorun_state', sessionId: A1, state: null, timestamp: 2 });
			await vi.waitFor(() => expect(autoRunEvents()).toHaveLength(2));
			expect(autoRunEvents()[0]).toMatchObject({
				kind: 'state',
				state: { isRunning: true, documents: ['one'], tasksTotal: 2 },
			});
			// The frame itself, read field by field, for a client that draws the same card.
			expect(autoRunEvents()[0]).toMatchObject({
				frame: {
					isRunning: true,
					totalTasks: 2,
					completedTasks: 0,
					currentTaskIndex: 0,
					documents: ['one'],
					lockedDocuments: ['one'],
				},
			});
			expect(autoRunEvents()[0]).not.toHaveProperty('frame.initialCompletedTasks');
			expect(autoRunEvents()[1]).toMatchObject({ kind: 'state', state: null, frame: null });
			expect(events.every((event) => event.type !== 'turn')).toBe(true);
		});

		it("reads a headless host's autorun_ended into how the run ended, and drops one it cannot read", async () => {
			bridge.push({
				type: 'autorun_ended',
				sessionId: A1,
				outcome: { status: 'failed', reason: 'the run halted: tests are red' },
			});
			bridge.push({ type: 'autorun_ended', sessionId: A1, outcome: { status: 'exploded' } });
			bridge.push({ type: 'autorun_ended', outcome: { status: 'completed' } });
			bridge.push({ type: 'autorun_ended', sessionId: A1, outcome: { status: 'stopped' } });
			await vi.waitFor(() =>
				expect(events.filter((event) => event.type === 'autorun.ended')).toHaveLength(2)
			);
			expect(events.filter((event) => event.type === 'autorun.ended')).toEqual([
				{
					type: 'autorun.ended',
					agentId: A1,
					at: expect.any(Number),
					outcome: { status: 'failed', reason: 'the run halted: tests are red' },
				},
				{
					type: 'autorun.ended',
					agentId: A1,
					at: expect.any(Number),
					outcome: { status: 'stopped' },
				},
			]);
		});

		it('turns the run process stream into output, tool calls, usage, and reasoning, and none of it into a turn', async () => {
			bridge.pushBridgeEvent('process:data', batchId, '\u001b[1mTask one done\u001b[0m');
			bridge.pushBridgeEvent('process:tool-execution', batchId, {
				toolName: 'Read',
				state: { status: 'running', input: { file_path: '/work/a1/src/index.ts' } },
			});
			bridge.pushBridgeEvent('process:tool-execution', batchId, {
				toolName: 'Read',
				state: { status: 'completed', input: { file_path: '/work/a1/src/index.ts' } },
			});
			bridge.pushBridgeEvent('process:usage', batchId, {
				inputTokens: 10,
				outputTokens: 2,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0.01,
				contextWindow: 200000,
			});
			bridge.pushBridgeEvent('process:thinking-chunk', batchId, 'hmm');
			await vi.waitFor(() => expect(autoRunEvents()).toHaveLength(5));
			const [data, started, finished, used, thought] = autoRunEvents();
			expect(data).toMatchObject({ kind: 'output', processId: batchId });
			expect(started).toMatchObject({
				kind: 'tool',
				processId: batchId,
				toolName: 'Read',
				state: { status: 'running' },
			});
			expect(finished).toMatchObject({ kind: 'tool', state: { status: 'completed' } });
			expect(used).toMatchObject({ kind: 'usage', processId: batchId });
			expect(thought).toMatchObject({ kind: 'thinking', processId: batchId, text: 'hmm' });
			expect(types()).not.toContain('turn');
			// The batch process is not a tab's turn, so no tab was marked busy.
			expect(events.filter((event) => event.type === 'tab.updated')).toEqual([]);
		});

		it('filters autorun events by agent', async () => {
			const forA2: MaestroEvent[] = [];
			client.events.subscribe((event) => forA2.push(event), { types: ['autorun'], agentId: 'a2' });
			bridge.push({ type: 'autorun_state', sessionId: A1, state: null });
			bridge.push({ type: 'autorun_state', sessionId: 'a2', state: null });
			await vi.waitFor(() => expect(forA2).toHaveLength(1));
			expect(forA2[0]).toMatchObject({ type: 'autorun', agentId: 'a2' });
		});
	});

	// -----------------------------------------------------------------------

	describe('never moves the desktop (CO-4)', () => {
		it('sends no view-moving message, and background:true on every one that accepts it', async () => {
			await connect();
			for (const type of [
				'create_session_result',
				'rename_session_result',
				'delete_session_result',
				'update_session_cwd_result',
				'update_session_config_result',
				'create_group_result',
				'move_session_to_group_result',
				'new_tab_result',
				'rename_tab_result',
				'close_tab_result',
				'star_tab_result',
				'enqueue_command_result',
			]) {
				bridge.typed.set(
					type.replace(/_result$/, ''),
					reply(type, { sessionId: 'x', groupId: 'g', tabId: 't', queued: false })
				);
			}
			bridge.invokes.set('process:interrupt', () => true);

			await client.agents.create({ name: 'A', provider: 'codex', cwd: '/x' });
			await client.agents.rename(A1, 'N');
			await client.agents.update(A1, { cwd: '/y', model: 'm' });
			await client.agents.remove(A1);
			await client.groups.create({ name: 'G' });
			await client.groups.moveAgent('a2', 'g1');
			await client.tabs.create('a2');
			await client.tabs.rename('a2', 'a2-t1', 'n');
			await client.tabs.star('a2', 'a2-t1', true);
			await client.tabs.close('a2', 'a2-t1');
			await client.turns.send('a2', 'a2-t1', { text: 'hi' });
			await client.turns.interrupt('a2', 'a2-t1');
			bridge.typed.set('configure_auto_run', reply('configure_auto_run_result'));
			bridge.typed.set('launch_goal_run', reply('launch_goal_run_result'));
			await client.autoRun.launch('a2', { documents: [{ file: '/p/a.md' }] });
			await client.autoRun.launchGoal('a2', { goal: 'g' });
			bridge.push({ type: 'active_session_changed', sessionId: 'a2' });
			await new Promise((resolve) => setTimeout(resolve, 20));

			const sentTypes = bridge.received.map((m) => m.type as string);
			for (const forbidden of NEVER_SENT) expect(sentTypes).not.toContain(forbidden);
			for (const type of ['create_session', 'new_tab', 'enqueue_command']) {
				const messages = bridge.sent(type);
				expect(messages.length).toBeGreaterThan(0);
				for (const message of messages) expect(message).toHaveProperty('background', true);
			}
			const channels = bridge.received
				.filter((m) => m.type === 'bridge.invoke')
				.map((m) => m.channel);
			for (const channel of [
				'sessions:setMany',
				'sessions:setAll',
				'groups:setAll',
				'settings:set',
			]) {
				expect(channels).not.toContain(channel);
			}
		});
	});

	// -----------------------------------------------------------------------

	describe('losing and regaining the host', () => {
		it('resumes from the last frame, and applies the replay without a new snapshot', async () => {
			await connect();
			bridge.push({ type: 'session_state_change', sessionId: A1, state: 'idle' });
			bridge.resumed = true;
			bridge.replay = [{ type: 'session_state_change', sessionId: A1, state: 'busy', seq: 99 }];
			const lastSeq = bridge.seq;

			bridge.dropAll();
			await vi.waitFor(() => expect(types()).toContain('host.connected'));
			expect(types().slice(0, 3)).toEqual(['host.lost', 'host.reconnecting', 'host.connected']);
			expect(events.find((e) => e.type === 'host.connected')).toMatchObject({ resumed: true });
			expect(types()).not.toContain('snapshot');

			const url = bridge.connections.at(-1)!.url;
			expect(url).toContain(`epoch=${bridge.epoch}`);
			expect(url).toContain(`since=${lastSeq}`);
			expect(client.connection.state()).toBe('connected');

			await vi.waitFor(() => expect(types()).toContain('agent.updated'));
			expect(events).toContainEqual(
				expect.objectContaining({
					type: 'agent.updated',
					agent: expect.objectContaining({ state: 'busy' }),
				})
			);
		});

		it('resyncs with a snapshot, and tells a running turn it lost events', async () => {
			await connect();
			bridge.pushBridgeEvent('process:data', PID, 'partial');
			await vi.waitFor(() => expect(turnKinds()).toContain('text'));
			events.length = 0;

			bridge.resumed = false;
			bridge.epoch = 'epoch-2';
			agents = [agentRecord(A1, { name: 'After restart' })];
			bridge.dropAll();
			await vi.waitFor(() => expect(types()).toContain('snapshot'));

			expect(types().slice(0, 4)).toEqual([
				'host.lost',
				'host.reconnecting',
				'host.connected',
				'snapshot',
			]);
			const snapshot = events.find((e) => e.type === 'snapshot');
			expect(snapshot?.type === 'snapshot' && snapshot.agents.map((a) => a.name)).toEqual([
				'After restart',
			]);
			expect(turnEvents().at(-1)).toEqual({ kind: 'gap', at: expect.any(Number) });
			// The client asked to resume the old epoch; the restarted host said it could not.
			expect(bridge.connections.at(-1)!.url).toContain('epoch=epoch-1');
		});

		it('backs off between attempts with a growing, capped delay', async () => {
			await connect();
			bridge.removeDiscovery();
			bridge.dropAll();
			await vi.waitFor(() => expect(client.connection.state()).toBe('waiting-for-host'));
			await vi.waitFor(() =>
				expect(events.filter((e) => e.type === 'host.reconnecting').length).toBeGreaterThanOrEqual(
					2
				)
			);
			const delays = events.flatMap((e) => (e.type === 'host.reconnecting' ? [e.delayMs] : []));
			expect(delays[0]).toBeGreaterThanOrEqual(8);
			expect(delays[0]).toBeLessThanOrEqual(12);
			for (const delay of delays) expect(delay).toBeLessThanOrEqual(40);
			expect(
				events
					.filter((e) => e.type === 'host.reconnecting')
					.map((e) => (e.type === 'host.reconnecting' ? e.attempt : 0))
			).toEqual(delays.map((_, i) => i + 1));
		});

		it('says why the last attempt failed when it waits for the next one (#2407)', async () => {
			await connect();
			bridge.removeDiscovery();
			bridge.dropAll();
			await vi.waitFor(() => expect(client.connection.state()).toBe('waiting-for-host'));
			const attempts = events.filter((e) => e.type === 'host.reconnecting');
			// The first one follows the drop, whose reason `host.lost` already gave.
			expect(attempts[0]).not.toHaveProperty('reason');
			expect(attempts[1]).toMatchObject({ reason: expect.stringMatching(/No running Maestro/) });
		});

		it('waits for a host that is gone, and attaches when one writes the discovery file again', async () => {
			await connect();
			bridge.removeDiscovery();
			bridge.dropAll();
			await vi.waitFor(() => expect(client.connection.state()).toBe('waiting-for-host'));
			bridge.writeDiscovery();
			await vi.waitFor(() => expect(client.connection.state()).toBe('connected'), {
				timeout: 2000,
			});
		});

		it('reconnects on demand instead of waiting out the backoff', async () => {
			client = makeClient({ reconnect: { initialDelayMs: 60_000, maxDelayMs: 60_000 } });
			await connect();
			bridge.dropAll();
			await vi.waitFor(() => expect(client.connection.state()).toBe('reconnecting'));
			const result = await client.connection.reconnect();
			expect(result.ok).toBe(true);
			expect(client.connection.state()).toBe('connected');
		});

		it('never puts the token or the secret in the reason a host gives for closing', async () => {
			await connect();
			bridge.connections[0].socket.close(1012, `restarting ${TOKEN} ${CLI_SECRET}`);
			await vi.waitFor(() => expect(types()).toContain('host.lost'), { timeout: 2000 });
			expect(events.find((e) => e.type === 'host.lost')).toMatchObject({
				reason: 'restarting *** ***',
			});
		});

		it('stops retrying when the host refuses the client twice running', async () => {
			await connect();
			bridge.closeWith = 4401;
			bridge.dropAll();
			await vi.waitFor(() => expect(client.connection.state()).toBe('idle'), { timeout: 2000 });
			const losses = events.filter((e) => e.type === 'host.lost');
			expect(losses.at(-1)).toMatchObject({ reason: expect.stringMatching(/refused/) });
		});

		it('declares the host lost when a ping goes unanswered', async () => {
			client = makeClient({ heartbeatIntervalMs: 30, heartbeatTimeoutMs: 40 });
			await connect();
			bridge.answerPings = false;
			await vi.waitFor(() => expect(types()).toContain('host.lost'), { timeout: 2000 });
			expect(events.find((e) => e.type === 'host.lost')).toMatchObject({
				reason: expect.stringMatching(/stopped answering/),
			});
		});

		it('reports a send the dead link cut as one the host may have', async () => {
			client = makeClient({ heartbeatIntervalMs: 30, heartbeatTimeoutMs: 40 });
			await connect();
			bridge.typed.set('enqueue_command', () => 'silent');
			bridge.answerPings = false;
			expect(await client.turns.send(A1, A1_TAB, { text: 'cut' })).toMatchObject({
				ok: false,
				error: { code: 'host-lost', unknown: true },
			});
		});

		it('stays connected while pings are answered', async () => {
			client = makeClient({ heartbeatIntervalMs: 20, heartbeatTimeoutMs: 40 });
			await connect();
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(types()).not.toContain('host.lost');
			expect(bridge.sent('ping').length).toBeGreaterThanOrEqual(2);
		});

		describe('on a slow link (#2526)', () => {
			/** At 4 KB per 10 ms this takes about 600 ms, six times the limits below. */
			const LARGE = 'x'.repeat(240_000);
			const SLOW_BYTES_PER_TICK = 4_000;
			let link: SlowLink;

			beforeEach(async () => {
				link = await SlowLink.start(bridge.port);
				bridge.writeDiscovery({ port: link.port });
				client = makeClient({
					requestTimeoutMs: 100,
					heartbeatIntervalMs: 20,
					heartbeatTimeoutMs: 100,
				});
			});

			afterEach(async () => {
				await client.connection.close();
				await link.stop();
			});

			it('keeps the link while one large frame is still arriving', async () => {
				await connect();
				link.bytesPerTick = SLOW_BYTES_PER_TICK;
				bridge.push({ type: 'padding', data: LARGE });
				await new Promise((resolve) => setTimeout(resolve, 900));
				expect(types()).not.toContain('host.lost');
				expect(client.connection.state()).toBe('connected');
			});

			it('attaches when the agent list takes longer than the request timeout to arrive', async () => {
				agents = [agentRecord(A1, { newSessionMessage: LARGE }), agentRecord('a2')];
				link.bytesPerTick = SLOW_BYTES_PER_TICK;
				const result = await client.connection.connect();
				expect(result).toMatchObject({ ok: true });
			});

			it('still declares the host lost when a frame stops part way', async () => {
				await connect();
				link.bytesPerTick = SLOW_BYTES_PER_TICK;
				bridge.push({ type: 'padding', data: LARGE });
				await new Promise((resolve) => setTimeout(resolve, 200));
				expect(types()).not.toContain('host.lost');
				link.bytesPerTick = 0;
				await vi.waitFor(() => expect(types()).toContain('host.lost'), { timeout: 2000 });
			});

			it('does not wait longer for an unanswered call because other frames arrive', async () => {
				await connect();
				bridge.typed.set('rename_session', () => 'silent');
				const chatter = setInterval(() => bridge.push({ type: 'padding' }), 15);
				const startedAt = Date.now();
				try {
					expect(await client.agents.rename(A1, 'New')).toMatchObject({
						ok: false,
						error: { code: 'timeout' },
					});
				} finally {
					clearInterval(chatter);
				}
				expect(Date.now() - startedAt).toBeLessThan(600);
			});
		});

		it('ends a call in flight with host-lost when the socket drops', async () => {
			await connect();
			bridge.typed.set('rename_session', () => 'silent');
			const pending = client.agents.rename(A1, 'New');
			await vi.waitFor(() => expect(bridge.sent('rename_session')).toHaveLength(1));
			bridge.dropAll();
			expect(await pending).toMatchObject({ ok: false, error: { code: 'host-lost' } });
		});
	});

	// -----------------------------------------------------------------------

	describe('group chats (GC-1 to GC-4)', () => {
		const CHAT = '5f1c2a9e-0b7d-4c1e-9a55-3d7f2c0b6a11';
		const chatEvents = () => events.flatMap((event) => (event.type === 'groupChat' ? [event] : []));
		const remoteChat = (fields: Frame = {}): Frame => ({
			id: CHAT,
			topic: 'Release review',
			participants: [{ sessionId: 's-1', name: 'Alpha', toolType: 'claude-code' }],
			messages: [],
			isActive: false,
			state: 'idle',
			moderatorAgentId: 'codex',
			...fields,
		});

		it('lists chats without their lines, and reads one with its log', async () => {
			await connect();
			bridge.typed.set('get_group_chats', reply('group_chats_list', { chats: [remoteChat()] }));
			const listed = await client.groupChats.list();
			expect(listed).toMatchObject({
				ok: true,
				value: [
					{
						id: CHAT,
						name: 'Release review',
						moderatorProvider: 'codex',
						state: 'idle',
						participants: [{ name: 'Alpha', provider: 'claude-code' }],
						lines: [],
					},
				],
			});

			bridge.typed.set('get_group_chat_state', (message) => ({
				type: 'group_chat_state',
				chatId: message.chatId,
				state: remoteChat({
					messages: [
						{
							id: 'm0',
							participantId: 'user',
							participantName: 'user',
							content: 'Ship it?',
							timestamp: 1_700_000_000_000,
							role: 'user',
						},
					],
				}),
			}));
			const read = await client.groupChats.get(CHAT);
			expect(read.ok && read.value.lines.map((line) => [line.speaker, line.text])).toEqual([
				['user', 'Ship it?'],
			]);
			expect(bridge.sent('get_group_chat_state')).toEqual([
				expect.objectContaining({ chatId: CHAT }),
			]);
		});

		it('answers not-found for a chat the host does not hold', async () => {
			await connect();
			bridge.typed.set('get_group_chat_state', (message) => ({
				type: 'group_chat_state',
				chatId: message.chatId,
				state: null,
			}));
			expect(await client.groupChats.get('gone')).toMatchObject({
				ok: false,
				error: { code: 'not-found', method: 'groupChats.get' },
			});
		});

		it('creates a chat with the moderator agent read down to its provider', async () => {
			agents = [agentRecord(A1), agentRecord('a2', { toolType: 'codex' })];
			await connect();
			setReply('start_group_chat', { chatId: CHAT });
			const result = await client.groupChats.create({
				name: '  Release review  ',
				moderatorAgentId: 'a2',
				participantIds: [A1, 'a2', A1],
				message: 'Is 1.4 ready?',
			});
			expect(result).toEqual({ ok: true, value: { chatId: CHAT } });
			expect(bridge.sent('start_group_chat')).toEqual([
				expect.objectContaining({
					topic: 'Release review',
					participantIds: [A1, 'a2'],
					moderatorAgentId: 'codex',
					message: 'Is 1.4 ready?',
				}),
			]);
		});

		it('sends only what was chosen, and refuses a bad create before sending', async () => {
			await connect();
			setReply('start_group_chat', { chatId: CHAT });
			await client.groupChats.create({ name: 'Plain', participantIds: [A1] });
			const message = bridge.sent('start_group_chat')[0];
			expect(message).not.toHaveProperty('moderatorAgentId');
			expect(message).not.toHaveProperty('message');

			bridge.clearReceived();
			for (const [input, code] of [
				[{ name: ' ', participantIds: [A1] }, 'invalid'],
				[{ name: 'x', participantIds: [] }, 'invalid'],
				[{ name: 'x', participantIds: ['nobody'] }, 'not-found'],
				[{ name: 'x', participantIds: [A1], moderatorAgentId: 'nobody' }, 'not-found'],
			] as const) {
				expect(await client.groupChats.create(input as never)).toMatchObject({
					ok: false,
					error: { code },
				});
			}
			expect(bridge.sent('start_group_chat')).toEqual([]);
		});

		it('reports the desktop words when it refuses a create', async () => {
			await connect();
			setFail('start_group_chat', {
				error: '2 agents answer to @Alpha; rename one so the mention is unambiguous',
			});
			expect(await client.groupChats.create({ name: 'x', participantIds: [A1] })).toMatchObject({
				ok: false,
				error: { message: expect.stringContaining('2 agents answer to @Alpha') },
			});
		});

		it('sends a message, and reads a bare false as the chat being busy or gone', async () => {
			await connect();
			setReply('send_group_chat_message');
			expect(await client.groupChats.send(CHAT, 'hello')).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('send_group_chat_message')).toEqual([
				expect.objectContaining({ chatId: CHAT, message: 'hello' }),
			]);

			setFail('send_group_chat_message');
			expect(await client.groupChats.send(CHAT, 'again')).toMatchObject({
				ok: false,
				error: { code: 'rejected', method: 'groupChats.send' },
			});
			expect(await client.groupChats.send(CHAT, '  ')).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
		});

		it('steers new text or a queued item, and reads a host refusal as rejected', async () => {
			await connect();
			const result = { outcome: 'delivered', verdict: 'delivered', targets: ['Moderator'] };
			setReply('steer_group_chat', { result });
			expect(await client.groupChats.steer(CHAT, { message: 'use tabs', readOnly: true })).toEqual({
				ok: true,
				value: result,
			});
			expect(await client.groupChats.steer(CHAT, { itemId: 'q-1' })).toMatchObject({ ok: true });
			expect(bridge.sent('steer_group_chat')).toEqual([
				expect.objectContaining({ chatId: CHAT, message: 'use tabs', readOnly: true }),
				expect.objectContaining({ chatId: CHAT, itemId: 'q-1' }),
			]);

			setFail('steer_group_chat', { error: 'The chat is gone.' });
			expect(await client.groupChats.steer(CHAT, { message: 'x' })).toMatchObject({
				ok: false,
				error: { code: 'rejected', method: 'groupChats.steer', message: 'The chat is gone.' },
			});
		});

		it('stops a chat', async () => {
			await connect();
			setReply('stop_group_chat');
			expect(await client.groupChats.stop(CHAT)).toEqual({ ok: true, value: undefined });
			expect(bridge.sent('stop_group_chat')).toEqual([expect.objectContaining({ chatId: CHAT })]);
		});

		it('reads, approves, and cancels a workflow run, and answers a refusal as rejected', async () => {
			await connect();
			const run = { status: 'running' };
			setReply('group_chat_workflow', { run });
			expect(await client.groupChats.workflow(CHAT, 'approve')).toEqual({ ok: true, value: run });
			expect(bridge.sent('group_chat_workflow')).toEqual([
				expect.objectContaining({ chatId: CHAT, action: 'approve' }),
			]);
			const edit = { op: 'remove', stageId: 'a' };
			await client.groupChats.workflow(CHAT, 'edit-stage', edit);
			expect(bridge.sent('group_chat_workflow').at(-1)).toMatchObject({
				action: 'edit-stage',
				edit,
			});
			setFail('group_chat_workflow', { error: 'Nothing to cancel.' });
			expect(await client.groupChats.workflow(CHAT, 'cancel')).toMatchObject({
				ok: false,
				error: { code: 'rejected', message: 'Nothing to cancel.' },
			});
		});

		it('renames and deletes through the desktop IPC handlers, since no message exists (gap G15)', async () => {
			await connect();
			bridge.invokes.set('groupChat:rename', () => remoteChat());
			bridge.invokes.set('groupChat:delete', () => true);
			expect(await client.groupChats.rename(CHAT, '  Renamed  ')).toEqual({
				ok: true,
				value: undefined,
			});
			expect(bridge.invoked('groupChat:rename')[0].args).toEqual([CHAT, 'Renamed']);
			expect(await client.groupChats.rename(CHAT, ' ')).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
			expect(await client.groupChats.remove(CHAT)).toEqual({ ok: true, value: undefined });
			expect(bridge.invoked('groupChat:delete')[0].args).toEqual([CHAT]);
		});

		it('turns the groupChat channels into events, and ignores the ones a client has no use for', async () => {
			await connect();
			bridge.pushBridgeEvent('groupChat:stateChange', CHAT, 'moderator-thinking');
			bridge.pushBridgeEvent('groupChat:message', CHAT, {
				timestamp: '2026-10-04T15:00:00.000Z',
				from: 'moderator',
				content: 'Asking @Alpha.',
			});
			bridge.pushBridgeEvent('groupChat:participantState', CHAT, 'Alpha', 'working');
			bridge.pushBridgeEvent('groupChat:participantsChanged', CHAT, [
				{ name: 'Alpha', agentId: 'claude-code', sessionId: 's-1', addedAt: 1 },
			]);
			bridge.pushBridgeEvent('groupChat:queueState', CHAT, { items: [] });
			bridge.pushBridgeEvent('groupChat:moderatorUsage', CHAT, { totalCost: 1 });
			await vi.waitFor(() => expect(chatEvents()).toHaveLength(4));
			expect(chatEvents().map((event) => [event.chatId, event.event.kind])).toEqual([
				[CHAT, 'state'],
				[CHAT, 'message'],
				[CHAT, 'participant'],
				[CHAT, 'participants'],
			]);
			expect(chatEvents()[1].event).toMatchObject({
				kind: 'message',
				line: { from: 'moderator', speaker: 'moderator', text: 'Asking @Alpha.' },
			});
			// A group chat is no agent's turn, whatever its process ids look like.
			expect(events.every((event) => event.type !== 'turn')).toBe(true);
		});

		it('tells every chat it has seen that pushes were missed after a resync', async () => {
			await connect();
			bridge.typed.set('get_group_chats', reply('group_chats_list', { chats: [remoteChat()] }));
			await client.groupChats.list();
			events.length = 0;

			bridge.resumed = false;
			bridge.epoch = 'epoch-2';
			bridge.dropAll();
			await vi.waitFor(() => expect(chatEvents()).toHaveLength(1));
			expect(chatEvents()[0]).toMatchObject({ chatId: CHAT, event: { kind: 'gap' } });
		});

		it('is host-unavailable before connecting', async () => {
			expect(await client.groupChats.list()).toMatchObject({
				ok: false,
				error: { code: 'host-unavailable', method: 'groupChats.list' },
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('consults (XM-1 to XM-3)', () => {
		beforeEach(connect);

		it('asks through cross_agent_ask, attributed to the asker, and returns the answer', async () => {
			setReply('cross_agent_ask', { answer: 'Use main.', targetAgentName: 'Beta' });
			expect(
				await client.consults.ask({
					targetAgentId: 'a2',
					question: 'which branch?',
					fromAgentId: A1,
					fromTabId: 't1',
					consultChain: { chainId: 'chain-existing', depth: 2 },
				})
			).toEqual({ ok: true, value: { answer: 'Use main.', agentName: 'Beta' } });
			expect(bridge.sent('cross_agent_ask')).toEqual([
				expect.objectContaining({
					sessionId: 'a2',
					question: 'which branch?',
					fromSessionId: A1,
					fromTabId: 't1',
					consultChain: { chainId: 'chain-existing', depth: 2 },
					withContext: false,
					timeoutMs: 600_000,
				}),
			]);
		});

		it("asks a /btw side question of the host's tab on the same message", async () => {
			setReply('cross_agent_ask', { answer: 'teal' });
			expect(
				await client.consults.ask({
					targetAgentId: 'a2',
					question: 'colour?',
					sideQuestion: true,
					targetTabId: 't1',
				})
			).toEqual({ ok: true, value: { answer: 'teal' } });
			expect(bridge.sent('cross_agent_ask')).toEqual([
				expect.objectContaining({ sessionId: 'a2', sideQuestion: true, targetTabId: 't1' }),
			]);
		});

		it('sends an agent run only to a host that runs them, with the time a Cue run may take', async () => {
			const run = {
				targetAgentId: 'a2',
				question: 'go',
				askerKey: 'box/a1/agent-run.r1',
				timeoutMs: 7_200_000,
				agentRun: { permissionMode: 'full', querySource: 'cue' } as const,
			};
			setReply('host_capabilities', { capabilities: ['turn-agent-text'] });
			expect(await client.consults.ask(run)).toMatchObject({
				ok: false,
				error: { code: 'unsupported', message: expect.stringContaining('too old') },
			});
			expect(bridge.sent('cross_agent_ask')).toHaveLength(0);
		});

		it('sends a shell command only to a host that runs them, from a chat or from Cue', async () => {
			setReply('host_capabilities', { capabilities: ['agent-run'] });
			const tooOld = {
				ok: false,
				error: { code: 'unsupported', message: expect.stringContaining('Update Maestro') },
			};
			expect(
				await client.consults.ask({
					targetAgentId: 'a2',
					question: 'make',
					agentRun: { permissionMode: 'full', shell: {} },
				})
			).toMatchObject(tooOld);
			const run = { action: 'run', tabId: 't1', command: 'make', runId: 'r1' } as const;
			expect(await client.tabs.shellCommand?.('a2', run)).toMatchObject(tooOld);
			expect(bridge.sent('cross_agent_ask')).toHaveLength(0);
			expect(bridge.sent('chat_shell_command')).toHaveLength(0);
		});

		it('tells a run the host refused from one that may have started', async () => {
			setReply('host_capabilities', { capabilities: ['shell-command'] });
			const run = { action: 'run', tabId: 't1', command: 'make', runId: 'r1' } as const;
			const failWith = async (code?: string) => {
				setReply('chat_shell_command', { success: false, error: 'no', ...(code ? { code } : {}) });
				const answer = await client.tabs.shellCommand?.('a2', run);
				return answer?.ok === false ? answer.error.code : undefined;
			};
			expect(await failWith('DISPATCH_REFUSED')).toBe('rejected');
			expect(await failWith('RUN_NOT_FOUND')).toBe('not-found');
			expect(await failWith('NO_ANSWER')).toBe('timeout');
			expect(await failWith()).toBe('failed');
		});

		it('sends the images of an agent run only to a host that takes them', async () => {
			const agentRun = {
				permissionMode: 'readonly',
				images: ['data:image/png;base64,aGk='],
			} as const;
			const run = {
				targetAgentId: 'a2',
				question: 'go',
				agentRun: { ...agentRun, images: [...agentRun.images] },
			};
			setReply('host_capabilities', { capabilities: ['agent-run'] });
			expect(await client.consults.ask(run)).toMatchObject({
				ok: false,
				error: { code: 'unsupported', message: expect.stringContaining('Update Maestro') },
			});
			expect(bridge.sent('cross_agent_ask')).toHaveLength(0);
		});

		it('asks only a host that runs verify commands for one, never as a plain shell run', async () => {
			const ask = () =>
				client.consults.ask({
					targetAgentId: 'a2',
					question: 'npm test',
					agentRun: { permissionMode: 'full', shell: { goalVerify: true } },
				});
			setReply('cross_agent_ask', { answer: '', shell: { exitCode: 0, stdout: '', stderr: '' } });
			setReply('host_capabilities', { capabilities: ['agent-run', 'shell-command'] });
			expect(await ask()).toMatchObject({ ok: false, error: { code: 'unsupported' } });
			expect(bridge.sent('cross_agent_ask')).toEqual([]);
		});

		it('reads the provider session and usage an agent run answers with', async () => {
			const usage = {
				inputTokens: 1,
				outputTokens: 2,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0.1,
				contextWindow: 200_000,
			};
			setReply('host_capabilities', { capabilities: ['agent-run'] });
			setReply('cross_agent_ask', { answer: 'done', agentSessionId: 's1', usage });
			expect(
				await client.consults.ask({
					targetAgentId: 'a2',
					question: 'go',
					timeoutMs: 7_200_000,
					agentRun: { permissionMode: 'full' },
				})
			).toMatchObject({ ok: true, value: { answer: 'done', agentSessionId: 's1', usage } });
			expect(bridge.sent('cross_agent_ask')).toEqual([
				expect.objectContaining({ timeoutMs: 7_200_000, agentRun: { permissionMode: 'full' } }),
			]);
		});

		it('keeps the consult read-only and out of the desktop: no tab, no turn, no focus message', async () => {
			setReply('cross_agent_ask', { answer: 'ok' });
			await client.consults.ask({ targetAgentId: 'a2', question: 'q' });
			expect(bridge.received.map((frame) => frame.type)).toEqual(['cross_agent_ask']);
		});

		it('clamps the wait to the host bounds', async () => {
			setReply('cross_agent_ask', { answer: 'late' });
			await client.consults.ask({ targetAgentId: 'a2', question: 'q', timeoutMs: 1 });
			await client.consults.ask({ targetAgentId: 'a2', question: 'q', timeoutMs: 9e9 });
			expect(bridge.sent('cross_agent_ask').map((frame) => frame.timeoutMs)).toEqual([
				10_000, 3_600_000,
			]);
		});

		it('reports the host reason when the agent is gone, did not answer, or was stopped', async () => {
			setFail('cross_agent_ask', { error: 'Agent not found' });
			expect(await client.consults.ask({ targetAgentId: 'zz', question: 'q' })).toMatchObject({
				ok: false,
				error: { code: 'not-found', method: 'consults.ask' },
			});

			setFail('cross_agent_ask', { canceled: true, targetAgentName: 'Beta' });
			expect(await client.consults.ask({ targetAgentId: 'a2', question: 'q' })).toMatchObject({
				ok: false,
				error: { code: 'rejected', message: 'The consult with Beta was stopped.' },
			});
		});

		it('refuses an empty question and a self-consult without a call, and needs a host', async () => {
			expect(await client.consults.ask({ targetAgentId: 'a2', question: '  ' })).toMatchObject({
				ok: false,
				error: { code: 'invalid' },
			});
			expect(
				await client.consults.ask({ targetAgentId: A1, question: 'q', fromAgentId: A1 })
			).toMatchObject({ ok: false, error: { code: 'invalid' } });
			expect(bridge.sent('cross_agent_ask')).toEqual([]);

			await client.connection.close();
			expect(await client.consults.ask({ targetAgentId: 'a2', question: 'q' })).toMatchObject({
				ok: false,
				error: { code: 'host-unavailable', method: 'consults.ask' },
			});
		});
	});

	// -----------------------------------------------------------------------

	describe('events', () => {
		it('filters by type and by agent, and survives a throwing listener', async () => {
			const onlyTabs: MaestroEvent[] = [];
			const forA2: MaestroEvent[] = [];
			const survivors: MaestroEvent[] = [];
			client.events.subscribe(() => {
				throw new Error('a bad listener');
			});
			client.events.subscribe((e) => onlyTabs.push(e), { types: ['tab.updated'] });
			client.events.subscribe((e) => forA2.push(e), { agentId: 'a2' });
			client.events.subscribe((e) => survivors.push(e));
			await client.connection.connect();

			bridge.push({
				type: 'tabs_changed',
				sessionId: A1,
				aiTabs: [{ id: A1_TAB, name: 'x' }],
				activeTabId: A1_TAB,
			});
			bridge.push({ type: 'session_state_change', sessionId: 'a2', state: 'busy' });
			await vi.waitFor(() => expect(forA2.map((e) => e.type)).toContain('agent.updated'));

			expect(onlyTabs.map((e) => e.type)).toEqual(['tab.updated']);
			// Agent-scoped events are narrowed; connection and snapshot events are about no one agent.
			expect(forA2.map((e) => e.type)).toEqual(['host.connected', 'snapshot', 'agent.updated']);
			expect(survivors.map((e) => e.type)).toContain('snapshot');
		});

		it('stops delivering after unsubscribe', async () => {
			const seen: MaestroEvent[] = [];
			const stop = client.events.subscribe((e) => seen.push(e));
			stop();
			await client.connection.connect();
			expect(seen).toEqual([]);
		});

		it('reads all agent queues in one RPC via turns.queue.listAll and seeds queueSeqs for empty agents', async () => {
			await client.connection.connect();
			bridge.typed.set('list_queue', () => ({
				type: 'list_queue_result',
				success: true,
				queues: [
					{
						sessionId: A1,
						queueSeq: 4,
						items: [
							{
								id: 'q-batch-1',
								type: 'message',
								tabId: A1_TAB,
								text: 'batched prompt',
								timestamp: 1000,
							},
						],
					},
				],
				queueSeqs: { [A1]: 4, a2: 7 },
			}));
			const res = await client.turns.queue.listAll!();
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.value[A1]).toHaveLength(1);
				expect(res.value[A1][0].text).toBe('batched prompt');
			}
			const sent = bridge.sent('list_queue').at(-1);
			expect(sent).toMatchObject({ type: 'list_queue', inlineImages: true });
			expect(sent?.sessionId).toBeUndefined();
		});
	});
});

describe('normalizeOriginHost', () => {
	it('trims a hostname and keeps it', () => {
		expect(normalizeOriginHost('laptop.local')).toBe('laptop.local');
		expect(normalizeOriginHost('  box  ')).toBe('box');
	});

	it('drops anything that is not a printable string of at most 253 characters', () => {
		expect(normalizeOriginHost(undefined)).toBeUndefined();
		expect(normalizeOriginHost(42)).toBeUndefined();
		expect(normalizeOriginHost('')).toBeUndefined();
		expect(normalizeOriginHost('   ')).toBeUndefined();
		expect(normalizeOriginHost('a\u0000b')).toBeUndefined();
		expect(normalizeOriginHost('a\tb')).toBeUndefined();
		expect(normalizeOriginHost('a\u007fb')).toBeUndefined();
		expect(normalizeOriginHost('x'.repeat(254))).toBeUndefined();
		expect(normalizeOriginHost('x'.repeat(253))).toBe('x'.repeat(253));
	});
});
