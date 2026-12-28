/**
 * Tests for WsRoute
 *
 * WebSocket Route handles WebSocket connections, initial state sync, and message delegation.
 * Route: /$TOKEN/ws
 *
 * Connection Flow:
 * 1. Client connects with optional ?sessionId= query param
 * 2. Server sends 'connected' message with client ID
 * 3. Server sends 'sessions_list' with all sessions (enriched with live info)
 * 4. Server sends 'theme' with current theme
 * 5. Server sends 'custom_commands' with available commands
 * 6. Server sends 'autorun_state' for active AutoRun sessions
 * 7. Client can send messages which are delegated to WebSocketMessageHandler
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';
import { logger } from '../../../../main/utils/logger';
import { WsRoute, type WsRouteCallbacks } from '../../../../main/web-server/routes/wsRoute';
import { BroadcastService } from '../../../../main/web-server/services/broadcastService';
import { bindPairedDeviceAuth } from '../../../../main/web-server/auth/web-login-policy';
import { sendBounded } from '../../../../main/web-server/services/socket-send';
import { getCliSecret } from '../../../../main/web-server/auth/cli-secret';
import { CLI_SECRET_HEADER } from '../../../../shared/webLogin';
import { WEB_LOGIN_COOKIE, WEB_LOGIN_WS_CLOSE_CODE } from '../../../../shared/webLogin';
import { CALLER_RUN_PROOF_HEADER } from '../../../../shared/agentDelegation';

// Web Login. The REAL policy runs (the CLI secret and the cookie rule are
// exactly what the gate tests below are about); only its two data sources are
// stubbed, because both reach for Electron's userData path.
const { webLogin } = vi.hoisted(() => ({
	webLogin: {
		/** The `webLogin` Encore flag. */
		enabled: false,
		reads: 0,
		/** Session id -> the account behind it. */
		sessions: new Map<string, { id: string; username: string; displayName: string }>(),
		expires: new Map<string, number>(),
		revokedAccounts: new Set<string>(),
		/** Optional override store for tests exercising versioned auth caching. */
		storeOverride: null as null | Record<string, unknown>,
	},
}));

vi.mock('../../../../main/stores/getters', () => ({
	getSettingsStore: () => ({
		get: () => {
			webLogin.reads++;
			return { webLogin: webLogin.enabled };
		},
	}),
}));

vi.mock('../../../../main/web-server/auth/web-user-store', () => ({
	getWebUserStore: () =>
		webLogin.storeOverride ?? {
			resolveSession: (sessionId?: string) => {
				const user = sessionId ? webLogin.sessions.get(sessionId) : undefined;
				if (!sessionId || !user || webLogin.revokedAccounts.has(user.id)) return undefined;
				if ((webLogin.expires.get(sessionId) ?? Infinity) <= Date.now()) return undefined;
				return user;
			},
		},
}));

/**
 * Create mock callbacks with all methods as vi.fn()
 */
function createMockCallbacks(): WsRouteCallbacks {
	return {
		isOriginAllowed: vi.fn().mockReturnValue(true),
		getSessions: vi.fn().mockReturnValue([
			{
				id: 'session-1',
				name: 'Session 1',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/test/project',
				groupId: null,
			},
			{
				id: 'session-2',
				name: 'Session 2',
				toolType: 'codex',
				state: 'busy',
				inputMode: 'terminal',
				cwd: '/test/project2',
				groupId: 'group-1',
			},
		]),
		getTheme: vi.fn().mockReturnValue({
			name: 'dark',
			background: '#1a1a1a',
			foreground: '#ffffff',
		}),
		getCustomCommands: vi
			.fn()
			.mockReturnValue([{ id: 'cmd-1', name: 'Test Command', prompt: 'Do something' }]),
		getAutoRunStates: vi.fn().mockReturnValue(
			new Map([
				[
					'session-1',
					{
						isRunning: true,
						totalTasks: 5,
						completedTasks: 2,
						currentTask: 'Task 3',
					},
				],
			])
		),
		getLiveSessionInfo: vi.fn().mockReturnValue({
			sessionId: 'session-1',
			agentSessionId: 'claude-agent-123',
			enabledAt: Date.now(),
		}),
		isSessionLive: vi.fn().mockReturnValue(true),
		onClientConnect: vi.fn(),
		onClientDisconnect: vi.fn(),
		onClientError: vi.fn(),
		handleMessage: vi.fn(),
	};
}

/**
 * Create mock WebSocket
 */
function createMockSocket() {
	const eventHandlers: Map<string, Function[]> = new Map();
	const socket = {
		readyState: WebSocket.OPEN as number,
		send: vi.fn(),
		close: vi.fn(() => {
			socket.readyState = WebSocket.CLOSED;
		}),
		on: vi.fn((event: string, handler: Function) => {
			if (!eventHandlers.has(event)) {
				eventHandlers.set(event, []);
			}
			eventHandlers.get(event)!.push(handler);
		}),
		emit: (event: string, ...args: any[]) => {
			if (event === 'close') socket.readyState = WebSocket.CLOSED;
			const handlers = eventHandlers.get(event) || [];
			handlers.forEach((h) => h(...args));
		},
		eventHandlers,
	};
	return socket;
}

/**
 * Create mock Fastify connection.
 *
 * @fastify/websocket v10+ passes the raw WebSocket to the route handler
 * directly (no `{ socket }` wrapper), so the mock IS the socket.
 */
function createMockConnection() {
	return createMockSocket();
}

/**
 * Create mock Fastify request
 */
function createMockRequest(sessionId?: string, overrides: Record<string, unknown> = {}) {
	const queryString = sessionId ? `?sessionId=${sessionId}` : '';
	return {
		url: `/test-token/ws${queryString}`,
		headers: {
			host: 'localhost:3000',
		},
		...overrides,
	};
}

/**
 * Mock Fastify instance with route registration tracking
 */
function createMockFastify() {
	const routes: Map<string, { handler: Function; options?: any }> = new Map();

	return {
		get: vi.fn((path: string, options: any, handler?: Function) => {
			const h = handler || options;
			const opts = handler ? options : undefined;
			routes.set(`GET:${path}`, { handler: h, options: opts });
		}),
		getRoute: (method: string, path: string) => routes.get(`${method}:${path}`),
		routes,
	};
}

