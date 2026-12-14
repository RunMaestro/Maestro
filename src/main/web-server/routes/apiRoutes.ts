/**
 * API Routes for Web Server
 *
 * This module contains all REST API route handlers extracted from web-server.ts.
 * Routes are under /$TOKEN/api/* and handle session data, theme, history, and commands.
 *
 * API Endpoints:
 * - GET /api/sessions - List all sessions with live info
 * - GET /api/session/:id - Get single session detail
 * - POST /api/session/:id/send - Send command to session
 * - GET /api/theme - Get current theme
 * - POST /api/session/:id/interrupt - Interrupt session
 * - GET /api/history - Get history entries
 */

import { createHash } from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { canonicalJson } from '../../../shared/canonicalJson';
import { HistoryEntry } from '../../../shared/types';
import { logger } from '../../utils/logger';
import { enrichSessionWithLiveInfo } from '../handlers/messageHandlers/shared';
import type { InterruptTurnResult } from '../../../shared/turnInterrupt';
import type { Theme, SessionData, SessionDetail, LiveSessionInfo, RateLimitConfig } from '../types';

function normalizeForCanonicalJson(value: unknown, ancestors = new Set<object>()): unknown {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return null;
	if (typeof value === 'bigint') return value.toString();
	if (typeof value !== 'object') return null;

	if (ancestors.has(value)) return '[Circular]';
	const maybeToJson = (value as { toJSON?: unknown }).toJSON;
	if (typeof maybeToJson === 'function') {
		ancestors.add(value);
		try {
			return normalizeForCanonicalJson(maybeToJson.call(value), ancestors);
		} finally {
			ancestors.delete(value);
		}
	}

	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			const out: unknown[] = new Array(value.length);
			for (let i = 0; i < value.length; i++) {
				const el = value[i];
				out[i] =
					el === undefined || typeof el === 'function' || typeof el === 'symbol'
						? null
						: normalizeForCanonicalJson(el, ancestors);
			}
			return out;
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			const member = (value as Record<string, unknown>)[key];
			if (member === undefined || typeof member === 'function' || typeof member === 'symbol') {
				continue;
			}
			out[key] = normalizeForCanonicalJson(member, ancestors);
		}
		return out;
	} finally {
		ancestors.delete(value);
	}
}

function computeFastWeakEtag(payload: unknown): string {
	let serialized: string;
	try {
		serialized = canonicalJson(payload);
	} catch {
		serialized = canonicalJson(normalizeForCanonicalJson(payload));
	}
	const digest = createHash('sha256').update(serialized).digest('base64url').slice(0, 16);
	return `W/"${digest}"`;
}

function setConditionalHeaders(
	reply: {
		header: (name: string, value: string) => unknown;
		getHeader?: (name: string) => unknown;
	},
	etag: string
): void {
	reply.header('ETag', etag);
	if (typeof reply.getHeader !== 'function' || !reply.getHeader('cache-control')) {
		reply.header('Cache-Control', 'no-cache');
	}
	const existingVary = typeof reply.getHeader === 'function' ? reply.getHeader('vary') : undefined;
	if (!existingVary) {
		reply.header('Vary', 'Accept-Encoding');
	} else {
		const varyStr = Array.isArray(existingVary) ? existingVary.join(', ') : String(existingVary);
		if (
			!varyStr
				.split(',')
				.some((part) => part.trim().toLowerCase() === 'accept-encoding' || part.trim() === '*')
		) {
			reply.header('Vary', `${varyStr}, Accept-Encoding`);
		}
	}
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
	if (!header) return false;
	const raw = Array.isArray(header) ? header.join(',') : header;
	const bare = etag.startsWith('W/') ? etag.slice(2) : etag;
	for (const part of raw.split(',')) {
		const token = part.trim();
		if (token === '*' || token === etag || token === bare || token === `W/${bare}`) return true;
	}
	return false;
}

// Re-export types for backwards compatibility
export type {
	Theme,
	SessionUsageStats,
	LastResponsePreview,
	AITabData,
	SessionData,
	SessionDetail,
	LiveSessionInfo,
	RateLimitConfig,
} from '../types';

// Logger context for all API route logs
const LOG_CONTEXT = 'WebServer:API';

/**
 * Callbacks required by API routes
 */
export interface ApiRouteCallbacks {
	getSessions: () => SessionData[];
	getSessionDetail: (sessionId: string, tabId?: string) => SessionDetail | null;
	getTheme: () => Theme | null;
	writeToSession: (sessionId: string, data: string) => boolean;
	interruptSession: (sessionId: string, tabId?: string) => Promise<InterruptTurnResult>;
	getHistory: (
		projectPath?: string,
		sessionId?: string
	) => HistoryEntry[] | Promise<HistoryEntry[]>;
	getLiveSessionInfo: (sessionId: string) => LiveSessionInfo | undefined;
	isSessionLive: (sessionId: string) => boolean;
	/**
	 * Optional fast revision token for `/api/sessions` combining store, live,
	 * process-busy, headless, and CLI-activity versions. Allows `If-None-Match`
	 * to short-circuit to `304 Not Modified` before invoking `getSessions()`.
	 */
	getSessionsRevision?: () => string | null;
	/**
	 * Optional atomic snapshot callback returning both the session list and its
	 * matching revision token from a single observation so body and ETag always
	 * come from the same CLI-activity / store / process state.
	 */
	getSessionsWithRevision?: () => { sessions: SessionData[]; revision: string | null };
}

