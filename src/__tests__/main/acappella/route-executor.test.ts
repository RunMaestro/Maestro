/**
 * @file route-executor.test.ts
 *
 * Unit tests for the dispatch executor: building the agent roster out of the
 * persisted sessions, and turning each of the three tab actions into the
 * `remote:*` operations the renderer already implements.
 *
 * The renderer round trip is behind `VoiceRendererBridge`, so a fake bridge
 * drives the whole suite: no Electron window, no store, no timers. The one
 * exception is the bridge's own section, which asserts the exact channel names
 * and argument ORDER - a shifted argument there is invisible at the type level
 * and would silently deliver a response channel into a `force` flag.
 */

import { describe, it, expect, vi, beforeEach, type MockedFunction } from 'vitest';
import { agentAlreadyRunningMessage } from '../../../shared/processErrors';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (win: unknown) => !!win,
}));
vi.mock('../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: vi.fn(),
}));
vi.mock('../../../main/web-server/callbacks/remoteCommandReceipt', () => ({
	requestRemoteCommandReceipt: vi.fn(),
}));
vi.mock('../../../main/stores/getters', () => ({
	getSessionsStore: vi.fn(),
}));

import { requestFromRenderer } from '../../../main/web-server/callbacks/remoteRequest';
import { requestRemoteCommandReceipt } from '../../../main/web-server/callbacks/remoteCommandReceipt';
import {
	buildAgentRoster,
	createDispatchTargetBusyProbe,
	createRendererVoiceBridge,
	createVoiceRouteExecutor,
	type CommandReceipt,
	type FocusTabResult,
	type NewTabWithPromptResult,
	type VoiceRendererBridge,
} from '../../../main/acappella/dispatch/route-executor';
import {
	VoiceDispatchBusyError,
	VoiceDispatchError,
} from '../../../main/acappella/voice-session-service';
import {
	dispatchToQuickChat,
	type QuickChatVoiceHost,
} from '../../../main/acappella/dispatch/quick-chat-dispatch';
import { quickChatScopeDecision } from '../../../shared/acappella/quick-chat-scope';
import {
	EMPTY_QUICK_CHAT_SNAPSHOT,
	type QuickChatCommandResult,
	type QuickChatMessage,
	type QuickChatRoute,
	type QuickChatSnapshot,
	type QuickChatStatus,
} from '../../../shared/quickChat';
import type { VoiceScope } from '../../../shared/acappella/protocol';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import type { StoredSession } from '../../../main/stores/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(overrides: Partial<StoredSession> = {}): StoredSession {
	return createMockSession(overrides as never) as unknown as StoredSession;
}

/** Two agents: Backend with two tabs, Frontend with one. */
function makeSessions(): StoredSession[] {
	return [
		makeSession({
			id: 'agent-backend',
			name: 'Backend',
			toolType: 'claude-code',
			cwd: '/repo/api',
			activeTabId: 'tab-auth',
			aiTabs: [
				createMockAITab({
					id: 'tab-auth',
					name: 'Auth Refactor',
					createdAt: 1_000,
					logs: [{ id: 'l1', timestamp: 4_000, source: 'stdout', text: 'hi' }] as never,
				}),
				createMockAITab({ id: 'tab-migrations', name: 'DB Migrations', createdAt: 9_000 }),
			],
		}),
		makeSession({
			id: 'agent-frontend',
			name: 'Frontend',
			toolType: 'codex',
			cwd: '/repo/web',
			activeTabId: 'tab-ui',
			aiTabs: [createMockAITab({ id: 'tab-ui', name: 'Sidebar', createdAt: 2_000 })],
		}),
	];
}

type FakeBridge = {
	[K in keyof VoiceRendererBridge]: MockedFunction<VoiceRendererBridge[K]>;
};

function makeBridge(overrides: Partial<FakeBridge> = {}): FakeBridge {
	return {
		selectSession: vi.fn<VoiceRendererBridge['selectSession']>(),
		renameTab: vi.fn<VoiceRendererBridge['renameTab']>(),
		newTab: vi.fn<VoiceRendererBridge['newTab']>(async () => 'tab-created'),
		newTabWithPrompt: vi.fn<VoiceRendererBridge['newTabWithPrompt']>(
			async (): Promise<NewTabWithPromptResult> => ({ success: true, tabId: 'tab-created' })
		),
		executeCommand: vi.fn<VoiceRendererBridge['executeCommand']>(
			async (): Promise<CommandReceipt> => ({ accepted: true })
		),
		focusTab: vi.fn<VoiceRendererBridge['focusTab']>(
			async (_agentSessionId, tabId): Promise<FocusTabResult> => ({
				ok: true,
				tabId,
				action: 'focused',
			})
		),
		...overrides,
	};
}

function makeDecision(overrides: Partial<RouteDecision> = {}): RouteDecision {
	return {
		target: { sessionId: 'agent-backend' },
		tabAction: 'current',
		prompt: 'refactor the auth middleware',
		confidence: 0.8,
		...overrides,
	};
}

const CONDUCTOR_SCOPE: VoiceScope = { kind: 'conductor' };

