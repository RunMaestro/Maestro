/**
 * A temporary public address for one live site: a Cloudflare quick tunnel to the
 * site's own listener. It is for a browser that reached Maestro through a tunnel
 * or a proxy, which forwards one port only.
 *
 * Unlike the Remote Control tunnel (`tunnel-manager.ts`) it is never restarted: a
 * new tunnel has a new address, and the page that is open could not follow it.
 */

import { spawn } from 'node:child_process';
import { LIVE_SITE_PREFIX, type LiveSiteRefusal } from '../../shared/liveSite';
import {
	buildCloudflaredInvocation,
	killCloudflared,
	QUICK_TUNNEL_URL_PATTERN,
	TUNNEL_CONNECTED_PATTERN,
} from '../tunnel-manager';
import { getCloudflaredPath, getExpandedEnv, isCloudflaredInstalled } from '../utils/cliDetection';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { logger } from '../utils/logger';
import { waitForTunnelAddress } from '../web-server/tunnel-address';

const LOG_CONTEXT = 'LiveSite';
const CONNECT_TIMEOUT_MS = 30_000;
/** How much of cloudflared's last output goes in the log when it fails. */
const LOGGED_OUTPUT = 1_000;
/** Cloudflare adds the DNS record within seconds on a good day, and after eight minutes on a bad one. */
const ADDRESS_TIMEOUT_MS = 10 * 60_000;
const ANSWER_TIMEOUT_MS = 5_000;
const ANSWER_POLL_MS = 10_000;

export type PublicAddressFailure = Extract<LiveSiteRefusal, 'no-address' | 'address-timeout'>;

export class PublicAddressError extends Error {
	constructor(
		readonly reason: PublicAddressFailure,
		message: string
	) {
		super(message);
	}
}

export interface PublicAddress {
	/** The origin, once other devices can open it. Rejects with a `PublicAddressError`. */
	ready: Promise<string>;
	stop: () => void;
}

/**
 * For a network that blocks the DNS check: wait until the live site's own listener
 * answers through Cloudflare. It refuses this request with a 403. Until the tunnel
 * works, Cloudflare answers with a status of its own, or the name does not resolve.
 */
async function waitForAnswer(origin: string, isCancelled: () => boolean): Promise<void> {
	while (!isCancelled()) {
		const status = await fetchWithTimeout(
			`${origin}${LIVE_SITE_PREFIX}/ready`,
			{},
			ANSWER_TIMEOUT_MS
		)
			.then((response) => response.status)
			.catch(() => null);
		if (status === 403) return;
		await new Promise((resolve) => setTimeout(resolve, ANSWER_POLL_MS));
	}
}

/** Open a public address for `port` on loopback. `onLost` runs if it ends by itself after it was ready. */
export function openPublicAddress(port: number, onLost: () => void): PublicAddress {
	let stopped = false;
	let isReady = false;
	let end = () => {};

	const connect = async (): Promise<string> => {
		if (!(await isCloudflaredInstalled()))
			throw new PublicAddressError('no-address', 'cloudflared is not installed');
		if (stopped) throw new PublicAddressError('no-address', 'Stopped');
		const { args, env } = buildCloudflaredInvocation(port, null, getExpandedEnv());
		const proc = spawn(getCloudflaredPath() || 'cloudflared', args, { env });
		const killOnExit = () => proc.kill();
		process.once('exit', killOnExit);
		end = () => killCloudflared(proc);
		return new Promise((resolve, reject) => {
			let output = '';
			const fail = (message: string) => {
				clearTimeout(timer);
				const said = output.slice(-LOGGED_OUTPUT).trim();
				reject(new PublicAddressError('no-address', said ? `${message}: ${said}` : message));
			};
			const timer = setTimeout(
				() => fail('cloudflared did not connect in time'),
				CONNECT_TIMEOUT_MS
			);
			const read = (data: Buffer) => {
				output += data.toString();
				const origin = QUICK_TUNNEL_URL_PATTERN.exec(output)?.[0];
				if (!origin || !TUNNEL_CONNECTED_PATTERN.test(output)) return;
				clearTimeout(timer);
				// Keep reading, or a full pipe would stop cloudflared.
				for (const stream of [proc.stdout, proc.stderr]) stream.off('data', read).resume();
				resolve(origin);
			};
			proc.stdout.on('data', read);
			proc.stderr.on('data', read);
			proc.once('error', (error) => {
				// A process that never started has no exit.
				process.off('exit', killOnExit);
				fail(error.message);
			});
			proc.once('exit', (code) => {
				process.off('exit', killOnExit);
				fail(`cloudflared exited with code ${code}`);
				const wasReady = isReady && !stopped;
				stopped = true;
				if (wasReady) onLost();
			});
		});
	};

	const open = async (): Promise<string> => {
		try {
			const origin = await connect();
			const deadline = Date.now() + ADDRESS_TIMEOUT_MS;
			const isCancelled = () => stopped || Date.now() > deadline;
			const isConfirmed = await waitForTunnelAddress(origin, {
				onPending: () => logger.info('Waiting for the DNS record of a live site', LOG_CONTEXT),
				isCancelled,
			});
			if (!isConfirmed) await waitForAnswer(origin, isCancelled);
			if (stopped) throw new PublicAddressError('no-address', 'The tunnel ended');
			if (Date.now() > deadline)
				throw new PublicAddressError('address-timeout', 'Cloudflare did not publish the address');
			isReady = true;
			return origin;
		} catch (error) {
			stopped = true;
			end();
			throw error;
		}
	};

	return {
		ready: open(),
		stop: () => {
			stopped = true;
			end();
		},
	};
}
