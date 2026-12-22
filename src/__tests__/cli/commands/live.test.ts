/**
 * @file live.test.ts
 * @description Tests for the `live status|on|off|tunnel|tunnel-config|stable-link` CLI commands.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));

import {
	liveStatus,
	liveOn,
	liveOff,
	liveTunnel,
	liveTunnelConfig,
	liveStableLink,
	describeTunnelHealth,
} from '../../../cli/commands/live';
import type { TunnelHealth } from '../../../shared/liveMode';
import { withMaestroClient } from '../../../cli/services/maestro-client';

type Reply = Record<string, unknown> | Error;

const OFF = {
	success: true,
	live: false,
	url: null,
	tunnel: { isRunning: false, url: null, error: null },
};
const ON = {
	success: true,
	live: true,
	url: 'http://192.168.1.5:8080/tok',
	tunnel: { isRunning: false, url: null, error: null },
};
const ON_TUNNEL = {
	...ON,
	tunnel: { isRunning: true, url: 'https://abc.trycloudflare.com/tok', error: null },
};

/**
 * Answer each message type from its own queue; the last reply repeats. An
 * Error reply rejects, the way a dropped connection mid-swap does.
 */
function route(replies: Record<string, Reply[]>) {
	const sent: Array<{ type: string; timeout?: number; payload: Record<string, unknown> }> = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi
				.fn()
				.mockImplementation((payload: { type: string }, _rt: string, timeout?: number) => {
					sent.push({ type: payload.type, timeout, payload });
					const queue = replies[payload.type];
					if (!queue) return Promise.reject(new Error(`unexpected ${payload.type}`));
					const reply = queue.length > 1 ? queue.shift()! : queue[0];
					return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
				}),
		} as never)
	);
	return sent;
}

function lastJson(logSpy: MockInstance): Record<string, unknown> {
	const calls = logSpy.mock.calls;
	return JSON.parse(String(calls[calls.length - 1][0]));
}

