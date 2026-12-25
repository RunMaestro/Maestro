/**
 * Shared constants, dispatch types, and handler factories for WebSocket message handlers.
 */

import { hostCallerRuns } from '../../../agent-run/caller-identity';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import type {
	LiveSessionInfo,
	MessageHandlerCallbacks,
	MessageHandlerContext,
	SessionDetailForHandler,
	WebClient,
	WebClientMessage,
} from './types';

export const LOG_CONTEXT = 'WebServer';

/**
 * Read session metadata for WS handlers without resolving tab logs or
 * synchronously base64-encoding screenshot refs from disk.
 */
export function getSessionMetadata(
	ctx: MessageHandlerContext,
	sessionId: string
): SessionDetailForHandler | null {
	const fn = ctx.callbacks.getSessionDetail as
		| ((
				sessionId: string,
				tabId?: string,
				options?: { includeLogs?: boolean }
		  ) => SessionDetailForHandler | null)
		| undefined;
	return fn ? fn(sessionId, undefined, { includeLogs: false }) : null;
}

/**
 * Why `client` may not make a request one Maestro makes of another (import an agent, run an
 * unattended turn), or null when it may. Those come from a paired Maestro, or from maestro-cli run by
 * a person. Never from a browser, which has its own routes, and never from a maestro-cli that an
 * agent runs: the consult budget and the peer roster it is held to do not apply on this path.
 */
export function hostRequestRefusal(client: WebClient): string | null {
	if (hostCallerRuns.isRunClient(client)) return 'An agent cannot make this request.';
	if (client.cli !== true && client.federationPeer !== true) {
		return 'Only a paired Maestro or maestro-cli can make this request.';
	}
	return null;
}

export type MessageHandlerFn = (
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
) => void | Promise<void>;

/**
 * Enrich a session summary or detail object with live-mode metadata.
 * Shared by REST API routes (`routes/apiRoutes.ts`) and WebSocket handlers (`sessions.ts`).
 */
export function enrichSessionWithLiveInfo<T extends { id: string; agentSessionId?: string | null }>(
	session: T,
	getLiveSessionInfo?: (sessionId: string) => LiveSessionInfo | undefined,
	isSessionLive?: (sessionId: string) => boolean
): T & { liveEnabledAt?: number; isLive: boolean } {
	const liveInfo = getLiveSessionInfo?.(session.id);
	return {
		...session,
		agentSessionId: liveInfo?.agentSessionId || session.agentSessionId,
		liveEnabledAt: liveInfo?.enabledAt,
		isLive: isSessionLive?.(session.id) || false,
	};
}

export interface InvokeCallbackReplyOptions<K extends keyof MessageHandlerCallbacks, TRes> {
	ctx: MessageHandlerContext;
	client: WebClient;
	message: WebClientMessage;
	callbackKey: K;
	notConfigured: string;
	replyType: string;
	invoke: (cb: NonNullable<MessageHandlerCallbacks[K]>) => Promise<TRes>;
	formatReply: (result: TRes) => Record<string, unknown>;
	errorPrefix: string;
	/** How missing callbacks and rejections are reported. Defaults to `'sendError'`. */
	errorMode?: 'sendError' | 'report' | 'typed';
	/** Handler name for Sentry reporting when `errorMode === 'report'` or `captureRejection` is true. */
	handlerName?: string;
	/** Extra fields attached to Sentry context and/or typed failure replies. */
	errorExtra?: Record<string, unknown>;
	/** Extra fields attached only to typed failure replies (defaults to `errorExtra`). */
	typedFailureExtra?: Record<string, unknown>;
	/** Capture rejection to Sentry even when `errorMode === 'typed'`. */
	captureRejection?: boolean;
	/** Optional log context for logging rejections at error level. */
	logErrorContext?: string;
}

/**
 * Check callback availability, invoke an async callback, send the formatted reply
 * with `requestId`, and report rejections consistently.
 */
