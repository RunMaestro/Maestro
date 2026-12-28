/**
 * Tests for BroadcastService
 *
 * The BroadcastService is the core of desktop → web synchronization.
 * When ANYTHING changes on the desktop, it must be broadcast to all
 * connected web clients instantly. This is the "remote control" contract.
 *
 * Sync events that MUST work:
 * - Theme changes
 * - Session state changes (idle, busy, error, connecting)
 * - Session added/removed
 * - Active session changed
 * - Tab changes (new tab, close tab, switch tab)
 * - AutoRun state changes
 * - User input from desktop
 * - Session output
 * - Custom commands updates
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';
import {
	BRIDGE_REPLAY_MAX_BYTES,
	BroadcastService,
	LEGACY_BROADCAST_MAX_FRAME_BYTES,
	RESUME_GRACE_WINDOW_MS,
	type WebClientInfo,
	type SessionBroadcastData,
	type AITabData,
	type AutoRunState,
} from '../../../../main/web-server/services/broadcastService';
import type { Theme } from '../../../../shared/theme-types';

import { createMockTheme } from '../../../helpers/mockTheme';
import { WEB_CLIENT_MAX_BUFFERED_BYTES } from '../../../../main/web-server/services/socket-send';
import {
	buildSparseSessionDeltaPair,
	mergeSessionPersistenceChanges,
} from '../../../../shared/sessionPersistenceMerge';

/**
 * Create a mock WebSocket client
 */
function createMockClient(
	id: string,
	options?: {
		readyState?: number;
		subscribedSessionId?: string;
	}
): WebClientInfo {
	return {
		id,
		connectedAt: Date.now(),
		subscribedSessionId: options?.subscribedSessionId,
		socket: {
			readyState: options?.readyState ?? WebSocket.OPEN,
			send: vi.fn(),
			bufferedAmount: 0,
			close: vi.fn(),
			terminate: vi.fn(),
			once: vi.fn(),
		} as unknown as WebSocket,
	};
}

/**
 * Create a mock theme
 */

/**
 * Create mock session data
 */
function createMockSession(id: string = 'session-1'): SessionBroadcastData {
	return {
		id,
		name: 'Test Session',
		toolType: 'claude-code',
		state: 'idle',
		inputMode: 'ai',
		cwd: '/test/path',
	};
}

/**
 * Create mock AI tab data
 */
function createMockTab(id: string = 'tab-1'): AITabData {
	return {
		id,
		agentSessionId: null,
		name: 'Tab 1',
		starred: false,
		inputValue: '',
		createdAt: Date.now(),
		state: 'idle',
	};
}