describe('WsRoute', () => {
	const securityToken = 'test-token-123';

	let wsRoute: WsRoute;
	let callbacks: WsRouteCallbacks;
	let mockFastify: ReturnType<typeof createMockFastify>;

	beforeEach(() => {
		webLogin.enabled = false;
		webLogin.sessions.clear();
		wsRoute = new WsRoute(securityToken);
		callbacks = createMockCallbacks();
		wsRoute.setCallbacks(callbacks);
		mockFastify = createMockFastify();
		wsRoute.registerRoute(mockFastify as any);
	});

	describe('Route Registration', () => {
		it.each([false, true])(
			'negotiates chunk progress before the first owner broadcast: %s',
			(chunks) => {
				const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
				const connection = Object.assign(createMockConnection(), { once: vi.fn() });
				connection.once.mockImplementation(connection.on);
				connection.send.mockImplementation((_data, _options, complete) => complete?.());
				const packet = JSON.stringify({
					type: 'bridge.event',
					channel: 'large-event',
					args: ['x'.repeat(80_000)],
				});
				vi.mocked(callbacks.onClientConnect).mockImplementation((client) => {
					sendBounded(client.socket, packet);
				});
				route!.handler(
					connection,
					createMockRequest(undefined, {
						url: `/test-token/ws${chunks ? '?bridgeChunks=1' : ''}`,
					})
				);
				const first = JSON.parse(connection.send.mock.calls[0][0]);
				expect(first.type).toBe(chunks ? 'bridge.chunk' : 'bridge.event');
				if (chunks) {
					let offset = 0;
					const pieces: string[] = [];
					while (offset < packet.length) {
						const chunk = JSON.parse(connection.send.mock.calls[pieces.length][0]);
						expect(chunk.offset).toBe(offset);
						pieces.push(chunk.data);
						offset += chunk.data.length;
						connection.emit('message', JSON.stringify({ type: 'bridge.chunkAck', offset }));
					}
					expect(pieces.join('')).toBe(packet);
					expect(callbacks.handleMessage).not.toHaveBeenCalled();
				}
				connection.emit('close');
			}
		);

		it('should register WebSocket route with correct path', () => {
			expect(mockFastify.get).toHaveBeenCalledTimes(1);
			expect(mockFastify.routes.has(`GET:/${securityToken}/ws`)).toBe(true);
		});

		it('should register route with websocket option', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			expect(route?.options?.websocket).toBe(true);
		});
	});

	describe('Connection Handling', () => {
		it.each([true, false])(
			'rejects forged run proof before sync or client registration (authenticated=%s)',
			(cli) => {
				const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
				const connection = createMockConnection();
				route!.handler(
					connection,
					createMockRequest(undefined, {
						headers: {
							host: 'localhost:3000',
							[CALLER_RUN_PROOF_HEADER]: 'a'.repeat(64),
							...(cli ? { [CLI_SECRET_HEADER]: getCliSecret() } : {}),
						},
					})
				);
				expect(connection.close).toHaveBeenCalledWith(1008, 'CallerRunUnavailable');
				expect(callbacks.onClientConnect).not.toHaveBeenCalled();
				expect(connection.send).not.toHaveBeenCalled();
			}
		);
		it('should generate unique client IDs', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);

			// Connect first client
			const conn1 = createMockConnection();
			route!.handler(conn1, createMockRequest());

			// Connect second client
			const conn2 = createMockConnection();
			route!.handler(conn2, createMockRequest());

			// Verify unique IDs
			expect(callbacks.onClientConnect).toHaveBeenCalledTimes(2);
			const client1 = (callbacks.onClientConnect as any).mock.calls[0][0];
			const client2 = (callbacks.onClientConnect as any).mock.calls[1][0];
			expect(client1.id).not.toBe(client2.id);
			expect(client1.id).toMatch(/^web-client-\d+$/);
			expect(client2.id).toMatch(/^web-client-\d+$/);
		});

		it('should notify parent on client connect', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			expect(callbacks.onClientConnect).toHaveBeenCalledWith(
				expect.objectContaining({
					id: expect.stringMatching(/^web-client-/),
					socket: connection,
					connectedAt: expect.any(Number),
				})
			);
		});

		it('should extract sessionId from query string', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest('session-123'));

			expect(callbacks.onClientConnect).toHaveBeenCalledWith(
				expect.objectContaining({
					subscribedSessionId: 'session-123',
				})
			);
		});

		it('should set subscribedSessionId to undefined when not in query', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			expect(callbacks.onClientConnect).toHaveBeenCalledWith(
				expect.objectContaining({
					subscribedSessionId: undefined,
				})
			);
		});

		it('records normalized remoteAddress on WebClient and omits loopback behind a proxy', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);

			route!.handler(
				createMockConnection(),
				createMockRequest(undefined, { ip: '::ffff:192.168.1.25' })
			);
			expect(
				(callbacks.onClientConnect as ReturnType<typeof vi.fn>).mock.calls[0][0].remoteAddress
			).toBe('192.168.1.25');

			route!.handler(
				createMockConnection(),
				createMockRequest(undefined, {
					ip: '127.0.0.1',
					headers: { host: 'localhost:3000', 'x-forwarded-for': '203.0.113.10' },
				})
			);
			expect(
				(callbacks.onClientConnect as ReturnType<typeof vi.fn>).mock.calls[1][0].remoteAddress
			).toBeUndefined();

			route!.handler(
				createMockConnection(),
				createMockRequest(undefined, {
					ip: '::1',
					headers: { host: 'localhost:3000', 'cf-connecting-ip': '203.0.113.10' },
				})
			);
			expect(
				(callbacks.onClientConnect as ReturnType<typeof vi.fn>).mock.calls[2][0].remoteAddress
			).toBeUndefined();
		});
	});

	describe('Initial Sync Messages', () => {
		it('should send connected message', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest('session-123'));

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const connectedMsg = sentMessages.find((m: any) => m.type === 'connected');
			expect(connectedMsg).toBeDefined();
			expect(connectedMsg.clientId).toMatch(/^web-client-/);
			expect(connectedMsg.subscribedSessionId).toBe('session-123');
			expect(connectedMsg.timestamp).toBeDefined();
		});

		it('should send sessions_list with enriched live info', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const sessionsMsg = sentMessages.find((m: any) => m.type === 'sessions_list');
			expect(sessionsMsg).toBeDefined();
			expect(sessionsMsg.sessions).toHaveLength(2);
			expect(sessionsMsg.sessions[0].agentSessionId).toBe('claude-agent-123');
			expect(sessionsMsg.sessions[0].isLive).toBe(true);
			expect(sessionsMsg.sessions[0].liveEnabledAt).toBeDefined();
		});

		it('builds the initial session list for a browser only, not for the CLI or a bridge client', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`)!;
			const browser = createMockConnection();
			const cli = createMockConnection();
			const bridge = createMockConnection();
			const headers = { host: 'localhost:3000', [CLI_SECRET_HEADER]: getCliSecret() };
			route.handler(browser, createMockRequest());
			route.handler(cli, createMockRequest(undefined, { headers }));
			route.handler(bridge, createMockRequest(undefined, { url: '/test-token/ws?bridgeChunks=1' }));

			expect(callbacks.getSessions).toHaveBeenCalledTimes(1);
			expect(callbacks.getSessions).toHaveBeenCalledWith(false);
			const bridgeTypes = bridge.send.mock.calls.map(([frame]) => JSON.parse(frame).type);
			expect(bridgeTypes).not.toContain('sessions_list');
			expect(bridgeTypes).not.toContain('theme');
			expect(bridgeTypes).not.toContain('custom_commands');
			for (const connection of [browser, cli, bridge]) connection.emit('close');
		});

		it('should send theme', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const themeMsg = sentMessages.find((m: any) => m.type === 'theme');
			expect(themeMsg).toBeDefined();
			expect(themeMsg.theme.name).toBe('dark');
		});

		it('should not send theme when null', () => {
			(callbacks.getTheme as any).mockReturnValue(null);

			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const themeMsg = sentMessages.find((m: any) => m.type === 'theme');
			expect(themeMsg).toBeUndefined();
		});

		it('should send custom_commands', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const commandsMsg = sentMessages.find((m: any) => m.type === 'custom_commands');
			expect(commandsMsg).toBeDefined();
			expect(commandsMsg.commands).toHaveLength(1);
			expect(commandsMsg.commands[0].name).toBe('Test Command');
		});

		it('should send autorun_state for running sessions', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const autoRunMsg = sentMessages.find((m: any) => m.type === 'autorun_state');
			expect(autoRunMsg).toBeDefined();
			expect(autoRunMsg.sessionId).toBe('session-1');
			expect(autoRunMsg.state.isRunning).toBe(true);
			expect(autoRunMsg.state.completedTasks).toBe(2);
			expect(autoRunMsg.state.totalTasks).toBe(5);
		});

		it('should not send autorun_state for non-running sessions', () => {
			(callbacks.getAutoRunStates as any).mockReturnValue(
				new Map([
					[
						'session-1',
						{
							isRunning: false,
							totalTasks: 5,
							completedTasks: 5,
						},
					],
				])
			);

			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const autoRunMsg = sentMessages.find((m: any) => m.type === 'autorun_state');
			expect(autoRunMsg).toBeUndefined();
		});
	});

	describe('Message Handling', () => {
		it('answers a tab intent before draining a burst of background git reads', async () => {
			const connection = createMockConnection();
			mockFastify.getRoute('GET', `/${securityToken}/ws`)!.handler(connection, createMockRequest());
			for (let i = 0; i < 20; i++) {
				connection.emit(
					'message',
					Buffer.from(
						JSON.stringify({
							type: 'bridge.invoke',
							channel: 'git:status',
							requestId: i,
							args: [`/repo-${i}`],
						})
					)
				);
			}
			connection.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'bridge.invoke',
						channel: 'web:requestNewTab',
						requestId: 21,
						args: ['session-1', true],
					})
				)
			);
			// Auth and dispatch of the background reads must yield to interaction.
			expect(
				vi.mocked(callbacks.handleMessage).mock.calls.map(([, message]) => (message as any).channel)
			).toEqual(['web:requestNewTab']);
			await vi.waitFor(() => expect(callbacks.handleMessage).toHaveBeenCalledTimes(21));
		});

		it('rechecks authorization when a queued git read runs and drops disconnected reads', async () => {
			const connection = createMockConnection();
			mockFastify.getRoute('GET', `/${securityToken}/ws`)!.handler(connection, createMockRequest());
			connection.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'bridge.invoke',
						channel: 'git:branch',
						requestId: 1,
						args: ['/repo'],
					})
				)
			);
			webLogin.enabled = true; // A fresh gate change before the scheduled dispatch.
			await vi.waitFor(() =>
				expect(connection.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required')
			);
			expect(callbacks.handleMessage).not.toHaveBeenCalled();
			webLogin.enabled = false;
			const closed = createMockConnection();
			mockFastify.getRoute('GET', `/${securityToken}/ws`)!.handler(closed, createMockRequest());
			closed.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'bridge.invoke',
						channel: 'git:info',
						requestId: 2,
						args: ['/repo'],
					})
				)
			);
			closed.emit('close', 1000);
			await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
			expect(callbacks.handleMessage).not.toHaveBeenCalled();
		});

		it('fails closed and reports an authorization exception during deferred dispatch', async () => {
			const connection = createMockConnection();
			const request = createMockRequest();
			let broken = false;
			bindPairedDeviceAuth(request, () => {
				if (broken) throw new Error('auth backend unavailable');
				return { id: 'device', username: 'device', displayName: 'Device' };
			});
			mockFastify.getRoute('GET', `/${securityToken}/ws`)!.handler(connection, request);
			connection.emit(
				'message',
				Buffer.from(
					JSON.stringify({
						type: 'bridge.invoke',
						channel: 'git:status',
						requestId: 1,
						args: ['/repo'],
					})
				)
			);
			broken = true;
			await vi.waitFor(() =>
				expect(connection.close).toHaveBeenCalledWith(1011, 'Background dispatch failed')
			);
			expect(callbacks.handleMessage).not.toHaveBeenCalled();
		});

		it.each([
			['immediate message', JSON.stringify({ type: 'ping' })],
			['malformed JSON', 'not valid json'],
		])('contains a throwing authorizer in the %s fallback', (_label, message) => {
			const connection = createMockConnection();
			const request = createMockRequest();
			const error = new Error('auth backend unavailable');
			let broken = false;
			bindPairedDeviceAuth(request, () => {
				if (broken) throw error;
				return { id: 'device', username: 'device', displayName: 'Device' };
			});
			mockFastify.getRoute('GET', `/${securityToken}/ws`)!.handler(connection, request);
			connection.send.mockClear();
			vi.mocked(logger.error).mockClear();
			broken = true;
			expect(() => connection.emit('message', message)).not.toThrow();
			expect(logger.error).toHaveBeenCalledWith(
				'Client authorization failed',
				'WebServer:WS',
				error
			);
			expect(connection.close).toHaveBeenCalledWith(1011, 'Authorization failed');
			expect(callbacks.handleMessage).not.toHaveBeenCalled();
			expect(connection.send).not.toHaveBeenCalled();
		});

		it.each([
			['immediate message', JSON.stringify({ type: 'ping' })],
			['malformed JSON', 'not valid json'],
		])('keeps the unauthorized return for %s', (_label, message) => {
			const connection = createMockConnection();
			const request = createMockRequest();
			let revoked = false;
			bindPairedDeviceAuth(request, () =>
				revoked ? undefined : { id: 'device', username: 'device', displayName: 'Device' }
			);
			mockFastify.getRoute('GET', `/${securityToken}/ws`)!.handler(connection, request);
			connection.send.mockClear();
			revoked = true;
			expect(() => connection.emit('message', message)).not.toThrow();
			expect(connection.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
			expect(callbacks.handleMessage).not.toHaveBeenCalled();
			expect(connection.send).not.toHaveBeenCalled();
		});

		it('should delegate messages to handleMessage callback', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			// Simulate incoming message
			const message = JSON.stringify({ type: 'ping' });
			connection.emit('message', message);

			expect(callbacks.handleMessage).toHaveBeenCalledWith(expect.stringMatching(/^web-client-/), {
				type: 'ping',
			});
		});

		it('should send error for invalid JSON messages', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			// Clear previous sends
			(connection.send as any).mockClear();

			// Simulate invalid message
			connection.emit('message', 'not valid json');

			const lastSend = (connection.send as any).mock.calls[0];
			const errorMsg = JSON.parse(lastSend[0]);
			expect(errorMsg.type).toBe('error');
			expect(errorMsg.message).toBe('Invalid message format');
		});

		it('should echo the requestId when handling a parsed message throws', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());
			vi.mocked(callbacks.handleMessage!).mockImplementation(() => {
				throw new Error('handler threw');
			});
			(connection.send as any).mockClear();

			connection.emit('message', JSON.stringify({ type: 'ping', requestId: 'req-1' }));

			expect(JSON.parse((connection.send as any).mock.calls[0][0])).toMatchObject({
				type: 'error',
				requestId: 'req-1',
			});
		});
	});

	describe('Disconnection Handling', () => {
		it('should notify parent on client disconnect', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const clientId = (callbacks.onClientConnect as any).mock.calls[0][0].id;

			// Simulate close event
			connection.emit('close');

			expect(callbacks.onClientDisconnect).toHaveBeenCalledWith(clientId);
		});
	});

	describe('Error Handling', () => {
		it('should notify parent on client error', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const clientId = (callbacks.onClientConnect as any).mock.calls[0][0].id;
			const error = new Error('Connection lost');

			// Simulate error event
			connection.emit('error', error);

			expect(callbacks.onClientError).toHaveBeenCalledWith(clientId, error);
		});
	});

	describe('Origin check', () => {
		it('passes the Origin and Host headers to isOriginAllowed', () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			route!.handler(
				createMockConnection(),
				createMockRequest(undefined, {
					headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
				})
			);

			expect(callbacks.isOriginAllowed).toHaveBeenCalledWith(
				'http://localhost:3000',
				'localhost:3000'
			);
		});

		it('closes a refused socket with 1008 before sending or registering anything', () => {
			(callbacks.isOriginAllowed as any).mockReturnValue(false);
			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();

			route!.handler(
				connection,
				createMockRequest(undefined, {
					headers: { host: 'localhost:3000', origin: 'https://evil.example' },
				})
			);

			expect(connection.close).toHaveBeenCalledWith(1008, 'Origin not allowed');
			expect(connection.send).not.toHaveBeenCalled();
			expect(connection.on).not.toHaveBeenCalled();
			expect(callbacks.onClientConnect).not.toHaveBeenCalled();
		});
	});

	describe('Callback Resilience', () => {
		it('refuses the connection when no origin check is wired (fails closed)', () => {
			const emptyWsRoute = new WsRoute(securityToken);
			// Don't set any callbacks
			const emptyFastify = createMockFastify();
			emptyWsRoute.registerRoute(emptyFastify as any);

			const route = emptyFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();

			// Should not throw
			expect(() => {
				route!.handler(connection, createMockRequest());
			}).not.toThrow();

			expect(connection.close).toHaveBeenCalledWith(1008, 'Origin not allowed');
			expect(connection.send).not.toHaveBeenCalled();
		});

		it('should handle partial callbacks', () => {
			const partialWsRoute = new WsRoute(securityToken);
			partialWsRoute.setCallbacks({
				isOriginAllowed: vi.fn().mockReturnValue(true),
				getSessions: vi.fn().mockReturnValue([]),
				getTheme: vi.fn().mockReturnValue(null),
				getCustomCommands: vi.fn().mockReturnValue([]),
				getAutoRunStates: vi.fn().mockReturnValue(new Map()),
				getLiveSessionInfo: vi.fn().mockReturnValue(undefined),
				isSessionLive: vi.fn().mockReturnValue(false),
				onClientConnect: vi.fn(),
				onClientDisconnect: vi.fn(),
				onClientError: vi.fn(),
				handleMessage: vi.fn(),
			});
			const partialFastify = createMockFastify();
			partialWsRoute.registerRoute(partialFastify as any);

			const route = partialFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();

			// Should not throw
			expect(() => {
				route!.handler(connection, createMockRequest());
			}).not.toThrow();
		});
	});

	describe('Multiple AutoRun States', () => {
		it('should send autorun_state for all running sessions', () => {
			(callbacks.getAutoRunStates as any).mockReturnValue(
				new Map([
					['session-1', { isRunning: true, totalTasks: 5, completedTasks: 2 }],
					['session-2', { isRunning: true, totalTasks: 3, completedTasks: 1 }],
					['session-3', { isRunning: false, totalTasks: 2, completedTasks: 2 }],
				])
			);

			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`);
			const connection = createMockConnection();
			route!.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);

			const autoRunMsgs = sentMessages.filter((m: any) => m.type === 'autorun_state');
			expect(autoRunMsgs).toHaveLength(2); // Only running sessions
			expect(autoRunMsgs.map((m: any) => m.sessionId)).toEqual(['session-1', 'session-2']);
		});

		it('strips heavy fields from legacy initial sessions_list and trims >32 KiB autorun_state payloads (UF-5)', () => {
			(callbacks.getSessions as any).mockReturnValue([
				{
					id: 'session-heavy',
					name: 'Heavy Session',
					toolType: 'claude-code',
					state: 'idle',
					inputMode: 'ai',
					cwd: '/test/project',
					groupId: null,
					aiLogs: [{ text: 'huge'.repeat(1000) }],
					shellLogs: [{ text: 'shell'.repeat(1000) }],
					snoozedTabs: [{ id: 'snoozed' }],
					autoRunState: { huge: true },
					aiTabs: [{ id: 'tab-1', name: 'Tab 1', logs: [{ text: 'tab-log' }] }],
				},
			]);
			(callbacks.getAutoRunStates as any).mockReturnValue(
				new Map([
					[
						'session-heavy',
						{
							isRunning: true,
							totalTasks: 10,
							completedTasks: 4,
							currentTaskIndex: 4,
							documents: Array.from({ length: 1500 }, (_, i) => `doc-${i}-${'x'.repeat(25)}.md`),
						},
					],
				])
			);

			const route = mockFastify.getRoute('GET', `/${securityToken}/ws`)!;
			const connection = createMockConnection();
			route.handler(connection, createMockRequest());

			const sentMessages = (connection.send as any).mock.calls.map((call: any[]) =>
				JSON.parse(call[0])
			);
			const sessionsMsg = sentMessages.find((m: any) => m.type === 'sessions_list');
			expect(sessionsMsg.sessions[0].aiLogs).toBeUndefined();
			expect(sessionsMsg.sessions[0].shellLogs).toBeUndefined();
			expect(sessionsMsg.sessions[0].snoozedTabs).toBeUndefined();
			expect(sessionsMsg.sessions[0].autoRunState).toBeUndefined();
			expect(sessionsMsg.sessions[0].aiTabs[0].logs).toBeUndefined();

			const autoRunRaw = (connection.send as any).mock.calls.find(
				(call: any[]) => JSON.parse(call[0]).type === 'autorun_state'
			)[0];
			expect(Buffer.byteLength(autoRunRaw)).toBeLessThan(32 * 1024);
			const autoRunMsg = JSON.parse(autoRunRaw);
			expect(autoRunMsg.state).toMatchObject({
				isRunning: true,
				totalTasks: 10,
				completedTasks: 4,
				currentTaskIndex: 4,
			});
			expect(autoRunMsg.state.documents).toBeUndefined();
		});
	});
});

