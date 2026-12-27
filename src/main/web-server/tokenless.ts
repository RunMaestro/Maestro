/**
 * What the web server answers a request that holds no token: a redirect to the
 * Maestro website, the same one for every path.
 *
 * The path token decides who gets in. Everybody else (an old link, a mistyped
 * one, a crawler) lands on runmaestro.ai, whatever path they asked for. The
 * redirect reveals nothing about this server's routes or about the request:
 *
 * - `Location` is a constant. Built from the request, it would be an open redirect
 *   and could hand a mistyped token to the website.
 * - `Referrer-Policy: no-referrer` keeps the requested URL out of the next request.
 * - `Cache-Control: no-store` stops a browser from remembering the redirect for a
 *   path that may work later.
 *
 * It is an `onRequest` hook in front of the whole server and not a set of routes,
 * for two reasons:
 *
 * - It fails CLOSED. A route added later outside a token prefix cannot be reached
 *   until somebody lists it here on purpose.
 * - It runs before body parsing and before the origin policy, so their 415, 400
 *   and 403 answers never reach a request without a token.
 *
 * Requests that hold a token are left alone and keep their descriptive errors.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Socket } from 'net';

/** Where every request without a token is sent. */
export const TOKENLESS_REDIRECT_URL = 'https://runmaestro.ai';

/** The path of a request URL, without its query string or fragment. */
export function pathOfUrl(url: string): string {
	return url.split(/[?#]/, 1)[0];
}

/** Whether `path` is `prefix` itself or something below it. */
export function isUnderPathPrefix(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * The one answer for anything outside the known prefixes. A WebSocket upgrade is
 * refused with it too. Node gives up a socket when it hands over an upgrade, and
 * the WebSocket plugin only closes sockets its own later hook has seen, so that
 * one is closed here. Left open, it would also block `server.close()`.
 */
export function redirectToWebsite(reply: FastifyReply): FastifyReply {
	const { headers, socket } = reply.request.raw;
	if (headers.upgrade) {
		reply.raw.shouldKeepAlive = false;
		reply.raw.once('finish', () => socket.destroySoon());
	}
	return reply
		.header('Referrer-Policy', 'no-referrer')
		.header('Cache-Control', 'no-store')
		.redirect(TOKENLESS_REDIRECT_URL, 302);
}

/** Whether an answer is {@link redirectToWebsite}: the host serves nothing at that path. */
export function isTokenlessRedirect(status: number | undefined, location?: string): boolean {
	return status === 302 && location === TOKENLESS_REDIRECT_URL;
}

/**
 * Build the global `onRequest` hook. `prefixes` are the only paths the server
 * always serves, each one unguessable. `isOpen` is for the few readable paths
 * that exist only while the user has a feature on: it is asked per request, and
 * a "no" gets the same redirect as a path that does not exist. Register the hook
 * BEFORE any other hook that can answer a request.
 */
export function tokenlessPathHook(
	prefixes: readonly string[],
	isOpen: (path: string, request: FastifyRequest) => boolean = () => false
): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void> {
	return async (request, reply) => {
		const path = pathOfUrl(request.url);
		if (prefixes.some((prefix) => isUnderPathPrefix(path, prefix))) return;
		if (isOpen(path, request)) return;
		return redirectToWebsite(reply);
	};
}

/**
 * Fastify's `frameworkErrors`. The router rejects a URL it cannot decode
 * (`/%zz`) before any hook runs, and its default answer quotes the path back.
 */
export function tokenlessFrameworkErrors(
	_error: unknown,
	_request: FastifyRequest,
	reply: FastifyReply
): void {
	void redirectToWebsite(reply);
}

/**
 * Fastify's `clientErrorHandler`, for bytes that are not valid HTTP. Answers the
 * way a plain Node server does, in place of Fastify's own JSON body.
 */
export function plainClientError(error: NodeJS.ErrnoException, socket: Socket): void {
	if (error.code === 'ECONNRESET' || socket.destroyed) return;
	const status =
		error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
			? '408 Request Timeout'
			: error.code === 'HPE_HEADER_OVERFLOW'
				? '431 Request Header Fields Too Large'
				: '400 Bad Request';
	if (socket.writable) socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
	socket.destroy(error);
}
