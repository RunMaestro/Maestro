/**
 * Tests for ApiRoutes
 *
 * API Routes handle REST API requests from web clients.
 * Routes are protected by a security token prefix.
 *
 * Endpoints tested:
 * - GET /api/sessions - List all sessions with live info
 * - GET /api/session/:id - Get single session detail
 * - POST /api/session/:id/send - Send command to session
 * - GET /api/theme - Get current theme
 * - POST /api/session/:id/interrupt - Interrupt session
 * - GET /api/history - Get history entries
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	ApiRoutes,
	type ApiRouteCallbacks,
	type RateLimitConfig,
} from '../../../../main/web-server/routes/apiRoutes';
import { interruptTurnFailure, type InterruptTurnResult } from '../../../../shared/turnInterrupt';

/**
 * Create mock callbacks with all methods as vi.fn()
 */
function createMockCallbacks(): ApiRouteCallbacks {
	return {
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
		getSessionDetail: vi.fn().mockReturnValue({
			id: 'session-1',
			name: 'Session 1',
			toolType: 'claude-code',
			state: 'idle',
			inputMode: 'ai',
			cwd: '/test/project',
			aiTabs: [{ id: 'tab-1', name: 'Tab 1', logs: [] }],
			activeAITabId: 'tab-1',
		}),
		getTheme: vi.fn().mockReturnValue({
			name: 'dark',
			background: '#1a1a1a',
			foreground: '#ffffff',
		}),
		writeToSession: vi.fn().mockReturnValue(true),
		interruptSession: vi.fn().mockResolvedValue({
			success: true,
			sessionId: 'session-1',
			tabId: null,
			wasBusy: true,
			interrupted: true,
			stoppedTabIds: ['tab-a'],
			exited: true,
		}),
		getHistory: vi
			.fn()
			.mockReturnValue([{ id: '1', command: 'test command', timestamp: Date.now() }]),
		getLiveSessionInfo: vi.fn().mockReturnValue({
			sessionId: 'session-1',
			agentSessionId: 'claude-agent-123',
			enabledAt: Date.now(),
		}),
		isSessionLive: vi.fn().mockReturnValue(true),
	};
}

/**
 * Mock Fastify instance with route registration tracking
 */
function createMockFastify() {
	const routes: Map<string, { handler: Function; config?: any }> = new Map();

	return {
		get: vi.fn((path: string, options: any, handler?: Function) => {
			const h = handler || options;
			const config = handler ? options?.config : undefined;
			routes.set(`GET:${path}`, { handler: h, config });
		}),
		post: vi.fn((path: string, options: any, handler?: Function) => {
			const h = handler || options;
			const config = handler ? options?.config : undefined;
			routes.set(`POST:${path}`, { handler: h, config });
		}),
		getRoute: (method: string, path: string) => routes.get(`${method}:${path}`),
		routes,
	};
}

/**
 * Mock reply object
 */
function createMockReply() {
	const reply: any = {
		code: vi.fn().mockReturnThis(),
		send: vi.fn().mockReturnThis(),
		type: vi.fn().mockReturnThis(),
	};
	return reply;
}