describe('live commands', () => {
	let processExitSpy: MockInstance;
	let logSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('status', () => {
		it('reports the state as JSON', async () => {
			route({ live_status: [{ ...ON_TUNNEL, cloudflaredInstalled: true }] });
			await liveStatus({ json: true });
			expect(lastJson(logSpy)).toEqual({
				success: true,
				live: true,
				url: 'http://192.168.1.5:8080/tok',
				tunnel: {
					running: true,
					url: 'https://abc.trycloudflare.com/tok',
					error: null,
					health: null,
				},
				namedTunnel: null,
				stableLink: null,
				cloudflaredInstalled: true,
			});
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
			route({ live_status: [{ ...ON_TUNNEL, tunnel: { ...ON_TUNNEL.tunnel, health } }] });
			await liveStatus({ json: true });
			expect(lastJson(logSpy)).toMatchObject({ tunnel: { running: true, health } });

			await liveStatus({});
			const lines = logSpy.mock.calls.map((call) => String(call[0]));
			expect(lines).toContain(
				'  Tunnel health: down (cloudflared reports 0 edge connections; abc.trycloudflare.com does not resolve (NXDOMAIN)); down for 40s, restarts after 1m'
			);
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

	describe('on', () => {
		it('reconnects after the server swap and waits until Live is on', async () => {
			// The first poll lands on the dying loopback server, the second fails to
			// connect mid-swap, the third reaches the LAN server.
			const sent = route({
				live_start: [{ success: true, restarting: true }],
				live_status: [OFF, new Error('ECONNREFUSED'), ON],
			});
			const run = liveOn({ json: true });
			await vi.runAllTimersAsync();
			await run;

			expect(sent.map((s) => s.type)).toEqual([
				'live_start',
				'live_status',
				'live_status',
				'live_status',
				'live_status',
			]);
			expect(lastJson(logSpy)).toMatchObject({ success: true, live: true, url: ON.url });
		});

		it('does not wait when Live was already on', async () => {
			const sent = route({
				live_start: [{ ...ON, restarting: false }],
				live_status: [ON],
			});
			await liveOn({ json: true });
			expect(sent.map((s) => s.type)).toEqual(['live_start', 'live_status']);
		});

		it('starts the tunnel with a timeout longer than cloudflared startup when --tunnel is set', async () => {
			const sent = route({
				live_start: [{ ...ON, restarting: false }],
				live_tunnel_start: [{ success: true, url: 'https://abc.trycloudflare.com/tok' }],
				live_status: [ON_TUNNEL],
			});
			await liveOn({ tunnel: true, json: true });

			const tunnel = sent.find((s) => s.type === 'live_tunnel_start');
			expect(tunnel?.timeout ?? 0).toBeGreaterThan(30_000);
			expect(lastJson(logSpy)).toMatchObject({
				tunnel: { running: true, url: 'https://abc.trycloudflare.com/tok' },
			});
		});

		it('fails with an install hint when cloudflared is missing', async () => {
			route({
				live_start: [{ ...ON, restarting: false }],
				live_tunnel_start: [{ success: false, error: 'cloudflared is not installed' }],
			});
			await expect(liveOn({ tunnel: true, json: true })).rejects.toThrow('__exit__');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(String(lastJson(logSpy).error)).toContain('brew install cloudflared');
		});

		it('gives up when the server never comes back', async () => {
			route({
				live_start: [{ success: true, restarting: true }],
				live_status: [new Error('Maestro desktop app is not running')],
			});
			const run = liveOn({ json: true });
			const settled = expect(run).rejects.toThrow('__exit__');
			await vi.runAllTimersAsync();
			await settled;
			expect(String(lastJson(logSpy).error)).toContain('did not start');
		});
	});

	describe('off', () => {
		it('waits until Live is off after the swap', async () => {
			const sent = route({
				live_stop: [{ success: true, restarting: true }],
				live_status: [OFF],
			});
			const run = liveOff({ json: true });
			await vi.runAllTimersAsync();
			await run;
			expect(sent.map((s) => s.type)).toEqual(['live_stop', 'live_status']);
			expect(lastJson(logSpy)).toMatchObject({ success: true, live: false });
		});
	});

	describe('tunnel', () => {
		it('rejects a state other than on or off before connecting', async () => {
			await expect(liveTunnel('maybe', { json: true })).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('points at `live on --tunnel` when Live is off', async () => {
			route({
				live_tunnel_start: [
					{
						success: false,
						error: 'Live mode is off. Turn on the web interface before starting the tunnel.',
					},
				],
			});
			await expect(liveTunnel('on', { json: true })).rejects.toThrow('__exit__');
			expect(String(lastJson(logSpy).error)).toContain('maestro-cli live on --tunnel');
		});

		it('stops the tunnel and reports the state', async () => {
			const sent = route({
				live_tunnel_stop: [{ success: true }],
				live_status: [ON],
			});
			await liveTunnel('off', { json: true });
			expect(sent.map((s) => s.type)).toEqual(['live_tunnel_stop', 'live_status']);
			expect(lastJson(logSpy)).toMatchObject({ tunnel: { running: false } });
		});
	});

	describe('tunnel-config', () => {
		const SUMMARY = {
			hostname: 'maestro.example.com',
			kind: 'name',
			name: 'maestro',
			service: 'http://127.0.0.1:8080',
		};

		it('shows the saved tunnel when given no options', async () => {
			const sent = route({
				live_tunnel_config_get: [{ success: true, namedTunnel: SUMMARY }],
			});
			await liveTunnelConfig({ json: true });
			expect(sent.map((s) => s.type)).toEqual(['live_tunnel_config_get']);
			expect(lastJson(logSpy)).toEqual({ success: true, namedTunnel: SUMMARY });
		});

		it('saves a hostname and tunnel name', async () => {
			const sent = route({
				live_tunnel_config_set: [{ success: true, namedTunnel: SUMMARY }],
			});
			await liveTunnelConfig({ hostname: 'maestro.example.com', name: 'maestro', json: true });

			expect(sent[0].payload).toEqual({
				type: 'live_tunnel_config_set',
				config: { hostname: 'maestro.example.com', tunnel: 'maestro' },
			});
			// A running tunnel restarts on save, which can take as long as a start.
			expect(sent[0].timeout ?? 0).toBeGreaterThan(30_000);
			expect(lastJson(logSpy)).toMatchObject({ success: true, namedTunnel: SUMMARY });
		});

		it('clears the tunnel with --clear', async () => {
			const sent = route({
				live_tunnel_config_set: [{ success: true, namedTunnel: null }],
			});
			await liveTunnelConfig({ clear: true, json: true });
			expect(sent[0].payload).toEqual({ type: 'live_tunnel_config_set', config: null });
		});

		it('needs a hostname and exactly one tunnel source before connecting', async () => {
			await expect(liveTunnelConfig({ name: 'maestro', json: true })).rejects.toThrow('__exit__');
			await expect(
				liveTunnelConfig({ hostname: 'maestro.example.com', json: true })
			).rejects.toThrow('__exit__');
			await expect(
				liveTunnelConfig({
					hostname: 'maestro.example.com',
					name: 'maestro',
					token: 'eyJabc',
					json: true,
				})
			).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('relays the app refusing the input', async () => {
			route({
				live_tunnel_config_set: [
					{ success: false, error: 'Enter the public hostname', namedTunnel: null },
				],
			});
			await expect(
				liveTunnelConfig({ hostname: 'x.trycloudflare.com', name: 'maestro', json: true })
			).rejects.toThrow('__exit__');
			expect(String(lastJson(logSpy).error)).toContain('public hostname');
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
			const sent = route({ live_stable_link_get: [{ success: true, stableLink: SUMMARY }] });
			await liveStableLink(undefined, { json: true });
			expect(sent[0].payload).toEqual({ type: 'live_stable_link_get' });
			expect(lastJson(logSpy)).toEqual({ success: true, stableLink: SUMMARY });
		});

		it.each(['on', 'off', 'rotate'])('sends "%s" to the app', async (action) => {
			const sent = route({ live_stable_link_set: [{ success: true, stableLink: SUMMARY }] });
			await liveStableLink(action.toUpperCase(), { json: true });
			expect(sent[0].payload).toEqual({ type: 'live_stable_link_set', action });
			expect(lastJson(logSpy)).toMatchObject({ success: true, stableLink: SUMMARY });
		});

		it('prints the link, where it forwards, and the password warning', async () => {
			route({ live_stable_link_get: [{ success: true, stableLink: SUMMARY }] });
			await liveStableLink(undefined, {});
			const out = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
			expect(out).toContain('https://runmaestro.ai/r/slug#tok');
			expect(out).toContain('forwards to: https://abc.trycloudflare.com');
			expect(out).toMatch(/like a password/);
		});

		it('says the new address is still starting', async () => {
			route({
				live_stable_link_get: [
					{
						success: true,
						stableLink: {
							...SUMMARY,
							addressPending: true,
							lastPublish: { ok: true, origin: null, at: 1, error: null },
						},
					},
				],
			});
			await liveStableLink(undefined, {});
			const out = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
			expect(out).toMatch(/few minutes to make the new address work/);
			expect(out).not.toContain('forwards to');
		});

		it('refuses an unknown action before connecting', async () => {
			await expect(liveStableLink('delete', { json: true })).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('relays the app failing to remove the link', async () => {
			route({
				live_stable_link_set: [
					{ success: false, error: 'Could not reach runmaestro.ai', stableLink: SUMMARY },
				],
			});
			await expect(liveStableLink('off', { json: true })).rejects.toThrow('__exit__');
			expect(String(lastJson(logSpy).error)).toContain('runmaestro.ai');
		});
	});
});