/** Bind an executor over a fixed session list. */
function makeExecutor(options: {
	bridge: VoiceRendererBridge;
	sessions?: StoredSession[];
	activeSessionId?: string | null;
	defaultSessionId?: string | null;
	getProcessManager?: () => { get: (id: string) => unknown };
}) {
	return createVoiceRouteExecutor({
		bridge: options.bridge,
		getProcessManager: options.getProcessManager,
		getSessions: () => options.sessions ?? makeSessions(),
		getActiveSessionId: () => options.activeSessionId ?? null,
		getDefaultAgentSessionId: () => options.defaultSessionId ?? null,
	});
}

// ---------------------------------------------------------------------------
// Roster
// ---------------------------------------------------------------------------

describe('buildAgentRoster', () => {
	it('compacts sessions into agents with their AI tabs', () => {
		const roster = buildAgentRoster(makeSessions());

		expect(roster).toHaveLength(2);
		expect(roster[0]).toMatchObject({
			sessionId: 'agent-backend',
			name: 'Backend',
			agentType: 'claude-code',
			cwd: '/repo/api',
		});
		expect(roster[0].tabs.map((tab) => tab.id)).toEqual(['tab-auth', 'tab-migrations']);
		expect(roster[1].tabs[0]).toMatchObject({
			id: 'tab-ui',
			name: 'Sidebar',
			lastActiveAt: 2_000,
			state: 'open',
		});
	});

	it('dates a tab by its last log, not just its creation', () => {
		const [backend] = buildAgentRoster(makeSessions());

		// tab-auth was created at 1000 but last spoke at 4000.
		expect(backend.tabs[0].lastActiveAt).toBe(4_000);
		expect(backend.tabs[1].lastActiveAt).toBe(9_000);
	});

	it('omits hidden consult tabs and reports an unnamed tab as null', () => {
		const roster = buildAgentRoster([
			makeSession({
				id: 'agent-1',
				aiTabs: [
					createMockAITab({ id: 'tab-visible', name: null, createdAt: 1 }),
					createMockAITab({ id: 'tab-consult', name: 'Consult', hidden: true }),
				],
			}),
		]);

		expect(roster[0].tabs).toHaveLength(1);
		expect(roster[0].tabs[0]).toMatchObject({ id: 'tab-visible', name: null, lastActiveAt: 1 });
	});

	it('survives a session with no tabs at all', () => {
		const roster = buildAgentRoster([makeSession({ id: 'agent-1', aiTabs: undefined })]);

		expect(roster[0].tabs).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Tab actions
// ---------------------------------------------------------------------------

describe('executeRouteDecision - current', () => {
	let bridge: FakeBridge;

	beforeEach(() => {
		bridge = makeBridge();
	});

	it('focuses the active tab and delivers the prompt', async () => {
		const execute = makeExecutor({ bridge });

		const result = await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });

		expect(bridge.selectSession).toHaveBeenCalledWith('agent-backend', 'tab-auth');
		expect(bridge.executeCommand).toHaveBeenCalledWith(
			'agent-backend',
			'tab-auth',
			'refactor the auth middleware'
		);
		expect(result).toEqual({
			agentSessionId: 'agent-backend',
			agentName: 'Backend',
			tabId: 'tab-auth',
			tabName: 'Auth Refactor',
			action: 'focused',
			promptSent: true,
		});
	});

	it('falls back to the most recently active tab when activeTabId is stale', async () => {
		const sessions = makeSessions();
		sessions[0].activeTabId = 'tab-closed-yesterday';
		const execute = makeExecutor({ bridge, sessions });

		const result = await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });

		expect(result.tabId).toBe('tab-migrations');
		expect(result.action).toBe('focused');
	});

	it('creates a tab when the agent has none, and says so', async () => {
		const sessions = [makeSession({ id: 'agent-backend', name: 'Backend', aiTabs: [] })];
		const execute = makeExecutor({ bridge, sessions });

		const result = await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });

		expect(bridge.newTabWithPrompt).toHaveBeenCalledWith(
			'agent-backend',
			'refactor the auth middleware'
		);
		expect(result).toMatchObject({ tabId: 'tab-created', action: 'created', promptSent: true });
	});

	it('reports a busy receipt with the exact destination for a pending retry', async () => {
		bridge.executeCommand.mockResolvedValue({ accepted: false, reason: 'session-busy' });
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toMatchObject({
			agentSessionId: 'agent-backend',
			tabId: 'tab-auth',
		});
	});
});

