/**
 * Dev Server Reverse-Proxy Routes for Web Server
 *
 * Exposes registered local dev servers (both Maestro-managed and auto-detected
 * localhost ports) through Maestro's existing HTTP/WebSocket server and
 * Cloudflare tunnel without spawning extra cloudflared processes.
 *
 * Routes:
 * - ALL /$PREVIEW_TOKEN/p/:serverId
 * - ALL /$PREVIEW_TOKEN/p/:serverId/*
 * - WS  /$PREVIEW_TOKEN/p/:serverId/*   (HMR, Vite, Next Fast Refresh, etc.)
 *
 * Security:
 * - Uses a dedicated per-server `previewToken` rather than Maestro's master
 *   `securityToken`, matching `ConcertoRoutes`. Code running inside a proxied
 *   dev server can never read Maestro's master token from `window.location` or
 *   reach `/$SECURITY_TOKEN/api/*` or `/$SECURITY_TOKEN/ws`.
 * - Proxies ONLY to loopback ports currently registered in `DevServerManager`
 *   (no arbitrary SSRF to arbitrary hosts or internal Maestro ports).
 * - Rewrites `Host` and `Origin` to `127.0.0.1:<port>` on the upstream loopback
 *   request so dev servers with strict host checks (Vite 6+, Webpack, Django)
 *   accept requests arriving over a Cloudflare tunnel.
 */

import http from 'http';
import type { IncomingHttpHeaders } from 'http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import WebSocket from 'ws';
import { logger } from '../../utils/logger';
import {
	rewriteCssForProxyPrefix,
	rewriteHtmlForProxyPrefix,
	rewriteJsForProxyPrefix,
	rewriteProxyLocationHeader,
	rewriteProxySetCookieHeader,
} from '../../../shared/devServer';

const LOG_CONTEXT = 'WebServer:DevProxy';

/** Max text response bytes buffered for root-relative URL rewriting (5 MB). */
const MAX_REWRITE_BYTES = 5 * 1024 * 1024;
/** Upstream connection timeout for proxied HTTP requests. */
const UPSTREAM_TIMEOUT_MS = 30_000;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
	'connection',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'proxy-connection',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
	'connection',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
]);

export interface DevServerProxyTarget {
	host: string;
	port: number;
}

export type ResolveDevServerTarget = (serverId: string) => DevServerProxyTarget | null;

interface ProxyParams {
	serverId: string;
	'*'?: string;
}

type RewriteKind = 'html' | 'css' | 'js' | null;

function classifyRewriteKind(contentTypeHeader: string | string[] | undefined): RewriteKind {
	const raw = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;
	if (!raw) return null;
	const ct = raw.split(';', 1)[0].trim().toLowerCase();
	if (ct === 'text/html' || ct === 'application/xhtml+xml') return 'html';
	if (ct === 'text/css') return 'css';
	if (
		ct === 'application/javascript' ||
		ct === 'text/javascript' ||
		ct === 'application/ecmascript' ||
		ct === 'text/ecmascript'
	) {
		return 'js';
	}
	return null;
}

function stripFrameBlockingCsp(cspValue: string): string {
	return cspValue
		.split(';')
		.map((part) => part.trim())
		.filter((part) => part.length > 0 && !part.toLowerCase().startsWith('frame-ancestors'))
		.join('; ');
}

function formatHostHeader(host: string, port: number): string {
	const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
	return `${bracketed}:${port}`;
}

function splitRawUrl(rawUrl: string): [string, string | undefined] {
	const qIdx = rawUrl.indexOf('?');
	if (qIdx < 0) return [rawUrl, undefined];
	return [rawUrl.slice(0, qIdx), rawUrl.slice(qIdx + 1)];
}

function toSafeWsCloseCode(code: number): number {
	if (
		(code >= 1000 && code <= 1003) ||
		(code >= 1007 && code <= 1014) ||
		(code >= 3000 && code <= 4999)
	) {
		return code;
	}
	return 1000;
}

function toSafeWsCloseReason(reason: Buffer): string {
	if (!reason || reason.length === 0) return '';
	// RFC 6455 limits close frame reason payloads to 123 UTF-8 bytes.
	const buf = reason.length > 123 ? reason.subarray(0, 123) : reason;
	return buf.toString('utf-8');
}

const MAX_PENDING_WS_MESSAGES = 64;
const MAX_PENDING_WS_BYTES = 1024 * 1024;