describe('WsRoute bridge resume', () => {
	const securityToken = 'test-token-123';

	function setup(extra: Partial<WsRouteCallbacks>) {
		const route = new WsRoute(securityToken);
		const callbacks = { ...createMockCallbacks(), ...extra };
		route.setCallbacks(callbacks);
		const fastify = createMockFastify();
		route.registerRoute(fastify as any);
		return fastify.getRoute('GET', `/${securityToken}/ws`)!;
	}

	function sentFrames(connection: ReturnType<typeof createMockConnection>) {
		return (connection.send as any).mock.calls.map((call: any[]) => JSON.parse(call[0]));
	}

	function resumeRequest(query: string) {
		return { url: `/test-token/ws?${query}`, headers: { host: 'localhost:3000' } };
	}

	it('replays the missed frames right after `connected` when the client can be resumed', () => {
		const resumeBridgeClient = vi
			.fn()
			.mockReturnValue([
				JSON.stringify({ type: 'bridge.event', seq: 4 }),
				JSON.stringify({ type: 'bridge.event', seq: 5 }),
			]);
		const route = setup({ resumeBridgeClient, getBridgeEpoch: () => 'run-1' });

		const connection = createMockConnection();
		route.handler(connection, resumeRequest('since=3&epoch=run-1'));

		expect(resumeBridgeClient).toHaveBeenCalledWith('run-1', 3, undefined, false, false);
		const frames = sentFrames(connection);
		expect(frames[0]).toMatchObject({ type: 'connected', bridgeEpoch: 'run-1', resumed: true });
		expect(frames[1]).toMatchObject({ type: 'bridge.event', seq: 4 });
		expect(frames[2]).toMatchObject({ type: 'bridge.event', seq: 5 });
	});

	it('hands the client subscription to the replay so it is narrowed like a live send', () => {
		const resumeBridgeClient = vi.fn().mockReturnValue([]);
		const route = setup({ resumeBridgeClient, getBridgeEpoch: () => 'run-1' });

		const connection = createMockConnection();
		route.handler(connection, resumeRequest('since=3&epoch=run-1&sessionId=session-a'));

		expect(resumeBridgeClient).toHaveBeenCalledWith('run-1', 3, 'session-a', false, false);
	});

	// Parity M26: a client the CLI secret admitted was sent the CLI-only frames (`queue_changed`),
	// so its replay holds them too.
	it('tells the replay a client the CLI secret admitted is one, so it gets the CLI-only frames (M26)', () => {
		const resumeBridgeClient = vi.fn().mockReturnValue([]);
		const route = setup({ resumeBridgeClient, getBridgeEpoch: () => 'run-1' });

		const connection = createMockConnection();
		route.handler(connection, {
			url: '/test-token/ws?since=3&epoch=run-1',
			headers: { host: 'localhost:3000', [CLI_SECRET_HEADER]: getCliSecret() },
		});

		expect(resumeBridgeClient).toHaveBeenCalledWith('run-1', 3, undefined, true, false);
	});

	// Parity M28: a client the CLI secret admitted that reads queue changes says so on its upgrade;
	// its replay holds that audience's frames. A browser that sends the parameter is not one.
	it('tells the replay a CLI client reads queue changes when its upgrade says so, and never a browser (M28)', () => {
		const resumeBridgeClient = vi.fn().mockReturnValue([]);
		const route = setup({ resumeBridgeClient, getBridgeEpoch: () => 'run-1' });

		route.handler(createMockConnection(), {
			url: '/test-token/ws?queueChanges=1&since=3&epoch=run-1',
			headers: { host: 'localhost:3000', [CLI_SECRET_HEADER]: getCliSecret() },
		});
		expect(resumeBridgeClient).toHaveBeenLastCalledWith('run-1', 3, undefined, true, true);

		route.handler(createMockConnection(), resumeRequest('queueChanges=1&since=3&epoch=run-1'));
		expect(resumeBridgeClient).toHaveBeenLastCalledWith('run-1', 3, undefined, false, false);
	});

	it('negotiates sparse lifecycle replay for bridge browsers while keeping CLI records full', () => {
		const resumeBridgeClient = vi.fn().mockReturnValue([]);
		const route = setup({ resumeBridgeClient });
		const request = resumeRequest('bridgeChunks=1&sparseLifecycle=1&since=3&epoch=run-1');
		const browser = createMockConnection();
		const cli = createMockConnection();
		route.handler(browser, request);
		route.handler(cli, {
			...request,
			headers: { ...request.headers, [CLI_SECRET_HEADER]: getCliSecret() },
		});

		expect(resumeBridgeClient).toHaveBeenNthCalledWith(
			1,
			'run-1',
			3,
			undefined,
			false,
			false,
			true,
			true
		);
		expect(resumeBridgeClient).toHaveBeenNthCalledWith(
			2,
			'run-1',
			3,
			undefined,
			true,
			false,
			true,
			false
		);
		browser.emit('close');
		cli.emit('close');
	});

	it('reports resumed=false when the gap cannot be replayed, and never asks without a since', () => {
		const resumeBridgeClient = vi.fn().mockReturnValue(null);
		const route = setup({
			resumeBridgeClient,
			getBridgeEpoch: () => 'run-1',
			getBridgeSeq: () => 42,
		});

		const stale = createMockConnection();
		route.handler(stale, resumeRequest('since=3&epoch=run-0'));
		expect(resumeBridgeClient).toHaveBeenCalledWith('run-0', 3, undefined, false, false);
		expect(sentFrames(stale)[0]).toMatchObject({ type: 'connected', resumed: false });

		const fresh = createMockConnection();
		route.handler(fresh, createMockRequest());
		expect(resumeBridgeClient).toHaveBeenCalledTimes(1);
		// A fresh client is told where the counter stands so its first resume
		// asks for frames after THIS point, not after 0.
		expect(sentFrames(fresh)[0]).toMatchObject({
			type: 'connected',
			resumed: false,
			bridgeSeq: 42,
		});
	});
});

