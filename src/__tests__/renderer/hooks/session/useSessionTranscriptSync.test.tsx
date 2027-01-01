import { NativeCurrentTurns } from '../../../../main/pianola/current-turn';
import { buildNewAgentRecord } from '../../../../shared/newAgentRecord';
import * as permissionRegistry from '../../../../main/permission-relay/registry';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionTranscriptSync } from '../../../../renderer/hooks/session/useSessionTranscriptSync';
import { useBatchedSessionUpdates } from '../../../../renderer/hooks/session/useBatchedSessionUpdates';
import { useAgentDataListener } from '../../../../renderer/hooks/agent/internal/useAgentDataListener';
import { useAgentStderrListener } from '../../../../renderer/hooks/agent/internal/useAgentStderrListener';
import { useAgentToolExecutionListener } from '../../../../renderer/hooks/agent/internal/useAgentToolExecutionListener';
import { useAgentUserInputListener } from '../../../../renderer/hooks/agent/internal/useAgentUserInputListener';
import { updateAiTab, useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import type { LogEntry, TerminalTab } from '../../../../renderer/types';
import type { BrowserTab } from '../../../../shared/browserPage';
import type { SessionTranscriptPatch } from '../../../../shared/sessionTranscript';
import { useAgentThinkingListener } from '../../../../renderer/hooks/agent/internal/useAgentThinkingListener';
import { OmpOutputParser } from '../../../../shared/maestro-lib/parsers/omp-output-parser';
import { BridgeTransportError } from '../../../../shared/bridgeError';
import { captureException } from '../../../../renderer/utils/sentry';
import { registerBatchedOutputFlush } from '../../../../renderer/services/sessionPersistenceFlush';

let web = false;
vi.mock('../../../../renderer/utils/runtimeContext', () => ({ isWebDesktop: () => web }));
const ready = async () => {};
let receive: (patch: SessionTranscriptPatch<LogEntry>) => void;
let data: (sessionId: string, data: string) => void;
let stderr: (sessionId: string, data: string) => void;
let thinking: (sessionId: string, data: string) => void;
let tool: Parameters<NonNullable<typeof window.maestro.process.onToolExecution>>[0];
let user: Parameters<typeof window.maestro.process.onUserInput>[0];
let request: (payload: {
	sessionId: string;
	tabId: string;
	requestId: string;
	metadataOnly?: boolean;
}) => void;
let published: SessionTranscriptPatch<LogEntry>[];

beforeEach(() => {
	vi.mocked(captureException).mockClear();
	web = false;
	published = [];
	useSessionStore.setState({ sessions: [], activeSessionId: '', initialLoadComplete: true });
	window.maestro = {
		...window.maestro,
		sessions: {
			...window.maestro.sessions,
			onTranscriptSync: (handler) => {
				receive = handler;
				return () => {};
			},
			onTranscriptRequest: (handler) => {
				request = handler;
				return () => {};
			},
			publishTranscript: vi.fn(async (patch) => {
				published.push(structuredClone(patch));
				return true;
			}),
		},
		process: {
			...window.maestro.process,
			onData: (handler) => {
				data = handler;
				return () => {};
			},
			onThinkingChunk: (handler) => {
				thinking = handler;
				return () => {};
			},
			onStderr: (handler) => {
				stderr = handler;
				return () => {};
			},
			onToolExecution: (handler) => {
				tool = handler;
				return () => {};
			},
			onUserInput: (handler) => {
				user = handler;
				return () => {};
			},
		},
	};
});

describe('owning host transcript identities', () => {
	it('publishes an independent runtime update without revoking the native user boundary', async () => {
		const native = new NativeCurrentTurns();
		native.setEnabled(true);
		vi.mocked(window.maestro.sessions.publishTranscript).mockImplementation(async (patch) => {
			published.push(structuredClone(patch));
			native.commit(patch);
			return true;
		});
		const binding = {
			agentId: 'host',
			tabId: 'tab',
			createdAt: 1,
			provider: 'codex',
			agentSessionId: null,
			open: true,
		};
		renderHook(() => useSessionTranscriptSync(ready));
		await act(async () =>
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'host',
						toolType: 'codex',
						aiTabs: [createMockAITab({ id: 'tab', createdAt: 1, logs: [] })],
					}),
				],
			})
		);
		const before = native.read(binding);
		expect(before).toMatchObject({ status: 'incomplete', reason: 'missing-native-boundary' });
		const user: LogEntry = { id: 'submitted', source: 'user', text: 'Start', timestamp: 2 };
		act(() => updateAiTab('host', 'tab', (tab) => ({ ...tab, logs: [user], state: 'busy' })));
		act(() => updateAiTab('host', 'tab', (tab) => ({ ...tab, statusMessage: 'Preparing' })));
		const [rowPatch, runtimePatch] = published.filter((patch) => patch.tabId === 'tab').slice(-2);
		expect(rowPatch).toMatchObject({ upserts: [user], orderIds: ['submitted'] });
		expect(runtimePatch).toMatchObject({
			upserts: [],
			removedIds: [],
			orderIds: [],
			observation: { sequence: rowPatch.observation!.sequence + 1 },
			runtime: { statusMessage: 'Preparing' },
		});
		expect(() =>
			native.assertHandoverDispatch(before.cursor, user.id, user.text, undefined)
		).not.toThrow();
	});

	// Parity R29: a desktop host's turn end reaches a Federation client before this window's exit
	// listener flushes the output batch. A read begun at that end must still hold the reply, or the
	// client drops its live copy of the reply for a blank.
	it('answers a transcript read with the output still in the batch (R29)', async () => {
		const sync = renderHook(() => useSessionTranscriptSync(ready));
		const batch = renderHook(() => useBatchedSessionUpdates());
		registerBatchedOutputFlush(() => batch.result.current.flushNow());
		const session = createMockSession({
			id: 'host',
			aiTabs: [
				createMockAITab({
					id: 'tab',
					logs: [{ id: 'ask', source: 'user', text: 'Explain', timestamp: 1 }],
				}),
			],
		});
		await act(async () => {
			useSessionStore.setState({ sessions: [session] });
		});
		try {
			await act(async () => {
				batch.result.current.appendLog('host', 'tab', true, 'The reply.');
				request({ sessionId: 'host', tabId: 'tab', requestId: 'after-end' });
			});
			const answer = vi
				.mocked(window.maestro.sessions.publishTranscript)
				.mock.calls.find(([, requestId]) => requestId === 'after-end')?.[0];
			expect(answer?.upserts.map((row) => row.text)).toContain('The reply.');
		} finally {
			registerBatchedOutputFlush(null);
			batch.unmount();
			sync.unmount();
		}
	});

	it('never tells a client that parked rows were deleted, and answers a read with all of them', async () => {
		const rows: LogEntry[] = [
			{ id: 'ask', source: 'user', text: 'Explain', timestamp: 1 },
			{ id: 'reply', source: 'stdout', text: 'Done', timestamp: 2 },
		];
		const sync = renderHook(() => useSessionTranscriptSync(ready));
		await act(async () =>
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'host', aiTabs: [createMockAITab({ id: 'tab', logs: rows })] }),
				],
			})
		);
		published = [];
		await act(async () =>
			updateAiTab('host', 'tab', (tab) => ({
				...tab,
				logs: [],
				parkedTranscript: { v: 1 } as never,
			}))
		);
		expect(published.flatMap((patch) => patch.removedIds)).toEqual([]);
		expect(published.some((patch) => patch.snapshot)).toBe(false);

		const read = vi.fn().mockResolvedValue({ ok: true, rows });
		window.maestro.sessions.readParkedTranscript = read;
		const answer = (id: string) =>
			vi
				.mocked(window.maestro.sessions.publishTranscript)
				.mock.calls.find(([, requestId]) => requestId === id)?.[0];
		await act(async () => request({ sessionId: 'host', tabId: 'tab', requestId: 'whole' }));
		await vi.waitFor(() => expect(answer('whole')).toBeDefined(), { interval: 5 });
		expect(answer('whole')?.upserts.map((row) => row.id)).toEqual(['ask', 'reply']);

		read.mockResolvedValue({ ok: false, code: 'missing', message: 'Missing' });
		await act(async () => request({ sessionId: 'host', tabId: 'tab', requestId: 'unreadable' }));
		expect(answer('unreadable')).toBeUndefined();
		sync.unmount();
	});

	it('publishes ordered native observation commits for same-length rewrites and snooze', async () => {
		const { unmount } = renderHook(() => useSessionTranscriptSync(ready));
		const session = createMockSession({
			id: 'ordered',
			aiTabs: [
				createMockAITab({
					id: 'tab',
					createdAt: 7,
					logs: [{ id: 'user', source: 'user', text: 'Inspect', timestamp: 1 }],
				}),
			],
		});
		await act(async () => {
			useSessionStore.setState({ sessions: [session] });
		});
		const first = published.find((patch) => patch.tabId === 'tab')!;
		expect(first).toMatchObject({
			snapshot: true,
			observation: { sequence: 1, createdAt: 7, provider: session.toolType },
		});
		await act(async () => {
			useSessionStore.setState({
				sessions: [
					{
						...session,
						aiTabs: [
							{ ...session.aiTabs[0], logs: [{ ...session.aiTabs[0].logs[0], text: 'Revised' }] },
						],
					},
				],
			});
		});
		const second = published.filter((patch) => patch.tabId === 'tab').at(-1)!;
		expect(second.observation).toMatchObject({
			sourceGeneration: first.observation!.sourceGeneration,
			sequence: 2,
		});
		expect(second.upserts[0].text).toBe('Revised');
		await act(async () => {
			useSessionStore.setState({ sessions: [{ ...session, aiTabs: [] }] });
		});
		expect(published.at(-1)).toMatchObject({ observation: { sequence: 3, closed: true } });
		unmount();
	});

	it('publishes a provider binding change even when logs and runtime references stay equal', async () => {
		const { unmount } = renderHook(() => useSessionTranscriptSync(ready));
		const session = createMockSession({
			id: 'switch',
			toolType: 'codex',
			aiTabs: [createMockAITab({ id: 'tab', createdAt: 7 })],
		});
		await act(async () => {
			useSessionStore.setState({ sessions: [session] });
		});
		await act(async () => {
			useSessionStore.setState({ sessions: [{ ...session, toolType: 'claude-code' }] });
		});
		expect(published.filter((patch) => patch.tabId === 'tab').at(-1)).toMatchObject({
			observation: { sequence: 2, provider: 'claude-code' },
		});
		unmount();
	});

	it.each([
		{ error: new Error('Host hydration failed'), reports: true },
		{
			error: new BridgeTransportError('Host reconnecting', 'BRIDGE_RECONNECTING'),
			reports: false,
		},
	])('reports unexpected snapshot errors only: $reports', async ({ error, reports }) => {
		renderHook(() => useSessionTranscriptSync(() => Promise.reject(error)));
		await act(async () => {
			request({ sessionId: 'loading', tabId: '', requestId: 'failed-owner' });
		});
		if (reports) {
			expect(captureException).toHaveBeenCalledWith(error, {
				extra: { operation: 'useSessionTranscriptSync.answerSnapshot' },
			});
		} else {
			expect(captureException).not.toHaveBeenCalled();
		}
	});

	it('answers an owner snapshot requested before native session hydration completes', async () => {
		let finish!: () => void;
		const hydration = new Promise<void>((resolve) => {
			finish = resolve;
		});
		renderHook(() => useSessionTranscriptSync(() => hydration));
		request({ sessionId: 'loading', tabId: '', requestId: 'early-owner', metadataOnly: true });
		const session = createMockSession({ id: 'loading', aiTabs: [createMockAITab({ id: 'tab' })] });
		await act(async () => {
			useSessionStore.setState({ sessions: [session] });
			finish();
		});
		expect(window.maestro.sessions.publishTranscript).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: 'loading',
				snapshot: true,
				tabInventory: expect.any(Array),
			}),
			'early-owner'
		);
	});

	it('keeps two mirrors on the exact host OMP thinking, stdout, stderr, tool and user rows without generating their own output IDs', async () => {
		const tab = createMockAITab({ id: 'tab', logs: [], showThinking: 'sticky' });
		const session = createMockSession({
			id: 'session',
			toolType: 'omp',
			aiTabs: [tab],
			activeTabId: 'tab',
		});
		useSessionStore.setState({ sessions: [session] });
		const mount = () =>
			renderHook(() => {
				const batched = useBatchedSessionUpdates();
				useSessionTranscriptSync(ready);
				useAgentDataListener({
					batchedUpdater: batched,
					activeHiddenToolRef: { current: new Map() },
				});
				useAgentThinkingListener();
				useAgentStderrListener({ batchedUpdater: batched });
				useAgentToolExecutionListener();
				useAgentUserInputListener();
				return batched;
			});
		const host = mount();
		await act(async () => {
			user({
				originId: 'remote-origin',
				sessionId: 'session',
				tabId: 'tab',
				inputMode: 'ai',
				entry: { id: 'user-one', timestamp: 1, source: 'user', text: 'same text' },
			});
			const parser = new OmpOutputParser();
			const reasoning = parser.parseJsonLine(
				JSON.stringify({
					type: 'message_update',
					assistantMessageEvent: { type: 'thinking_delta', delta: 'Checking the remote project.' },
				})
			);
			expect(reasoning?.isReasoning).toBe(true);
			thinking('session-ai-tab', reasoning!.text!);
			await vi.waitFor(() =>
				expect(
					useSessionStore
						.getState()
						.sessions[0].aiTabs[0].logs.some((row) => row.source === 'thinking')
				).toBe(true)
			);
			const output = parser.parseJsonLine(
				JSON.stringify({
					type: 'message_update',
					assistantMessageEvent: { type: 'text_delta', delta: 'same text' },
				})
			);
			data('session-ai-tab', output!.text!);
			host.result.current.flushNow();
			tool('session-ai-tab', { toolName: 'Read', timestamp: 2, state: { status: 'completed' } });
			user({
				originId: 'remote-origin',
				sessionId: 'session',
				tabId: 'tab',
				inputMode: 'ai',
				entry: { id: 'user-two', timestamp: 3, source: 'user', text: 'same text' },
			});
			stderr('session-ai-tab', 'error output');
			host.result.current.flushNow();
			useSessionStore.getState().setSessions((sessions) =>
				sessions.map((row) => ({
					...row,
					aiTabs: row.aiTabs.map((item) => ({
						...item,
						agentSessionId: 'host-session-id',
						awaitingSessionId: false,
					})),
				}))
			);
		});
		const canonical = structuredClone(useSessionStore.getState().sessions[0].aiTabs[0].logs);
		expect(canonical.filter((row) => row.source === 'user').map((row) => row.id)).toEqual([
			'user-one',
			'user-two',
		]);
		expect(canonical.map((row) => row.source)).toEqual([
			'user',
			'thinking',
			'stdout',
			'tool',
			'user',
			'stderr',
		]);
		await act(async () => {
			request({ sessionId: 'session', tabId: 'tab', requestId: 'reconnect' });
		});
		const snapshot = [...published]
			.reverse()
			.find((patch) => patch.snapshot && patch.tabId === 'tab')!;
		const frames = published.filter((patch) => !patch.snapshot);
		host.unmount();
		web = true;
		for (let client = 0; client < 2; client++) {
			useSessionStore.setState({ sessions: [structuredClone(session)] });
			const mirror = mount();
			await act(async () => {
				thinking('session-ai-tab', 'Checking the remote project.');
				data('session-ai-tab', 'same text');
				stderr('session-ai-tab', 'error output');
				tool('session-ai-tab', { toolName: 'Read', timestamp: 2, state: { status: 'completed' } });
				mirror.result.current.flushNow();
				for (const frame of frames) receive(frame);
			});
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(canonical);
			expect(useSessionStore.getState().sessions[0].aiTabs[0].agentSessionId).toBe(
				'host-session-id'
			);
			expect(useSessionStore.getState().sessions[0].aiTabs[0].awaitingSessionId).toBe(false);
			await act(async () => {
				receive(snapshot);
				receive(snapshot);
			});
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(canonical);
			mirror.unmount();
		}
	});

	it('returns live runtime inventory without copying transcript rows for metadata-only bootstrap reads', async () => {
		const browserTabs: BrowserTab[] = [
			{
				id: 'browser',
				url: 'https://example.test',
				title: 'Host browser',
				createdAt: 1,
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			},
		];
		const terminalTabs: TerminalTab[] = [
			{
				id: 'terminal',
				name: null,
				shellType: 'sh',
				pid: 0,
				ptyInitialized: false,
				cwd: '/host',
				createdAt: 1,
				state: 'idle',
			},
		];
		const shellLogs: LogEntry[] = Array.from({ length: 1000 }, (_, i) => ({
			id: 'shell-' + i,
			timestamp: i,
			source: 'stdout',
			text: 'Host terminal output',
		}));
		const tab = createMockAITab({
			id: 'new-live-tab',
			inputValue: 'private host draft',
			stagedImages: ['private image'],
			logs: shellLogs,
		});
		const session = createMockSession({
			id: 'session',
			aiTabs: [tab],
			shellLogs,
			browserTabs,
			terminalTabs,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session' });
		const owner = renderHook(() => useSessionTranscriptSync(ready));
		await act(async () => {
			request({ sessionId: 'session', tabId: '', requestId: 'inventory', metadataOnly: true });
		});
		const snapshot = published.find((patch) => patch.snapshot)!;
		expect(snapshot.upserts).toEqual([]);
		expect(snapshot.removedIds).toEqual([]);
		expect(snapshot.orderIds).toEqual([]);
		expect(snapshot.runtime?.browserTabs).toEqual(browserTabs);
		expect(snapshot.runtime?.terminalTabs).toEqual(terminalTabs);
		expect(snapshot.tabInventory).toEqual([expect.objectContaining({ id: 'new-live-tab' })]);
		expect(snapshot.tabInventory?.[0]).not.toHaveProperty('logs');
		expect(snapshot.tabInventory?.[0]).not.toHaveProperty('inputValue');
		expect(snapshot.tabInventory?.[0]).not.toHaveProperty('stagedImages');
		expect(useSessionStore.getState().sessions[0].shellLogs).toEqual(shellLogs);
		owner.unmount();
	});

	it('carries a wizard from the desktop to a web client, by event and by inventory', async () => {
		const wizardState = { isActive: true, mode: 'new', confidence: 10, conversationHistory: [] };
		const chat = createMockAITab({ id: 'chat', logs: [] });
		const wiz = createMockAITab({ id: 'wiz', logs: [] });
		useSessionStore.setState({ sessions: [createMockSession({ id: 's', aiTabs: [chat, wiz] })] });
		const owner = renderHook(() => useSessionTranscriptSync(ready));
		published = [];
		const setWizard = (state: object | undefined) =>
			act(() => updateAiTab('s', 'wiz', (tab) => ({ ...tab, wizardState: state as never })));
		setWizard(wizardState);
		setWizard({ ...wizardState, confidence: 70 });
		expect(published.map((patch) => patch.wizard?.state)).toEqual([
			expect.objectContaining({ isActive: true, confidence: 10 }),
			{ confidence: 70 },
		]);
		await act(async () => {
			request({ sessionId: 's', tabId: '', requestId: 'inventory', metadataOnly: true });
		});
		const inventory = published.find((patch) => patch.snapshot)!.tabInventory!;
		expect(inventory[1].wizardState).toMatchObject({ confidence: 70, mirrored: true });
		setWizard(undefined);
		const patches = published.filter((patch) => patch.wizard);
		expect(patches.at(-1)!.wizard!.state).toBeNull();
		owner.unmount();

		web = true;
		useSessionStore.setState({ sessions: [createMockSession({ id: 's', aiTabs: [chat] })] });
		const mirror = renderHook(() => useSessionTranscriptSync(ready));
		const drawn = () =>
			useSessionStore.getState().sessions[0].aiTabs.find((tab) => tab.id === 'wiz');
		await act(async () => patches.slice(0, 2).forEach((patch) => receive(patch)));
		expect(drawn()?.wizardState).toMatchObject({ confidence: 70, mirrored: true });
		await act(async () => receive(patches.at(-1)!));
		expect(drawn()?.wizardState).toBeUndefined();
		mirror.unmount();
	});

	it('drops pre-recovery transcript work without delaying fresh host output', async () => {
		web = true;
		let release!: () => void;
		const firstRead = new Promise<void>((resolve) => {
			release = resolve;
		});
		const loaded = vi.fn().mockReturnValueOnce(firstRead).mockResolvedValue(undefined);
		const row = {
			id: 'answer',
			timestamp: 1,
			source: 'stdout' as const,
			text: 'canonical completed answer',
		};
		const session = createMockSession({
			id: 'session',
			aiTabs: [createMockAITab({ id: 'tab', logs: [] })],
		});
		useSessionStore.setState({ sessions: [session] });
		renderHook(() => useSessionTranscriptSync(loaded));
		const patch: SessionTranscriptPatch<LogEntry> = {
			sessionId: 'session',
			tabId: 'tab',
			field: 'logs',
			upserts: [{ ...row, text: 'stale partial answer' }],
			removedIds: [],
			orderIds: ['answer'],
		};
		const old = receive(patch);
		await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(1));
		useSessionStore.setState((state) => ({
			sessionReconciliationGeneration: (state.sessionReconciliationGeneration ?? 0) + 1,
			sessions: [{ ...session, aiTabs: [{ ...session.aiTabs[0], logs: [row] }] }],
		}));
		const next = { ...row, id: 'next', text: 'new host output' };
		try {
			receive({ ...patch, upserts: [next], orderIds: ['answer', 'next'] });
			await vi.waitFor(() =>
				expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([row, next])
			);
		} finally {
			release();
			await old;
		}
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([row, next]);
	});

	it('marks only newly received output unread relative to this client and does not re-mark replayed or bootstrap rows', async () => {
		web = true;
		const tab = createMockAITab({ id: 'tab', logs: [], hasUnread: false, isAtBottom: true });
		const session = createMockSession({ id: 'session', aiTabs: [tab], activeTabId: 'tab' });
		const patch: SessionTranscriptPatch<LogEntry> = {
			sessionId: 'session',
			tabId: 'tab',
			field: 'logs',
			upserts: [{ id: 'canonical-output', timestamp: 1, source: 'stdout', text: 'new output' }],
			removedIds: [],
			orderIds: ['canonical-output'],
		};
		useSessionStore.setState({ sessions: [session], activeSessionId: 'another-agent' });
		const mirror = renderHook(() => useSessionTranscriptSync(ready));
		await act(async () => {
			receive(patch);
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].hasUnread).toBe(true);
		await act(async () => {
			useSessionStore.getState().setSessions((sessions) =>
				sessions.map((row) => ({
					...row,
					aiTabs: row.aiTabs.map((item) => ({ ...item, hasUnread: false })),
				}))
			);
			receive(patch);
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].hasUnread).toBe(false);
		await act(async () => {
			receive({
				...patch,
				snapshot: true,
				upserts: [{ ...patch.upserts[0], text: 'historic rebootstrap output' }],
			});
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].hasUnread).toBe(false);
		await act(async () => {
			useSessionStore.setState({
				sessions: [{ ...session, aiTabs: [{ ...tab, hasUnread: true }] }],
				activeSessionId: 'session',
			});
			receive(patch);
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].hasUnread).toBe(false);
		mirror.unmount();
	});

	it('reconciles live incognito inventory and PID-zero initialization without copying host focus or terminal drafts', async () => {
		web = true;
		const privateTab: BrowserTab = {
			id: 'private',
			url: 'https://example.test',
			title: 'Private',
			ephemeral: true,
			createdAt: 1,
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		};
		const terminal: TerminalTab = {
			id: 'terminal',
			name: null,
			shellType: 'sh',
			pid: 0,
			ptyInitialized: false,
			cwd: '/host',
			createdAt: 1,
			state: 'idle',
		};
		const session = createMockSession({
			id: 'session',
			activeBrowserTabId: 'private',
			activeGroupId: 'client-group',
			terminalDraftInput: 'client draft',
			browserTabs: [{ ...privateTab, id: 'closed', title: 'Closed', ephemeral: false }, privateTab],
			terminalTabs: [terminal],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session' });
		const mirror = renderHook(() => useSessionTranscriptSync(ready));
		await act(async () => {
			receive({
				sessionId: 'session',
				field: 'shellLogs',
				upserts: [],
				removedIds: [],
				orderIds: [],
				snapshot: true,
				runtime: {
					browserTabs: [{ ...privateTab, title: 'Host title', partition: 'temporary-host' }],
					terminalTabs: [
						{ ...terminal, ptyInitialized: true },
						{ ...terminal, id: 'new-terminal', ptyInitialized: true },
					],
				},
			});
		});
		const current = useSessionStore.getState().sessions[0];
		expect(current.browserTabs?.map((row) => row.id)).toEqual(['private']);
		expect(current.browserTabs?.[0]).toMatchObject({
			title: 'Host title',
			ephemeral: true,
			partition: 'temporary-host',
		});
		expect(current.activeBrowserTabId).toBe('private');
		expect(current.activeGroupId).toBe('client-group');
		expect(
			current.terminalTabs?.map((row) => ({
				id: row.id,
				pid: row.pid,
				initialized: row.ptyInitialized,
			}))
		).toEqual([
			{ id: 'terminal', pid: 0, initialized: true },
			{ id: 'new-terminal', pid: 0, initialized: true },
		]);
		expect(current.terminalDraftInput).toBe('client draft');
		mirror.unmount();
	});
});

describe('real permission relay runtime producer', () => {
	it('projects a real pending request into host runtime until the last decision resolves', async () => {
		const first = permissionRegistry.registerSpawn({ sessionId: 'agent-ai-tab-1', tabId: 'tab-1' });
		const second = permissionRegistry.registerSpawn({
			sessionId: 'agent-ai-tab-2',
			tabId: 'tab-2',
		});
		window.maestro.process.getPendingPermissions = vi.fn(async () =>
			permissionRegistry.getPendingPermissionSnapshot()
		);
		window.maestro.process.onPendingPermissionsChanged = (handler) =>
			permissionRegistry.subscribePendingPermissions(handler);
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'agent',
					state: 'busy',
					aiTabs: [
						createMockAITab({ id: 'tab-1', state: 'busy' }),
						createMockAITab({ id: 'tab-2', state: 'busy' }),
					],
				}),
			],
		});
		const view = renderHook(() => useSessionTranscriptSync(ready));
		try {
			await act(async () => {
				void permissionRegistry.createPending('real-first', first.token);
			});
			expect(useSessionStore.getState().sessions[0].state).toBe('waiting_input');
			expect(published.some((patch) => patch.runtime?.state === 'waiting_input')).toBe(true);
			act(() => useSessionStore.getState().updateSession('agent', { state: 'busy' }));
			expect(useSessionStore.getState().sessions[0].state).toBe('waiting_input');
			expect(published.filter((patch) => patch.field === 'shellLogs').at(-1)?.runtime?.state).toBe(
				'waiting_input'
			);

			await act(async () => {
				void permissionRegistry.createPending('real-second', second.token);
			});
			await act(async () => {
				permissionRegistry.resolvePending('real-first', { behavior: 'allow' });
			});
			expect(useSessionStore.getState().sessions[0].state).toBe('waiting_input');
			await act(async () => {
				permissionRegistry.resolvePending('real-second', { behavior: 'deny', message: 'No' });
			});
			expect(useSessionStore.getState().sessions[0].state).toBe('busy');
		} finally {
			view.unmount();
			first.cleanup();
			second.cleanup();
			delete (window.maestro.process as any).getPendingPermissions;
			delete (window.maestro.process as any).onPendingPermissionsChanged;
		}
	});
	it('ignores an initial registry snapshot that arrives after a newer request', async () => {
		const spawn = permissionRegistry.registerSpawn({ sessionId: 'agent-ai-tab-1', tabId: 'tab-1' });
		const before = permissionRegistry.getPendingPermissionSnapshot();
		let finish!: (snapshot: typeof before) => void;
		window.maestro.process.getPendingPermissions = vi.fn(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				})
		);
		window.maestro.process.onPendingPermissionsChanged =
			permissionRegistry.subscribePendingPermissions;
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'agent',
					state: 'busy',
					aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
				}),
			],
		});
		const view = renderHook(() => useSessionTranscriptSync(ready));
		try {
			await act(async () => {
				void permissionRegistry.createPending('registry-race', spawn.token);
			});
			expect(useSessionStore.getState().sessions[0].state).toBe('waiting_input');
			await act(async () => finish(before));
			expect(useSessionStore.getState().sessions[0].state).toBe('waiting_input');
		} finally {
			view.unmount();
			spawn.cleanup();
			delete (window.maestro.process as any).getPendingPermissions;
			delete (window.maestro.process as any).onPendingPermissionsChanged;
		}
	});
});