function buildUpstreamRequestHeaders(
	incoming: IncomingHttpHeaders,
	target: DevServerProxyTarget
): http.OutgoingHttpHeaders {
	const out: http.OutgoingHttpHeaders = {};
	const upstreamHost = formatHostHeader(target.host, target.port);
	const upstreamOrigin = `http://${upstreamHost}`;

	for (const [key, value] of Object.entries(incoming)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
		if (lower === 'host') continue;
		if (lower === 'origin') {
			out[lower] = upstreamOrigin;
			continue;
		}
		if (lower === 'referer') {
			out[lower] = `${upstreamOrigin}/`;
			continue;
		}
		if (lower === 'accept-encoding') {
			// Request uncompressed payloads over loopback so HTML/CSS/JS rewriting
			// works without corrupting gzip/br streams; Cloudflare re-compresses at edge.
			continue;
		}
		out[lower] = value;
	}

	out.host = upstreamHost;
	out['accept-encoding'] = 'identity';
	return out;
}

function buildClientResponseHeaders(
	upstreamHeaders: IncomingHttpHeaders,
	proxyPrefix: string,
	targetPort: number,
	willRewriteBody: boolean
): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};

	for (const [key, value] of Object.entries(upstreamHeaders)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) continue;
		if (willRewriteBody && (lower === 'content-length' || lower === 'content-encoding')) {
			continue;
		}
		// Allow Maestro's web-desktop BrowserTabView iframe to embed the dev server.
		if (lower === 'x-frame-options') continue;

		if (lower === 'content-security-policy') {
			const values = Array.isArray(value) ? value : [value];
			const cleaned = values.map(stripFrameBlockingCsp).filter(Boolean);
			if (cleaned.length > 0) {
				out[lower] = cleaned.length === 1 ? cleaned[0] : cleaned;
			}
			continue;
		}

		if (lower === 'location') {
			const loc = Array.isArray(value) ? value[0] : value;
			out[lower] = rewriteProxyLocationHeader(loc, proxyPrefix, targetPort);
			continue;
		}

		if (lower === 'set-cookie') {
			const cookies = Array.isArray(value) ? value : [value];
			out[lower] = cookies.map((c) => rewriteProxySetCookieHeader(c, proxyPrefix));
			continue;
		}

		out[lower] = value;
	}

	return out;
}

function extractUpstreamPath(rawUrl: string, proxyPrefix: string): string {
	const [pathname, query] = splitRawUrl(rawUrl);
	let rest = pathname.startsWith(proxyPrefix) ? pathname.slice(proxyPrefix.length) : pathname;
	if (!rest) rest = '/';
	else if (!rest.startsWith('/')) rest = `/${rest}`;
	return query !== undefined ? `${rest}?${query}` : rest;
}

export type OriginAllowanceCheck = (
	origin: string | undefined,
	host: string | undefined
) => boolean;

export class DevServerProxyRoutes {
	private previewToken: string;
	private resolveTarget: ResolveDevServerTarget;
	private isOriginAllowed?: OriginAllowanceCheck;

	constructor(
		previewToken: string,
		resolveTarget: ResolveDevServerTarget,
		isOriginAllowed?: OriginAllowanceCheck
	) {
		this.previewToken = previewToken;
		this.resolveTarget = resolveTarget;
		this.isOriginAllowed = isOriginAllowed;
	}

	private proxyPrefixFor(serverId: string): string {
		return `/${this.previewToken}/p/${encodeURIComponent(serverId)}`;
	}