/**
 * The Web Login gate on the WebSocket upgrade.
 *
 * This is the enforcement point that matters most: the socket minted here can
 * invoke every registered ipcMain handler, so it IS the app. An unauthorized
 * upgrade must be closed before `onClientConnect`, or the client lands in
 * `webClients` and starts receiving every broadcast in the process.
 *
 * `maestro-cli` is admitted by the per-boot secret it presents as a header,
 * NOT by arriving over loopback: the Cloudflare tunnel and any local reverse
 * proxy deliver every remote request over 127.0.0.1 too, so an address-based
 * exemption would wave the whole internet through the moment Remote Control
 * was on.
 */
describe('WsRoute Web Login gate', () => {
	const securityToken = 'test-token-123';

	function setup() {
		const route = new WsRoute(securityToken);
		const callbacks = createMockCallbacks();
		route.setCallbacks(callbacks);
		const fastify = createMockFastify();
		route.registerRoute(fastify as any);
		return { route: fastify.getRoute('GET', `/${securityToken}/ws`)!, callbacks };
	}

	beforeEach(() => {
		webLogin.enabled = false;
		webLogin.sessions.clear();
	});

	it('accepts a maestro-cli upgrade carrying the boot secret while the gate is on', () => {
		webLogin.enabled = true;
		const { route, callbacks } = setup();
		const connection = createMockConnection();

		route.handler(
			connection,
			createMockRequest(undefined, {
				ip: '127.0.0.1',
				headers: { host: 'localhost:3000', [CLI_SECRET_HEADER]: getCliSecret() },
			})
		);

		expect(connection.close).not.toHaveBeenCalled();
		expect(callbacks.onClientConnect).toHaveBeenCalledTimes(1);
		// Admitted is not the same as signed in: a CLI caller acts as the desktop.
		expect((callbacks.onClientConnect as any).mock.calls[0][0].user).toBeUndefined();
		expect((callbacks.onClientConnect as any).mock.calls[0][0].cliAuthenticated).toBe(true);
		// ...but it is marked as the CLI, which CLI-only handlers (Computer
		// History writes) check to refuse browser sockets.
		expect((callbacks.onClientConnect as any).mock.calls[0][0].cli).toBe(true);
	});

	it('does not mark a socket without the CLI secret as the CLI', () => {
		webLogin.enabled = false;
		const { route, callbacks } = setup();
		route.handler(
			createMockConnection(),
			createMockRequest(undefined, { ip: '127.0.0.1', headers: { host: 'localhost:3000' } })
		);
		expect((callbacks.onClientConnect as any).mock.calls[0][0].cli).toBeUndefined();
	});

	it.each([true, false])(
		'sends maestro-cli no unrequested app state (login required: %s)',
		(loginRequired) => {
			webLogin.enabled = loginRequired;
			const { route, callbacks } = setup();
			callbacks.getBionifyReadingMode = vi.fn().mockReturnValue(true);
			const connection = createMockConnection();

			route.handler(
				connection,
				createMockRequest(undefined, {
					headers: { host: 'localhost:3000', [CLI_SECRET_HEADER]: getCliSecret() },
				})
			);

			const types = connection.send.mock.calls.map(([frame]) => JSON.parse(frame).type);
			expect(types).toEqual(['connected', 'autorun_state']);
			// The cost is building the list, not sending it.
			expect(callbacks.getSessions).not.toHaveBeenCalled();
		}
	);

	it('closes a bare loopback upgrade: the tunnel arrives over loopback too', () => {
		webLogin.enabled = true;
		const { route, callbacks } = setup();
		const connection = createMockConnection();

		route.handler(connection, createMockRequest(undefined, { ip: '127.0.0.1' }));

		expect(connection.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		expect(callbacks.onClientConnect).not.toHaveBeenCalled();
	});

	it('closes a LAN upgrade with no cookie using the login close code', () => {
		webLogin.enabled = true;
		const { route, callbacks } = setup();
		const connection = createMockConnection();

		route.handler(connection, createMockRequest(undefined, { ip: '192.168.1.42' }));

		expect(connection.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		// Closed BEFORE the client exists anywhere: nothing can broadcast to it.
		expect(callbacks.onClientConnect).not.toHaveBeenCalled();
		expect(connection.send).not.toHaveBeenCalled();
	});

	it('accepts a LAN upgrade carrying a valid session and stamps the account on the client', () => {
		webLogin.enabled = true;
		webLogin.sessions.set('sid-1', { id: 'u1', username: 'ada', displayName: 'Ada' });
		const { route, callbacks } = setup();
		const connection = createMockConnection();

		route.handler(
			connection,
			createMockRequest(undefined, {
				ip: '192.168.1.42',
				headers: { host: 'localhost:3000', cookie: `${WEB_LOGIN_COOKIE}=sid-1` },
			})
		);

		expect(connection.close).not.toHaveBeenCalled();
		const client = (callbacks.onClientConnect as any).mock.calls[0][0];
		expect(client.user).toEqual({ id: 'u1', username: 'ada', displayName: 'Ada' });
		expect(client.cliAuthenticated).toBe(false);
		// Revocation is keyed on the session, so the client must remember it.
		expect(client.sessionId).toBe('sid-1');
	});

	it('leaves a LAN upgrade alone while the Encore flag is off', () => {
		const { route, callbacks } = setup();
		const connection = createMockConnection();

		route.handler(connection, createMockRequest(undefined, { ip: '192.168.1.42' }));

		expect(connection.close).not.toHaveBeenCalled();
		expect(callbacks.onClientConnect).toHaveBeenCalledTimes(1);
		expect((callbacks.onClientConnect as any).mock.calls[0][0].cliAuthenticated).toBe(false);
	});
});

describe('broadcast authorization freshness', () => {
	it('denies only expired and revoked accounts on the next delivery', async () => {
		webLogin.enabled = true;
		webLogin.sessions.clear();
		webLogin.expires.clear();
		webLogin.revokedAccounts.clear();
		for (const id of ['valid', 'expired', 'revoked']) {
			webLogin.sessions.set(id, { id, username: id, displayName: id });
		}
		const service = new BroadcastService();
		const clients = new Map();
		service.setGetWebClientsCallback(() => clients);
		const route = new WsRoute('token');
		const callbacks = createMockCallbacks();
		vi.mocked(callbacks.onClientConnect).mockImplementation((client) =>
			clients.set(client.id, client)
		);
		route.setCallbacks(callbacks);
		const fastify = createMockFastify();
		route.registerRoute(fastify as any);
		const handler = fastify.getRoute('GET', '/token/ws')!.handler;
		const sockets = ['valid', 'expired', 'revoked'].map((id) => {
			const socket = createMockConnection();
			handler(
				socket,
				createMockRequest(undefined, {
					headers: { host: 'localhost', cookie: `${WEB_LOGIN_COOKIE}=${id}` },
				})
			);
			socket.send.mockClear();
			return socket;
		});
		service.broadcastToAll({ type: 'before' });
		webLogin.expires.set('expired', Date.now());
		webLogin.revokedAccounts.add('revoked');
		await new Promise<void>((resolve) => setImmediate(resolve));
		service.broadcastToAll({ type: 'after' });
		expect(sockets.map((socket) => socket.send.mock.calls.length)).toEqual([2, 1, 1]);
		for (const socket of sockets.slice(1))
			expect(socket.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		for (const socket of sockets) socket.emit('close');
		webLogin.expires.clear();
		webLogin.revokedAccounts.clear();
	});
	it.each([1, 5, 10])(
		'reads the global flag once for %i real route clients per delivery',
		(count) => {
			webLogin.enabled = true;
			webLogin.sessions.clear();
			webLogin.sessions.set('valid', { id: 'u', username: 'u', displayName: 'U' });
			const service = new BroadcastService();
			const clients = new Map();
			service.setGetWebClientsCallback(() => clients);
			const route = new WsRoute('token');
			const callbacks = createMockCallbacks();
			vi.mocked(callbacks.onClientConnect).mockImplementation((client) =>
				clients.set(client.id, client)
			);
			route.setCallbacks(callbacks);
			const fastify = createMockFastify();
			route.registerRoute(fastify as any);
			const handler = fastify.getRoute('GET', '/token/ws')!.handler;
			const sockets = Array.from({ length: count }, () => {
				const socket = createMockConnection();
				handler(
					socket,
					createMockRequest(undefined, {
						headers: { host: 'localhost', cookie: `${WEB_LOGIN_COOKIE}=valid` },
					})
				);
				socket.send.mockClear();
				return socket;
			});
			webLogin.reads = 0;
			service.broadcastToAll({ type: 'test' });
			expect(webLogin.reads).toBe(1);
			for (const socket of sockets) expect(socket.send).toHaveBeenCalledTimes(1);
		}
	);

	it('rechecks sessions, device and host admission, CLI and login toggles on later deliveries', async () => {
		webLogin.enabled = true;
		webLogin.sessions.clear();
		const user = { id: 'u', username: 'u', displayName: 'U' };
		webLogin.sessions.set('valid', user);
		let deviceValid = true;
		let hostValid = true;
		const clients = new Map();
		const service = new BroadcastService();
		service.setGetWebClientsCallback(() => clients);
		const route = new WsRoute('token');
		const callbacks = createMockCallbacks();
		vi.mocked(callbacks.onClientConnect).mockImplementation((client) =>
			clients.set(client.id, client)
		);
		route.setCallbacks(callbacks);
		const fastify = createMockFastify();
		route.registerRoute(
			fastify as any,
			'token',
			(request) => request.headers.host !== 'revocable' || hostValid
		);
		const handler = fastify.getRoute('GET', '/token/ws')!.handler;
		const connect = (request: any) => {
			const socket = createMockConnection();
			handler(socket, request);
			socket.send.mockClear();
			return socket;
		};
		const session = connect(
			createMockRequest(undefined, {
				headers: { host: 'localhost', cookie: `${WEB_LOGIN_COOKIE}=valid` },
			})
		);
		const deviceRequest = createMockRequest();
		bindPairedDeviceAuth(deviceRequest, () => (deviceValid ? user : undefined));
		const device = connect(deviceRequest);
		const host = connect(
			createMockRequest(undefined, {
				headers: { host: 'revocable', cookie: `${WEB_LOGIN_COOKIE}=valid` },
			})
		);
		const cli = connect(
			createMockRequest(undefined, {
				headers: { host: 'localhost', [CLI_SECRET_HEADER]: getCliSecret() },
			})
		);
		service.broadcastToAll({ type: 'before' });
		for (const socket of [session, device, host, cli]) expect(socket.send).toHaveBeenCalledTimes(1);
		webLogin.sessions.delete('valid');
		deviceValid = false;
		hostValid = false;
		await new Promise<void>((resolve) => setImmediate(resolve));
		service.broadcastToAll({ type: 'after' });
		for (const socket of [session, device, host]) expect(socket.send).toHaveBeenCalledTimes(1);
		expect(cli.send).toHaveBeenCalledTimes(2);
		expect(session.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		expect(device.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		expect(host.close).toHaveBeenCalledWith(4403, 'Host admission expired or revoked');
		for (const socket of [session, device, host]) expect(socket.readyState).toBe(WebSocket.CLOSED);
		webLogin.enabled = false;
		const guest = connect(createMockRequest());
		expect(guest.readyState).toBe(WebSocket.OPEN);
		service.broadcastToAll({ type: 'gate-off' });
		expect(guest.send).toHaveBeenCalledTimes(1);
		expect(guest.send).toHaveBeenCalledWith(expect.stringContaining('"type":"gate-off"'));
		for (const socket of [session, device, host]) expect(socket.send).toHaveBeenCalledTimes(1);
		expect(cli.send).toHaveBeenCalledTimes(3);
		webLogin.enabled = true;
		service.broadcastToAll({ type: 'gate-on' });
		expect(guest.send).toHaveBeenCalledTimes(1);
		expect(guest.close).toHaveBeenCalledWith(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
		expect(guest.readyState).toBe(WebSocket.CLOSED);
		for (const socket of [session, device, host]) expect(socket.send).toHaveBeenCalledTimes(1);
		expect(cli.send).toHaveBeenCalledTimes(4);
		for (const socket of [session, device, host, cli, guest]) socket.emit('close');
	});

	it('bounds positive WS auth cache by nextRenewalCheckAt so long-lived browser sessions keep renewing daily', () => {
		const t0 = 1_700_000_000_000;
		const dayMs = 24 * 60 * 60 * 1000;
		const ttlMs = 30 * dayMs;
		let now = t0;
		let version = 1;
		let expiresAt = t0 + ttlMs;
		const user = { id: 'u1', username: 'alice', displayName: 'Alice' };
		const resolveWithExpiry = vi.fn((sessionId?: string) => {
			if (sessionId !== 'sess-1' || expiresAt <= now) return undefined;
			const slid = now + ttlMs;
			if (slid - expiresAt > dayMs) {
				expiresAt = slid;
				version += 1;
			}
			return {
				user,
				expiresAt,
				nextRenewalCheckAt: expiresAt - ttlMs + dayMs + 1,
			};
		});

		const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
		webLogin.enabled = true;
		webLogin.storeOverride = {
			getVersion: () => version,
			resolveSessionWithExpiry: resolveWithExpiry,
			resolveSession: (id?: string) => resolveWithExpiry(id)?.user,
		};
		try {
			const route = new WsRoute('token');
			const callbacks = createMockCallbacks();
			route.setCallbacks(callbacks);
			const fastify = createMockFastify();
			route.registerRoute(fastify as any);
			const handler = fastify.getRoute('GET', '/token/ws')!.handler;
			const socket = createMockConnection();
			handler(
				socket,
				createMockRequest(undefined, {
					headers: { host: 'localhost', cookie: `${WEB_LOGIN_COOKIE}=sess-1` },
				})
			);
			resolveWithExpiry.mockClear();

			// First frame populates cache; second frame within 24h hits cache (no store lookup).
			socket.emit('message', JSON.stringify({ type: 'ping' }));
			socket.emit('message', JSON.stringify({ type: 'ping' }));
			expect(resolveWithExpiry).toHaveBeenCalledTimes(1);

			// Advance past 24h renewal check (still well before 30d expiry): cache expires and slides session.
			now = t0 + dayMs + 10;
			socket.emit('message', JSON.stringify({ type: 'ping' }));
			expect(resolveWithExpiry).toHaveBeenCalledTimes(2);
			expect(expiresAt).toBe(now + ttlMs);

			// Immediately after renewal, next frame hits the refreshed cache again.
			socket.emit('message', JSON.stringify({ type: 'ping' }));
			expect(resolveWithExpiry).toHaveBeenCalledTimes(2);
			socket.emit('close');
		} finally {
			webLogin.storeOverride = null;
			nowSpy.mockRestore();
		}
	});
});