describe('executeRouteDecision - busy and force', () => {
	it('leaves a busy destination alone until the session can deliver', async () => {
		const bridge = makeBridge();
		const sessions = makeSessions();
		const execute = makeExecutor({
			bridge,
			sessions,
			getProcessManager: () => ({
				get: (id) => (id === 'agent-backend-ai-tab-migrations' ? {} : undefined),
			}),
		});
		await expect(
			execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toBeInstanceOf(VoiceDispatchBusyError);
		expect(bridge.selectSession).not.toHaveBeenCalled();
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});

	it('passes explicit Force Send through to the existing command bridge', async () => {
		const bridge = makeBridge();
		const sessions = makeSessions();
		await makeExecutor({
			bridge,
			sessions,
			getProcessManager: () => ({
				get: (id) => (id === 'agent-backend-ai-tab-migrations' ? {} : undefined),
			}),
		})(makeDecision(), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
			force: true,
		});
		expect(bridge.executeCommand).toHaveBeenCalledWith(
			'agent-backend',
			'tab-auth',
			'refactor the auth middleware',
			true
		);
	});

	it('keeps a live target pending even with Force Send and persisted idle state', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({
			bridge,
			getProcessManager: () => ({
				get: (id) => (id === 'agent-backend-ai-tab-auth' ? {} : undefined),
			}),
		});
		await expect(
			execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE, force: true })
		).rejects.toBeInstanceOf(VoiceDispatchBusyError);
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});

	it('answers the same busy rule as a probe, without touching the renderer', () => {
		// A pending send asks this before each retry, so it must agree with the
		// executor: a probe that said "free" where the executor says "busy" would
		// bring back a turn walked (and a microphone cycled) on every retry.
		const probe = createDispatchTargetBusyProbe({
			getSessions: makeSessions,
			getProcessManager: () => ({
				get: (id) => (id === 'agent-backend-ai-tab-migrations' ? {} : undefined),
			}),
		});
		// Another tab of the agent is working: busy, unless Force Send skips it.
		expect(probe({ agentSessionId: 'agent-backend', tabId: 'tab-auth' })).toBe(true);
		expect(probe({ agentSessionId: 'agent-backend', tabId: 'tab-auth', force: true })).toBe(false);
		// The target tab itself is working: busy even with Force Send.
		expect(probe({ agentSessionId: 'agent-backend', tabId: 'tab-migrations', force: true })).toBe(
			true
		);
		// Nothing to ask about: the executor's own receipt decides.
		expect(probe({ agentSessionId: 'agent-missing', tabId: 'tab-auth' })).toBe(false);
	});

	it('retains a process collision as pending when it races the main-side probe', async () => {
		const bridge = makeBridge();
		bridge.executeCommand.mockResolvedValue({
			accepted: false,
			reason: 'remote-spawn-error:' + agentAlreadyRunningMessage('agent-backend-ai-tab-auth'),
		});
		await expect(
			makeExecutor({ bridge })(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE, force: true })
		).rejects.toBeInstanceOf(VoiceDispatchBusyError);
	});

	it('keeps other rejected receipts as errors', async () => {
		const bridge = makeBridge();
		bridge.executeCommand.mockResolvedValue({ accepted: false, reason: 'renderer-timeout' });
		await expect(
			makeExecutor({ bridge })(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toThrow(VoiceDispatchError);
	});

	// The renderer claimed the prompt and is still starting the turn: it owns
	// the prompt, so the session follows the tab for the reply.
	it('treats a claimed prompt that is still starting as sent', async () => {
		const bridge = makeBridge();
		bridge.executeCommand.mockResolvedValue({ accepted: true, pending: true });

		const result = await makeExecutor({ bridge })(makeDecision(), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.promptSent).toBe(true);
	});
});

describe('executeRouteDecision - new', () => {
	it('opens a tab with the prompt in one operation and names it', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		const result = await execute(makeDecision({ tabAction: 'new', tabName: 'Auth Refactor' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(bridge.newTabWithPrompt).toHaveBeenCalledWith(
			'agent-backend',
			'refactor the auth middleware'
		);
		expect(bridge.renameTab).toHaveBeenCalledWith('agent-backend', 'tab-created', 'Auth Refactor');
		expect(bridge.executeCommand).not.toHaveBeenCalled();
		expect(result).toEqual({
			agentSessionId: 'agent-backend',
			agentName: 'Backend',
			tabId: 'tab-created',
			tabName: 'Auth Refactor',
			action: 'created',
			promptSent: true,
		});
	});

	it('opens an empty tab without dispatching when there is no prompt', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		const result = await execute(makeDecision({ tabAction: 'new', prompt: '   ' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(bridge.newTab).toHaveBeenCalledWith('agent-backend');
		expect(bridge.newTabWithPrompt).not.toHaveBeenCalled();
		expect(result).toMatchObject({ action: 'created', promptSent: false });
	});

	it('fails the dispatch when the renderer does not create the tab', async () => {
		const bridge = makeBridge({
			newTabWithPrompt: vi.fn<VoiceRendererBridge['newTabWithPrompt']>(async () => ({
				success: false,
			})),
		});
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision({ tabAction: 'new' }), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toThrow(VoiceDispatchError);
	});
});

describe('executeRouteDecision - recall', () => {
	it('returns to the named tab', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		const result = await execute(makeDecision({ tabAction: 'recall', tabId: 'tab-migrations' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		// A REQUEST, not a fire-and-forget send: the renderer is the only side that
		// can tell a focus from a wake from a reopen.
		expect(bridge.focusTab).toHaveBeenCalledWith('agent-backend', 'tab-migrations');
		expect(result).toMatchObject({
			tabId: 'tab-migrations',
			tabName: 'DB Migrations',
			action: 'recalled',
			promptSent: true,
		});
	});

	it('sends to an open tab in Tab mode without bringing it to the front', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		const result = await execute(makeDecision({ tabAction: 'recall', tabId: 'tab-migrations' }), {
			roster: [],
			scope: { kind: 'agent', sessionId: 'agent-backend', tabId: 'tab-migrations' },
		});

		expect(bridge.focusTab).not.toHaveBeenCalled();
		expect(bridge.selectSession).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			tabId: 'tab-migrations',
			tabName: 'DB Migrations',
			promptSent: true,
		});
	});

	it('fails rather than guessing when the recalled tab is gone', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision({ tabAction: 'recall', tabId: 'tab-closed' }), {
				roster: [],
				scope: CONDUCTOR_SCOPE,
			})
		).rejects.toThrow(/no longer open/);
		expect(bridge.focusTab).not.toHaveBeenCalled();
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});

	it('fails when a recall arrives with no tab id', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision({ tabAction: 'recall' }), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toThrow(VoiceDispatchError);
	});

	it('lands on the tab the renderer actually landed on', async () => {
		// Waking a snooze whose conversation is already open focuses the copy that
		// exists rather than restoring a duplicate.
		const bridge = makeBridge({
			focusTab: vi.fn<VoiceRendererBridge['focusTab']>(async () => ({
				ok: true,
				tabId: 'tab-auth',
				action: 'woke',
			})),
		});
		const execute = makeExecutor({ bridge });

		const result = await execute(makeDecision({ tabAction: 'recall', tabId: 'tab-migrations' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.tabId).toBe('tab-auth');
		expect(bridge.executeCommand).toHaveBeenCalledWith(
			'agent-backend',
			'tab-auth',
			'refactor the auth middleware'
		);
	});

	it('fails rather than announcing a recall the renderer did not perform', async () => {
		const bridge = makeBridge({
			focusTab: vi.fn<VoiceRendererBridge['focusTab']>(async () => ({
				ok: false,
				reason: 'renderer-timeout',
			})),
		});
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision({ tabAction: 'recall', tabId: 'tab-migrations' }), {
				roster: [],
				scope: CONDUCTOR_SCOPE,
			})
		).rejects.toThrow(/renderer-timeout/);
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});

	it('wakes a snoozed tab rather than treating it as gone', async () => {
		const sessions = makeSessions();
		sessions[0].snoozedTabs = [
			{
				id: 'snooze-1',
				tab: createMockAITab({ id: 'tab-spike', name: 'Rate Limit Spike', createdAt: 5 }),
				unifiedIndex: 0,
				snoozedAt: 1,
				wakeAt: 999_999,
			},
		];
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, sessions });

		const result = await execute(makeDecision({ tabAction: 'recall', tabId: 'tab-spike' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(bridge.focusTab).toHaveBeenCalledWith('agent-backend', 'tab-spike');
		expect(result.action).toBe('recalled');
	});
});