/**
 * API Routes Class
 *
 * Encapsulates all REST API route setup logic.
 * Uses dependency injection for callbacks to maintain separation from WebServer class.
 */
export class ApiRoutes {
	private callbacks: Partial<ApiRouteCallbacks> = {};
	private rateLimitConfig: RateLimitConfig;
	private securityToken: string;

	constructor(securityToken: string, rateLimitConfig: RateLimitConfig) {
		this.securityToken = securityToken;
		this.rateLimitConfig = rateLimitConfig;
	}

	/**
	 * Set the callbacks for API operations
	 */
	setCallbacks(callbacks: ApiRouteCallbacks): void {
		this.callbacks = callbacks;
	}

	/**
	 * Update rate limit configuration
	 */
	updateRateLimitConfig(config: RateLimitConfig): void {
		this.rateLimitConfig = config;
	}

	/**
	 * Register all API routes on the Fastify server
	 */
	registerRoutes(server: FastifyInstance, token = this.securityToken): void {
		// Get all sessions (not just "live" ones - security token protects access)
		server.get(
			`/${token}/api/sessions`,
			{
				config: {
					rateLimit: {
						max: this.rateLimitConfig.max,
						timeWindow: this.rateLimitConfig.timeWindow,
					},
				},
			},
			async (request, reply) => {
				const canSetHeaders = Boolean(reply && typeof reply.header === 'function');
				const preRevision = canSetHeaders ? (this.callbacks.getSessionsRevision?.() ?? null) : null;
				if (preRevision) {
					const etag = `W/"${preRevision}"`;
					if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
						setConditionalHeaders(reply, etag);
						return reply.code(304).send();
					}
				}

				let sessions: SessionData[];
				let snapshotRevision: string | null = null;
				if (this.callbacks.getSessionsWithRevision) {
					const snapshot = this.callbacks.getSessionsWithRevision();
					sessions = snapshot.sessions;
					snapshotRevision = snapshot.revision;
				} else {
					sessions = this.callbacks.getSessions ? this.callbacks.getSessions() : [];
					snapshotRevision = preRevision;
				}

				// Enrich all sessions with live info if available
				const sessionData = sessions.map((s) =>
					enrichSessionWithLiveInfo(
						s,
						this.callbacks.getLiveSessionInfo,
						this.callbacks.isSessionLive
					)
				);

				if (canSetHeaders) {
					const etag = snapshotRevision
						? `W/"${snapshotRevision}"`
						: computeFastWeakEtag(sessionData);
					setConditionalHeaders(reply, etag);
					if (
						(!preRevision || snapshotRevision !== preRevision) &&
						matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)
					) {
						return reply.code(304).send();
					}
				}

				return {
					sessions: sessionData,
					count: sessionData.length,
					timestamp: Date.now(),
				};
			}
		);

		// Session detail endpoint - works for any valid session (security token protects access)
		// Optional ?tabId= query param to fetch logs for a specific tab (avoids race conditions)
		server.get(
			`/${token}/api/session/:id`,
			{
				config: {
					rateLimit: {
						max: this.rateLimitConfig.max,
						timeWindow: this.rateLimitConfig.timeWindow,
					},
				},
			},
			async (request, reply) => {
				const { id } = request.params as { id: string };
				const { tabId } = request.query as { tabId?: string };

				if (!this.callbacks.getSessionDetail) {
					return reply.code(503).send({
						error: 'Service Unavailable',
						message: 'Session detail service not configured',
						timestamp: Date.now(),
					});
				}

				const session = this.callbacks.getSessionDetail(id, tabId);
				if (!session) {
					return reply.code(404).send({
						error: 'Not Found',
						message: `Session with id '${id}' not found`,
						timestamp: Date.now(),
					});
				}

				const enriched = enrichSessionWithLiveInfo(
					session,
					this.callbacks.getLiveSessionInfo,
					this.callbacks.isSessionLive
				);
				if (reply && typeof reply.header === 'function') {
					const etag = computeFastWeakEtag(enriched);
					setConditionalHeaders(reply, etag);
					if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
						return reply.code(304).send();
					}
				}

				return {
					session: enriched,
					timestamp: Date.now(),
				};
			}
		);

		// Send command to session - works for any valid session (security token protects access)
		server.post(
			`/${token}/api/session/:id/send`,
			{
				config: {
					rateLimit: {
						max: this.rateLimitConfig.maxPost,
						timeWindow: this.rateLimitConfig.timeWindow,
					},
				},
			},
			async (request, reply) => {
				const { id } = request.params as { id: string };
				const body = request.body as { command?: string } | undefined;
				const command = body?.command;

				if (!command || typeof command !== 'string') {
					return reply.code(400).send({
						error: 'Bad Request',
						message: 'Command is required and must be a string',
						timestamp: Date.now(),
					});
				}

				if (!this.callbacks.writeToSession) {
					return reply.code(503).send({
						error: 'Service Unavailable',
						message: 'Session write service not configured',
						timestamp: Date.now(),
					});
				}

				const success = this.callbacks.writeToSession(id, command + '\n');
				if (!success) {
					return reply.code(500).send({
						error: 'Internal Server Error',
						message: 'Failed to send command to session',
						timestamp: Date.now(),
					});
				}

				return {
					success: true,
					message: 'Command sent successfully',
					sessionId: id,
					timestamp: Date.now(),
				};
			}
		);

		// Theme endpoint
		server.get(
			`/${token}/api/theme`,
			{
				config: {
					rateLimit: {
						max: this.rateLimitConfig.max,
						timeWindow: this.rateLimitConfig.timeWindow,
					},
				},
			},
			async (request, reply) => {
				if (!this.callbacks.getTheme) {
					return reply.code(503).send({
						error: 'Service Unavailable',
						message: 'Theme service not configured',
						timestamp: Date.now(),
					});
				}

				const theme = this.callbacks.getTheme();
				if (!theme) {
					return reply.code(404).send({
						error: 'Not Found',
						message: 'No theme currently configured',
						timestamp: Date.now(),
					});
				}

				if (reply && typeof reply.header === 'function') {
					const etag = computeFastWeakEtag(theme);
					setConditionalHeaders(reply, etag);
					if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
						return reply.code(304).send();
					}
				}

				return {
					theme,
					timestamp: Date.now(),
				};
			}
		);

		// Interrupt session - works for any valid session (security token protects access)
		server.post(
			`/${token}/api/session/:id/interrupt`,
			{
				config: {
					rateLimit: {
						max: this.rateLimitConfig.maxPost,
						timeWindow: this.rateLimitConfig.timeWindow,
					},
				},
			},
			async (request, reply) => {
				const { id } = request.params as { id: string };
				// Optional: stop one tab instead of the whole agent. Query string
				// first, then a JSON body, so both `?tabId=` and `{ "tabId": ... }` work.
				const query = request.query as { tabId?: unknown } | undefined;
				const body = request.body as { tabId?: unknown } | undefined;
				const rawTabId = query?.tabId ?? body?.tabId;
				const tabId = typeof rawTabId === 'string' && rawTabId ? rawTabId : undefined;

				if (!this.callbacks.interruptSession) {
					return reply.code(503).send({
						error: 'Service Unavailable',
						message: 'Session interrupt service not configured',
						timestamp: Date.now(),
					});
				}

				try {
					// Forward to the desktop's Stop (`interruptTurn()`), which settles
					// the agent's state and answers with what it stopped.
					const result = await this.callbacks.interruptSession(id, tabId);
					if (!result.success) {
						const notFound = result.code === 'AGENT_NOT_FOUND' || result.code === 'TAB_NOT_FOUND';
						return reply.code(notFound ? 404 : 500).send({
							error: notFound ? 'Not Found' : 'Internal Server Error',
							message: `Failed to interrupt session: ${result.error ?? result.code ?? 'unknown error'}`,
							code: result.code,
							sessionId: id,
							tabId: result.tabId,
							timestamp: Date.now(),
						});
					}

					return {
						success: true,
						message: result.wasBusy ? 'Interrupt signal sent successfully' : 'Nothing to stop',
						sessionId: id,
						tabId: result.tabId,
						wasBusy: result.wasBusy,
						interrupted: result.interrupted,
						stoppedTabIds: result.stoppedTabIds,
						exited: result.exited,
						timestamp: Date.now(),
					};
				} catch (error: any) {
					return reply.code(500).send({
						error: 'Internal Server Error',
						message: `Failed to interrupt session: ${error.message}`,
						timestamp: Date.now(),
					});
				}
			}
		);

		// History endpoint - returns history entries filtered by project/session
		server.get(
			`/${token}/api/history`,
			{
				config: {
					rateLimit: {
						max: this.rateLimitConfig.max,
						timeWindow: this.rateLimitConfig.timeWindow,
					},
				},
			},
			async (request, reply) => {
				if (!this.callbacks.getHistory) {
					return reply.code(503).send({
						error: 'Service Unavailable',
						message: 'History service not configured',
						timestamp: Date.now(),
					});
				}

				// Extract optional projectPath and sessionId from query params
				const { projectPath, sessionId } = request.query as {
					projectPath?: string;
					sessionId?: string;
				};

				try {
					const entries = await this.callbacks.getHistory(projectPath, sessionId);
					if (reply && typeof reply.header === 'function') {
						const etag = computeFastWeakEtag(entries);
						setConditionalHeaders(reply, etag);
						if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
							return reply.code(304).send();
						}
					}
					return {
						entries,
						count: entries.length,
						timestamp: Date.now(),
					};
				} catch (error: any) {
					return reply.code(500).send({
						error: 'Internal Server Error',
						message: `Failed to fetch history: ${error.message}`,
						timestamp: Date.now(),
					});
				}
			}
		);

		logger.debug('API routes registered', LOG_CONTEXT);
	}
}
