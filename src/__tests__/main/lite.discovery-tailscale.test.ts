import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFile, existsSync, homedir } = vi.hoisted(() => ({
	execFile: vi.fn(),
	existsSync: vi.fn(() => false),
	homedir: vi.fn(() => '/Users/tester'),
}));
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('node:fs', () => ({ existsSync }));
vi.mock('node:os', () => ({ homedir }));
import {
	readTailscaleServices,
	readTailscaleStatus,
	tailscaleCandidates,
	tailscalePeerDiscovery,
} from '../../main/lite/discovery/tailscale';
import {
	tailscaleApplication,
	tailscaleExecutable,
} from '../../main/lite/discovery/tailscale-command';

const status = JSON.stringify({
	BackendState: 'Running',
	CurrentTailnet: { MagicDNSSuffix: 'synthetic.ts.net' },
	Peer: { a: { ID: 'not-a-maestro-id', Online: true, PeerAPIURL: ['http://100.64.0.1:12345'] } },
});
const advertised = {
	Name: 'svc:maestro',
	DisplayName: 'Synthetic Maestro',
	Hostname: 'maestro.synthetic.ts.net',
	Addrs: ['100.64.0.10'],
	Ports: ['tcp:443', 'tcp:8443'],
	Actions: [{ Type: 'http', Port: 443 }],
};