	private handleHttpProxy(
		request: FastifyRequest<{ Params: ProxyParams }>,
		reply: FastifyReply
	): void {
		const { serverId } = request.params;
		const target = this.resolveTarget(serverId);
		if (!target) {
			void reply.code(404).type('text/plain').send('Dev server not found or not running');
			return;
		}

		const proxyPrefix = this.proxyPrefixFor(serverId);
		const rawUrl = request.raw.url || `${proxyPrefix}/`;
		const [pathname, query] = splitRawUrl(rawUrl);

		// Redirect bare `/<token>/p/<id>` to `/<token>/p/<id>/` so relative links
		// resolve inside the preview prefix.
		if (pathname === proxyPrefix) {
			const location = query !== undefined ? `${proxyPrefix}/?${query}` : `${proxyPrefix}/`;
			void reply.redirect(location, 302);
			return;
		}

		const upstreamPath = extractUpstreamPath(rawUrl, proxyPrefix);
		const headers = buildUpstreamRequestHeaders(request.headers, target);

		reply.hijack();

		const upstreamReq = http.request(
			{
				hostname: target.host,
				port: target.port,
				method: request.method,
				path: upstreamPath,
				headers,
				timeout: UPSTREAM_TIMEOUT_MS,
			},
			(upstreamRes) => {
				const statusCode = upstreamRes.statusCode ?? 502;
				const contentEncoding = upstreamRes.headers['content-encoding'];
				const isUncompressed = !contentEncoding || contentEncoding === 'identity';
				const contentLengthHeader = upstreamRes.headers['content-length'];
				const declaredLen = contentLengthHeader ? Number(contentLengthHeader) : NaN;
				const rewriteKind =
					request.method !== 'HEAD' &&
					isUncompressed &&
					(!Number.isFinite(declaredLen) || declaredLen <= MAX_REWRITE_BYTES)
						? classifyRewriteKind(upstreamRes.headers['content-type'])
						: null;

				if (!rewriteKind) {
					const respHeaders = buildClientResponseHeaders(
						upstreamRes.headers,
						proxyPrefix,
						target.port,
						false
					);
					reply.raw.writeHead(statusCode, respHeaders);
					upstreamRes.pipe(reply.raw);
					return;
				}

				const chunks: Buffer[] = [];
				let totalBytes = 0;
				let overflowed = false;

				upstreamRes.on('data', (chunk: Buffer) => {
					if (overflowed) {
						reply.raw.write(chunk);
						return;
					}
					totalBytes += chunk.length;
					if (totalBytes > MAX_REWRITE_BYTES) {
						overflowed = true;
						const respHeaders = buildClientResponseHeaders(
							upstreamRes.headers,
							proxyPrefix,
							target.port,
							false
						);
						reply.raw.writeHead(statusCode, respHeaders);
						for (const prev of chunks) reply.raw.write(prev);
						chunks.length = 0;
						reply.raw.write(chunk);
						return;
					}
					chunks.push(chunk);
				});

				upstreamRes.on('end', () => {
					if (overflowed) {
						reply.raw.end();
						return;
					}
					const bodyText = Buffer.concat(chunks).toString('utf-8');
					let rewritten = bodyText;
					if (rewriteKind === 'html') {
						rewritten = rewriteHtmlForProxyPrefix(bodyText, proxyPrefix);
					} else if (rewriteKind === 'css') {
						rewritten = rewriteCssForProxyPrefix(bodyText, proxyPrefix);
					} else if (rewriteKind === 'js') {
						rewritten = rewriteJsForProxyPrefix(bodyText, proxyPrefix);
					}
					const outBuf = Buffer.from(rewritten, 'utf-8');
					const respHeaders = buildClientResponseHeaders(
						upstreamRes.headers,
						proxyPrefix,
						target.port,
						true
					);
					respHeaders['content-length'] = String(outBuf.length);
					reply.raw.writeHead(statusCode, respHeaders);
					reply.raw.end(outBuf);
				});

				upstreamRes.on('error', (err) => {
					logger.warn(`Upstream response error for ${serverId}: ${err.message}`, LOG_CONTEXT);
					if (!reply.raw.headersSent) {
						reply.raw.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
					}
					reply.raw.end('Bad Gateway');
				});
			}
		);

		upstreamReq.on('timeout', () => {
			upstreamReq.destroy(new Error('Upstream dev server timed out'));
		});

		upstreamReq.on('error', (err) => {
			logger.warn(
				`Failed to reach dev server ${serverId} on ${target.host}:${target.port}: ${err.message}`,
				LOG_CONTEXT
			);
			if (!reply.raw.headersSent) {
				reply.raw.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
				reply.raw.end(`Dev server on localhost:${target.port} is not reachable (${err.message}).`);
			} else if (!reply.raw.writableEnded) {
				reply.raw.end();
			}
		});

		// Abort upstream request if client disconnects early (e.g. SSE / long-poll).
		reply.raw.on('close', () => {
			if (!reply.raw.writableEnded && !upstreamReq.destroyed) {
				upstreamReq.destroy();
			}
		});
		request.raw.on('error', () => {
			if (!upstreamReq.destroyed) {
				upstreamReq.destroy();
			}
		});

		if (request.method === 'GET' || request.method === 'HEAD') {
			upstreamReq.end();
		} else {
			request.raw.pipe(upstreamReq);
		}
	}

