import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { request } from 'node:https';
import type { Socket } from 'node:dgram';
import { candidate } from '../../main/lite/discovery/types';
import { probeService, validateManifest } from '../../main/lite/discovery/probe';
import { MdnsBrowser } from '../../main/lite/discovery/mdns';

const appVersion: string = require('../../../package.json').version;

const row = candidate('aster-id', 'Aster', 'https://aster.example.test', 'lan', Date.now() + 60000);
const manifest = {
	protocol: 'maestro-discovery',
	version: 1,
	instanceId: 'aster-id',
	name: 'Aster',
	appVersion: appVersion,
	setupRevision: 6,

	pairing: { protocol: 'maestro-device-pairing/1', scope: 'host.control', enabled: true },
	capabilities: ['host.control'],
	connection: {
		path: '/.well-known/maestro/connect',
		authentication: 'device-pairing',
		admission: 'device',
		capabilities: ['sessions', 'terminal', 'files', 'browserRelay'],
	},
};
afterEach(() => {
	vi.useRealTimers();
});

describe('service compatibility before PIN selection', () => {
	it.each([
		[{ version: 2 }, 'incompatible'],
		[{ setupRevision: undefined }, 'incompatible'],
		[{ setupRevision: 3 }, 'incompatible'],
		[{ appVersion: 'not-a-version' }, 'incompatible'],
		[{ protocol: 'unrelated-service' }, 'incompatible'],
		[{ instanceId: 'substituted-id' }, 'incompatible'],
		[{ capabilities: ['agents.execute'] }, 'incompatible'],
		[{ pairing: { ...manifest.pairing, enabled: false } }, 'pairing-disabled'],
	] as const)('refuses incompatible or mismatched advertisement %#', (change, expected) => {
		expect(validateManifest(row, { ...manifest, ...change }).availability).toBe(expected);
	});
	it('accepts different Maestro appVersions and forward-compatible setupRevisions when protocol matches', () => {
		expect(validateManifest(row, { ...manifest, appVersion: '0.18.5' }).availability).toBe('ready');
		expect(
			validateManifest(row, { ...manifest, appVersion: '2.0.0-dev.42+abc123', setupRevision: 7 })
				.availability
		).toBe('ready');
	});
	it('classifies a JSON 403 private-route-required response as unreachable instead of auth-required', async () => {
		const send = ((_url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
			const req = Object.assign(new EventEmitter(), {
				end: () => {
					const res = Object.assign(new EventEmitter(), {
						statusCode: 403,
						headers: { 'content-type': 'application/json' },
						destroy: () => {},
					});
					callback(res);
					res.emit('data', Buffer.from(JSON.stringify({ error: 'private-route-required' })));
					res.emit('end');
				},
				destroy: () => {},
			});
			return req;
		}) as unknown as typeof request;
		const result = await probeService(row, new AbortController().signal, send);
		expect(result.availability).toBe('unreachable');
		expect(result.detail).toMatch(/private route/i);
	});
	it.each([
		['https://runmaestro.ai', 'pairing-disabled'],
		['https://access.example.test/login', 'auth-required'],
	])('classifies a redirect to %s as %s', async (location, availability) => {
		const send = ((_url: string, _options: unknown, callback: (res: EventEmitter) => void) =>
			Object.assign(new EventEmitter(), {
				end: () =>
					callback(
						Object.assign(new EventEmitter(), {
							statusCode: 302,
							headers: { location },
							destroy: () => {},
						})
					),
				destroy: () => {},
			})) as unknown as typeof request;
		const result = await probeService(row, new AbortController().signal, send);
		expect(result.availability).toBe(availability);
	});
	it('destroys response and request sockets on oversized or stalled JSON 403 bodies', async () => {
		const resDestroy = vi.fn();
		const reqDestroy = vi.fn();
		const sendOversized = ((
			_url: string,
			_options: unknown,
			callback: (res: EventEmitter) => void
		) => {
			const req = Object.assign(new EventEmitter(), {
				end: () => {
					const res = Object.assign(new EventEmitter(), {
						statusCode: 403,
						headers: { 'content-type': 'application/json' },
						destroy: resDestroy,
					});
					callback(res);
					res.emit('data', Buffer.alloc(5000, 'x'));
				},
				destroy: reqDestroy,
			});
			return req;
		}) as unknown as typeof request;
		const oversized = await probeService(row, new AbortController().signal, sendOversized);
		expect(oversized.availability).toBe('auth-required');
		expect(resDestroy).toHaveBeenCalledOnce();
		expect(reqDestroy).toHaveBeenCalledOnce();

		vi.useFakeTimers();
		const stalledResDestroy = vi.fn();
		const stalledReqDestroy = vi.fn();
		const sendStalled = ((
			_url: string,
			_options: unknown,
			callback: (res: EventEmitter) => void
		) => {
			const req = Object.assign(new EventEmitter(), {
				end: () => {
					const res = Object.assign(new EventEmitter(), {
						statusCode: 403,
						headers: { 'content-type': 'application/json' },
						destroy: stalledResDestroy,
					});
					callback(res);
					// Never emit 'end'
				},
				destroy: stalledReqDestroy,
			});
			return req;
		}) as unknown as typeof request;
		const pending = probeService(row, new AbortController().signal, sendStalled);
		await vi.advanceTimersByTimeAsync(501);
		expect((await pending).availability).toBe('auth-required');
		expect(stalledResDestroy).toHaveBeenCalledOnce();
		expect(stalledReqDestroy).toHaveBeenCalledOnce();
	});
	it('adopts a named Service identity only after a compatible manifest, without authorizing full access', () => {
		const checked = validateManifest(
			{ ...row, id: 'maestro-service', identityHint: undefined },
			manifest
		);
		expect(checked).toMatchObject({
			id: 'aster-id',
			identityHint: 'aster-id',

			availability: 'ready',
		});
	});
	it.each([401, 403, 302])(
		'does not follow or bypass an authorization response %s',
		async (statusCode) => {
			let calls = 0;
			const send = ((
				_url: string,
				_options: unknown,
				callback: (response: PassThrough & { statusCode: number }) => void
			) => {
				calls++;
				return Object.assign(new EventEmitter(), {
					destroy() {},
					end() {
						const response = Object.assign(new PassThrough(), { statusCode });
						callback(response);
					},
				});
			}) as unknown as typeof request;
			const result = await probeService(row, new AbortController().signal, send);
			expect(result.availability).toBe('auth-required');
			expect(calls).toBe(1);
		}
	);
	it('bounds response bodies and total time even when headers arrive', async () => {
		vi.useFakeTimers();
		let response!: PassThrough & { statusCode: number };
		const destroyed = vi.fn();
		const send = ((
			_url: string,
			_options: unknown,
			callback: (response: PassThrough & { statusCode: number }) => void
		) =>
			Object.assign(new EventEmitter(), {
				destroy: destroyed,
				end() {
					response = Object.assign(new PassThrough(), { statusCode: 200 });
					callback(response);
				},
			})) as unknown as typeof request;
		const oversized = probeService(row, new AbortController().signal, send);
		response.write(Buffer.alloc(16385));
		expect((await oversized).availability).toBe('unreachable');
		expect(response.destroyed).toBe(true);
		const stalled = probeService(row, new AbortController().signal, send);
		await vi.advanceTimersByTimeAsync(4000);
		expect((await stalled).availability).toBe('unreachable');
		expect(destroyed).toHaveBeenCalledOnce();
	});
	it('reports multicast permission denial and closes the refused socket', async () => {
		let closed = false;
		class DeniedSocket extends EventEmitter {
			bind() {
				this.emit('error', Object.assign(new Error('no access'), { code: 'EACCES' }));
			}
			close() {
				closed = true;
			}
			dropMembership() {}
		}
		const failed = vi.fn();
		const browser = new MdnsBrowser('192.0.2.10', () => new DeniedSocket() as unknown as Socket);
		await expect(browser.start(() => undefined, failed)).rejects.toThrow('permission denied');
		expect(failed).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
		expect(closed).toBe(true);
	});
});