beforeEach(() => {
	execFile.mockReset();
	existsSync.mockReset();
	existsSync.mockReturnValue(false);
	homedir.mockReset();
	homedir.mockReturnValue('/Users/tester');
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('read-only existing Tailscale CLI readers', () => {
	it.each([
		['ENOENT', 'private executable path', 'unavailable'],
		[1, 'unknown subcommand: service; secret', 'unavailable'],
		[1, 'Failed to connect to local Tailscale daemon; secret', 'offline'],
		[1, 'not logged in; secret', 'offline'],
		[1, 'no netmap; secret', 'offline'],
		['EACCES', 'permission denied; secret', 'permission-denied'],
		[1, 'Access denied; secret', 'permission-denied'],
		[1, 'private diagnostic secret', 'unavailable'],
	])('classifies %s/%s without disclosing diagnostics', async (code, stderr, expectedStatus) => {
		execFile.mockImplementation((_file, _args, _options, callback) =>
			callback(Object.assign(new Error('secret'), { code }), '', stderr)
		);
		const error = await readTailscaleServices(new AbortController().signal).catch(
			(failure: unknown) => failure
		);
		expect(error).toMatchObject({ status: expectedStatus });
		expect((error as Error).message).not.toContain('secret');
	});

	it('runs the CLI with a terminal type so the macOS app binary does not start its GUI', async () => {
		const previousTerm = process.env.TERM;
		const previousPath = process.env.PATH;
		try {
			execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '{}', ''));
			delete process.env.TERM;
			await readTailscaleStatus(new AbortController().signal);
			expect(execFile.mock.calls[0][2].env).toMatchObject({ TERM: 'dumb' });
			process.env.TERM = '   ';
			await readTailscaleStatus(new AbortController().signal);
			expect(execFile.mock.calls[1][2].env).toMatchObject({ TERM: 'dumb' });
			process.env.TERM = 'xterm-256color';
			await readTailscaleStatus(new AbortController().signal);
			expect(execFile.mock.calls[2][2].env).toMatchObject({ TERM: 'xterm-256color' });

			vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
			process.env.PATH = '/usr/bin:/bin';
			delete process.env.TERM;
			await readTailscaleStatus(new AbortController().signal);
			expect(execFile.mock.calls[3][0]).toBe('tailscale');
			expect(execFile.mock.calls[3][2].env).toMatchObject({
				TERM: 'dumb',
				TAILSCALE_BE_CLI: '1',
				PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
			});
		} finally {
			if (previousTerm === undefined) delete process.env.TERM;
			else process.env.TERM = previousTerm;
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	it('classifies TimeoutError aborts, execFile timeout kills, and stdout stopped messages accurately', async () => {
		const timeoutController = new AbortController();
		timeoutController.abort(
			Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
		);
		execFile.mockImplementation((_file, _args, _options, callback) =>
			callback(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }), '', '')
		);
		await expect(readTailscaleStatus(timeoutController.signal)).rejects.toMatchObject({
			status: 'unavailable',
			code: 'ETIMEDOUT',
			message: 'Tailscale did not respond in time.',
		});

		execFile.mockImplementation((_file, _args, _options, callback) =>
			callback(
				Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null }),
				'',
				''
			)
		);
		await expect(readTailscaleStatus(new AbortController().signal)).rejects.toMatchObject({
			status: 'unavailable',
			code: 'ETIMEDOUT',
			message: 'Tailscale did not respond in time.',
		});

		execFile.mockImplementation((_file, _args, _options, callback) =>
			callback(
				Object.assign(new Error('Command failed'), { code: 1 }),
				'Tailscale is stopped.\n',
				''
			)
		);
		await expect(readTailscaleStatus(new AbortController().signal)).rejects.toMatchObject({
			status: 'offline',
		});
	});

	it('resolves macOS Tailscale app, ~/Applications, Homebrew, and MacPorts paths', () => {
		const previousBin = process.env.TAILSCALE_BIN;
		delete process.env.TAILSCALE_BIN;
		try {
			vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
			const existing = new Set<string>();
			existsSync.mockImplementation((target: string) => existing.has(target));

			expect(tailscaleExecutable()).toBe('tailscale');
			expect(tailscaleApplication()).toBeUndefined();

			existing.add('/opt/local/bin/tailscale');
			expect(tailscaleExecutable()).toBe('/opt/local/bin/tailscale');

			existing.add('/usr/local/bin/tailscale');
			expect(tailscaleExecutable()).toBe('/usr/local/bin/tailscale');

			existing.add('/opt/homebrew/bin/tailscale');
			expect(tailscaleExecutable()).toBe('/opt/homebrew/bin/tailscale');

			existing.add('/Users/tester/Applications/Tailscale.app/Contents/MacOS/Tailscale');
			existing.add('/Users/tester/Applications/Tailscale.app');
			expect(tailscaleExecutable()).toBe(
				'/Users/tester/Applications/Tailscale.app/Contents/MacOS/Tailscale'
			);
			expect(tailscaleApplication()).toBe('/Users/tester/Applications/Tailscale.app');

			existing.add('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
			existing.add('/Applications/Tailscale.app');
			expect(tailscaleExecutable()).toBe('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
			expect(tailscaleApplication()).toBe('/Applications/Tailscale.app');
		} finally {
			if (previousBin === undefined) delete process.env.TAILSCALE_BIN;
			else process.env.TAILSCALE_BIN = previousBin;
		}
	});

	it('handles synchronous launch failure and aborted successful callbacks', async () => {
		execFile.mockImplementation(() => {
			throw Object.assign(new Error('private path'), { code: 'ENOENT' });
		});
		await expect(readTailscaleStatus(new AbortController().signal)).rejects.toMatchObject({
			status: 'unavailable',
		});
		const controller = new AbortController();
		controller.abort();
		execFile.mockImplementation((_file, _args, _options, callback) => callback(null, '[]', ''));
		await expect(readTailscaleServices(controller.signal)).rejects.toMatchObject({
			status: 'stopped',
		});
	});
});

describe('already-advertised named Maestro service candidates', () => {
	it('consumes actual array/string-port schema without inferring a Maestro instance identity', () => {
		const rows = tailscaleCandidates(status, JSON.stringify([advertised]), 1000);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			id: 'maestro',
			name: 'Synthetic Maestro',
			endpoint: 'https://maestro.synthetic.ts.net',
			availability: 'unmeasured',
			identityHint: undefined,
			expiresAt: 61000,
		});
		expect(rows[1].endpoint).toBe('https://maestro.synthetic.ts.net:8443');
	});

	it('ignores arbitrary peers, PeerAPI URLs, unrelated services, null service lists and status capability hints', () => {
		expect(tailscaleCandidates(status, '[]')).toEqual([]);
		expect(tailscaleCandidates(status, 'null')).toEqual([]);
		expect(
			tailscaleCandidates(status, JSON.stringify([{ ...advertised, Name: 'svc:web' }]))
		).toEqual([]);
		const hints = JSON.stringify({
			BackendState: 'Running',
			Self: { CapMap: { invented: [advertised] } },
			Peer: {
				a: {
					Hostinfo: { Services: [{ Proto: 'tcp', Port: 443 }] },
					PeerAPIURL: ['https://maestro.synthetic.ts.net'],
				},
			},
		});
		expect(tailscaleCandidates(hints, '[]')).toEqual([]);
	});

	it.each([
		'http://maestro.synthetic.ts.net',
		'maestro.synthetic.ts.net@evil.test',
		'maestro.synthetic.ts.net/secret',
		'maestro.synthetic.ts.net.evil.test',
		'evil.synthetic.ts.net',
		'127.0.0.1',
		'[::1]',
		'localhost',
		'maestro.synthetic.ts.net:443',
	])('rejects malicious or mismatched hostname %s', (Hostname) => {
		expect(tailscaleCandidates(status, JSON.stringify([{ ...advertised, Hostname }]))).toEqual([]);
	});

	it('normalizes DNS case/trailing dot and bounds invalid display name fallback', () => {
		const rows = tailscaleCandidates(
			status,
			JSON.stringify([
				{ ...advertised, Hostname: 'MAESTRO.SYNTHETIC.TS.NET.', DisplayName: 'x'.repeat(65) },
			])
		);
		expect(rows[0].name).toBe('maestro');
		expect(rows[0].availability).toBe('unmeasured');
	});

	it('does not expand wildcards/ranges, accept UDP or infer HTTPS from actions', () => {
		const Ports = [
			'*',
			'443',
			'tcp:*',
			'tcp:80-90',
			'udp:443',
			'tcp:0',
			'tcp:65536',
			'tcp:0443',
			{ Proto: 6, Ports: { First: 443, Last: 443 } },
		];
		expect(tailscaleCandidates(status, JSON.stringify([{ ...advertised, Ports }]))).toEqual([]);
	});

	it('deduplicates ports and caps four ports per host and 32 hosts', () => {
		const services = Array.from({ length: 40 }, (_, i) => ({
			...advertised,
			Name: 'svc:maestro-' + i,
			Hostname: 'maestro-' + i + '.synthetic.ts.net',
			Ports: ['tcp:443', 'tcp:443', 'tcp:8443', 'tcp:9443', 'tcp:10443', 'tcp:11443'],
		}));
		const rows = tailscaleCandidates(status, JSON.stringify(services));
		expect(rows).toHaveLength(128);
		expect(new Set(rows.map((row) => new URL(row.endpoint).hostname)).size).toBe(32);
		expect(rows.filter((row) => row.id === 'maestro-0')).toHaveLength(4);
	});

	it.each(['Stopped', 'NeedsLogin', 'Starting'])('reports %s as offline', (BackendState) => {
		expect(() => tailscaleCandidates(JSON.stringify({ BackendState }), '[]')).toThrow(
			expect.objectContaining({ status: 'offline' })
		);
	});

	it('rejects malformed/oversized JSON and incompatible service/status shapes with fixed messages', () => {
		for (const [state, services] of [
			[status, '{private secret'],
			[status, '{}'],
			['null', '[]'],
			[status, ' '.repeat(2097153)],
			[
				JSON.stringify({
					BackendState: 'Running',
					CurrentTailnet: { MagicDNSSuffix: 'invalid/suffix' },
				}),
				'[]',
			],
		]) {
			expect(() => tailscaleCandidates(state, services)).toThrow(
				expect.objectContaining({ status: 'unavailable' })
			);
		}
	});
});