	private handleWebSocketProxy(
		clientSocket: WebSocket,
		request: FastifyRequest<{ Params: ProxyParams }>
	): void {
		const origin = request.headers.origin;
		// Allow opaque `null` origin from sandboxed BrowserTabView iframes, but
		// reject foreign origins to prevent Cross-Site WebSocket Hijacking.
		if (
			this.isOriginAllowed &&
			origin !== 'null' &&
			!this.isOriginAllowed(origin, request.headers.host)
		) {
			logger.warn(`Refused cross-origin preview WebSocket from ${String(origin)}`, LOG_CONTEXT);
			clientSocket.close(1008, 'Cross-origin WebSocket refused');
			return;
		}

		const { serverId } = request.params;
		const target = this.resolveTarget(serverId);
		if (!target) {
			clientSocket.close(1008, 'Dev server not found');
			return;
		}

		const proxyPrefix = this.proxyPrefixFor(serverId);
		const rawUrl = request.raw.url || `${proxyPrefix}/`;
		const upstreamPath = extractUpstreamPath(rawUrl, proxyPrefix);
		const upstreamHost = formatHostHeader(target.host, target.port);
		const upstreamUrl = `ws://${upstreamHost}${upstreamPath}`;

		// Preserve WebSocket subprotocols (e.g. `vite-hmr`).
		const rawProto = request.headers['sec-websocket-protocol'];
		const protocols =
			typeof rawProto === 'string' && rawProto.trim()
				? rawProto
						.split(',')
						.map((p) => p.trim())
						.filter(Boolean)
				: undefined;

		const upstream = new WebSocket(upstreamUrl, protocols, {
			headers: {
				host: upstreamHost,
				origin: `http://${upstreamHost}`,
			},
		});

		const pendingFromClient: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
		let pendingBytes = 0;

		upstream.on('open', () => {
			pendingBytes = 0;
			for (const queued of pendingFromClient.splice(0)) {
				if (upstream.readyState === WebSocket.OPEN) {
					upstream.send(queued.data, { binary: queued.isBinary });
				}
			}
		});

		upstream.on('message', (data, isBinary) => {
			if (clientSocket.readyState === WebSocket.OPEN) {
				clientSocket.send(data, { binary: isBinary });
			}
		});

		upstream.on('close', (code, reason) => {
			if (clientSocket.readyState === WebSocket.OPEN) {
				try {
					clientSocket.close(toSafeWsCloseCode(code), toSafeWsCloseReason(reason));
				} catch {
					clientSocket.terminate();
				}
			}
		});

		upstream.on('error', (err) => {
			logger.debug(`Upstream WS error for ${serverId}: ${err.message}`, LOG_CONTEXT);
			if (clientSocket.readyState === WebSocket.OPEN) {
				clientSocket.close(1011, 'Upstream dev server WebSocket error');
			}
		});

		clientSocket.on('message', (data, isBinary) => {
			if (upstream.readyState === WebSocket.OPEN) {
				upstream.send(data, { binary: isBinary });
			} else if (upstream.readyState === WebSocket.CONNECTING) {
				const size = Buffer.isBuffer(data)
					? data.length
					: Array.isArray(data)
						? data.reduce((sum, b) => sum + b.length, 0)
						: data.byteLength;
				if (
					pendingFromClient.length < MAX_PENDING_WS_MESSAGES &&
					pendingBytes + size <= MAX_PENDING_WS_BYTES
				) {
					pendingBytes += size;
					pendingFromClient.push({ data, isBinary });
				}
			}
		});

		clientSocket.on('close', () => {
			if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
				upstream.close();
			}
		});

		clientSocket.on('error', () => {
			upstream.terminate();
		});
	}

	registerRoutes(server: FastifyInstance): void {
		const baseRoute = `/${this.previewToken}/p/:serverId`;
		const wildcardRoute = `/${this.previewToken}/p/:serverId/*`;

		// Encapsulated plugin scope so our pass-through body parser never affects
		// Maestro's own JSON API routes.
		server.register((scope, _opts, done) => {
			scope.removeAllContentTypeParsers();
			scope.addContentTypeParser('*', (_req, payload, parserDone) => {
				parserDone(null, payload);
			});

			// GET supports both normal HTTP and WebSocket upgrades (HMR / live reload).
			// Disable Fastify's auto-HEAD wrapper so HEAD requests are proxied directly
			// via the explicit HEAD route below without colliding on route registration.
			scope.route<{ Params: ProxyParams }>({
				method: 'GET',
				url: baseRoute,
				exposeHeadRoute: false,
				handler: (request, reply) => {
					this.handleHttpProxy(request, reply);
				},
				wsHandler: (socket, request) => {
					this.handleWebSocketProxy(socket, request);
				},
			});

			scope.route<{ Params: ProxyParams }>({
				method: 'GET',
				url: wildcardRoute,
				exposeHeadRoute: false,
				handler: (request, reply) => {
					this.handleHttpProxy(request, reply);
				},
				wsHandler: (socket, request) => {
					this.handleWebSocketProxy(socket, request);
				},
			});

			// Remaining HTTP verbs (REST APIs, GraphQL, form posts, CORS preflight).
			const otherMethods = ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
			for (const url of [baseRoute, wildcardRoute]) {
				scope.route<{ Params: ProxyParams }>({
					method: [...otherMethods],
					url,
					handler: (request, reply) => {
						this.handleHttpProxy(request, reply);
					},
				});
			}

			done();
		});

		logger.debug('Dev server proxy routes registered', LOG_CONTEXT);
	}
}
