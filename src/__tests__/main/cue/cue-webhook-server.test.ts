/**
 * Tests for the shared Cue webhook listener.
 *
 * Exercises routing, both authentication modes, header redaction, fan-out to
 * multiple subscriptions on one path, and the body-size guard. Requests are
 * driven through `handleCueWebhookRequest` with fake req/res objects so no
 * socket is bound - binding is a lifecycle concern, not a routing one.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as http from 'http';
import {
	getCueWebhookServerForTests,
	handleCueWebhookRequest,
	holdCueWebhookListener,
	registerCueWebhook,
	resetCueWebhookServerForTests,
	WEBHOOK_HEADERS_TIMEOUT_MS,
	WEBHOOK_KEEP_ALIVE_TIMEOUT_MS,
	WEBHOOK_MAX_HEADERS_COUNT,
	WEBHOOK_RATE_LIMIT_BURST,
	WEBHOOK_REQUEST_TIMEOUT_MS,
	type CueWebhookDelivery,
	type CueWebhookRegistration,
} from '../../../main/cue/cue-webhook-server';

interface FakeResponse {
	status: number | null;
	body: Record<string, unknown> | null;
	writeHead: (status: number, headers: Record<string, unknown>) => void;
	end: (payload: string) => void;
}

function makeResponse(): FakeResponse {
	const res: FakeResponse = {
		status: null,
		body: null,
		writeHead(status) {
			res.status = status;
		},
		end(payload) {
			res.body = payload ? JSON.parse(payload) : null;
		},
	};
	return res;
}

/**
 * Minimal IncomingMessage stand-in. The handler only reads `method`, `url`,
 * `headers`, and the data/end stream events, so emitting the body on the next
 * microtask is enough to drive the real `readBody` path.
 */
function makeRequest(opts: {
	method?: string;
	url: string;
	headers?: Record<string, string>;
	body?: string;
}): http.IncomingMessage {
	const req = new EventEmitter() as unknown as http.IncomingMessage & { destroy: () => void };
	req.method = opts.method ?? 'POST';
	req.url = opts.url;
	req.headers = opts.headers ?? {};
	req.destroy = () => {};

	queueMicrotask(() => {
		if (opts.body) req.emit('data', Buffer.from(opts.body, 'utf8'));
		req.emit('end');
	});

	return req;
}

let registrationCount = 0;

function register(overrides: Partial<CueWebhookRegistration> = {}): {
	deliveries: CueWebhookDelivery[];
	onLog: ReturnType<typeof vi.fn>;
	unregister: () => void;
} {
	const deliveries: CueWebhookDelivery[] = [];
	const onLog = vi.fn();
	const unregister = registerCueWebhook({
		id: `session-1:hook-${++registrationCount}`,
		path: 'my-hook',
		secret: 's3cret',
		onDelivery: (d) => deliveries.push(d),
		onLog,
		...overrides,
	});
	return { deliveries, onLog, unregister };
}