// ---------------------------------------------------------------------------
// Tab state
// ---------------------------------------------------------------------------

describe('executeRouteDecision - current', () => {
	it('never treats a snoozed or closed tab as the current one', async () => {
		// The roster lists them so recall can name them. "Carry on where we were"
		// landing on a tab the user put away last week would be the worst possible
		// reading of "current".
		const sessions = [
			makeSession({
				id: 'agent-backend',
				name: 'Backend',
				activeTabId: null,
				aiTabs: [createMockAITab({ id: 'tab-open', name: 'Open', createdAt: 1 })],
				snoozedTabs: [
					{
						id: 'snooze-1',
						tab: createMockAITab({ id: 'tab-snoozed', name: 'Snoozed', createdAt: 9_000 }),
						unifiedIndex: 0,
						snoozedAt: 1,
						wakeAt: 999_999,
					},
				],
			}),
		];
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, sessions });

		const result = await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });

		expect(result.tabId).toBe('tab-open');
	});
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

describe('executeRouteDecision - idempotency', () => {
	it('replays an identical decision instead of opening a second tab', async () => {
		const bridge = makeBridge();
		const execute = createVoiceRouteExecutor({
			bridge,
			getSessions: () => makeSessions(),
			getActiveSessionId: () => null,
		});
		const decision = makeDecision({ tabAction: 'new', tabName: 'Auth Refactor' });

		const first = await execute(decision, { roster: [], scope: CONDUCTOR_SCOPE });
		const second = await execute(decision, { roster: [], scope: CONDUCTOR_SCOPE });

		expect(bridge.newTabWithPrompt).toHaveBeenCalledTimes(1);
		expect(second).toEqual(first);
	});

	it('treats a different prompt to the same tab as a new dispatch', async () => {
		const bridge = makeBridge();
		const execute = createVoiceRouteExecutor({
			bridge,
			getSessions: () => makeSessions(),
			getActiveSessionId: () => null,
		});

		await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });
		await execute(makeDecision({ prompt: 'and run the linter' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(bridge.executeCommand).toHaveBeenCalledTimes(2);
	});

	it('lets the replay window expire, because a repeat later is intent', async () => {
		const bridge = makeBridge();
		const execute = createVoiceRouteExecutor({
			bridge,
			getSessions: () => makeSessions(),
			getActiveSessionId: () => null,
			replayWindowMs: 0,
		});

		await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });
		await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });

		expect(bridge.executeCommand).toHaveBeenCalledTimes(2);
	});
});

// ---------------------------------------------------------------------------
// Quick Chat
// ---------------------------------------------------------------------------

