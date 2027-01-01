/**
 * @file live.test.ts
 * @description Tests for `maestro-cli live status|on|off|tunnel|tunnel-config|stable-link|https`, the CLI half of the Left Bar LIVE pill.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));
vi.mock('../../../cli/output/formatter', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliFormatter()
);

import {
	liveDisconnectAll,
	liveOff,
	liveOn,
	liveStatus,
	liveTunnel,
	liveTunnelConfig,
	liveStableLink,
	liveHttps,
	describeTunnelHealth,
	LIVE_POLL_INTERVAL_MS,
	LIVE_SWITCH_TIMEOUT_MS,
	REMOTE_CONTROL_TIMEOUT_MS,
} from '../../../cli/commands/live';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import type {
	LiveCommandResult,
	LiveModeStatus,
	NamedTunnelSummary,
	TunnelHealth,
} from '../../../shared/liveMode';

const URL = 'http://192.168.1.5:9000/token';
const REMOTE_URL = 'https://abc.trycloudflare.com/token';
const OFF: LiveModeStatus = {
	live: false,
	url: null,
	remoteControl: false,
	remoteControlUrl: null,
	revision: 2,
};
const ON: LiveModeStatus = {
	live: true,
	url: URL,
	remoteControl: false,
	remoteControlUrl: null,
	revision: 3,
};
const REMOTE: LiveModeStatus = {
	...ON,
	remoteControl: true,
	remoteControlUrl: REMOTE_URL,
	revision: 4,
};

type Answer = LiveCommandResult | Error;

/**
 * A desktop that answers each `live_command` from `answers` in order (the last
 * one repeats). An Error answer is a failed connect: the old server is gone.
 */
function mockDesktop(answers: Answer[]) {
	const sent: Array<{
		payload: Record<string, unknown>;
		responseType: string;
		timeoutMs?: number;
	}> = [];
	let index = 0;
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn(
				(payload: Record<string, unknown>, responseType: string, timeoutMs?: number) => {
					sent.push({ payload, responseType, ...(timeoutMs ? { timeoutMs } : {}) });
					const answer = answers[Math.min(index, answers.length - 1)];
					index += 1;
					return answer instanceof Error
						? Promise.reject(answer)
						: Promise.resolve({ type: 'live_command_result', ...answer });
				}
			),
		} as never)
	);
	return sent;
}