describe('cue-webhook-server', () => {
	// Registering starts the shared listener, so pin it to an OS-assigned port:
	// the suite must not fight the default port with a Maestro instance running
	// on the same machine, or with a parallel test worker.
	const originalPort = process.env.MAESTRO_CUE_WEBHOOK_PORT;

	beforeEach(() => {
		process.env.MAESTRO_CUE_WEBHOOK_PORT = '0';
		resetCueWebhookServerForTests();
	});

	afterEach(() => {
		resetCueWebhookServerForTests();
		if (originalPort === undefined) {
			delete process.env.MAESTRO_CUE_WEBHOOK_PORT;
		} else {
			process.env.MAESTRO_CUE_WEBHOOK_PORT = originalPort;
		}
	});

	it('accepts an authenticated delivery and hands it to the subscription', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 's3cret', 'x-github-event': 'pull_request' },
				body: JSON.stringify({ action: 'opened', number: 7 }),
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(202);
		expect(res.body).toEqual({ accepted: 1 });
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0].event).toBe('pull_request');
		expect(deliveries[0].body).toEqual({ action: 'opened', number: 7 });
	});

	it('accepts the secret via an Authorization: Bearer header', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { authorization: 'Bearer s3cret' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(202);
		expect(deliveries).toHaveLength(1);
	});

	it('rejects a delivery with the wrong secret and logs against the subscription', async () => {
		const { deliveries, onLog } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 'wrong' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(401);
		expect(deliveries).toHaveLength(0);
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('rejected'));
	});

	it('rejects a delivery with no credentials at all', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({ url: '/cue/my-hook', body: '{}' }),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(401);
		expect(deliveries).toHaveLength(0);
	});

	it('verifies an HMAC signature in sha256=<hex> form', async () => {
		const body = JSON.stringify({ action: 'opened' });
		const digest = crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
		const { deliveries } = register({ signatureHeader: 'X-Hub-Signature-256' });
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-hub-signature-256': `sha256=${digest}` },
				body,
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(202);
		expect(deliveries).toHaveLength(1);
	});

	it('rejects an HMAC signature computed over a different body', async () => {
		const digest = crypto
			.createHmac('sha256', 's3cret')
			.update('{"action":"opened"}')
			.digest('hex');
		const { deliveries } = register({ signatureHeader: 'X-Hub-Signature-256' });
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-hub-signature-256': `sha256=${digest}` },
				body: '{"action":"closed"}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(401);
		expect(deliveries).toHaveLength(0);
	});

	it('does not accept a bare secret when the registration expects a signature', async () => {
		const { deliveries } = register({ signatureHeader: 'X-Hub-Signature-256' });
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(401);
		expect(deliveries).toHaveLength(0);
	});

	it('strips auth material from the headers handed to the subscription', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: {
					'x-maestro-cue-secret': 's3cret',
					authorization: 'Bearer s3cret',
					cookie: 'session=abc',
					'user-agent': 'GitHub-Hookshot/1',
				},
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		const headers = deliveries[0].headers;
		expect(headers['user-agent']).toBe('GitHub-Hookshot/1');
		expect(headers['x-maestro-cue-secret']).toBeUndefined();
		expect(headers.authorization).toBeUndefined();
		expect(headers.cookie).toBeUndefined();
	});

	it('redacts the signature header too', async () => {
		const body = '{}';
		const digest = crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
		const { deliveries } = register({ signatureHeader: 'X-Hub-Signature-256' });
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-hub-signature-256': digest },
				body,
			}),
			res as unknown as http.ServerResponse
		);

		expect(deliveries[0].headers['x-hub-signature-256']).toBeUndefined();
	});

	it('fans one delivery out to every authenticated subscription on the path', async () => {
		const first = register();
		const second = register({ secret: 's3cret' });
		// A third subscription shares the path but expects a different secret,
		// so it must NOT see the payload.
		const third = register({ secret: 'other' });
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.body).toEqual({ accepted: 2 });
		expect(first.deliveries).toHaveLength(1);
		expect(second.deliveries).toHaveLength(1);
		expect(third.deliveries).toHaveLength(0);
	});

	it('404s an unknown path without revealing whether a secret would have matched', async () => {
		register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/nope',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(404);
	});

	it('404s a path outside the /cue/ prefix', async () => {
		register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({ url: '/my-hook', body: '{}' }),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(404);
	});

	it('ignores the query string when routing', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook?foo=bar',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(202);
		expect(deliveries).toHaveLength(1);
	});

	it('rejects non-POST methods', async () => {
		register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({ method: 'GET', url: '/cue/my-hook' }),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(405);
	});

	it('verifies an HMAC over the received bytes, not a re-encoded string', async () => {
		// A body with a byte sequence that is not valid UTF-8. Decoding it to a
		// string and re-encoding would substitute U+FFFD and change the digest,
		// so this only passes if the HMAC is taken over the original buffer.
		const rawBytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
		const digest = crypto.createHmac('sha256', 's3cret').update(rawBytes).digest('hex');
		const { deliveries } = register({ signatureHeader: 'X-Hub-Signature-256' });
		const res = makeResponse();

		const req = new EventEmitter() as unknown as http.IncomingMessage & { destroy: () => void };
		req.method = 'POST';
		req.url = '/cue/my-hook';
		req.headers = { 'x-hub-signature-256': `sha256=${digest}` };
		req.destroy = () => {};
		queueMicrotask(() => {
			req.emit('data', rawBytes);
			req.emit('end');
		});

		await handleCueWebhookRequest(req, res as unknown as http.ServerResponse);

		expect(res.status).toBe(202);
		expect(deliveries).toHaveLength(1);
	});

	it('404s a malformed percent-escape instead of throwing', async () => {
		register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({ url: '/cue/%', body: '{}' }),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(404);
	});

	it('answers a broken connection with 400, not 413', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		const req = new EventEmitter() as unknown as http.IncomingMessage & { destroy: () => void };
		req.method = 'POST';
		req.url = '/cue/my-hook';
		req.headers = { 'x-maestro-cue-secret': 's3cret' };
		req.destroy = () => {};
		queueMicrotask(() => req.emit('error', new Error('socket hang up')));

		await handleCueWebhookRequest(req, res as unknown as http.ServerResponse);

		expect(res.status).toBe(400);
		expect(deliveries).toHaveLength(0);
	});

	it('rejects a body larger than the 1 MiB cap before authenticating', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: 'x'.repeat(1024 * 1024 + 1),
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(413);
		expect(deliveries).toHaveLength(0);
	});

	it('answers an oversized upload on a real socket with 413 instead of a reset', async () => {
		// The mock above never exercises the socket. Destroying the request
		// before writing the answer passed there and still left real senders
		// with a dropped connection and no status code at all.
		const { onLog } = register();
		let port = 0;
		for (let i = 0; i < 100 && !port; i++) {
			const started = onLog.mock.calls
				.map((c) => String(c[1]))
				.find((m) => m.includes('listener started'));
			port = started ? Number(/:(\d+)\/cue\//.exec(started)?.[1] ?? 0) : 0;
			if (!port) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(port).toBeGreaterThan(0);

		const status = await new Promise<number | undefined>((resolve, reject) => {
			const req = http.request(
				{
					host: '127.0.0.1',
					port,
					method: 'POST',
					path: '/cue/my-hook',
					headers: { 'x-maestro-cue-secret': 's3cret' },
				},
				(res) => {
					res.resume();
					resolve(res.statusCode);
				}
			);
			req.on('error', reject);
			req.end(Buffer.alloc(1024 * 1024 + 64 * 1024, 'x'));
		});
		expect(status).toBe(413);
	});

	it('surfaces a non-JSON body as raw text with a null parsed body', async () => {
		const { deliveries } = register();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: 'build=passed',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(202);
		expect(deliveries[0].body).toBeNull();
		expect(deliveries[0].rawBody).toBe('build=passed');
	});

	it('stops delivering after the subscription unregisters', async () => {
		const { deliveries, unregister } = register();
		unregister();
		const res = makeResponse();

		await handleCueWebhookRequest(
			makeRequest({
				url: '/cue/my-hook',
				headers: { 'x-maestro-cue-secret': 's3cret' },
				body: '{}',
			}),
			res as unknown as http.ServerResponse
		);

		expect(res.status).toBe(404);
		expect(deliveries).toHaveLength(0);
	});

	describe('holdCueWebhookListener (an engine drain)', () => {
		const post = (headers: Record<string, string>) => {
			const res = makeResponse();
			return handleCueWebhookRequest(
				makeRequest({ url: '/cue/my-hook', headers, body: '{}' }),
				res as unknown as http.ServerResponse
			).then(() => res);
		};

		it('answers a released registration 503 until the hold is released, recording nothing', async () => {
			const { deliveries, onLog, unregister } = register();
			const release = holdCueWebhookListener();
			unregister();

			const held = await post({ 'x-maestro-cue-secret': 's3cret', 'x-github-delivery': 'd1' });
			expect(held.status).toBe(503);
			expect(held.body).toEqual({ accepted: 0, failed: 1 });
			expect((await post({ 'x-maestro-cue-secret': 'nope' })).status).toBe(401);
			expect(deliveries).toHaveLength(0);
			expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('Cue is stopping'));

			release();
			release(); // idempotent
			expect((await post({ 'x-maestro-cue-secret': 's3cret' })).status).toBe(404);
		});

		it('leaves a live registration alone and is a no-op with nothing registered', async () => {
			const release = holdCueWebhookListener();
			const { deliveries } = register();
			expect((await post({ 'x-maestro-cue-secret': 's3cret' })).status).toBe(202);
			expect(deliveries).toHaveLength(1);
			release();
			expect((await post({ 'x-maestro-cue-secret': 's3cret' })).status).toBe(202);
		});
	});

	describe('HTTP server hardening, rate limiting, pre-auth, and header redaction (F-08)', () => {
		it('configures requestTimeout, headersTimeout, keepAliveTimeout, and maxHeadersCount', () => {
			register();
			const srv = getCueWebhookServerForTests();
			expect(srv).not.toBeNull();
			expect(srv!.requestTimeout).toBe(WEBHOOK_REQUEST_TIMEOUT_MS);
			expect(srv!.headersTimeout).toBe(WEBHOOK_HEADERS_TIMEOUT_MS);
			expect(srv!.keepAliveTimeout).toBe(WEBHOOK_KEEP_ALIVE_TIMEOUT_MS);
			expect(srv!.maxHeadersCount).toBe(WEBHOOK_MAX_HEADERS_COUNT);
		});

		it('rejects unauthenticated direct-secret requests before reading body chunks', async () => {
			const { deliveries } = register();
			const res = makeResponse();
			const req = new EventEmitter() as unknown as http.IncomingMessage & {
				destroy: () => void;
			};
			req.method = 'POST';
			req.url = '/cue/my-hook';
			req.headers = {
				'x-maestro-cue-secret': 'wrong-secret',
				'content-length': String(1024 * 1024),
			};
			req.destroy = () => {};
			const onSpy = vi.spyOn(req, 'on');

			await handleCueWebhookRequest(req, res as unknown as http.ServerResponse);

			expect(res.status).toBe(401);
			expect(deliveries).toHaveLength(0);
			// Pre-auth must reject without attaching a 'data' listener to buffer the body.
			expect(onSpy.mock.calls.some(([event]) => event === 'data')).toBe(false);
		});

		it('enforces per-IP/per-path rate limiting with 429 and Retry-After', async () => {
			register();
			const makeFromIp = (ip: string, url = '/cue/my-hook') => {
				const req = makeRequest({
					url,
					headers: { 'x-maestro-cue-secret': 's3cret' },
					body: '{}',
				});
				Object.defineProperty(req, 'socket', { value: { remoteAddress: ip } });
				return req;
			};

			for (let i = 0; i < WEBHOOK_RATE_LIMIT_BURST; i++) {
				const res = makeResponse();
				await handleCueWebhookRequest(
					makeFromIp('192.0.2.10'),
					res as unknown as http.ServerResponse
				);
				expect(res.status).toBe(202);
			}

			// Next request from same IP + path hits 429 with Retry-After header.
			let retryAfter: unknown;
			const limitedRes: FakeResponse = {
				status: null,
				body: null,
				writeHead(status, headers) {
					limitedRes.status = status;
					retryAfter = headers['retry-after'];
				},
				end(payload) {
					limitedRes.body = payload ? JSON.parse(payload) : null;
				},
			};
			await handleCueWebhookRequest(
				makeFromIp('192.0.2.10'),
				limitedRes as unknown as http.ServerResponse
			);
			expect(limitedRes.status).toBe(429);
			expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);

			// A different IP is unaffected.
			const otherIpRes = makeResponse();
			await handleCueWebhookRequest(
				makeFromIp('192.0.2.99'),
				otherIpRes as unknown as http.ServerResponse
			);
			expect(otherIpRes.status).toBe(202);
		});

		it('redacts expanded auth/signature/token/secret headers while preserving safe headers', async () => {
			const { deliveries } = register();
			const res = makeResponse();

			await handleCueWebhookRequest(
				makeRequest({
					url: '/cue/my-hook',
					headers: {
						'x-maestro-cue-secret': 's3cret',
						'x-api-key': 'ak-123',
						'x-gitlab-token': 'gl-456',
						'x-webhook-secret': 'ws-789',
						'x-hub-signature': 'sha1=abc',
						'x-hub-signature-256': 'sha256=def',
						'x-signature': 'sig',
						'x-auth-token': 'tok',
						'x-custom-secret': 'hidden',
						'user-agent': 'Maestro-Test/1.0',
						'x-event-key': 'repo:push',
					},
					body: '{}',
				}),
				res as unknown as http.ServerResponse
			);

			expect(res.status).toBe(202);
			const headers = deliveries[0].headers;
			expect(headers['x-api-key']).toBeUndefined();
			expect(headers['x-gitlab-token']).toBeUndefined();
			expect(headers['x-webhook-secret']).toBeUndefined();
			expect(headers['x-hub-signature']).toBeUndefined();
			expect(headers['x-hub-signature-256']).toBeUndefined();
			expect(headers['x-signature']).toBeUndefined();
			expect(headers['x-auth-token']).toBeUndefined();
			expect(headers['x-custom-secret']).toBeUndefined();
			expect(headers['user-agent']).toBe('Maestro-Test/1.0');
			expect(headers['x-event-key']).toBe('repo:push');
		});
	});
});