export function invokeCallbackReply<K extends keyof MessageHandlerCallbacks, TRes>(
	opts: InvokeCallbackReplyOptions<K, TRes>
): void {
	const {
		ctx,
		client,
		message,
		callbackKey,
		notConfigured,
		replyType,
		invoke,
		formatReply,
		errorPrefix,
		errorMode = 'sendError',
		handlerName,
		errorExtra,
		typedFailureExtra,
		captureRejection = false,
		logErrorContext,
	} = opts;
	const cb = ctx.callbacks[callbackKey];
	if (!cb) {
		if (errorMode === 'typed') {
			ctx.send(client, {
				type: replyType,
				success: false,
				error: notConfigured,
				requestId: message.requestId,
				...(typedFailureExtra ?? errorExtra),
			});
		} else {
			ctx.sendError(client, notConfigured, errorExtra);
		}
		return;
	}

	invoke(cb as NonNullable<MessageHandlerCallbacks[K]>)
		.then((result) => {
			ctx.send(client, {
				type: replyType,
				...formatReply(result),
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			if (logErrorContext) {
				logger.error(`${errorPrefix}: ${detail}`, logErrorContext);
			}
			if (errorMode === 'report') {
				ctx.reportHandlerError(
					client,
					error,
					handlerName ?? replyType,
					errorExtra ?? {},
					errorPrefix
				);
			} else if (errorMode === 'typed') {
				if (captureRejection) {
					const err = error instanceof Error ? error : new Error(detail);
					captureException(err, {
						extra: { area: 'web-server', handler: handlerName ?? replyType, ...errorExtra },
					});
				}
				ctx.send(client, {
					type: replyType,
					success: false,
					error: `${errorPrefix}: ${detail}`,
					requestId: message.requestId,
					...(typedFailureExtra ?? errorExtra),
				});
			} else {
				ctx.sendError(client, `${errorPrefix}: ${detail}`, errorExtra);
			}
		});
}

export interface DomainCommandSpec<
	TReq extends { action: string },
	K extends keyof MessageHandlerCallbacks,
> {
	resultType: string;
	parse: (
		raw: Record<string, unknown>
	) => { ok: true; request: TReq } | { ok: false; error: string };
	callbackKey: K;
	notConfiguredError: string;
	errorLabel: string;
	logLine: (request: TReq) => string;
	/** Optional session ID to verify exists via `getSessionDetail` before forwarding. */
	getSessionId?: (request: TReq) => string | undefined;
	/** A machine-readable `code` on the unknown-session reply, for a caller that branches on it. */
	sessionNotFoundCode?: string;
	/** Optional handler name to report unexpected rejections to Sentry. */
	captureHandler?: string;
	/** Actions only the CLI socket may send; a remote web client is refused them by name. */
	cliOnlyActions?: ReadonlySet<string>;
}

/**
 * Factory for validated single-verb domain command forwarders
 * (snooze, closed tabs, recall, message pins, account, auto-run steering,
 * diff review, windows, throughput gauge).
 */
export function createDomainCommandHandler<
	TReq extends { action: string },
	K extends keyof MessageHandlerCallbacks,
>(spec: DomainCommandSpec<TReq, K>): MessageHandlerFn {
	return (ctx: MessageHandlerContext, client: WebClient, message: WebClientMessage): void => {
		const sendResult = (payload: Record<string, unknown>) => {
			ctx.send(client, { type: spec.resultType, ...payload, requestId: message.requestId });
		};

		const parsed = spec.parse(message as Record<string, unknown>);
		if (!parsed.ok) {
			sendResult({ success: false, error: parsed.error });
			return;
		}
		const request = parsed.request;

		if (spec.cliOnlyActions?.has(request.action) && client.cli !== true) {
			sendResult({
				success: false,
				error: `${spec.errorLabel} ${request.action} is only available to maestro-cli`,
			});
			return;
		}

		logger.info(spec.logLine(request), LOG_CONTEXT);

		const sessionId = spec.getSessionId?.(request);
		if (sessionId && !getSessionMetadata(ctx, sessionId)) {
			sendResult({
				success: false,
				error: `Session not found: ${sessionId}`,
				...(spec.sessionNotFoundCode ? { code: spec.sessionNotFoundCode } : {}),
			});
			return;
		}

		const callback = ctx.callbacks[spec.callbackKey] as
			| ((req: TReq) => Promise<Record<string, unknown>>)
			| undefined;
		if (!callback) {
			sendResult({ success: false, error: spec.notConfiguredError });
			return;
		}

		callback(request)
			.then((result) => sendResult({ ...result }))
			.catch((error) => {
				if (spec.captureHandler) {
					void captureException(error, {
						area: 'web-server',
						handler: spec.captureHandler,
						action: request.action,
					});
				}
				const detail = error instanceof Error ? error.message : String(error);
				sendResult({
					success: false,
					error: `${spec.errorLabel} ${request.action} failed: ${detail}`,
				});
			});
	};
}