describe('BroadcastService', () => {
	let service: BroadcastService;
	let clients: Map<string, WebClientInfo>;

	beforeEach(() => {
		service = new BroadcastService();
		clients = new Map();
		service.setGetWebClientsCallback(() => clients);
	});

	it('disconnects only a backlogged peer, preserves replay, and keeps live output flowing', () => {
		vi.useFakeTimers();
		try {
			const slow = createMockClient('slow');
			const healthy = createMockClient('healthy');
			Object.defineProperty(slow.socket, 'bufferedAmount', {
				value: WEB_CLIENT_MAX_BUFFERED_BYTES,
			});
			clients.set(slow.id, slow);
			clients.set(healthy.id, healthy);
			service.broadcastToAll({ type: 'session_output', data: 'first' });
			service.broadcastToAll({ type: 'session_output', data: 'second' });
			expect(slow.socket.send).not.toHaveBeenCalled();
			expect(slow.socket.close).toHaveBeenCalledWith(1013, expect.any(String));
			expect(
				vi.mocked(healthy.socket.send).mock.calls.map(([data]) => JSON.parse(String(data)).data)
			).toEqual(['first', 'second']);
			expect(
				service.resumeBridgeClient(service.bridgeEpoch, 0)?.map((data) => JSON.parse(data).data)
			).toEqual(['first', 'second']);
			vi.advanceTimersByTime(1000);
			expect(slow.socket.terminate).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('isolates a synchronous transport failure from healthy subscribers', () => {
		vi.useFakeTimers();
		try {
			const broken = createMockClient('broken');
			const healthy = createMockClient('healthy');
			vi.mocked(broken.socket.send).mockImplementation(() => {
				throw new Error('Socket failed');
			});
			clients.set(broken.id, broken);
			clients.set(healthy.id, healthy);
			service.broadcastToAll({ type: 'session_output', data: 'still running' });
			expect(JSON.parse(String(vi.mocked(healthy.socket.send).mock.calls[0][0])).data).toBe(
				'still running'
			);
		} finally {
			vi.clearAllTimers();
			vi.useRealTimers();
		}
	});

	describe('Core Broadcasting', () => {
		it('should not broadcast when no callback is set', () => {
			const freshService = new BroadcastService();
			// Should not throw, just return silently
			expect(() => freshService.broadcastThemeChange(createMockTheme())).not.toThrow();
		});

		it('should not broadcast when no clients are connected', () => {
			service.broadcastThemeChange(createMockTheme());
			// No clients, so no send calls
			expect(clients.size).toBe(0);
		});

		it('should broadcast to all connected clients with OPEN state', () => {
			const client1 = createMockClient('client-1');
			const client2 = createMockClient('client-2');
			clients.set('client-1', client1);
			clients.set('client-2', client2);

			service.broadcastThemeChange(createMockTheme());

			expect(client1.socket.send).toHaveBeenCalledTimes(1);
			expect(client2.socket.send).toHaveBeenCalledTimes(1);
		});

		it('should NOT broadcast to clients with non-OPEN state', () => {
			const openClient = createMockClient('open', { readyState: WebSocket.OPEN });
			const closingClient = createMockClient('closing', { readyState: WebSocket.CLOSING });
			const closedClient = createMockClient('closed', { readyState: WebSocket.CLOSED });
			const connectingClient = createMockClient('connecting', { readyState: WebSocket.CONNECTING });

			clients.set('open', openClient);
			clients.set('closing', closingClient);
			clients.set('closed', closedClient);
			clients.set('connecting', connectingClient);

			service.broadcastThemeChange(createMockTheme());

			expect(openClient.socket.send).toHaveBeenCalledTimes(1);
			expect(closingClient.socket.send).not.toHaveBeenCalled();
			expect(closedClient.socket.send).not.toHaveBeenCalled();
			expect(connectingClient.socket.send).not.toHaveBeenCalled();
		});

		it('should include timestamp in all broadcast messages', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const beforeTime = Date.now();
			service.broadcastThemeChange(createMockTheme());
			const afterTime = Date.now();

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.timestamp).toBeGreaterThanOrEqual(beforeTime);
			expect(sentData.timestamp).toBeLessThanOrEqual(afterTime);
		});
	});

	describe('Theme Sync (Desktop → Web)', () => {
		it('should broadcast theme change with correct type and theme data', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const theme = createMockTheme({ id: 'monokai', name: 'Monokai' });
			service.broadcastThemeChange(theme);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('theme');
			expect(sentData.theme).toEqual(theme);
			expect(sentData.theme.id).toBe('monokai');
			expect(sentData.theme.name).toBe('Monokai');
		});

		it('should broadcast theme to ALL clients regardless of session subscription', () => {
			const dashboardClient = createMockClient('dashboard');
			const sessionClient = createMockClient('session', { subscribedSessionId: 'session-1' });
			clients.set('dashboard', dashboardClient);
			clients.set('session', sessionClient);

			service.broadcastThemeChange(createMockTheme());

			expect(dashboardClient.socket.send).toHaveBeenCalledTimes(1);
			expect(sessionClient.socket.send).toHaveBeenCalledTimes(1);
		});
	});

	describe('Bionify Reading Mode Sync (Desktop → Web)', () => {
		it('should broadcast bionify reading mode changes with the correct payload', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastBionifyReadingModeChange(true);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('bionify_reading_mode');
			expect(sentData.enabled).toBe(true);
		});
	});

	describe('Session State Sync (Desktop → Web)', () => {
		it('should broadcast session state change', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastSessionStateChange('session-1', 'busy', {
				name: 'My Session',
				toolType: 'claude-code',
				inputMode: 'ai',
			});

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('session_state_change');
			expect(sentData.sessionId).toBe('session-1');
			expect(sentData.state).toBe('busy');
			expect(sentData.name).toBe('My Session');
			expect(sentData.toolType).toBe('claude-code');
			expect(sentData.inputMode).toBe('ai');
		});

		it('should broadcast session added', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const session = createMockSession('new-session');
			service.broadcastSessionAdded(session);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('session_added');
			expect(sentData.session).toEqual(session);
		});

		it('should broadcast session removed', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastSessionRemoved('deleted-session');

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('session_removed');
			expect(sentData.sessionId).toBe('deleted-session');
		});

		it('should broadcast sessions list for bulk sync', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const sessions = [createMockSession('session-1'), createMockSession('session-2')];
			service.broadcastSessionsList(sessions);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('sessions_list');
			expect(sentData.sessions).toHaveLength(2);
		});

		it('should broadcast active session change', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastActiveSessionChange('session-2');

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('active_session_changed');
			expect(sentData.sessionId).toBe('session-2');
		});
	});

	describe('Tab Sync (Desktop → Web)', () => {
		it('should broadcast tab changes with all tab data', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const tabs = [createMockTab('tab-1'), createMockTab('tab-2')];
			service.broadcastTabsChange('session-1', tabs, 'tab-2', true);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('tabs_changed');
			expect(sentData.sessionId).toBe('session-1');
			expect(sentData.aiTabs).toHaveLength(2);
			expect(sentData.activeTabId).toBe('tab-2');
			expect(sentData.activeTabChanged).toBe(true);
		});
	});

	describe('AutoRun Sync (Desktop → Web)', () => {
		it('should broadcast AutoRun state when started', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const state: AutoRunState = {
				isRunning: true,
				totalTasks: 5,
				completedTasks: 0,
				currentTaskIndex: 0,
			};
			service.broadcastAutoRunState('session-1', state);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('autorun_state');
			expect(sentData.sessionId).toBe('session-1');
			expect(sentData.state.isRunning).toBe(true);
			expect(sentData.state.totalTasks).toBe(5);
		});

		it('should broadcast AutoRun progress updates', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const state: AutoRunState = {
				isRunning: true,
				totalTasks: 5,
				completedTasks: 3,
				currentTaskIndex: 3,
			};
			service.broadcastAutoRunState('session-1', state);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.state.completedTasks).toBe(3);
		});

		it('should broadcast AutoRun stopped (null state)', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastAutoRunState('session-1', null);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('autorun_state');
			expect(sentData.state).toBeNull();
		});
	});

	describe('User Input Sync (Desktop → Web)', () => {
		it('should broadcast user input from desktop to subscribed clients', () => {
			const subscribedClient = createMockClient('subscribed', { subscribedSessionId: 'session-1' });
			const otherClient = createMockClient('other', { subscribedSessionId: 'session-2' });
			const dashboardClient = createMockClient('dashboard'); // No subscription = receives all
			clients.set('subscribed', subscribedClient);
			clients.set('other', otherClient);
			clients.set('dashboard', dashboardClient);

			service.broadcastUserInput('session-1', 'hello world', 'ai');

			// Subscribed to session-1: should receive
			expect(subscribedClient.socket.send).toHaveBeenCalledTimes(1);
			// Subscribed to session-2: should NOT receive
			expect(otherClient.socket.send).not.toHaveBeenCalled();
			// Dashboard (no subscription): should receive
			expect(dashboardClient.socket.send).toHaveBeenCalledTimes(1);

			const sentData = JSON.parse((subscribedClient.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('user_input');
			expect(sentData.sessionId).toBe('session-1');
			expect(sentData.command).toBe('hello world');
			expect(sentData.inputMode).toBe('ai');
		});

		it('should broadcast terminal input correctly', () => {
			const client = createMockClient('client-1', { subscribedSessionId: 'session-1' });
			clients.set('client-1', client);

			service.broadcastUserInput('session-1', 'ls -la', 'terminal');

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.inputMode).toBe('terminal');
		});
	});

	describe('Custom Commands Sync (Desktop → Web)', () => {
		it('should broadcast custom commands updates', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			const commands = [
				{ id: '1', command: '/commit', description: 'Commit changes', prompt: 'commit' },
				{ id: '2', command: '/test', description: 'Run tests', prompt: 'test' },
			];
			service.broadcastCustomCommands(commands);

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('custom_commands');
			expect(sentData.commands).toHaveLength(2);
		});
	});

	describe('Session Live/Offline Status', () => {
		it('should broadcast session live status', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastSessionLive('session-1', 'claude-session-abc');

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('session_live');
			expect(sentData.sessionId).toBe('session-1');
			expect(sentData.agentSessionId).toBe('claude-session-abc');
		});

		it('should broadcast session offline status', () => {
			const client = createMockClient('client-1');
			clients.set('client-1', client);

			service.broadcastSessionOffline('session-1');

			const sentData = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(sentData.type).toBe('session_offline');
			expect(sentData.sessionId).toBe('session-1');
		});
	});

	describe('Session-Specific Broadcasting', () => {
		it('should only send to clients subscribed to the specific session', () => {
			const session1Client = createMockClient('s1', { subscribedSessionId: 'session-1' });
			const session2Client = createMockClient('s2', { subscribedSessionId: 'session-2' });
			clients.set('s1', session1Client);
			clients.set('s2', session2Client);

			service.broadcastToSession('session-1', { type: 'test', data: 'for session 1' });

			expect(session1Client.socket.send).toHaveBeenCalledTimes(1);
			expect(session2Client.socket.send).not.toHaveBeenCalled();
		});

		it('should send to unsubscribed clients (dashboard view)', () => {
			const dashboardClient = createMockClient('dashboard'); // No subscribedSessionId
			const sessionClient = createMockClient('session', { subscribedSessionId: 'session-1' });
			clients.set('dashboard', dashboardClient);
			clients.set('session', sessionClient);

			service.broadcastToSession('session-1', { type: 'test' });

			// Dashboard gets all session messages
			expect(dashboardClient.socket.send).toHaveBeenCalledTimes(1);
			expect(sessionClient.socket.send).toHaveBeenCalledTimes(1);
		});

		it('keeps private interactions away from dashboards, other sessions, and revoked clients', () => {
			const owner = createMockClient('owner', { subscribedSessionId: 'session-1' });
			const other = createMockClient('other', { subscribedSessionId: 'session-2' });
			const dashboard = createMockClient('dashboard');
			const revoked = createMockClient('revoked', { subscribedSessionId: 'session-1' });
			revoked.isAuthorized = () => false;
			clients.set('owner', owner);
			clients.set('other', other);
			clients.set('dashboard', dashboard);
			clients.set('revoked', revoked);

			expect(service.broadcastToSubscribers('session-1', { type: 'private' })).toBe(true);
			expect(owner.socket.send).toHaveBeenCalledTimes(1);
			expect(other.socket.send).not.toHaveBeenCalled();
			expect(dashboard.socket.send).not.toHaveBeenCalled();
			expect(revoked.socket.send).not.toHaveBeenCalled();
			expect(service.isClientSubscribed('owner', 'session-1')).toBe(true);
			expect(service.isClientSubscribed('owner', 'session-2')).toBe(false);
			expect(service.isClientSubscribed('revoked', 'session-1')).toBe(false);
		});
	});

	describe('Concurrent Client Handling', () => {
		it('should handle many concurrent clients', () => {
			// Simulate 100 connected clients
			for (let i = 0; i < 100; i++) {
				clients.set(`client-${i}`, createMockClient(`client-${i}`));
			}

			service.broadcastThemeChange(createMockTheme());

			// All 100 clients should receive the message
			let sentCount = 0;
			for (const client of clients.values()) {
				if ((client.socket.send as any).mock.calls.length > 0) {
					sentCount++;
				}
			}
			expect(sentCount).toBe(100);
		});

		it('should handle mixed client states', () => {
			// 50 open, 25 closing, 25 closed
			for (let i = 0; i < 50; i++) {
				clients.set(`open-${i}`, createMockClient(`open-${i}`, { readyState: WebSocket.OPEN }));
			}
			for (let i = 0; i < 25; i++) {
				clients.set(
					`closing-${i}`,
					createMockClient(`closing-${i}`, { readyState: WebSocket.CLOSING })
				);
			}
			for (let i = 0; i < 25; i++) {
				clients.set(
					`closed-${i}`,
					createMockClient(`closed-${i}`, { readyState: WebSocket.CLOSED })
				);
			}

			service.broadcastThemeChange(createMockTheme());

			let openSent = 0;
			let closingSent = 0;
			let closedSent = 0;

			for (const [id, client] of clients.entries()) {
				const wasSent = (client.socket.send as any).mock.calls.length > 0;
				if (id.startsWith('open-') && wasSent) openSent++;
				if (id.startsWith('closing-') && wasSent) closingSent++;
				if (id.startsWith('closed-') && wasSent) closedSent++;
			}

			expect(openSent).toBe(50);
			expect(closingSent).toBe(0);
			expect(closedSent).toBe(0);
		});
	});
});

