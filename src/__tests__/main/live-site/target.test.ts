import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup, default: { lookup } }));

import { connectOptions, resolveLiveSiteTarget } from '../../../main/live-site/target';

beforeEach(() => lookup.mockReset());

describe('resolveLiveSiteTarget', () => {
	it.each([
		['http://localhost:5173/a', 5173],
		['http://app.localhost:3000/', 3000],
		['https://127.0.0.1:8443/', 8443],
		['http://[::1]:5173/', 5173],
		['http://0.0.0.0:8000/', 8000],
		['http://localhost/', 80],
	])('accepts %s', async (url, port) => {
		expect((await resolveLiveSiteTarget(url))?.port).toBe(port);
		expect(lookup).not.toHaveBeenCalled();
	});

	it.each([
		'http://192.168.1.20:5173/',
		'http://169.254.169.254/',
		'http://[::ffff:10.0.0.1]:80/',
		'file:///etc/passwd',
		'about:blank',
		'not a url',
	])('refuses %s', async (url) => {
		expect(await resolveLiveSiteTarget(url)).toBeNull();
	});

	it('accepts a custom name only when every address is on this computer', async () => {
		lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
		expect(await resolveLiveSiteTarget('https://app.example.test:3000/')).toMatchObject({
			host: 'app.example.test:3000',
			addresses: [{ address: '127.0.0.1', family: 4 }],
		});
		lookup.mockResolvedValueOnce([
			{ address: '127.0.0.1', family: 4 },
			{ address: '192.0.2.1', family: 4 },
		]);
		expect(await resolveLiveSiteTarget('https://app.example.test:3000/')).toBeNull();
		lookup.mockRejectedValueOnce(new Error('ENOTFOUND'));
		expect(await resolveLiveSiteTarget('https://app.example.test:3000/')).toBeNull();
	});

	it('connects to the checked address, whatever the name answers later', async () => {
		lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
		const target = await resolveLiveSiteTarget('http://app.example.test:3000/');
		expect(connectOptions(target!).host).toBe('127.0.0.1');
	});
});