describe('new empty enrollment provenance', () => {
	it('publishes creation evidence once and never reconstructs it from hydration', async () => {
		renderHook(() => useSessionTranscriptSync(ready));
		const record = buildNewAgentRecord(
			{ id: 'created', name: 'New', toolType: 'codex', cwd: '/project' },
			{
				generateId: (() => {
					let id = 0;
					return () => `new-${++id}`;
				})(),
			}
		);
		const created = createMockSession({ ...record, toolType: 'codex' });
		act(() => useSessionStore.setState({ sessions: [created] }));
		expect(published.find((patch) => patch.tabId)?.observation?.emptyCreation).toBe(true);
		published = [];
		act(() => useSessionStore.setState({ sessions: [] }));
		act(() => useSessionStore.setState({ sessions: [structuredClone(created)] }));
		expect(
			published.filter((patch) => patch.tabId).every((patch) => !patch.observation?.emptyCreation)
		).toBe(true);
	});
});

describe('transcript publish coalescing and zero-subscriber bypass', () => {
	it('coalesces rapid streaming updates per (sessionId, tabId) within 150ms and flushes on idle transition', async () => {
		vi.useFakeTimers();
		try {
			const session = createMockSession({
				id: 'stream',
				aiTabs: [createMockAITab({ id: 'tab', state: 'busy', logs: [] })],
			});
			useSessionStore.setState({ sessions: [session] });
			const { unmount } = renderHook(() => useSessionTranscriptSync(ready));
			published = [];

			// Leading chunk ships immediately
			act(() =>
				updateAiTab('stream', 'tab', (tab) => ({
					...tab,
					logs: [{ id: 'out-1', source: 'stdout', text: 'A', timestamp: 1 }],
				}))
			);
			expect(published).toHaveLength(1);

			// Subsequent rapid streaming updates within 150ms coalesce
			act(() =>
				updateAiTab('stream', 'tab', (tab) => ({
					...tab,
					logs: [{ id: 'out-1', source: 'stdout', text: 'AB', timestamp: 1 }],
				}))
			);
			act(() =>
				updateAiTab('stream', 'tab', (tab) => ({
					...tab,
					logs: [{ id: 'out-1', source: 'stdout', text: 'ABC', timestamp: 1 }],
				}))
			);
			expect(published).toHaveLength(1);

			// Timer flushes a single coalesced patch with the final text
			act(() => {
				vi.advanceTimersByTime(150);
			});
			expect(published).toHaveLength(2);
			expect(published[1].upserts).toEqual([
				{ id: 'out-1', source: 'stdout', text: 'ABC', timestamp: 1 },
			]);

			// Idle transition flushes pending streaming tail immediately without waiting 150ms
			act(() =>
				updateAiTab('stream', 'tab', (tab) => ({
					...tab,
					logs: [{ id: 'out-1', source: 'stdout', text: 'ABCD', timestamp: 1 }],
				}))
			);
			expect(published).toHaveLength(2);
			act(() =>
				updateAiTab('stream', 'tab', (tab) => ({
					...tab,
					state: 'idle',
					logs: [{ id: 'out-1', source: 'stdout', text: 'ABCDE', timestamp: 1 }],
				}))
			);
			expect(published).toHaveLength(3);
			expect(published[2].upserts[0].text).toBe('ABCDE');
			expect(published[2].runtime?.state).toBe('idle');
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});

	it('skips live publishTranscript when main reports 0 subscribers while still answering onTranscriptRequest snapshots', async () => {
		let notifySubscribers: ((active: boolean) => void) | null = null;
		window.maestro.sessions.hasTranscriptSubscribers = vi.fn().mockResolvedValue(false);
		window.maestro.sessions.onTranscriptSubscribersChanged = vi.fn((cb) => {
			notifySubscribers = cb;
			return () => {
				notifySubscribers = null;
			};
		});

		const session = createMockSession({
			id: 'solo',
			aiTabs: [createMockAITab({ id: 'tab', state: 'busy', logs: [] })],
		});
		useSessionStore.setState({ sessions: [session] });
		const { unmount } = renderHook(() => useSessionTranscriptSync(ready));
		// Let initial hasTranscriptSubscribers() resolve false
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		published = [];

		act(() =>
			updateAiTab('solo', 'tab', (tab) => ({
				...tab,
				logs: [{ id: 'out-1', source: 'stdout', text: 'local only', timestamp: 1 }],
			}))
		);
		expect(published).toHaveLength(0);

		// On-demand snapshot requests still succeed even with 0 live subscribers
		await act(async () => {
			request({ sessionId: 'solo', tabId: 'tab', requestId: 'snap-1' });
		});
		expect(published).toHaveLength(1);
		expect(published[0].snapshot).toBe(true);
		expect(published[0].upserts[0].text).toBe('local only');

		// Once a subscriber connects, live publishing resumes immediately
		published = [];
		act(() => notifySubscribers?.(true));
		act(() =>
			updateAiTab('solo', 'tab', (tab) => ({
				...tab,
				logs: [{ id: 'out-1', source: 'stdout', text: 'now shared', timestamp: 1 }],
			}))
		);
		expect(published).toHaveLength(1);
		expect(published[0].upserts[0].text).toBe('now shared');
		unmount();
	});

	it('flushes pending coalesced transcript updates on unmount before marking disposed', () => {
		vi.useFakeTimers();
		try {
			const session = createMockSession({
				id: 'unmount-flush',
				aiTabs: [createMockAITab({ id: 'tab', state: 'busy', logs: [] })],
			});
			useSessionStore.setState({ sessions: [session] });
			const { unmount } = renderHook(() => useSessionTranscriptSync(ready));
			published = [];

			// Leading chunk ships immediately
			act(() =>
				updateAiTab('unmount-flush', 'tab', (tab) => ({
					...tab,
					logs: [{ id: 'out-1', source: 'stdout', text: 'first', timestamp: 1 }],
				}))
			);
			expect(published).toHaveLength(1);

			// Trailing update is held in pendingPublishes within the 150ms coalesce window
			act(() =>
				updateAiTab('unmount-flush', 'tab', (tab) => ({
					...tab,
					logs: [{ id: 'out-1', source: 'stdout', text: 'first+tail', timestamp: 1 }],
				}))
			);
			expect(published).toHaveLength(1);

			// Unmount must flush the pending trailing update immediately before disposing
			unmount();
			expect(published).toHaveLength(2);
			expect(published[1].upserts[0].text).toBe('first+tail');
		} finally {
			vi.useRealTimers();
		}
	});

	it('answers batched bootstrap transcript requests in one response IPC call and unsubscribes on unmount', async () => {
		let batchHandler:
			| ((request: { sessionIds: string[]; requestId: string; metadataOnly?: boolean }) => void)
			| undefined;
		const unsubscribeBatch = vi.fn();
		const sendBatchResponse = vi.fn().mockResolvedValue(true);
		const prevAgentSessions = window.maestro.agentSessions;
		window.maestro.agentSessions = {
			...window.maestro.agentSessions,
			onTranscriptBatchRequest: (handler) => {
				batchHandler = handler;
				return unsubscribeBatch;
			},
			sendTranscriptBatchResponse: sendBatchResponse,
		};
		try {
			const s1 = createMockSession({
				id: 'batch-s1',
				state: 'busy',
				aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
			});
			const s2 = createMockSession({
				id: 'batch-s2',
				state: 'waiting_input',
				aiTabs: [createMockAITab({ id: 'tab-2', state: 'idle' })],
			});
			useSessionStore.setState({ sessions: [s1, s2] });
			const { unmount } = renderHook(() => useSessionTranscriptSync(ready));
			expect(batchHandler).toBeDefined();

			await act(async () => {
				batchHandler?.({
					sessionIds: ['batch-s1', 'batch-s2'],
					requestId: 'batch-req-1',
					metadataOnly: true,
				});
			});

			expect(sendBatchResponse).toHaveBeenCalledTimes(1);
			const [requestId, patches] = sendBatchResponse.mock.calls[0] as [
				string,
				SessionTranscriptPatch<LogEntry>[],
			];
			expect(requestId).toBe('batch-req-1');
			expect(patches).toHaveLength(2);
			expect(
				patches.map((p) => ({ id: p.sessionId, snapshot: p.snapshot, state: p.runtime?.state }))
			).toEqual([
				{ id: 'batch-s1', snapshot: true, state: 'busy' },
				{ id: 'batch-s2', snapshot: true, state: 'waiting_input' },
			]);
			expect(patches[0].tabInventory).toEqual([expect.objectContaining({ id: 'tab-1' })]);
			expect(patches[1].tabInventory).toEqual([expect.objectContaining({ id: 'tab-2' })]);

			unmount();
			expect(unsubscribeBatch).toHaveBeenCalledTimes(1);
		} finally {
			window.maestro.agentSessions = prevAgentSessions;
		}
	});
});

// #2291: a host announces a steered message (`steerQueuedItem()`). It joins the running turn, so a
// window watching that turn draws the bubble without restarting the turn's clock or counters.
describe('a steered message from another window', () => {
	const answer: LogEntry = { id: 'answer', timestamp: 100, source: 'stdout', text: 'working' };
	const steered: LogEntry = {
		id: 'steer-bubble',
		timestamp: 500,
		source: 'user',
		text: 'go left instead',
		steered: true,
		steerState: 'pending',
	};
	const send = (entry: LogEntry) =>
		act(() =>
			user({
				originId: 'host-origin',
				sessionId: 'session',
				tabId: 'tab',
				inputMode: 'ai',
				entry,
			})
		);

	it('draws the bubble into the running turn and takes its stamp in place', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'session',
					state: 'busy',
					busySource: 'ai',
					thinkingStartTime: 100,
					currentCycleTokens: 42,
					activeTabId: 'tab',
					aiTabs: [
						createMockAITab({ id: 'tab', state: 'busy', thinkingStartTime: 100, logs: [answer] }),
					],
				}),
			],
		});
		renderHook(() => useAgentUserInputListener());

		send(steered);
		send({ ...steered, steerState: 'absorbed' });

		const session = useSessionStore.getState().sessions[0];
		expect(session.aiTabs[0].logs).toEqual([answer, { ...steered, steerState: 'absorbed' }]);
		expect(session.aiTabs[0].thinkingStartTime).toBe(100);
		expect(session.thinkingStartTime).toBe(100);
		expect(session.currentCycleTokens).toBe(42);
	});

	// A tab closed while its turn runs is kept aside until the turn ends (CodeRabbit on #2376).
	it('reaches a tab closed here while its turn runs, and leaves the open tab alone', () => {
		const closed = createMockAITab({
			id: 'tab',
			state: 'busy',
			thinkingStartTime: 100,
			logs: [answer],
		});
		const open = createMockAITab({ id: 'other', logs: [] });
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'session',
					activeTabId: 'other',
					aiTabs: [open],
					orphanedThinkingTabs: [closed],
				}),
			],
		});
		renderHook(() => useAgentUserInputListener());

		send(steered);
		send({ ...steered, steerState: 'queued' });

		const session = useSessionStore.getState().sessions[0];
		expect(session.orphanedThinkingTabs).toEqual([
			{ ...closed, logs: [answer, { ...steered, steerState: 'queued' }] },
		]);
		expect(session.aiTabs).toEqual([open]);
	});
});