describe('BroadcastService bridge resume (seq stamping + replay)', () => {
	let service: BroadcastService;
	let clients: Map<string, WebClientInfo>;

	beforeEach(() => {
		service = new BroadcastService();
		clients = new Map();
		service.setGetWebClientsCallback(() => clients);
	});

	it('stamps every broadcast frame with an increasing seq', () => {
		const client = createMockClient('client-1');
		clients.set('client-1', client);
		expect(service.getBridgeSeq()).toBe(0);

		service.broadcastToAll({ type: 'a' });
		service.broadcastToSession('session-1', { type: 'b' });

		const seqs = (client.socket.send as any).mock.calls.map(
			(call: any[]) => JSON.parse(call[0]).seq
		);
		expect(seqs).toEqual([1, 2]);
		// What a client connecting now is told to resume from.
		expect(service.getBridgeSeq()).toBe(2);
	});

	it('replays exactly the frames after lastSeq for the same server run', () => {
		service.noteClientConnected();
		service.broadcastToAll({ type: 'a' });
		service.broadcastToAll({ type: 'b' });
		service.broadcastToAll({ type: 'c' });

		const replay = service.resumeBridgeClient(service.bridgeEpoch, 1);
		expect(replay?.map((f) => JSON.parse(f).type)).toEqual(['b', 'c']);
		// Nothing missed is still a resume, just an empty one.
		expect(service.resumeBridgeClient(service.bridgeEpoch, 3)).toEqual([]);
	});

	it('keeps browser-only frames out of the CLI live stream and its replay', () => {
		const browser = createMockClient('browser');
		const cli = { ...createMockClient('cli'), cliAuthenticated: true };
		clients.set('browser', browser);
		clients.set('cli', cli);
		service.broadcastToBrowsers({ type: 'browser-session' });

		expect(browser.socket.send).toHaveBeenCalledTimes(1);
		expect(cli.socket.send).not.toHaveBeenCalled();
		expect(service.resumeBridgeClient(service.bridgeEpoch, 0)).toHaveLength(1);
		expect(service.resumeBridgeClient(service.bridgeEpoch, 0, undefined, true)).toEqual([]);
	});

	it('replays only what the reconnecting client would have received live', () => {
		service.noteClientConnected();
		service.broadcastToAll({ type: 'everyone' });
		service.broadcastToSession('session-a', { type: 'for-a' });
		service.broadcastToSession('session-b', { type: 'for-b' });
		service.broadcastToolEvent('session-a', 'tab-1', {
			id: 'tool-1',
			timestamp: 1,
			source: 'tool',
			text: 'Read',
		});

		const types = (frames: string[] | null) => frames?.map((f) => JSON.parse(f).type);
		// Subscribed to A: A's frames and A's tool events, nothing of B's.
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 0, 'session-a'))).toEqual([
			'everyone',
			'for-a',
			'tool_event',
		]);
		// Unsubscribed (dashboard): every session frame, but tool events are
		// subscriber-only live, so they are subscriber-only on replay too.
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 0))).toEqual([
			'everyone',
			'for-a',
			'for-b',
		]);
	});

	it('sends thinking_chunk only to typed clients subscribed to that agent, live and on replay (#2461)', () => {
		const subscribed = createMockClient('subscribed', { subscribedSessionId: 'session-a' });
		const other = createMockClient('other', { subscribedSessionId: 'session-b' });
		const unsubscribed = createMockClient('unsubscribed');
		const bridge = {
			...createMockClient('bridge', { subscribedSessionId: 'session-a' }),
			bridgeClient: true,
		};
		for (const client of [subscribed, other, unsubscribed, bridge]) clients.set(client.id, client);

		service.broadcastThinkingChunk('session-a', 'tab-1', 'reasoning');
		service.broadcastThinkingChunk('session-a', 'tab-1', 'partial answer', true);

		const frames = (subscribed.socket.send as any).mock.calls.map((call: any[]) =>
			JSON.parse(call[0])
		);
		expect(frames).toEqual([
			{
				type: 'thinking_chunk',
				sessionId: 'session-a',
				tabId: 'tab-1',
				data: 'reasoning',
				timestamp: expect.any(Number),
				seq: 1,
			},
			expect.objectContaining({ data: 'partial answer', answer: true, seq: 2 }),
		]);
		for (const client of [other, unsubscribed, bridge]) {
			expect(client.socket.send).not.toHaveBeenCalled();
		}
		expect(service.resumeBridgeClient(service.bridgeEpoch, 0, 'session-a')).toHaveLength(2);
		expect(service.resumeBridgeClient(service.bridgeEpoch, 0, 'session-b')).toEqual([]);
	});

	// Parity M26: `queue_changed` (images inlined) went to every web client, a phone over the
	// tunnel included, and into every browser's replay, though only a CLI-secret client reads it.
	it('sends a CLI-only frame to the clients the CLI secret admitted, live and on replay (M26)', () => {
		const browser = createMockClient('browser');
		const cli = { ...createMockClient('cli'), cliAuthenticated: true };
		clients.set('browser', browser);
		clients.set('cli', cli);
		service.broadcastToAll({ type: 'everyone' });
		service.broadcastToCliClients({ type: 'queue_changed' });

		const sent = (client: WebClientInfo) =>
			(client.socket.send as any).mock.calls.map((call: any[]) => JSON.parse(call[0]).type);
		expect(sent(browser)).toEqual(['everyone']);
		expect(sent(cli)).toEqual(['everyone', 'queue_changed']);
		const types = (frames: string[] | null) => frames?.map((f) => JSON.parse(f).type);
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 0))).toEqual(['everyone']);
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 0, undefined, true))).toEqual([
			'everyone',
			'queue_changed',
		]);
	});

	it('sends a typed-subscriber frame to that session alone, never to a CLI, Federation or bridge client, live and on replay (#2462)', () => {
		const subscribedSessionId = 'session-a';
		const phone = createMockClient('phone', { subscribedSessionId });
		const silent = [
			createMockClient('dashboard'),
			createMockClient('other', { subscribedSessionId: 'session-b' }),
			{ ...createMockClient('cli', { subscribedSessionId }), cliAuthenticated: true },
			{ ...createMockClient('peer', { subscribedSessionId }), federationPeer: true },
			{ ...createMockClient('bridge', { subscribedSessionId }), bridgeClient: true },
		];
		clients.set('phone', phone);
		silent.forEach((client, index) => clients.set(`silent-${index}`, client));
		service.broadcastToTypedSubscribers('session-a', { type: 'queue_changed' });

		expect(phone.socket.send).toHaveBeenCalledTimes(1);
		for (const client of silent) expect(client.socket.send).not.toHaveBeenCalled();
		const epoch = service.bridgeEpoch;
		expect(service.resumeBridgeClient(epoch, 0, 'session-a')).toHaveLength(1);
		expect(service.resumeBridgeClient(epoch, 0, 'session-b')).toEqual([]);
		expect(service.resumeBridgeClient(epoch, 0, 'session-a', true)).toEqual([]);
	});

	describe('broadcastStoredTabs (#2462, CodeRabbit on #2470)', () => {
		const rows = () => [{ id: 'session-a', aiTabs: [], activeTabId: 't1' }];

		it('reaches every client but a web-desktop window, live and on replay', () => {
			const phone = createMockClient('phone', { subscribedSessionId: 'session-a' });
			const cli = { ...createMockClient('cli'), cliAuthenticated: true };
			const bridge = { ...createMockClient('bridge'), bridgeClient: true };
			for (const client of [phone, cli, bridge]) clients.set(client.id, client);
			service.broadcastStoredTabs(rows);

			for (const client of [phone, cli]) {
				expect(vi.mocked(client.socket.send).mock.calls).toEqual([
					[expect.stringContaining('"type":"tabs_changed"')],
				]);
			}
			expect(bridge.socket.send).not.toHaveBeenCalled();
			const epoch = service.bridgeEpoch;
			expect(service.resumeBridgeClient(epoch, 0, 'session-a')).toHaveLength(1);
			expect(service.resumeBridgeClient(epoch, 0, undefined, false, false, true)).toEqual([]);
		});

		it('refuses the resume of a phone that missed a change while only a web-desktop window was open', () => {
			clients.set('bridge', { ...createMockClient('bridge'), bridgeClient: true });
			const lastSeq = service.getBridgeSeq();
			const read = vi.fn(rows);
			service.broadcastStoredTabs(read);

			expect(read).not.toHaveBeenCalled();
			const epoch = service.bridgeEpoch;
			expect(service.resumeBridgeClient(epoch, lastSeq, 'session-a')).toBeNull();
			// The window has the change from `sessions:lifecycleSync`, so its own resume still holds.
			expect(service.resumeBridgeClient(epoch, lastSeq, undefined, false, false, true)).toEqual([]);
		});
	});

	// Parity M28: a client that reads queue changes gets the change frame, any other CLI client the
	// whole one, live and on replay; a browser gets neither.
	it('sends each queue frame to its audience of CLI clients only, live and on replay, and counts them (M28)', () => {
		const browser = { ...createMockClient('browser'), readsQueueChanges: true };
		const whole = { ...createMockClient('whole'), cliAuthenticated: true };
		const changes = {
			...createMockClient('changes'),
			cliAuthenticated: true,
			readsQueueChanges: true,
		};
		clients.set('browser', browser);
		clients.set('whole', whole);
		clients.set('changes', changes);
		service.broadcastToCliClients({ type: 'whole_frame' }, 'whole-queue');
		service.broadcastToCliClients({ type: 'changes_frame' }, 'queue-changes');

		const sent = (client: WebClientInfo) =>
			(client.socket.send as any).mock.calls.map((call: any[]) => JSON.parse(call[0]).type);
		expect(sent(browser)).toEqual([]);
		expect(sent(whole)).toEqual(['whole_frame']);
		expect(sent(changes)).toEqual(['changes_frame']);
		expect(service.getCliClientCounts()).toEqual({ 'queue-changes': 1, 'whole-queue': 1 });
		const types = (frames: string[] | null) => frames?.map((f) => JSON.parse(f).type);
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 0, undefined, true))).toEqual([
			'whole_frame',
		]);
		expect(
			types(service.resumeBridgeClient(service.bridgeEpoch, 0, undefined, true, true))
		).toEqual(['changes_frame']);
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 0))).toEqual([]);
	});

	it('keeps CLI-only frames out of a browser replay budget, so queue traffic never forces a browser reload (Greptile on #2160)', () => {
		service.noteClientConnected();
		service.broadcastToAll({ type: 'before' });
		// Far more CLI-only traffic than the browser replay could hold.
		const big = 'x'.repeat(64 * 1024);
		for (let index = 0; index < 2100; index++) {
			service.broadcastToCliClients({ type: 'queue_changed', big });
		}
		service.broadcastToAll({ type: 'after' });

		const types = (frames: string[] | null) => frames?.map((f) => JSON.parse(f).type);
		expect(types(service.resumeBridgeClient(service.bridgeEpoch, 1))).toEqual(['after']);
		// A CLI client that missed CLI-only frames its replay let go resyncs instead.
		expect(service.resumeBridgeClient(service.bridgeEpoch, 1, undefined, true)).toBeNull();
		const tail = service.resumeBridgeClient(
			service.bridgeEpoch,
			service.getBridgeSeq() - 2,
			undefined,
			true
		);
		expect(types(tail)).toEqual(['queue_changed', 'after']);
	});

	it('stamps tool events too, so one lost to a dropped socket is replayed rather than gone', () => {
		const subscriber = createMockClient('sub', { subscribedSessionId: 'session-a' });
		clients.set('sub', subscriber);
		service.broadcastToolEvent('session-a', 'tab-1', {
			id: 'tool-1',
			timestamp: 1,
			source: 'tool',
			text: 'Read',
		});
		expect(JSON.parse((subscriber.socket.send as any).mock.calls[0][0]).seq).toBe(1);
	});

	it('budgets the replay buffer in UTF-8 bytes, not UTF-16 code units', () => {
		service.noteClientConnected();
		// 1.5M copies of a 3-byte character: 4.5 MiB on the wire but 1.5M code
		// units. Two of them exceed the 8 MiB cap in bytes while counting units
		// would have kept both (and the eviction they should trigger never fires).
		const wide = '\u20ac'.repeat(1.5 * 1024 * 1024);
		service.broadcastToAll({ type: 'wide', wide });
		service.broadcastToAll({ type: 'wide', wide });
		service.broadcastToAll({ type: 'tiny' });

		// seq 1 was evicted to make room, so a client that last saw 0 must reload,
		// while a CLI client (not subject to the 256 KiB legacy cap) that saw 1
		// gets both frames still held, and an unsubscribed legacy client skips the
		// oversized `all`-scoped frame and receives only `tiny`.
		expect(service.resumeBridgeClient(service.bridgeEpoch, 0)).toBeNull();
		expect(service.resumeBridgeClient(service.bridgeEpoch, 1, undefined, true)).toHaveLength(2);
		expect(
			service.resumeBridgeClient(service.bridgeEpoch, 1)?.map((frame) => JSON.parse(frame).type)
		).toEqual(['tiny']);
	});

	it('refuses to resume across server runs, ahead of the counter, or past the buffer', () => {
		service.noteClientConnected();
		service.broadcastToAll({ type: 'a' });
		expect(service.resumeBridgeClient('some-other-run', 1)).toBeNull();
		expect(service.resumeBridgeClient(service.bridgeEpoch, 5)).toBeNull();
		expect(service.resumeBridgeClient(service.bridgeEpoch, Number.NaN)).toBeNull();

		// Fill past the frame cap so seq 1 is evicted. A client that last saw
		// seq 0 now has a hole it can never fill; one that saw seq 1 does not.
		for (let i = 0; i < 2000; i++) service.broadcastToAll({ type: 'fill' });
		expect(service.resumeBridgeClient(service.bridgeEpoch, 0)).toBeNull();
		expect(service.resumeBridgeClient(service.bridgeEpoch, 1)).toHaveLength(2000);
		expect(service.resumeBridgeClient(service.bridgeEpoch, 2000)).toHaveLength(1);
	});

	it('skips legacy-only frames for bridge clients and keeps legacy storms from evicting bridge replay', () => {
		const legacyClient = createMockClient('legacy-1');
		const bridgeClient: WebClientInfo = { ...createMockClient('bridge-1'), bridgeClient: true };
		const clients = new Map<string, WebClientInfo>([
			['legacy-1', legacyClient],
			['bridge-1', bridgeClient],
		]);
		service.setGetWebClientsCallback(() => clients);

		service.broadcastToAll({ type: 'bridge.event', channel: 'process:data', args: ['hello'] });
		const afterFirst = service.getBridgeSeq();
		// Flood >2000 legacy-only frames (e.g., raw terminal_data / session_output).
		for (let i = 0; i < 2100; i++) {
			service.broadcastToSession('s1', { type: 'terminal_data', sessionId: 's1', data: 'x' });
		}
		service.broadcastToAll({ type: 'bridge.event', channel: 'process:data', args: ['world'] });

		// Bridge client only received the 2 bridge.event frames, never the 2100 legacy frames.
		// Legacy client received the 2100 legacy frames and skipped the 2 bridge.event frames (UF-5).
		expect(bridgeClient.socket.send).toHaveBeenCalledTimes(2);
		expect(legacyClient.socket.send).toHaveBeenCalledTimes(2100);

		// Bridge replay still holds the second bridge.event even though legacy replay evicted past afterFirst.
		expect(service.resumeBridgeClient(service.bridgeEpoch, afterFirst)).toBeNull();
		const bridgeResumed = service.resumeBridgeClient(
			service.bridgeEpoch,
			afterFirst,
			undefined,
			false,
			false,
			true
		);
		expect(bridgeResumed?.map((f) => JSON.parse(f).args[0])).toEqual(['world']);
	});

	it('skips serialization and replay buffering when 0 clients are active or resumable, and clears rings after grace expires', () => {
		vi.useFakeTimers();
		try {
			const stringifySpy = vi.spyOn(JSON, 'stringify');
			expect(service.hasActiveOrResumableClients()).toBe(false);
			service.broadcastToAll({ type: 'bridge.event', channel: 'process:data', args: ['idle'] });
			expect(stringifySpy).not.toHaveBeenCalled();
			expect(service.getBridgeSeq()).toBe(1);
			// A stale client trying to resume across skipped frames gets null (clean reload).
			expect(service.resumeBridgeClient(service.bridgeEpoch, 0)).toBeNull();
			// A fresh client starting at the current seq resumes cleanly with [].
			expect(service.resumeBridgeClient(service.bridgeEpoch, 1)).toEqual([]);

			// Connect a client, then disconnect -> grace window keeps replay warm.
			const client = createMockClient('c1');
			clients.set('c1', client);
			service.noteClientConnected(client);
			expect(service.hasActiveOrResumableClients()).toBe(true);
			clients.delete('c1');
			service.noteClientDisconnected(client);
			expect(service.hasActiveOrResumableClients()).toBe(true);

			service.broadcastToAll({
				type: 'bridge.event',
				channel: 'process:data',
				args: ['during-grace'],
			});
			expect(stringifySpy).toHaveBeenCalledTimes(1);
			// Bridge clients resume bridge.event frames during grace; legacy clients filter them out.
			expect(
				service.resumeBridgeClient(service.bridgeEpoch, 1, undefined, false, false, true)?.length
			).toBe(1);
			expect(service.resumeBridgeClient(service.bridgeEpoch, 1)).toEqual([]);

			// Advance past the 10-minute grace window: replay rings are cleared and serialization stops.
			vi.advanceTimersByTime(RESUME_GRACE_WINDOW_MS + 1);
			expect(service.hasActiveOrResumableClients()).toBe(false);
			expect(service.resumeBridgeClient(service.bridgeEpoch, 1)).toBeNull();
			expect(
				service.resumeBridgeClient(service.bridgeEpoch, 1, undefined, false, false, true)
			).toBeNull();
			stringifySpy.mockClear();
			service.broadcastToAll({
				type: 'bridge.event',
				channel: 'process:data',
				args: ['after-grace'],
			});
			expect(stringifySpy).not.toHaveBeenCalled();
			expect(service.getBridgeSeq()).toBe(3);
			stringifySpy.mockRestore();
		} finally {
			vi.useRealTimers();
		}
	});

	it('skips sparseData serialization when no sparseLifecycle client is active/resumable and counts sparseBytes in budget', () => {
		const regular = createMockClient('regular');
		clients.set('regular', regular);
		const stringifySpy = vi.spyOn(JSON, 'stringify');
		try {
			service.broadcastToAll(
				{ type: 'bridge.event', channel: 'sessions:lifecycleSync', args: [{ full: true }] },
				{ type: 'bridge.event', channel: 'sessions:lifecycleSync', args: [{ sparse: true }] }
			);
			// Only the full frame was serialized because no sparseLifecycle client is active.
			expect(stringifySpy).toHaveBeenCalledTimes(1);

			// Connect a sparseLifecycle client: now both full and sparse frames are serialized.
			const sparse: WebClientInfo = {
				...createMockClient('sparse'),
				bridgeClient: true,
				sparseLifecycle: true,
			};
			clients.set('sparse', sparse);
			stringifySpy.mockClear();
			const big = 'x'.repeat(3 * 1024 * 1024);
			service.broadcastToAll(
				{ type: 'bridge.event', channel: 'sessions:lifecycleSync', args: [big] },
				{ type: 'bridge.event', channel: 'sessions:lifecycleSync', args: [big] }
			);
			expect(stringifySpy).toHaveBeenCalledTimes(2);
			// Frame 2 accounts for ~6 MiB (full + sparse). Pushing a second ~6 MiB frame exceeds 8 MiB
			// and evicts frame 2 even though full alone would only be 6 MiB total.
			const afterSecond = service.getBridgeSeq();
			service.broadcastToAll(
				{ type: 'bridge.event', channel: 'sessions:lifecycleSync', args: [big] },
				{ type: 'bridge.event', channel: 'sessions:lifecycleSync', args: [big] }
			);
			expect(
				service.resumeBridgeClient(
					service.bridgeEpoch,
					afterSecond - 1,
					undefined,
					false,
					false,
					true,
					true
				)
			).toBeNull();
		} finally {
			stringifySpy.mockRestore();
		}
	});

	it('reports hasNonBridgeClients accurately for bridge vs legacy/CLI clients', () => {
		expect(service.hasNonBridgeClients()).toBe(false);
		clients.set('bridge', { ...createMockClient('bridge'), bridgeClient: true });
		expect(service.hasNonBridgeClients()).toBe(false);
		clients.set(
			'closed-legacy',
			createMockClient('closed-legacy', { readyState: WebSocket.CLOSED })
		);
		expect(service.hasNonBridgeClients()).toBe(false);
		clients.set('cli', { ...createMockClient('cli'), cliAuthenticated: true });
		expect(service.hasNonBridgeClients()).toBe(true);
	});

	it('keeps hasNonBridgeClients true during a disconnected legacy client resume grace window while returning false for bridge-only clients', () => {
		vi.useFakeTimers();
		try {
			// Bridge-only client connect/disconnect never activates non-bridge grace.
			const bridge: WebClientInfo = { ...createMockClient('bridge-1'), bridgeClient: true };
			clients.set('bridge-1', bridge);
			service.noteClientConnected(bridge);
			expect(service.hasNonBridgeClients()).toBe(false);
			clients.delete('bridge-1');
			service.noteClientDisconnected(bridge);
			expect(service.hasNonBridgeClients()).toBe(false);

			// Legacy client connects and disconnects while a bridge client stays connected.
			clients.set('bridge-1', bridge);
			const legacy = createMockClient('legacy-1');
			clients.set('legacy-1', legacy);
			service.noteClientConnected(legacy);
			expect(service.hasNonBridgeClients()).toBe(true);

			clients.delete('legacy-1');
			service.noteClientDisconnected(legacy);
			expect(service.hasNonBridgeClients()).toBe(true);

			// Once the 10-minute resume grace window elapses, non-bridge grace expires even with bridge open.
			vi.advanceTimersByTime(RESUME_GRACE_WINDOW_MS + 1);
			expect(service.hasNonBridgeClients()).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('notifies connected-client 0 <-> >0 transitions immediately even during replay grace', () => {
		const transitions: boolean[] = [];
		const unsubscribe = service.onConnectedClientsChanged((connected) => {
			transitions.push(connected);
		});
		try {
			const c1 = createMockClient('c1');
			const c2 = createMockClient('c2');
			expect(service.hasConnectedClients()).toBe(false);

			// 0 -> 1 fires true
			clients.set('c1', c1);
			service.noteClientConnected(c1);
			expect(transitions).toEqual([true]);

			// 1 -> 2 does not duplicate
			clients.set('c2', c2);
			service.noteClientConnected(c2);
			expect(transitions).toEqual([true]);

			// 2 -> 1 still connected, does not fire
			clients.delete('c2');
			service.noteClientDisconnected(c2);
			expect(transitions).toEqual([true]);

			// 1 -> 0 fires false even while replay grace stays active
			clients.delete('c1');
			service.noteClientDisconnected(c1);
			expect(service.hasActiveOrResumableClients()).toBe(true);
			expect(service.hasConnectedClients()).toBe(false);
			expect(transitions).toEqual([true, false]);

			// 0 -> 1 reconnect within replay grace fires true again
			clients.set('c1', c1);
			service.noteClientConnected(c1);
			expect(service.hasConnectedClients()).toBe(true);
			expect(transitions).toEqual([true, false, true]);
		} finally {
			unsubscribe();
		}
	});

	it('skips non-bridge serialization and full payload serialization when only sparse bridge clients exist', () => {
		const sparseBridge: WebClientInfo = {
			...createMockClient('sparse-bridge'),
			bridgeClient: true,
			sparseLifecycle: true,
		};
		clients.set('sparse-bridge', sparseBridge);
		service.noteClientConnected(sparseBridge);
		const stringifySpy = vi.spyOn(JSON, 'stringify');
		try {
			// Legacy-only non-bridge frame skips JSON.stringify completely.
			service.broadcastSessionStateChange('s1', 'busy', { name: 'Agent' });
			expect(stringifySpy).not.toHaveBeenCalled();

			// Sparse-capable bridge event serializes ONLY sparseMessage (not full message).
			const fullThrowing = {
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				get args() {
					throw new Error('full lifecycle payload must not be serialized for sparse-only clients');
				},
			};
			const sparseMsg = {
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [{ added: [], removedIds: [], updated: [{ id: 's1', name: 'Renamed' }] }],
			};
			service.broadcastToAll(fullThrowing, sparseMsg);
			expect(stringifySpy).toHaveBeenCalledTimes(1);
			expect(sparseBridge.socket.send).toHaveBeenCalledTimes(1);
			const sent = JSON.parse((sparseBridge.socket.send as any).mock.calls[0][0]);
			expect(sent.args[0].updated).toEqual([{ id: 's1', name: 'Renamed' }]);

			// A non-sparse client attempting to resume across sparse-only frames gets null (clean reload).
			expect(
				service.resumeBridgeClient(service.bridgeEpoch, 0, undefined, false, false, true, false)
			).toBeNull();
			// A sparse client resumes cleanly from bridgeReplay.
			const resumed = service.resumeBridgeClient(
				service.bridgeEpoch,
				0,
				undefined,
				false,
				false,
				true,
				true
			);
			expect(resumed).toHaveLength(1);
		} finally {
			stringifySpy.mockRestore();
		}
	});

	it('never moves replay evictedThrough backward when evicting older frames past a known skipped gap', () => {
		vi.useFakeTimers();
		try {
			const bridge: WebClientInfo = { ...createMockClient('bridge-only'), bridgeClient: true };
			const legacy = createMockClient('legacy-client');
			clients.set('bridge-only', bridge);
			clients.set('legacy-client', legacy);
			service.noteClientConnected(bridge);
			service.noteClientConnected(legacy);

			// Push two early frames (seq 1, 2) into the legacy replay ring.
			service.broadcastSessionStateChange('s1', 'busy', { name: 'A' });
			const seqEarly = service.getBridgeSeq();
			service.broadcastSessionStateChange('s1', 'idle', { name: 'A' });

			// Disconnect legacy client and let its non-bridge resume grace expire while bridge stays open.
			clients.delete('legacy-client');
			service.noteClientDisconnected(legacy);
			vi.advanceTimersByTime(RESUME_GRACE_WINDOW_MS + 1);

			// Bridge-only broadcast skips legacy replay, advancing replay.evictedThrough past seqEarly.
			service.broadcastToAll({
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [{ added: [], removedIds: [] }],
			});
			const seqSkipped = service.getBridgeSeq();
			expect(seqSkipped).toBeGreaterThan(seqEarly + 1);
			expect(service.resumeBridgeClient(service.bridgeEpoch, seqEarly)).toBeNull();

			// Legacy client reconnects and fills replay until seq 1 (older than seqSkipped) is evicted.
			clients.set('legacy-client', legacy);
			service.noteClientConnected(legacy);
			const bigPayload = 'x'.repeat(256 * 1024);
			for (let i = 0; i < 12; i++) {
				service.broadcastSessionStateChange('s1', 'busy', { name: bigPayload });
			}

			// Evicting seq 1 must NOT move evictedThrough backward below seqSkipped!
			expect(service.resumeBridgeClient(service.bridgeEpoch, seqEarly)).toBeNull();
			expect(service.resumeBridgeClient(service.bridgeEpoch, seqSkipped - 1)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it('skips bridge.event frames for legacy clients while delivering them to bridge and CLI clients (UF-5)', () => {
		const legacy = createMockClient('legacy');
		const bridge: WebClientInfo = { ...createMockClient('bridge'), bridgeClient: true };
		const cli: WebClientInfo = { ...createMockClient('cli'), cli: true, cliAuthenticated: true };
		clients.set('legacy', legacy);
		clients.set('bridge', bridge);
		clients.set('cli', cli);

		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:transcriptSync',
			args: [{ sessionId: 's1', text: 'large transcript' }],
		});
		service.broadcastSessionStateChange('s1', 'busy', { name: 'Agent' });
		service.broadcastTabsChange('s1', [createMockTab('t1')], 't1');

		const sentTypes = (c: WebClientInfo) =>
			vi.mocked(c.socket.send).mock.calls.map(([raw]) => JSON.parse(String(raw)).type);
		expect(sentTypes(legacy)).toEqual(['session_state_change', 'tabs_changed']);
		expect(sentTypes(bridge)).toEqual(['bridge.event', 'tabs_changed']);
		expect(sentTypes(cli)).toEqual(['bridge.event', 'session_state_change', 'tabs_changed']);
	});

	it('caps oversized non-subscribed legacy frames at 256 KiB without dropping subscribed session or bridge frames (UF-5)', () => {
		const dashboardLegacy = createMockClient('dashboard-legacy');
		const subscribedLegacy = createMockClient('sub-legacy', { subscribedSessionId: 's1' });
		const bridge: WebClientInfo = { ...createMockClient('bridge'), bridgeClient: true };
		clients.set('dashboard-legacy', dashboardLegacy);
		clients.set('sub-legacy', subscribedLegacy);
		clients.set('bridge', bridge);

		const oversized = 'x'.repeat(LEGACY_BROADCAST_MAX_FRAME_BYTES + 1024);
		service.broadcastToSession('s1', { type: 'session_output', sessionId: 's1', data: oversized });
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:transcriptSync',
			args: [oversized],
		});

		expect(dashboardLegacy.socket.send).not.toHaveBeenCalled();
		expect(subscribedLegacy.socket.send).toHaveBeenCalledTimes(1);
		expect(bridge.socket.send).toHaveBeenCalledTimes(1);
	});

	it('applies legacy bridge.event and 256 KiB cap filters identically during resumeBridgeClient replay while preserving bridge, CLI, and subscribed-session clients', () => {
		const legacy = createMockClient('legacy');
		const subscribedLegacy = createMockClient('sub-legacy', { subscribedSessionId: 's1' });
		const bridge: WebClientInfo = { ...createMockClient('bridge'), bridgeClient: true };
		const cli: WebClientInfo = { ...createMockClient('cli'), cli: true, cliAuthenticated: true };
		clients.set('legacy', legacy);
		clients.set('sub-legacy', subscribedLegacy);
		clients.set('bridge', bridge);
		clients.set('cli', cli);

		const oversized = 'x'.repeat(LEGACY_BROADCAST_MAX_FRAME_BYTES + 1024);

		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'process:data',
			args: ['small-bridge-event'],
		});
		service.broadcastToAll({
			type: 'sessions_list',
			sessions: [],
			payload: oversized,
		});
		service.broadcastToSession('s1', {
			type: 'session_output',
			sessionId: 's1',
			data: oversized,
		});
		service.broadcastSessionStateChange('s1', 'busy', { name: 'Agent' });
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:transcriptSync',
			args: [oversized],
		});

		const parseTypes = (frames: string[] | null) =>
			frames?.map((raw) => JSON.parse(raw).type as string);

		// Reconnecting unsubscribed legacy client must NOT receive bridge.event frames
		// or >256 KiB non-subscribed frames (all-scoped or session-scoped).
		const legacyReplay = service.resumeBridgeClient(service.bridgeEpoch, 0);
		expect(parseTypes(legacyReplay)).toEqual(['session_state_change']);

		// Reconnecting subscribed legacy client STILL receives its own >256 KiB
		// session-scoped frame, while still filtering out bridge.event and >256 KiB all-scoped frames.
		const subscribedReplay = service.resumeBridgeClient(service.bridgeEpoch, 0, 's1');
		expect(parseTypes(subscribedReplay)).toEqual(['session_output', 'session_state_change']);

		// Reconnecting bridge client STILL receives both bridge.event frames (including >256 KiB).
		const bridgeReplay = service.resumeBridgeClient(
			service.bridgeEpoch,
			0,
			undefined,
			false,
			false,
			true
		);
		expect(parseTypes(bridgeReplay)).toEqual(['bridge.event', 'bridge.event']);

		// Reconnecting CLI client STILL receives bridge.event and >256 KiB frames.
		const cliReplay = service.resumeBridgeClient(service.bridgeEpoch, 0, undefined, true);
		expect(parseTypes(cliReplay)).toEqual([
			'bridge.event',
			'sessions_list',
			'session_output',
			'session_state_change',
			'bridge.event',
		]);
	});

	it('bounds bridgeReplay at 2 MiB and coalesces consecutive same-session sessions:lifecycleSync frames (UF-15)', () => {
		const bridge: WebClientInfo = { ...createMockClient('bridge'), bridgeClient: true };
		clients.set('bridge', bridge);
		service.noteClientConnected(bridge);

		// Three consecutive updates for s1 collapse into one entry in bridgeReplay.
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:lifecycleSync',
			args: [{ added: [], removedIds: [], updated: [{ id: 's1', name: 'v1' }] }],
		});
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:lifecycleSync',
			args: [{ added: [], removedIds: [], updated: [{ id: 's1', name: 'v2' }] }],
		});
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:lifecycleSync',
			args: [{ added: [], removedIds: [], updated: [{ id: 's1', name: 'v3' }] }],
		});
		// Update for a different session s2 is NOT coalesced with s1.
		service.broadcastToAll({
			type: 'bridge.event',
			channel: 'sessions:lifecycleSync',
			args: [{ added: [], removedIds: [], updated: [{ id: 's2', name: 'other' }] }],
		});

		const resumed = service.resumeBridgeClient(
			service.bridgeEpoch,
			0,
			undefined,
			false,
			false,
			true
		);
		expect(resumed).toHaveLength(2);
		expect(JSON.parse(resumed![0]).args[0].updated[0]).toEqual({ id: 's1', name: 'v3' });
		expect(JSON.parse(resumed![1]).args[0].updated[0]).toEqual({ id: 's2', name: 'other' });

		// Exceeding the 2 MiB bridgeReplay budget evicts older bridge frames cleanly.
		expect(BRIDGE_REPLAY_MAX_BYTES).toBe(2 * 1024 * 1024);
		const seqBeforeBig = service.getBridgeSeq();
		const chunk1 = 'a'.repeat(1.2 * 1024 * 1024);
		const chunk2 = 'b'.repeat(1.2 * 1024 * 1024);
		service.broadcastToAll({ type: 'bridge.event', channel: 'process:data', args: [chunk1] });
		service.broadcastToAll({ type: 'bridge.event', channel: 'process:data', args: [chunk2] });
		expect(
			service.resumeBridgeClient(service.bridgeEpoch, seqBeforeBig, undefined, false, false, true)
		).toBeNull();
	});

	it('preserves A->B->C sparse lifecycle baseline chains without coalescing so a resuming client at state A merges cleanly to state C', () => {
		const sparseBridge: WebClientInfo = {
			...createMockClient('sparse-bridge'),
			bridgeClient: true,
			sparseLifecycle: true,
		};
		const fullBridge: WebClientInfo = {
			...createMockClient('full-bridge'),
			bridgeClient: true,
		};
		clients.set('sparse-bridge', sparseBridge);
		clients.set('full-bridge', fullBridge);
		service.noteClientConnected(sparseBridge);
		service.noteClientConnected(fullBridge);

		const stateA = {
			id: 's1',
			name: 'Alpha',
			cwd: '/repo',
			aiTabs: [{ id: 'tab-1', name: 'Tab A', starred: false }],
		};
		const stateB = {
			...stateA,
			name: 'Beta',
			aiTabs: [{ id: 'tab-1', name: 'Tab B', starred: false }],
		};
		const stateC = {
			...stateB,
			name: 'Gamma',
			aiTabs: [{ id: 'tab-1', name: 'Tab C', starred: true }],
		};

		const seqAtStateA = service.getBridgeSeq();
		const deltaAB = buildSparseSessionDeltaPair(stateB, stateA)!;
		const deltaBC = buildSparseSessionDeltaPair(stateC, stateB)!;
		expect(deltaAB).not.toBeNull();
		expect(deltaBC).not.toBeNull();

		// Disconnect clients at state A while A->B and B->C are broadcast.
		clients.delete('sparse-bridge');
		clients.delete('full-bridge');
		service.noteClientDisconnected(sparseBridge);
		service.noteClientDisconnected(fullBridge);

		service.broadcastToAll(
			{
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [{ added: [], removedIds: [], updated: [stateB], baselines: [stateA] }],
			},
			{
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [
					{
						added: [],
						removedIds: [],
						updated: [deltaAB.update],
						baselines: [deltaAB.baseline],
					},
				],
			}
		);
		const seqAtStateB = service.getBridgeSeq();

		service.broadcastToAll(
			{
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [{ added: [], removedIds: [], updated: [stateC], baselines: [stateB] }],
			},
			{
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [
					{
						added: [],
						removedIds: [],
						updated: [deltaBC.update],
						baselines: [deltaBC.baseline],
					},
				],
			}
		);

		// Resuming sparse client at state A receives BOTH A->B and B->C in order.
		const sparseResumedFromA = service.resumeBridgeClient(
			service.bridgeEpoch,
			seqAtStateA,
			undefined,
			false,
			false,
			true,
			true
		);
		expect(sparseResumedFromA).toHaveLength(2);

		let sparseClientState: Record<string, unknown> = stateA;
		for (const raw of sparseResumedFromA!) {
			const payload = JSON.parse(raw).args[0] as {
				updated: Array<Record<string, unknown>>;
				baselines: Array<Record<string, unknown>>;
			};
			sparseClientState = mergeSessionPersistenceChanges(
				payload.updated[0],
				sparseClientState,
				payload.baselines[0],
				true,
				true
			);
		}
		expect(sparseClientState).toEqual(stateC);

		// Resuming sparse client that already observed state B receives only B->C and merges to state C.
		const sparseResumedFromB = service.resumeBridgeClient(
			service.bridgeEpoch,
			seqAtStateB,
			undefined,
			false,
			false,
			true,
			true
		);
		expect(sparseResumedFromB).toHaveLength(1);
		const payloadBC = JSON.parse(sparseResumedFromB![0]).args[0] as {
			updated: Array<Record<string, unknown>>;
			baselines: Array<Record<string, unknown>>;
		};
		expect(
			mergeSessionPersistenceChanges(
				payloadBC.updated[0],
				stateB,
				payloadBC.baselines[0],
				true,
				true
			)
		).toEqual(stateC);

		// Non-sparse bridge client at state A also keeps the intact baseline chain and merges to state C.
		const fullResumedFromA = service.resumeBridgeClient(
			service.bridgeEpoch,
			seqAtStateA,
			undefined,
			false,
			false,
			true,
			false
		);
		expect(fullResumedFromA).toHaveLength(2);
		let fullClientState: Record<string, unknown> = stateA;
		for (const raw of fullResumedFromA!) {
			const payload = JSON.parse(raw).args[0] as {
				updated: Array<Record<string, unknown>>;
				baselines: Array<Record<string, unknown>>;
			};
			fullClientState = mergeSessionPersistenceChanges(
				payload.updated[0],
				fullClientState,
				payload.baselines[0],
				true,
				true
			);
		}
		expect(fullClientState).toEqual(stateC);
	});
});