describe('bounded same-tailnet peer locations, not service identities', () => {
	const peer = {
		ID: 'n-one',
		DNSName: 'ASTER.SYNTHETIC.TS.NET.',
		Online: true,
		TailscaleIPs: ['100.64.0.10'],
		PeerAPIURL: ['http://100.64.0.10:12345'],
	};
	const metadata = (Peer: object, extra = {}) =>
		JSON.stringify({
			BackendState: 'Running',
			CurrentTailnet: { MagicDNSSuffix: 'synthetic.ts.net' },
			Self: { ID: 'self', DNSName: 'self.synthetic.ts.net.' },
			Peer,
			...extra,
		});
	it('uses only eligible peer IPv4 addresses on the Maestro port, not HTTPS or PeerAPI URLs', () => {
		const invalid = [
			{ Online: false },
			{ Expired: true },
			{ InNetworkMap: false },
			{ ID: 'self' },
			{ ID: '../bad' },
			{ DNSName: 'self.synthetic.ts.net' },
			{ DNSName: 'aster.synthetic.ts.net.evil.test' },
			{ DNSName: 'nested.aster.synthetic.ts.net' },
			{ DNSName: 'aster.synthetic.ts.net:8443' },
			{ DNSName: '100.64.0.10' },
			{ DNSName: 'aster.synthetic.ts.net/token' },
			{ TailscaleIPs: ['192.0.2.1'] },
			{ TailscaleIPs: ['100.128.0.1'] },
			{ TailscaleIPs: [] },
		];
		const peers = Object.fromEntries(
			invalid.map((change, i) => ['bad-' + i, { ...peer, ...change }])
		);
		const rows = tailscalePeerDiscovery(
			metadata({
				...peers,
				good: peer,
				duplicate: { ...peer, ID: 'n-duplicate' },
				ipv6: {
					...peer,
					ID: 'n-six',
					DNSName: 'six.synthetic.ts.net',
					TailscaleIPs: ['fd7a:115c:a1e0::2'],
				},
			}),
			1000
		).candidates;
		expect(rows.map((row) => row.endpoint)).toEqual(['http://100.64.0.10:56036']);
		expect(rows[0]).toMatchObject({
			availability: 'unmeasured',
			identityHint: undefined,
			requiresManifest: true,
			expiresAt: 61000,
		});
	});
	it('caps each refresh at 32 unique peers and requires a supported tailnet DNS suffix', () => {
		const peers = Object.fromEntries(
			Array.from({ length: 40 }, (_, i) => [
				String(i),
				{
					...peer,
					ID: 'n-' + i,
					DNSName: 'host-' + i + '.synthetic.ts.net',
					TailscaleIPs: ['100.64.1.' + (i + 1)],
				},
			])
		);
		const rows = tailscalePeerDiscovery(metadata(peers)).candidates;
		expect(rows).toHaveLength(32);
		expect(new Set(rows.map((row) => row.endpoint)).size).toBe(32);
		for (const CurrentTailnet of [{}, { MagicDNSSuffix: 'evil.test' }])
			expect(tailscalePeerDiscovery(metadata(peers, { CurrentTailnet })).candidates).toEqual([]);
	});

	it('honors TAILSCALE_BIN when set and present on disk before platform candidates, resolving relative paths', async () => {
		const pathMod = await import('node:path');
		const previous = process.env.TAILSCALE_BIN;
		try {
			const absolutePath = pathMod.resolve('/custom/bin/tailscale');
			process.env.TAILSCALE_BIN = absolutePath;
			existsSync.mockImplementation((candidate) => candidate === absolutePath);
			expect(tailscaleExecutable()).toBe(absolutePath);

			process.env.TAILSCALE_BIN = 'custom-ts';
			existsSync.mockImplementation((candidate) => candidate === 'custom-ts');
			expect(tailscaleExecutable()).toBe(pathMod.resolve('custom-ts'));
		} finally {
			if (previous === undefined) delete process.env.TAILSCALE_BIN;
			else process.env.TAILSCALE_BIN = previous;
		}
	});
});