describe('ApiRoutes', () => {
	const securityToken = 'test-token-123';
	const rateLimitConfig: RateLimitConfig = {
		max: 100,
		maxPost: 30,
		timeWindow: 60000, // 1 minute in milliseconds
		enabled: true,
	};

	let apiRoutes: ApiRoutes;
	let callbacks: ApiRouteCallbacks;
	let mockFastify: ReturnType<typeof createMockFastify>;

	beforeEach(() => {
		apiRoutes = new ApiRoutes(securityToken, rateLimitConfig);
		callbacks = createMockCallbacks();
		apiRoutes.setCallbacks(callbacks);
		mockFastify = createMockFastify();
		apiRoutes.registerRoutes(mockFastify as any);
	});

	describe('Route Registration', () => {
		it('should register all API routes', () => {
			expect(mockFastify.get).toHaveBeenCalledTimes(4); // sessions, session/:id, theme, history
			expect(mockFastify.post).toHaveBeenCalledTimes(2); // send, interrupt
		});

		it('should register routes with correct token prefix', () => {
			expect(mockFastify.routes.has(`GET:/${securityToken}/api/sessions`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/api/session/:id`)).toBe(true);
			expect(mockFastify.routes.has(`POST:/${securityToken}/api/session/:id/send`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/api/theme`)).toBe(true);
			expect(mockFastify.routes.has(`POST:/${securityToken}/api/session/:id/interrupt`)).toBe(true);
			expect(mockFastify.routes.has(`GET:/${securityToken}/api/history`)).toBe(true);
		});

		it('should configure rate limiting for GET routes', () => {
			const sessionsRoute = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`);
			expect(sessionsRoute?.config?.rateLimit?.max).toBe(rateLimitConfig.max);
			expect(sessionsRoute?.config?.rateLimit?.timeWindow).toBe(rateLimitConfig.timeWindow);
		});

		it('should configure stricter rate limiting for POST routes', () => {
			const sendRoute = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/send`);
			expect(sendRoute?.config?.rateLimit?.max).toBe(rateLimitConfig.maxPost);
		});
	});

	describe('GET /api/sessions', () => {
		it('should return all sessions with live info', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`);
			const result = await route!.handler();

			expect(result.sessions).toHaveLength(2);
			expect(result.count).toBe(2);
			expect(result.timestamp).toBeDefined();
			expect(callbacks.getSessions).toHaveBeenCalled();
		});

		it('should enrich sessions with live info', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`);
			const result = await route!.handler();

			expect(result.sessions[0].agentSessionId).toBe('claude-agent-123');
			expect(result.sessions[0].isLive).toBe(true);
			expect(result.sessions[0].liveEnabledAt).toBeDefined();
		});

		it('should return empty array when no callbacks configured', async () => {
			const emptyRoutes = new ApiRoutes(securityToken, rateLimitConfig);
			const emptyFastify = createMockFastify();
			emptyRoutes.registerRoutes(emptyFastify as any);

			const route = emptyFastify.getRoute('GET', `/${securityToken}/api/sessions`);
			const result = await route!.handler();

			expect(result.sessions).toEqual([]);
			expect(result.count).toBe(0);
		});

		it('returns ETag and 304 Not Modified when If-None-Match matches sessions payload', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`);
			const headers = new Map<string, string>();
			const reply1: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn((k: string, v: string) => {
					headers.set(k.toLowerCase(), v);
					return reply1;
				}),
			};
			await route!.handler({ headers: {} }, reply1);
			const etag = headers.get('etag');
			expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);

			const reply2: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn().mockReturnThis(),
			};
			await route!.handler({ headers: { 'if-none-match': etag } }, reply2);
			expect(reply2.code).toHaveBeenCalledWith(304);
		});

		it('short-circuits 304 BEFORE calling getSessions when getSessionsRevision matches, and invalidates on revision bump (UF-6)', async () => {
			let rev = 's1-h0-d0-l0';
			const getSessions = vi.fn().mockReturnValue([
				{
					id: 'session-1',
					name: 'Session 1',
					toolType: 'claude-code',
					state: 'idle',
					inputMode: 'ai',
					cwd: '/test/project',
					groupId: null,
				},
			]);
			apiRoutes.setCallbacks({
				...callbacks,
				getSessions,
				getSessionsRevision: () => rev,
			});
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`)!;

			const headers1 = new Map<string, string>();
			const reply1: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				getHeader: (k: string) => headers1.get(k.toLowerCase()),
				header: vi.fn((k: string, v: string) => {
					headers1.set(k.toLowerCase(), v);
					return reply1;
				}),
			};
			const firstResult = await route.handler({ headers: {} }, reply1);
			expect(firstResult.count).toBe(1);
			expect(getSessions).toHaveBeenCalledTimes(1);
			expect(headers1.get('etag')).toBe('W/"s1-h0-d0-l0"');
			expect(headers1.get('cache-control')).toBe('no-cache');
			expect(headers1.get('vary')).toBe('Accept-Encoding');

			// Matching If-None-Match returns 304 without calling getSessions again!
			const headers2 = new Map<string, string>();
			const reply2: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				getHeader: (k: string) => headers2.get(k.toLowerCase()),
				header: vi.fn((k: string, v: string) => {
					headers2.set(k.toLowerCase(), v);
					return reply2;
				}),
			};
			await route.handler({ headers: { 'if-none-match': 'W/"s1-h0-d0-l0"' } }, reply2);
			expect(reply2.code).toHaveBeenCalledWith(304);
			expect(getSessions).toHaveBeenCalledTimes(1);
			expect(headers2.get('etag')).toBe('W/"s1-h0-d0-l0"');
			expect(headers2.get('vary')).toBe('Accept-Encoding');

			// State mutation bumps revision -> stale ETag no longer returns 304.
			rev = 's2-h0-d0-l1';
			const headers3 = new Map<string, string>();
			const reply3: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				getHeader: (k: string) => headers3.get(k.toLowerCase()),
				header: vi.fn((k: string, v: string) => {
					headers3.set(k.toLowerCase(), v);
					return reply3;
				}),
			};
			const thirdResult = await route.handler(
				{ headers: { 'if-none-match': 'W/"s1-h0-d0-l0"' } },
				reply3
			);
			expect(reply3.code).not.toHaveBeenCalledWith(304);
			expect(thirdResult.count).toBe(1);
			expect(getSessions).toHaveBeenCalledTimes(2);
			expect(headers3.get('etag')).toBe('W/"s2-h0-d0-l1"');
		});

		it('does not throw when fallback ETag payload contains undefined array elements (UF-6)', async () => {
			(callbacks.getSessions as any).mockReturnValue([
				{
					id: 'session-1',
					name: 'Session 1',
					toolType: 'claude-code',
					state: 'idle',
					inputMode: 'ai',
					cwd: '/test/project',
					groupId: null,
					aiTabs: [undefined],
				},
			]);
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`)!;
			const reply: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn().mockReturnThis(),
			};
			const result = await route.handler({ headers: {} }, reply);
			expect(result.count).toBe(1);
			expect(reply.header).toHaveBeenCalledWith('ETag', expect.stringMatching(/^W\/"/));
		});

		it('computes deterministic canonicalJson weak ETags regardless of object key order', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/theme`)!;
			(callbacks.getTheme as any).mockReturnValue({
				name: 'dark',
				background: '#1a1a1a',
				foreground: '#ffffff',
			});
			const headers1 = new Map<string, string>();
			const reply1: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn((k: string, v: string) => {
					headers1.set(k.toLowerCase(), v);
					return reply1;
				}),
			};
			await route.handler({ headers: {} }, reply1);
			const etag1 = headers1.get('etag');
			expect(etag1).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);

			// Same theme data with reversed key insertion order must yield the exact same ETag
			// and satisfy If-None-Match with 304.
			(callbacks.getTheme as any).mockReturnValue({
				foreground: '#ffffff',
				background: '#1a1a1a',
				name: 'dark',
			});
			const headers2 = new Map<string, string>();
			const reply2: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn((k: string, v: string) => {
					headers2.set(k.toLowerCase(), v);
					return reply2;
				}),
			};
			await route.handler({ headers: { 'if-none-match': etag1 } }, reply2);
			expect(headers2.get('etag')).toBe(etag1);
			expect(reply2.code).toHaveBeenCalledWith(304);
		});

		it('tags /api/sessions with the atomic snapshot revision instead of re-reading after body capture', async () => {
			let currentRev = 'rev-idle';
			const getSessionsRevision = vi.fn(() => currentRev);
			const getSessionsWithRevision = vi.fn(() => {
				// Snapshot observes idle state + rev-idle, then an external CLI process flips
				// currentRev to rev-busy before the handler writes response headers.
				const snapshot = {
					sessions: [
						{
							id: 'session-1',
							name: 'Session 1',
							toolType: 'claude-code',
							state: 'idle',
							inputMode: 'ai',
							cwd: '/test/project',
							groupId: null,
							groupName: null,
							groupEmoji: null,
						},
					],
					revision: currentRev,
				};
				currentRev = 'rev-busy';
				return snapshot;
			});

			apiRoutes.setCallbacks({
				...callbacks,
				getSessionsRevision,
				getSessionsWithRevision,
			});
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`)!;

			const headers1 = new Map<string, string>();
			const reply1: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				getHeader: (k: string) => headers1.get(k.toLowerCase()),
				header: vi.fn((k: string, v: string) => {
					headers1.set(k.toLowerCase(), v);
					return reply1;
				}),
			};
			const res1 = await route.handler({ headers: {} }, reply1);
			expect(res1.sessions[0].state).toBe('idle');
			// Must carry rev-idle (matching the idle body), NOT rev-busy!
			expect(headers1.get('etag')).toBe('W/"rev-idle"');
			expect(getSessionsRevision).toHaveBeenCalledTimes(1);
			expect(getSessionsWithRevision).toHaveBeenCalledTimes(1);

			// Next poll sending the idle ETag sees rev-busy and does NOT falsely 304.
			getSessionsWithRevision.mockReturnValueOnce({
				sessions: [
					{
						id: 'session-1',
						name: 'Session 1',
						toolType: 'claude-code',
						state: 'busy',
						inputMode: 'ai',
						cwd: '/test/project',
						groupId: null,
						groupName: null,
						groupEmoji: null,
					},
				],
				revision: 'rev-busy',
			});
			const headers2 = new Map<string, string>();
			const reply2: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				getHeader: (k: string) => headers2.get(k.toLowerCase()),
				header: vi.fn((k: string, v: string) => {
					headers2.set(k.toLowerCase(), v);
					return reply2;
				}),
			};
			const res2 = await route.handler(
				{ headers: { 'if-none-match': headers1.get('etag') } },
				reply2
			);
			expect(reply2.code).not.toHaveBeenCalledWith(304);
			expect(res2.sessions[0].state).toBe('busy');
			expect(headers2.get('etag')).toBe('W/"rev-busy"');
		});

		it('does not re-read getSessionsRevision after getSessions when no snapshot callback is provided', async () => {
			let currentRev = 'rev-before';
			const getSessionsRevision = vi.fn(() => currentRev);
			const getSessions = vi.fn(() => {
				// Simulate revision advancing during getSessions()
				currentRev = 'rev-after';
				return [
					{
						id: 'session-1',
						name: 'Session 1',
						toolType: 'claude-code',
						state: 'idle',
						inputMode: 'ai',
						cwd: '/test/project',
						groupId: null,
						groupName: null,
						groupEmoji: null,
					},
				];
			});

			apiRoutes.setCallbacks({
				...callbacks,
				getSessions,
				getSessionsRevision,
			});
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/sessions`)!;

			const headers = new Map<string, string>();
			const reply: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				getHeader: (k: string) => headers.get(k.toLowerCase()),
				header: vi.fn((k: string, v: string) => {
					headers.set(k.toLowerCase(), v);
					return reply;
				}),
			};
			await route.handler({ headers: {} }, reply);
			expect(getSessionsRevision).toHaveBeenCalledTimes(1);
			expect(headers.get('etag')).toBe('W/"rev-before"');
		});
	});

	describe('GET /api/session/:id', () => {
		it('should return session detail', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/session/:id`);
			const reply = createMockReply();
			const result = await route!.handler({ params: { id: 'session-1' }, query: {} }, reply);

			expect(result.session.id).toBe('session-1');
			expect(result.session.agentSessionId).toBe('claude-agent-123');
			expect(result.session.isLive).toBe(true);
			expect(callbacks.getSessionDetail).toHaveBeenCalledWith('session-1', undefined);
		});

		it('should pass tabId query param to callback', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/session/:id`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' }, query: { tabId: 'tab-5' } }, reply);

			expect(callbacks.getSessionDetail).toHaveBeenCalledWith('session-1', 'tab-5');
		});

		it('should return 404 for non-existent session', async () => {
			(callbacks.getSessionDetail as any).mockReturnValue(null);

			const route = mockFastify.getRoute('GET', `/${securityToken}/api/session/:id`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'nonexistent' }, query: {} }, reply);

			expect(reply.code).toHaveBeenCalledWith(404);
			expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: 'Not Found' }));
		});

		it('should return 503 when getSessionDetail callback not configured', async () => {
			const emptyRoutes = new ApiRoutes(securityToken, rateLimitConfig);
			const emptyFastify = createMockFastify();
			emptyRoutes.registerRoutes(emptyFastify as any);

			const route = emptyFastify.getRoute('GET', `/${securityToken}/api/session/:id`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' }, query: {} }, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
			expect(reply.send).toHaveBeenCalledWith(
				expect.objectContaining({ error: 'Service Unavailable' })
			);
		});
	});

	describe('POST /api/session/:id/send', () => {
		it('should send command to session', async () => {
			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/send`);
			const reply = createMockReply();
			const result = await route!.handler(
				{ params: { id: 'session-1' }, body: { command: 'ls -la' } },
				reply
			);

			expect(result.success).toBe(true);
			expect(result.sessionId).toBe('session-1');
			expect(callbacks.writeToSession).toHaveBeenCalledWith('session-1', 'ls -la\n');
		});

		it('should return 400 for missing command', async () => {
			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/send`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' }, body: {} }, reply);

			expect(reply.code).toHaveBeenCalledWith(400);
			expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: 'Bad Request' }));
		});

		it('should return 400 for non-string command', async () => {
			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/send`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' }, body: { command: 123 } }, reply);

			expect(reply.code).toHaveBeenCalledWith(400);
		});

		it('should return 500 when writeToSession fails', async () => {
			(callbacks.writeToSession as any).mockReturnValue(false);

			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/send`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' }, body: { command: 'test' } }, reply);

			expect(reply.code).toHaveBeenCalledWith(500);
			expect(reply.send).toHaveBeenCalledWith(
				expect.objectContaining({ error: 'Internal Server Error' })
			);
		});

		it('should return 503 when writeToSession callback not configured', async () => {
			const emptyRoutes = new ApiRoutes(securityToken, rateLimitConfig);
			const emptyFastify = createMockFastify();
			emptyRoutes.registerRoutes(emptyFastify as any);

			const route = emptyFastify.getRoute('POST', `/${securityToken}/api/session/:id/send`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' }, body: { command: 'test' } }, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
		});
	});

	describe('GET /api/theme', () => {
		it('should return current theme', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/theme`);
			const reply = createMockReply();
			const result = await route!.handler({}, reply);

			expect(result.theme.name).toBe('dark');
			expect(result.timestamp).toBeDefined();
			expect(callbacks.getTheme).toHaveBeenCalled();
		});

		it('should return 404 when no theme configured', async () => {
			(callbacks.getTheme as any).mockReturnValue(null);

			const route = mockFastify.getRoute('GET', `/${securityToken}/api/theme`);
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(404);
			expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: 'Not Found' }));
		});

		it('should return 503 when getTheme callback not configured', async () => {
			const emptyRoutes = new ApiRoutes(securityToken, rateLimitConfig);
			const emptyFastify = createMockFastify();
			emptyRoutes.registerRoutes(emptyFastify as any);

			const route = emptyFastify.getRoute('GET', `/${securityToken}/api/theme`);
			const reply = createMockReply();
			await route!.handler({}, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
		});

		it('returns ETag and 304 Not Modified when If-None-Match matches theme', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/theme`);
			const headers = new Map<string, string>();
			const reply1: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn((k: string, v: string) => {
					headers.set(k.toLowerCase(), v);
					return reply1;
				}),
			};
			await route!.handler({ headers: {} }, reply1);
			const etag = headers.get('etag');
			expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);

			const reply2: any = {
				code: vi.fn().mockReturnThis(),
				send: vi.fn().mockReturnThis(),
				header: vi.fn().mockReturnThis(),
			};
			await route!.handler({ headers: { 'if-none-match': etag } }, reply2);
			expect(reply2.code).toHaveBeenCalledWith(304);
		});
	});

	describe('POST /api/session/:id/interrupt', () => {
		const stopped = (overrides: Partial<InterruptTurnResult> = {}): InterruptTurnResult => ({
			success: true,
			sessionId: 'session-1',
			tabId: null,
			wasBusy: true,
			interrupted: true,
			stoppedTabIds: ['tab-a'],
			exited: true,
			...overrides,
		});

		it('should interrupt session successfully and report what stopped', async () => {
			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);
			const reply = createMockReply();
			const result = await route!.handler({ params: { id: 'session-1' } }, reply);

			expect(result).toMatchObject({
				success: true,
				message: 'Interrupt signal sent successfully',
				sessionId: 'session-1',
				tabId: null,
				wasBusy: true,
				interrupted: true,
				stoppedTabIds: ['tab-a'],
				exited: true,
			});
			expect(callbacks.interruptSession).toHaveBeenCalledWith('session-1', undefined);
		});

		it('reads tabId from the query string, then the JSON body', async () => {
			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);

			await route!.handler(
				{ params: { id: 'session-1' }, query: { tabId: 'tab-q' }, body: { tabId: 'tab-b' } },
				createMockReply()
			);
			expect(callbacks.interruptSession).toHaveBeenLastCalledWith('session-1', 'tab-q');

			await route!.handler(
				{ params: { id: 'session-1' }, body: { tabId: 'tab-b' } },
				createMockReply()
			);
			expect(callbacks.interruptSession).toHaveBeenLastCalledWith('session-1', 'tab-b');

			// Not a string, or empty: the whole agent, never a bogus tab id.
			await route!.handler({ params: { id: 'session-1' }, body: { tabId: 42 } }, createMockReply());
			expect(callbacks.interruptSession).toHaveBeenLastCalledWith('session-1', undefined);
		});

		it('answers "Nothing to stop" as a success when nothing ran', async () => {
			(callbacks.interruptSession as any).mockResolvedValue(
				stopped({ wasBusy: false, interrupted: false, stoppedTabIds: [], exited: false })
			);

			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);
			const reply = createMockReply();
			const result = await route!.handler({ params: { id: 'session-1' } }, reply);

			expect(reply.code).not.toHaveBeenCalled();
			expect(result).toMatchObject({ success: true, message: 'Nothing to stop', wasBusy: false });
		});

		it.each(['AGENT_NOT_FOUND', 'TAB_NOT_FOUND'] as const)(
			'should return 404 on %s',
			async (code) => {
				(callbacks.interruptSession as any).mockResolvedValue(
					interruptTurnFailure('session-1', 'tab-x', code, 'gone')
				);

				const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);
				const reply = createMockReply();
				await route!.handler({ params: { id: 'session-1' } }, reply);

				expect(reply.code).toHaveBeenCalledWith(404);
				expect(reply.send).toHaveBeenCalledWith(
					expect.objectContaining({ code, sessionId: 'session-1', tabId: 'tab-x' })
				);
			}
		);

		it('should return 500 when interrupt fails', async () => {
			(callbacks.interruptSession as any).mockResolvedValue(
				interruptTurnFailure('session-1', null, 'SIGNAL_FAILED', 'kill failed')
			);

			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' } }, reply);

			expect(reply.code).toHaveBeenCalledWith(500);
			expect(reply.send).toHaveBeenCalledWith(
				expect.objectContaining({
					code: 'SIGNAL_FAILED',
					message: expect.stringContaining('kill failed'),
				})
			);
		});

		it('should return 500 when interrupt throws error', async () => {
			(callbacks.interruptSession as any).mockRejectedValue(new Error('Session not found'));

			const route = mockFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' } }, reply);

			expect(reply.code).toHaveBeenCalledWith(500);
			expect(reply.send).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining('Session not found'),
				})
			);
		});

		it('should return 503 when interruptSession callback not configured', async () => {
			const emptyRoutes = new ApiRoutes(securityToken, rateLimitConfig);
			const emptyFastify = createMockFastify();
			emptyRoutes.registerRoutes(emptyFastify as any);

			const route = emptyFastify.getRoute('POST', `/${securityToken}/api/session/:id/interrupt`);
			const reply = createMockReply();
			await route!.handler({ params: { id: 'session-1' } }, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
		});
	});

	describe('GET /api/history', () => {
		it('should return history entries', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/history`);
			const reply = createMockReply();
			const result = await route!.handler({ query: {} }, reply);

			expect(result.entries).toHaveLength(1);
			expect(result.count).toBe(1);
			expect(callbacks.getHistory).toHaveBeenCalledWith(undefined, undefined);
		});

		it('should pass projectPath and sessionId to callback', async () => {
			const route = mockFastify.getRoute('GET', `/${securityToken}/api/history`);
			const reply = createMockReply();
			await route!.handler({ query: { projectPath: '/test', sessionId: 'session-1' } }, reply);

			expect(callbacks.getHistory).toHaveBeenCalledWith('/test', 'session-1');
		});

		it('should return 500 when getHistory throws error', async () => {
			(callbacks.getHistory as any).mockImplementation(() => {
				throw new Error('Database error');
			});

			const route = mockFastify.getRoute('GET', `/${securityToken}/api/history`);
			const reply = createMockReply();
			await route!.handler({ query: {} }, reply);

			expect(reply.code).toHaveBeenCalledWith(500);
			expect(reply.send).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining('Database error'),
				})
			);
		});

		it('should return 503 when getHistory callback not configured', async () => {
			const emptyRoutes = new ApiRoutes(securityToken, rateLimitConfig);
			const emptyFastify = createMockFastify();
			emptyRoutes.registerRoutes(emptyFastify as any);

			const route = emptyFastify.getRoute('GET', `/${securityToken}/api/history`);
			const reply = createMockReply();
			await route!.handler({ query: {} }, reply);

			expect(reply.code).toHaveBeenCalledWith(503);
		});

		it('returns ETag and 304 Not Modified on GET /api/session/:id and GET /api/history when unchanged', async () => {
			const sessionDetail = {
				id: 'session-etag',
				name: 'ETag Agent',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/tmp/proj',
				aiLogs: [],
				shellLogs: [],
			};
			const historyEntries = [{ id: 'h1', type: 'AUTO', timestamp: 1000, summary: 'Done' }];
			apiRoutes.setCallbacks({
				...createMockCallbacks(),
				getSessionDetail: vi.fn(() => sessionDetail as any),
				getHistory: vi.fn(async () => historyEntries as any),
			});

			const sessionRoute = mockFastify.getRoute('GET', `/${securityToken}/api/session/:id`)!;
			const firstReply = createMockReply();
			let sessionEtag = '';
			firstReply.header = vi.fn((name: string, val: string) => {
				if (name === 'ETag') sessionEtag = val;
				return firstReply;
			});
			await sessionRoute.handler(
				{ params: { id: 'session-etag' }, query: {}, headers: {} },
				firstReply
			);
			expect(sessionEtag).toMatch(/^W\/"/);

			const secondReply = createMockReply();
			secondReply.header = vi.fn().mockReturnThis();
			await sessionRoute.handler(
				{ params: { id: 'session-etag' }, query: {}, headers: { 'if-none-match': sessionEtag } },
				secondReply
			);
			expect(secondReply.code).toHaveBeenCalledWith(304);

			const historyRoute = mockFastify.getRoute('GET', `/${securityToken}/api/history`)!;
			const histReply1 = createMockReply();
			let historyEtag = '';
			histReply1.header = vi.fn((name: string, val: string) => {
				if (name === 'ETag') historyEtag = val;
				return histReply1;
			});
			await historyRoute.handler({ query: {}, headers: {} }, histReply1);
			expect(historyEtag).toMatch(/^W\/"/);

			const histReply2 = createMockReply();
			histReply2.header = vi.fn().mockReturnThis();
			await historyRoute.handler(
				{ query: {}, headers: { 'if-none-match': historyEtag } },
				histReply2
			);
			expect(histReply2.code).toHaveBeenCalledWith(304);
		});
	});

	describe('Rate Limit Configuration', () => {
		it('should update rate limit config', () => {
			const newConfig: RateLimitConfig = {
				max: 200,
				maxPost: 50,
				timeWindow: 120000, // 2 minutes in milliseconds
				enabled: true,
			};
			apiRoutes.updateRateLimitConfig(newConfig);

			// Re-register routes to see new config
			const newFastify = createMockFastify();
			apiRoutes.registerRoutes(newFastify as any);

			const sessionsRoute = newFastify.getRoute('GET', `/${securityToken}/api/sessions`);
			expect(sessionsRoute?.config?.rateLimit?.max).toBe(200);
		});
	});
});