describe('executeRouteDecision - a session bound to Quick Chat', () => {
	const QUICK_CHAT_SCOPE: VoiceScope = { kind: 'quick-chat' };

	function chatSnapshot(overrides: Partial<QuickChatSnapshot> = {}): QuickChatSnapshot {
		return {
			...EMPTY_QUICK_CHAT_SNAPSHOT,
			agentId: 'agent-backend',
			agentName: 'Backend',
			...overrides,
		};
	}

	/** A message the user sent, as the engine lists it at one point of its route. */
	function sent(route: Partial<QuickChatRoute> = {}, text = 'what day is today'): QuickChatMessage {
		return {
			id: 'm1',
			role: 'user',
			text,
			timestamp: 0,
			route: {
				status: 'running',
				tabId: 'tab-quick',
				tabName: null,
				origin: 'new',
				tabOpen: true,
				since: 0,
				...route,
			},
		};
	}

	/**
	 * A Quick Chat whose `send` answers `result`. `push` is the engine announcing
	 * a later state of the chat, the way a message's route arrives after `send`
	 * has returned.
	 */
	function makeQuickChat(options: { result?: QuickChatCommandResult } = {}) {
		const result = options.result ?? {
			ok: true,
			snapshot: chatSnapshot({ messages: [sent()] }),
		};
		let current = chatSnapshot();
		const listeners = new Set<(snapshot: QuickChatSnapshot) => void>();
		return {
			showForVoice: vi.fn(() => 'window-quick'),
			getStatus: vi.fn(() => ({ snapshot: current }) as QuickChatStatus),
			runCommand: vi.fn<QuickChatVoiceHost['runCommand']>(async () => {
				current = result.snapshot;
				return result;
			}),
			onSnapshot: vi.fn<QuickChatVoiceHost['onSnapshot']>((listener) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			}),
			push(next: QuickChatSnapshot) {
				current = next;
				for (const listener of [...listeners]) listener(next);
			},
			listening: () => listeners.size,
		};
	}

	/** A `send` that returns while a tab is still being found for the message. */
	const SEARCHING: QuickChatCommandResult = {
		ok: true,
		snapshot: chatSnapshot({
			messages: [sent({ status: 'searching', tabId: null, origin: null })],
		}),
	};

	function makeQuickChatExecutor(
		bridge: VoiceRendererBridge,
		quickChat: QuickChatVoiceHost | null
	) {
		return createVoiceRouteExecutor({
			bridge,
			getSessions: () => makeSessions(),
			getActiveSessionId: () => 'agent-frontend',
			getQuickChat: () => quickChat,
		});
	}

	it('sends through Quick Chat and never touches a remote:* channel', async () => {
		const bridge = makeBridge();
		const quickChat = makeQuickChat();
		const execute = makeQuickChatExecutor(bridge, quickChat);

		const result = await execute(quickChatScopeDecision('what day is today'), {
			roster: [],
			scope: QUICK_CHAT_SCOPE,
		});

		expect(quickChat.runCommand).toHaveBeenCalledWith({ type: 'send', text: 'what day is today' });
		// A hidden tab must stay hidden and the main window must stay where it is.
		expect(bridge.selectSession).not.toHaveBeenCalled();
		expect(bridge.focusTab).not.toHaveBeenCalled();
		expect(bridge.executeCommand).not.toHaveBeenCalled();
		expect(bridge.newTabWithPrompt).not.toHaveBeenCalled();
		// The address the reply is followed on is the one this message was routed to.
		expect(result).toEqual({
			agentSessionId: 'agent-backend',
			agentName: 'Backend',
			tabId: 'tab-quick',
			tabName: 'Quick Chat',
			action: 'created',
			promptSent: true,
		});
		// Nothing is left following the chat once the route is known.
		expect(quickChat.listening()).toBe(0);
	});

	it("reports a message routed to an existing tab as recalled, under that tab's name", async () => {
		const quickChat = makeQuickChat({
			result: {
				ok: true,
				snapshot: chatSnapshot({
					messages: [
						sent({ origin: 'open', tabId: 'tab-ci', tabName: 'CI Build' }, 'and tomorrow'),
					],
				}),
			},
		});
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		const result = await execute(quickChatScopeDecision('and tomorrow'), {
			roster: [],
			scope: QUICK_CHAT_SCOPE,
		});

		expect(result).toMatchObject({ action: 'recalled', tabId: 'tab-ci', tabName: 'CI Build' });
	});

	it('waits for the route when send returns while a tab is still being found', async () => {
		const quickChat = makeQuickChat({ result: SEARCHING });
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		let settled = false;
		const attempt = execute(quickChatScopeDecision('what day is today'), {
			roster: [],
			scope: QUICK_CHAT_SCOPE,
		}).finally(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(quickChat.listening()).toBe(1));
		// No tab yet, so there is no address to follow a reply on.
		expect(settled).toBe(false);

		quickChat.push(chatSnapshot({ messages: [sent({ tabId: 'tab-found', origin: 'reopened' })] }));

		await expect(attempt).resolves.toMatchObject({ tabId: 'tab-found', action: 'recalled' });
		expect(quickChat.listening()).toBe(0);
	});

	it('waits out the queue: a tab answering an earlier message is not this reply', async () => {
		const quickChat = makeQuickChat({ result: SEARCHING });
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		let settled = false;
		const attempt = execute(quickChatScopeDecision('what day is today'), {
			roster: [],
			scope: QUICK_CHAT_SCOPE,
		}).finally(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(quickChat.listening()).toBe(1));

		quickChat.push(
			chatSnapshot({ messages: [sent({ status: 'queued', tabId: 'tab-busy', origin: 'open' })] })
		);
		await Promise.resolve();
		expect(settled).toBe(false);

		quickChat.push(
			chatSnapshot({ messages: [sent({ status: 'running', tabId: 'tab-busy', origin: 'open' })] })
		);
		await expect(attempt).resolves.toMatchObject({ tabId: 'tab-busy' });
	});

	it('sends an identical sentence twice: answering twice is not a retry', async () => {
		const quickChat = makeQuickChat({
			result: { ok: true, snapshot: chatSnapshot({ messages: [sent({}, 'yes')] }) },
		});
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		await execute(quickChatScopeDecision('yes'), { roster: [], scope: QUICK_CHAT_SCOPE });
		await execute(quickChatScopeDecision('yes'), { roster: [], scope: QUICK_CHAT_SCOPE });

		expect(quickChat.runCommand).toHaveBeenCalledTimes(2);
	});

	it('fails with the sentence Quick Chat gave when it refuses the message', async () => {
		const quickChat = makeQuickChat({
			result: {
				ok: false,
				error: 'No agent to chat with. Create an agent first.',
				snapshot: chatSnapshot({ agentId: null, agentName: null }),
			},
		});
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		const attempt = execute(quickChatScopeDecision('one more thing'), {
			roster: [],
			scope: QUICK_CHAT_SCOPE,
		});

		await expect(attempt).rejects.toBeInstanceOf(VoiceDispatchError);
		await expect(attempt).rejects.toThrow(/No agent to chat with/);
	});

	it("fails with the engine's reason when no tab could be opened for the message", async () => {
		const quickChat = makeQuickChat({ result: SEARCHING });
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		const attempt = execute(quickChatScopeDecision('what day is today'), {
			roster: [],
			scope: QUICK_CHAT_SCOPE,
		});
		await vi.waitFor(() => expect(quickChat.listening()).toBe(1));
		quickChat.push(
			chatSnapshot({
				messages: [
					sent({ status: 'failed', tabId: null, origin: null }),
					{
						id: 'm1-error',
						role: 'error',
						text: 'Could not open a tab on this agent',
						timestamp: 0,
					},
				],
			})
		);

		await expect(attempt).rejects.toBeInstanceOf(VoiceDispatchError);
		await expect(attempt).rejects.toThrow(/Could not open a tab on this agent/);
		expect(quickChat.listening()).toBe(0);
	});

	it('fails when the message is withdrawn, or the chat is replaced, before it runs', async () => {
		const withdrawn = makeQuickChat({ result: SEARCHING });
		const first = makeQuickChatExecutor(makeBridge(), withdrawn)(
			quickChatScopeDecision('what day is today'),
			{ roster: [], scope: QUICK_CHAT_SCOPE }
		);
		await vi.waitFor(() => expect(withdrawn.listening()).toBe(1));
		withdrawn.push(chatSnapshot({ messages: [sent({ status: 'cancelled', tabId: null })] }));
		await expect(first).rejects.toThrow(/withdrawn/);

		const replaced = makeQuickChat({ result: SEARCHING });
		const second = makeQuickChatExecutor(makeBridge(), replaced)(
			quickChatScopeDecision('what day is today'),
			{ roster: [], scope: QUICK_CHAT_SCOPE }
		);
		await vi.waitFor(() => expect(replaced.listening()).toBe(1));
		// A new chat: the message is no longer in the conversation.
		replaced.push(chatSnapshot({ messages: [] }));
		await expect(second).rejects.toThrow(/started a new chat/);
	});

	it('fails when Quick Chat does not list the message, so no reply is waited for', async () => {
		const quickChat = makeQuickChat({ result: { ok: true, snapshot: chatSnapshot() } });
		const execute = makeQuickChatExecutor(makeBridge(), quickChat);

		await expect(
			execute(quickChatScopeDecision('hello'), { roster: [], scope: QUICK_CHAT_SCOPE })
		).rejects.toThrow(/did not list it/);
	});

	it('gives up on a message that never leaves searching, and on one queued too long', async () => {
		const stuck = makeQuickChat({ result: SEARCHING });
		await expect(
			dispatchToQuickChat('what day is today', stuck, { routeTimeoutMs: 10 })
		).rejects.toThrow(/did not find a tab/);
		expect(stuck.listening()).toBe(0);

		const queued = makeQuickChat({
			result: {
				ok: true,
				snapshot: chatSnapshot({
					messages: [sent({ status: 'queued', tabId: 'tab-busy', origin: 'open' })],
				}),
			},
		});
		// The queue has its own budget: the short search budget does not end it.
		await expect(
			dispatchToQuickChat('what day is today', queued, {
				routeTimeoutMs: 5_000,
				queueTimeoutMs: 10,
			})
		).rejects.toThrow(/still answering an earlier message/);
		expect(queued.listening()).toBe(0);
	});

	it('fails by name when there is no Quick Chat to send to', async () => {
		const bridge = makeBridge();
		const execute = makeQuickChatExecutor(bridge, null);

		await expect(
			execute(quickChatScopeDecision('hello'), { roster: [], scope: QUICK_CHAT_SCOPE })
		).rejects.toThrow(/Quick Chat is turned off/);
		// Never falls back to the ordinary path, which would land the sentence on
		// whichever agent the desktop is showing.
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Clarifications
// ---------------------------------------------------------------------------

describe('executeRouteDecision - clarifications', () => {
	it('refuses to dispatch a question', async () => {
		// Reaching the executor with one means a caller skipped the guard, and
		// dispatching it would send the user their own half-finished request.
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision({ clarify: 'Backend or Frontend?' }), {
				roster: [],
				scope: CONDUCTOR_SCOPE,
			})
		).rejects.toThrow(/question, not a dispatch/);
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

describe('executeRouteDecision - target resolution', () => {
	it('fails when the targeted agent closed while the decision was in flight', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, sessions: [] });

		await expect(execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE })).rejects.toThrow(
			/no longer running/
		);
	});

	it('sends a conductor decision to the session scope agent', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, activeSessionId: 'agent-backend' });

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: { kind: 'agent', sessionId: 'agent-frontend' },
		});

		// The bound scope outranks whichever agent the desktop happens to show.
		expect(result.agentSessionId).toBe('agent-frontend');
	});

	it('falls back to the active desktop agent for an unscoped conductor decision', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, activeSessionId: 'agent-frontend' });

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.agentSessionId).toBe('agent-frontend');
	});

	it('prefers the default agent over the agent on screen for an unscoped conductor decision', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({
			bridge,
			activeSessionId: 'agent-frontend',
			defaultSessionId: 'agent-backend',
		});

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.agentSessionId).toBe('agent-backend');
	});

	it('uses the default agent when several are open and none is on screen', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, defaultSessionId: 'agent-frontend' });

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.agentSessionId).toBe('agent-frontend');
	});

	it('keeps the bound scope agent ahead of the default agent', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, defaultSessionId: 'agent-backend' });

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: { kind: 'agent', sessionId: 'agent-frontend' },
		});

		expect(result.agentSessionId).toBe('agent-frontend');
	});

	it('never lets the default agent override an agent the Brain named', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, defaultSessionId: 'agent-frontend' });

		const result = await execute(makeDecision(), { roster: [], scope: CONDUCTOR_SCOPE });

		expect(result.agentSessionId).toBe('agent-backend');
	});

	it('ignores a default agent that no longer exists and falls back to the agent on screen', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({
			bridge,
			activeSessionId: 'agent-frontend',
			defaultSessionId: 'agent-deleted',
		});

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.agentSessionId).toBe('agent-frontend');
	});

	it('uses the only agent there is', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, sessions: [makeSessions()[1]] });

		const result = await execute(makeDecision({ target: 'conductor' }), {
			roster: [],
			scope: CONDUCTOR_SCOPE,
		});

		expect(result.agentSessionId).toBe('agent-frontend');
	});

	it('refuses to guess between several agents with nothing active', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge });

		await expect(
			execute(makeDecision({ target: 'conductor' }), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toThrow(VoiceDispatchError);
		expect(bridge.executeCommand).not.toHaveBeenCalled();
	});

	it('reports having no agents at all distinctly', async () => {
		const bridge = makeBridge();
		const execute = makeExecutor({ bridge, sessions: [] });

		await expect(
			execute(makeDecision({ target: 'conductor' }), { roster: [], scope: CONDUCTOR_SCOPE })
		).rejects.toThrow(/No agents are open/);
	});
});

