/**
 * What a visitor without a token learns from the web server: nothing.
 *
 * The path token already decides who gets IN. This decides who may even find out
 * what is listening. A quick-tunnel hostname or a LAN port gets scanned, so any
 * answer that differs by path (a redirect, a brand image, a JSON error that
 * echoes the route) tells a scanner it found Maestro.
 *
 * Every request outside the known prefixes therefore gets one answer: 404, no
 * body. The check is an `onRequest` hook in front of the whole server and not a
 * set of routes, for two reasons:
 *
 * - It fails CLOSED. A route added later outside a token prefix is hidden until
 *   somebody lists it here on purpose.
 * - It runs before body parsing and before the origin policy, whose 415, 400 and
 *   403 answers would each be a fingerprint of their own.
 *
 * Requests that hold a token are left alone and keep their descriptive errors.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Socket } from 'net';

/** The path of a request URL, without its query string or fragment. */
export function pathOfUrl(url: string): string {
	return url.split(/[?#]/, 1)[0];
}

/** Whether `path` is `prefix` itself or something below it. */
export function isUnderPathPrefix(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

/** The one answer for anything outside the known prefixes. */
export function sendBareNotFound(reply: FastifyReply): FastifyReply {
	return reply.code(404).send();
}

/**
 * Build the global `onRequest` hook. `prefixes` are the only paths the server
 * admits to serving, each one unguessable. Register it BEFORE any other hook that
 * can answer a request.
 */
export function undisclosedPathHook(
	prefixes: readonly string[]
): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void> {
	return async (request, reply) => {
		const path = pathOfUrl(request.url);
		if (prefixes.some((prefix) => isUnderPathPrefix(path, prefix))) return;
		return sendBareNotFound(reply);
	};
}

/**
 * Fastify's `frameworkErrors`. The router rejects a URL it cannot decode
 * (`/%zz`) before any hook runs, and its default answer quotes the path back.
 */
export function undisclosedFrameworkErrors(
	_error: unknown,
	_request: FastifyRequest,
	reply: FastifyReply
): void {
	void sendBareNotFound(reply);
}

/**
 * Fastify's `clientErrorHandler`, for bytes that are not valid HTTP. Answers the
 * way a plain Node server does, in place of Fastify's own JSON body.
 */
export function undisclosedClientError(error: NodeJS.ErrnoException, socket: Socket): void {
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