describe('live command', () => {
	const lastJson = () => JSON.parse(spies.consoleSpy.mock.calls.at(-1)![0] as string);
	const printed = () => spies.consoleSpy.mock.calls.map((call) => String(call[0])).join('\n');

	/** Run a verb while the fake clock walks through its polling. */
	async function run(verb: Promise<void>, ms = LIVE_POLL_INTERVAL_MS * 10): Promise<unknown> {
		const settled = verb.then(
			() => undefined,
			(error: unknown) => error
		);
		await vi.advanceTimersByTimeAsync(ms);
		return settled;
	}

	const spies = useCliProcessSpies(
		{
			exitBehavior: (code) => {
				throw new Error(`__exit__${code}`);
			},
		},
		() => {
			vi.useFakeTimers();
		}
	);

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('live status', () => {
		it('sends a status live_command and prints the state', async () => {
			const sent = mockDesktop([{ success: true, status: ON }]);

			await liveStatus({});

			expect(sent).toEqual([
				{
					payload: { type: 'live_command', action: 'status' },
					responseType: 'live_command_result',
				},
			]);
			expect(printed()).toContain('Live: on');
			expect(printed()).toContain(`URL: ${URL}`);
			expect(printed()).toContain('Remote Control: off');
		});

		it('prints the status as JSON', async () => {
			mockDesktop([{ success: true, status: REMOTE }]);

			await liveStatus({ json: true });

			expect(lastJson()).toEqual({ success: true, ...REMOTE });
		});

		it('reports tunnel health as JSON and as a line', async () => {
			const health: TunnelHealth = {
				state: 'down',
				connections: 0,
				detail:
					'cloudflared reports 0 edge connections; abc.trycloudflare.com does not resolve (NXDOMAIN)',
				lastCheckedAt: Date.now(),
				downSince: Date.now() - 40000,
				restarts: 0,
				lastRestartAt: null,
				lastRestartReason: null,
			};
			mockDesktop([{ success: true, status: { ...REMOTE, remoteControlHealth: health } }]);

			await liveStatus({ json: true });
			expect(lastJson()).toMatchObject({ remoteControl: true, remoteControlHealth: health });

			await liveStatus({});
			expect(printed()).toContain(
				'  Tunnel health: down (cloudflared reports 0 edge connections; abc.trycloudflare.com does not resolve (NXDOMAIN)); down for 40s, restarts after 1m'
			);
		});

		it('shows the last switch failure', async () => {
			mockDesktop([{ success: true, status: { ...OFF, lastError: 'EADDRINUSE' } }]);

			await liveStatus({});

			expect(printed()).toContain('Last error: EADDRINUSE');
		});

		it('fails with the app error when the app refuses', async () => {
			mockDesktop([{ success: false, error: 'Live mode is not available yet.' }]);

			await expect(liveStatus({})).rejects.toThrow('__exit__1');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Live mode is not available yet.');
		});
	});

	describe('describeTunnelHealth', () => {
		const base: TunnelHealth = {
			state: 'unknown',
			connections: null,
			detail: null,
			lastCheckedAt: null,
			downSince: null,
			restarts: 0,
			lastRestartAt: null,
			lastRestartReason: null,
		};

		it('says checking before the first probe', () => {
			expect(describeTunnelHealth(base)).toBe('checking');
		});

		it('reports restarts Maestro made for an unreachable tunnel', () => {
			const now = 1_000_000_000;
			expect(
				describeTunnelHealth(
					{
						...base,
						state: 'healthy',
						connections: 4,
						detail: '4 edge connections; public URL answered',
						lastCheckedAt: now,
						restarts: 2,
						lastRestartAt: now - 5000,
					},
					now
				)
			).toMatch(
				/^healthy \(4 edge connections; public URL answered\); restarted 2x while unreachable, last 5s ago$/
			);
		});

		it('says when the latest check could not confirm a healthy tunnel, with the reason', () => {
			expect(
				describeTunnelHealth({
					...base,
					state: 'healthy',
					connections: 4,
					detail: '4 edge connections; public URL answered HTTP 502',
					lastCheckedAt: 1,
					unconfirmed: true,
				})
			).toBe('healthy, last check unconfirmed (4 edge connections; public URL answered HTTP 502)');
		});
	});

	describe('live on', () => {
		it('reports "already on" without polling when Live is on', async () => {
			const sent = mockDesktop([{ success: true, changed: false, status: ON }]);

			await liveOn({});

			expect(sent).toHaveLength(1);
			expect(sent[0].payload).toEqual({ type: 'live_command', action: 'on' });
			expect(printed()).toContain('Success: Live mode was already on');
		});

		it('waits through the reconnect until the switch reaches its revision', async () => {
			const sent = mockDesktop([
				{ success: true, changed: true, awaitRevision: 3, status: OFF },
				new Error('connect ECONNREFUSED'),
				{ success: true, status: OFF },
				{ success: true, status: ON },
			]);

			expect(await run(liveOn({}))).toBeUndefined();

			expect(sent.map((s) => s.payload.action)).toEqual(['on', 'status', 'status', 'status']);
			expect(printed()).toContain('Success: Live mode is on');
			expect(printed()).toContain(`URL: ${URL}`);
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('answers --json with the resulting status and changed', async () => {
			mockDesktop([
				{ success: true, changed: true, awaitRevision: 3, status: OFF },
				{ success: true, status: ON },
			]);

			await run(liveOn({ json: true }));

			expect(lastJson()).toEqual({ success: true, changed: true, ...ON });
		});

		it('fails with the switch error when Live did not turn on', async () => {
			mockDesktop([
				{ success: true, changed: true, awaitRevision: 3, status: OFF },
				{ success: true, status: { ...OFF, revision: 3, lastError: 'EADDRINUSE' } },
			]);

			const error = await run(liveOn({ json: true }));

			expect(String(error)).toContain('__exit__1');
			expect(lastJson()).toEqual({ success: false, error: 'EADDRINUSE' });
		});

		it('gives up when the switch never finishes', async () => {
			mockDesktop([
				{ success: true, changed: true, awaitRevision: 3, status: OFF },
				{ success: true, status: OFF },
			]);

			const error = await run(liveOn({}), LIVE_SWITCH_TIMEOUT_MS + LIVE_POLL_INTERVAL_MS * 2);

			expect(String(error)).toContain('__exit__');
			expect(spies.consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
				'did not finish switching'
			);
		});

		it('fails with the app error when the app refuses the switch', async () => {
			mockDesktop([
				{ success: false, error: 'Live mode cannot be switched over the web interface' },
			]);

			await expect(liveOn({ json: true })).rejects.toThrow('__exit__1');
			expect(lastJson()).toEqual({
				success: false,
				error: 'Live mode cannot be switched over the web interface',
			});
		});
	});

	describe('live disconnect-all', () => {
		it('waits for the switch and prints the new link', async () => {
			const sent = mockDesktop([
				{ success: true, changed: true, awaitRevision: 4, status: ON },
				{ success: true, status: { ...ON, url: 'http://192.168.1.5:9000/new', revision: 4 } },
			]);
			await run(liveDisconnectAll({}));
			expect(sent[0].payload).toEqual({ type: 'live_command', action: 'disconnect-all' });
			expect(printed()).toContain('the old web link no longer works');
			expect(printed()).toContain('http://192.168.1.5:9000/new');
		});

		it('fails when part of it failed', async () => {
			mockDesktop([
				{ success: true, changed: true, awaitRevision: 4, status: ON },
				{ success: true, status: { ...ON, revision: 4, lastError: 'no store' } },
			]);
			const error = await run(liveDisconnectAll({ json: true }));
			expect(String(error)).toContain('__exit__');
			expect(lastJson()).toMatchObject({ success: false, error: 'no store' });
		});
	});

	describe('live off', () => {
		it('sends off and waits until Live is off', async () => {
			const sent = mockDesktop([
				{ success: true, changed: true, awaitRevision: 4, status: ON },
				{ success: true, status: { ...OFF, revision: 4 } },
			]);

			await run(liveOff({}));

			expect(sent[0].payload).toEqual({ type: 'live_command', action: 'off' });
			expect(printed()).toContain('Success: Live mode is off');
			expect(printed()).toContain('Live: off');
		});

		it('reports "already off" as a success', async () => {
			mockDesktop([{ success: true, changed: false, status: OFF }]);

			await liveOff({ json: true });

			expect(lastJson()).toEqual({ success: true, changed: false, ...OFF });
		});
	});

	describe('Remote Control', () => {
		it('live on --tunnel starts Remote Control once Live is on, with a long timeout', async () => {
			const sent = mockDesktop([
				{ success: true, changed: false, status: ON },
				{ success: true, changed: true, status: REMOTE },
			]);

			await liveOn({ tunnel: true, json: true });

			expect(sent.map((s) => s.payload.action)).toEqual(['on', 'remote-on']);
			// cloudflared can take 30s to report a URL.
			expect(sent[1].timeoutMs ?? 0).toBeGreaterThan(30_000);
			expect(sent[1].timeoutMs).toBe(REMOTE_CONTROL_TIMEOUT_MS);
			expect(lastJson()).toMatchObject({ remoteControl: true, remoteControlUrl: REMOTE_URL });
		});

		it('live tunnel on prints the public URL', async () => {
			mockDesktop([{ success: true, changed: true, status: REMOTE }]);

			await liveTunnel('on', {});

			expect(printed()).toContain('Remote Control is on');
			expect(printed()).toContain(`Remote Control: ${REMOTE_URL}`);
		});

		it('points at `live on --tunnel` when Live is off', async () => {
			mockDesktop([
				{
					success: false,
					error: 'Live mode is off. Turn it on before starting Remote Control.',
					status: OFF,
				},
			]);

			await expect(liveTunnel('on', { json: true })).rejects.toThrow('__exit__1');
			expect(lastJson().error).toContain('maestro-cli live on --tunnel');
		});

		it('names the install step when cloudflared is missing', async () => {
			mockDesktop([{ success: false, error: 'cloudflared is not installed', status: ON }]);

			await expect(liveTunnel('on', { json: true })).rejects.toThrow('__exit__1');
			expect(lastJson().error).toContain('brew install cloudflared');
		});

		it('live tunnel off stops Remote Control', async () => {
			const sent = mockDesktop([{ success: true, changed: true, status: ON }]);

			await liveTunnel('off', { json: true });

			expect(sent.map((s) => s.payload.action)).toEqual(['remote-off']);
			expect(lastJson()).toMatchObject({ success: true, remoteControl: false });
		});

		it('rejects a state other than on or off before connecting', async () => {
			await expect(liveTunnel('maybe', { json: true })).rejects.toThrow('__exit__1');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('tunnel-config', () => {
		const SUMMARY: NamedTunnelSummary = {
			hostname: 'maestro.example.com',
			kind: 'name',
			name: 'maestro',
			service: 'http://127.0.0.1:9000',
		};

		it('live status names the saved named tunnel', async () => {
			mockDesktop([{ success: true, status: { ...ON, namedTunnel: SUMMARY } }]);

			await liveStatus({});

			expect(printed()).toContain('Named tunnel: https://maestro.example.com (tunnel "maestro")');
		});

		it('shows the saved tunnel when given no options', async () => {
			const sent = mockDesktop([{ success: true, namedTunnel: SUMMARY, status: ON }]);

			await liveTunnelConfig({ json: true });

			expect(sent.map((s) => s.payload)).toEqual([
				{ type: 'live_command', action: 'tunnel-config-get' },
			]);
			expect(lastJson()).toEqual({ success: true, namedTunnel: SUMMARY });
		});

		it('saves a hostname and tunnel name, with a long timeout', async () => {
			const sent = mockDesktop([{ success: true, namedTunnel: SUMMARY, status: ON }]);

			await liveTunnelConfig({ hostname: 'maestro.example.com', name: 'maestro', json: true });

			expect(sent[0].payload).toEqual({
				type: 'live_command',
				action: 'tunnel-config-set',
				namedTunnelConfig: { hostname: 'maestro.example.com', tunnel: 'maestro' },
			});
			// A running tunnel restarts on save, which can take as long as a start.
			expect(sent[0].timeoutMs).toBe(REMOTE_CONTROL_TIMEOUT_MS);
			expect(lastJson()).toMatchObject({ success: true, namedTunnel: SUMMARY });
		});

		it('clears the tunnel with --clear', async () => {
			const sent = mockDesktop([{ success: true, namedTunnel: null, status: ON }]);

			await liveTunnelConfig({ clear: true, json: true });

			expect(sent[0].payload).toEqual({
				type: 'live_command',
				action: 'tunnel-config-set',
				namedTunnelConfig: null,
			});
		});

		it('needs a hostname and exactly one tunnel source before connecting', async () => {
			await expect(liveTunnelConfig({ name: 'maestro', json: true })).rejects.toThrow('__exit__1');
			await expect(
				liveTunnelConfig({ hostname: 'maestro.example.com', json: true })
			).rejects.toThrow('__exit__1');
			await expect(
				liveTunnelConfig({
					hostname: 'maestro.example.com',
					name: 'maestro',
					token: 'eyJabc',
					json: true,
				})
			).rejects.toThrow('__exit__1');
			await expect(
				liveTunnelConfig({ clear: true, hostname: 'maestro.example.com', json: true })
			).rejects.toThrow('__exit__1');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('relays the app refusing the input', async () => {
			mockDesktop([
				{ success: false, error: 'Enter the public hostname', namedTunnel: null, status: ON },
			]);

			await expect(
				liveTunnelConfig({ hostname: 'x.trycloudflare.com', name: 'maestro', json: true })
			).rejects.toThrow('__exit__1');
			expect(String(lastJson().error)).toContain('public hostname');
		});
	});

	describe('stable-link', () => {
		const SUMMARY = {
			url: 'https://runmaestro.ai/r/slug#tok',
			slug: 'slug',
			blocker: null,
			lastPublish: { ok: true, origin: 'https://abc.trycloudflare.com', at: 1, error: null },
			addressPending: false,
		};

		it('reads the stable link with no action', async () => {
			const sent = mockDesktop([{ success: true, stableLink: SUMMARY, status: ON }]);
			await liveStableLink(undefined, { json: true });
			expect(sent[0].payload).toEqual({ type: 'live_command', action: 'stable-link-get' });
			expect(lastJson()).toEqual({ success: true, stableLink: SUMMARY });
		});

		it.each(['on', 'off', 'rotate'])('sends "%s" to the app', async (word) => {
			const sent = mockDesktop([{ success: true, stableLink: SUMMARY, status: ON }]);
			await liveStableLink(word.toUpperCase(), { json: true });
			expect(sent[0].payload).toEqual({
				type: 'live_command',
				action: 'stable-link-set',
				stableLinkAction: word,
			});
			expect(lastJson()).toMatchObject({ success: true, stableLink: SUMMARY });
		});

		it('prints the link, where it forwards, and the password warning', async () => {
			mockDesktop([{ success: true, stableLink: SUMMARY, status: ON }]);
			await liveStableLink(undefined, {});
			expect(printed()).toContain('https://runmaestro.ai/r/slug#tok');
			expect(printed()).toContain('forwards to: https://abc.trycloudflare.com');
			expect(printed()).toMatch(/like a password/);
		});

		it('says the new address is still starting', async () => {
			mockDesktop([
				{
					success: true,
					stableLink: {
						...SUMMARY,
						addressPending: true,
						lastPublish: { ok: true, origin: null, at: 1, error: null },
					},
					status: ON,
				},
			]);
			await liveStableLink(undefined, {});
			expect(printed()).toMatch(/few minutes to make the new address work/);
			expect(printed()).not.toContain('forwards to');
		});

		it('refuses an unknown action before connecting', async () => {
			await expect(liveStableLink('delete', { json: true })).rejects.toThrow('__exit__1');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('relays the app failing to remove the link', async () => {
			mockDesktop([
				{ success: false, error: 'Could not reach runmaestro.ai', stableLink: SUMMARY, status: ON },
			]);
			await expect(liveStableLink('off', { json: true })).rejects.toThrow('__exit__1');
			expect(String(lastJson().error)).toContain('runmaestro.ai');
		});
	});

	describe('https', () => {
		const HTTPS = {
			enabled: true,
			port: 8443,
			url: 'https://192.168.1.5:8443/token',
			fingerprint: 'AA:BB',
			certificatePath: '/data/web-https-cert.pem',
		};

		it('reads HTTPS with no argument: address, certificate and where to download it', async () => {
			const sent = mockDesktop([{ success: true, https: HTTPS, status: ON }]);
			await liveHttps(undefined, {});
			expect(sent[0].payload).toEqual({ type: 'live_command', action: 'https-get' });
			expect(printed()).toContain(HTTPS.url);
			expect(printed()).toContain('https://192.168.1.5:8443/token/maestro.crt');
			expect(printed()).toContain('AA:BB');
		});

		it.each([
			['ON', {}, { enabled: true }],
			['off', {}, { enabled: false }],
			['on', { port: '9443' }, { enabled: true, port: 9443 }],
			[undefined, { port: '9443' }, { port: 9443 }],
		])('sends %s %o as a change', async (state, options, https) => {
			const sent = mockDesktop([{ success: true, https: HTTPS, status: ON }]);
			await liveHttps(state, { ...options, json: true });
			expect(sent[0].payload).toEqual({ type: 'live_command', action: 'https-set', https });
			expect(lastJson()).toEqual({ success: true, https: HTTPS });
		});

		it('refuses a bad word or port before connecting', async () => {
			await expect(liveHttps('maybe', { json: true })).rejects.toThrow('__exit__1');
			await expect(liveHttps('on', { port: '99999', json: true })).rejects.toThrow('__exit__1');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('relays a port in use', async () => {
			mockDesktop([
				{
					success: false,
					error: 'Port 8443 is in use.',
					https: { ...HTTPS, url: null },
					status: ON,
				},
			]);
			await expect(liveHttps('on', { json: true })).rejects.toThrow('__exit__1');
			expect(lastJson()).toMatchObject({ success: false, error: 'Port 8443 is in use.' });
		});
	});
});