// ---------------------------------------------------------------------------
// Renderer bridge
// ---------------------------------------------------------------------------

describe('createRendererVoiceBridge', () => {
	const send = vi.fn();
	const show = vi.fn();
	const win = {
		webContents: { send },
		isMinimized: () => false,
		restore: vi.fn(),
		show,
	} as never;

	beforeEach(() => {
		send.mockClear();
		vi.mocked(requestFromRenderer).mockReset();
		vi.mocked(requestRemoteCommandReceipt).mockReset();
	});

	it('focuses and renames over the existing remote channels', () => {
		const bridge = createRendererVoiceBridge(() => win);

		bridge.selectSession('agent-1', 'tab-1');
		bridge.renameTab('agent-1', 'tab-1', 'Auth Refactor');

		expect(send).toHaveBeenNthCalledWith(1, 'remote:selectSession', 'agent-1', 'tab-1');
		expect(send).toHaveBeenNthCalledWith(
			2,
			'remote:renameTab',
			'agent-1',
			'tab-1',
			'Auth Refactor'
		);
	});

	it('creates a tab with a prompt atomically, leaving room for the response channel', async () => {
		vi.mocked(requestFromRenderer).mockResolvedValue({ success: true, tabId: 'tab-9' });
		const bridge = createRendererVoiceBridge(() => win);

		const result = await bridge.newTabWithPrompt('agent-1', 'do the thing');

		expect(result).toEqual({ success: true, tabId: 'tab-9' });
		const [, channel, options] = vi.mocked(requestFromRenderer).mock.calls[0];
		expect(channel).toBe('remote:newAITabWithPrompt');
		// `background` is deliberately omitted so the response channel lands in
		// its slot AND the new tab takes focus.
		expect(options.args).toEqual(['agent-1', 'do the thing']);
	});

	// Named, never positional: a hand-counted slot list missed `mentionRouting`,
	// so the receipt channel landed in it and every voice send that ran was
	// reported as "not delivered (renderer-timeout)".
	it('sends the prompt by name and leaves the slot order to the receipt module', async () => {
		vi.mocked(requestRemoteCommandReceipt).mockResolvedValue({ accepted: true });
		const bridge = createRendererVoiceBridge(() => win);

		await bridge.executeCommand('agent-1', 'tab-1', 'do the thing');

		const [target, request] = vi.mocked(requestRemoteCommandReceipt).mock.calls[0];
		expect(target).toBe(win);
		expect(request).toEqual({
			sessionId: 'agent-1',
			command: 'do the thing',
			inputMode: 'ai',
			tabId: 'tab-1',
			force: false,
			background: false,
		});
	});

	// A voice session holds the turn open for the reply, so it waits for the
	// real outcome of a claimed prompt instead of stopping at a handover. The
	// 3s wait this replaced ended the session on a prompt that went on to run.
	it('waits out a slow turn start for the real outcome', async () => {
		vi.mocked(requestRemoteCommandReceipt).mockResolvedValue({ accepted: true });
		const bridge = createRendererVoiceBridge(() => win);

		await bridge.executeCommand('agent-1', 'tab-1', 'do the thing');

		const [, , options] = vi.mocked(requestRemoteCommandReceipt).mock.calls[0];
		// Longer than a spawn held behind a synopsis writer (60s wait + 5s kill).
		expect(options.outcomeTimeoutMs).toBeGreaterThan(65_000);
	});

	it('reads the tab id out of a new-tab reply', async () => {
		vi.mocked(requestFromRenderer).mockResolvedValue({ tabId: 'tab-3' });
		const bridge = createRendererVoiceBridge(() => win);

		await expect(bridge.newTab('agent-1')).resolves.toBe('tab-3');
	});

	it('classifies a missing renderer as a dispatch failure', () => {
		const bridge = createRendererVoiceBridge(() => null);

		expect(() => bridge.selectSession('agent-1')).toThrow(VoiceDispatchError);
	});

	it('asks the renderer to focus a tab and reads back what that took', async () => {
		vi.mocked(requestFromRenderer).mockResolvedValue({
			ok: true,
			tabId: 'tab-1',
			action: 'woke',
		});
		const bridge = createRendererVoiceBridge(() => win);

		const result = await bridge.focusTab('agent-1', 'tab-1');

		const [, channel, options] = vi.mocked(requestFromRenderer).mock.calls[0];
		expect(channel).toBe('remote:focusAiTab');
		expect(options.args).toEqual(['agent-1', 'tab-1']);
		expect(result).toEqual({ ok: true, tabId: 'tab-1', action: 'woke' });
	});

	it('treats a malformed focus reply as a failure rather than a success', async () => {
		vi.mocked(requestFromRenderer).mockResolvedValue({ ok: true });
		const bridge = createRendererVoiceBridge(() => win);

		await bridge.focusTab('agent-1', 'tab-1');

		// The parser runs inside `requestFromRenderer`, which is mocked here, so it
		// is exercised directly: a truthy-looking reply must not become an `ok`.
		const [, , options] = vi.mocked(requestFromRenderer).mock.calls[0];
		expect(options.parse!({ ok: 'yes' })).toMatchObject({ ok: false });
		expect(options.parse!('sure')).toMatchObject({ ok: false, reason: 'malformed-result' });
		expect(options.fallback).toMatchObject({ ok: false, reason: 'renderer-timeout' });
	});

	// -- Multi-window --------------------------------------------------------

	describe('multi-window', () => {
		function makeWindow(label: string) {
			return {
				label,
				webContents: { send: vi.fn() },
				isMinimized: () => false,
				restore: vi.fn(),
				show: vi.fn(),
			};
		}

		it('dispatches into the window that owns the agent, not whichever is main', () => {
			// Agent ownership is per window while `activeSessionId` is global, so
			// dispatching to "main" would activate an agent that window does not own.
			const main = makeWindow('main');
			const secondary = makeWindow('secondary');
			const bridge = createRendererVoiceBridge(
				() => main as never,
				(sessionId) => (sessionId === 'agent-2' ? (secondary as never) : null)
			);

			bridge.selectSession('agent-2', 'tab-1');

			expect(secondary.webContents.send).toHaveBeenCalledWith(
				'remote:selectSession',
				'agent-2',
				'tab-1'
			);
			expect(main.webContents.send).not.toHaveBeenCalled();
		});

		it('raises the owning window: a dispatch behind another window did nothing', () => {
			const secondary = makeWindow('secondary');
			secondary.isMinimized = () => true;
			const bridge = createRendererVoiceBridge(
				() => null,
				() => secondary as never
			);

			bridge.selectSession('agent-2', 'tab-1');

			expect(secondary.restore).toHaveBeenCalled();
			expect(secondary.show).toHaveBeenCalled();
		});

		it('falls back to the main window when no window claims the agent', () => {
			const main = makeWindow('main');
			const bridge = createRendererVoiceBridge(
				() => main as never,
				() => null
			);

			bridge.selectSession('agent-2', 'tab-1');

			expect(main.webContents.send).toHaveBeenCalled();
		});
	});
});
