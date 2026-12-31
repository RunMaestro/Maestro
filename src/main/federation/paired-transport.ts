/**
 * Transport lease for zero-SSH paired Federation stations.
 *
 * Implements `PeerTransportLease` over the existing Maestro Lite paired transports:
 * - `tailscale`: opens `openTailnetRelay` and exposes the loopback WebSocket URL
 * - `lan`: opens `openLanRelay` and exposes the loopback WebSocket URL
 * - `cloudflare`: exposes the direct `wss://<origin>/.well-known/maestro/connect/ws` URL
 *
 * Credentials are read from `DeviceCredentials` and NEVER deleted on transient
 * failure or revocation (explicit forget/unpair only).
 */

import type { PairedHostEndpoint } from '../../shared/maestro-lib/client/discovery';
import {
	PeerConnectError,
	type PeerTransportLease,
	type PeerTransportLeaseState,
} from '../../shared/maestro-lib/client/peer-connection';
import type { DeviceCredentials } from '../lite/device-credentials';
import { CONNECT_PATH } from '../lite/pairing/protocol';
import { openLanRelay, openTailnetRelay, type RelayTunnel } from '../lite/tailnet-relay';
import type { DirectStationConfig } from '../../shared/federationCommands';
import type { PairedStationConfig } from './paired-stations-store';

export const CLOUDFLARE_TUNNEL_CHANGED_MESSAGE =
	'Tunnel address changed - import a new invitation to reconnect';

const DEFAULT_BACKOFF_INITIAL_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;

export interface PairedTransportDeps {
	credentials: Pick<DeviceCredentials, 'get'>;
	/** Returns this Maestro instance's own ID so self-pairing is refused immediately. */
	selfInstanceId?: () => string | undefined;
	/** Test seam for `openTailnetRelay`. */
	openTailnetRelay?: typeof openTailnetRelay;
	/** Test seam for `openLanRelay`. */
	openLanRelay?: typeof openLanRelay;
	backoffInitialMs?: number;
	backoffMaxMs?: number;
}

interface Waiter {
	resolve(endpoint: PairedHostEndpoint): void;
	reject(error: Error): void;
}

/**
 * Translate connection failures for Cloudflare quick tunnels (origin mismatch, HTTP 403, HTTP 404)
 * into a clear actionable message while preserving non-retryable revocation classification.
 */
export function formatPairedConnectError(
	station: DirectStationConfig,
	peer: string,
	error: unknown
): PeerConnectError {
	const rawMessage = error instanceof Error ? error.message : String(error);
	const statusCode =
		error &&
		typeof error === 'object' &&
		typeof (error as { statusCode?: unknown }).statusCode === 'number'
			? (error as { statusCode: number }).statusCode
			: undefined;
	const existingCode = error instanceof PeerConnectError ? error.code : undefined;

	if (station.transport.kind === 'cloudflare') {
		const isOriginOrNotFound =
			statusCode === 403 ||
			statusCode === 404 ||
			existingCode === 'pairing-revoked' ||
			/\b403\b|\b404\b|origin mismatch|pairing endpoint returned HTTP 404|revoked/i.test(
				rawMessage
			);
		if (isOriginOrNotFound) {
			const code =
				statusCode === 403 || existingCode === 'pairing-revoked'
					? 'pairing-revoked'
					: 'connect-failed';
			return new PeerConnectError(code, CLOUDFLARE_TUNNEL_CHANGED_MESSAGE, peer);
		}
	}

	if (error instanceof PeerConnectError) return error;
	return new PeerConnectError('connect-failed', rawMessage, peer);
}

/**
 * Acquire a `PeerTransportLease` for a paired Federation station.
 *
 * Note on `Host` header for `tailscale` and `lan`: `openTailnetRelay` and `openLanRelay`
 * enforce `req.headers.host === local.host` (`127.0.0.1:<relayPort>`) on incoming loopback
 * upgrades and rewrite `Host` to the remote station's published origin upstream. Therefore
 * loopback relay endpoints intentionally leave `hostHeader` unset so `ws` sends the relay's
 * loopback host and the relay rewrites it upstream.
 */
export function acquirePairedTransportLease(
	station: PairedStationConfig,
	deps: PairedTransportDeps
): PeerTransportLease {
	const label = station.displayName || station.stationId;
	const backoffInitialMs = deps.backoffInitialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
	const backoffMaxMs = deps.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
	const tailnetOpener = deps.openTailnetRelay ?? openTailnetRelay;
	const lanOpener = deps.openLanRelay ?? openLanRelay;

	let current: PeerTransportLeaseState = { status: 'starting' };
	const listeners = new Set<(state: PeerTransportLeaseState) => void>();
	const waiters: Waiter[] = [];
	let activeTunnel: RelayTunnel | undefined;
	let activeAbort: AbortController | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let ceilingMs: number | undefined;
	let attempts = 0;
	let generation = 0;
	let stopped = false;
	let running: Promise<void> = Promise.resolve();

	const ceilingFor = (): number => ceilingMs ?? backoffMaxMs;

	const clearRetry = (): void => {
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
	};

	const setState = (state: PeerTransportLeaseState): void => {
		current = state;
		if (state.status === 'up') {
			const endpoint = state.endpoint as PairedHostEndpoint;
			for (const waiter of waiters.splice(0)) waiter.resolve(endpoint);
		} else if (state.status === 'down') {
			for (const waiter of waiters.splice(0)) waiter.reject(state.error);
		} else if (state.status === 'stopped') {
			const error = new Error('The paired transport was stopped.');
			for (const waiter of waiters.splice(0)) waiter.reject(error);
		}
		for (const listener of [...listeners]) listener(state);
	};

	const closeTunnel = async (): Promise<void> => {
		const abort = activeAbort;
		const tunnel = activeTunnel;
		activeAbort = undefined;
		activeTunnel = undefined;
		abort?.abort();
		if (tunnel) {
			try {
				await tunnel.stop();
			} catch {
				// Best-effort cleanup on stop/restart.
			}
		}
	};

	const backoffDelay = (attempt: number): number => {
		const ceiling = ceilingFor();
		const base = Math.min(ceiling, backoffInitialMs * 2 ** (attempt - 1));
		const jitter = 1 + (Math.random() * 0.4 - 0.2);
		return Math.min(ceiling, Math.round(base * jitter));
	};

	const fail = (gen: number, error: Error, retryable: boolean): void => {
		if (gen !== generation || stopped) return;
		void closeTunnel();
		clearRetry();
		if (!retryable) {
			setState({ status: 'down', error });
			return;
		}
		const attempt = ++attempts;
		const retryInMs = backoffDelay(attempt);
		setState({ status: 'down', error, attempt, retryInMs });
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			start();
		}, retryInMs);
		retryTimer.unref?.();
	};

	const run = async (gen: number): Promise<void> => {
		const isCurrent = (): boolean => gen === generation && !stopped;
		await closeTunnel();
		if (!isCurrent()) return;
		setState({ status: 'starting' });

		// Refuse self-pairing before touching credentials or network.
		const selfId = deps.selfInstanceId?.();
		if (selfId && station.instanceId === selfId) {
			fail(
				gen,
				new PeerConnectError(
					'connect-failed',
					'Cannot pair this Maestro instance with itself.',
					label
				),
				false
			);
			return;
		}

		let originUrl: URL;
		try {
			originUrl = new URL(station.transport.origin);
		} catch {
			const msg =
				station.transport.kind === 'cloudflare'
					? CLOUDFLARE_TUNNEL_CHANGED_MESSAGE
					: `Invalid origin for paired station "${label}".`;
			fail(gen, new PeerConnectError('connect-failed', msg, label), false);
			return;
		}

		// Never delete credentials on failure; only read them.
		let credential: string | undefined;
		try {
			credential = await deps.credentials.get(
				station.instanceId,
				originUrl.origin,
				station.transport.tailscaleNodeId,
				'federation'
			);
		} catch (error) {
			if (!isCurrent()) return;
			const msg = error instanceof Error ? error.message : String(error);
			const isRevokedOrMismatch = /identity changed|does not match/i.test(msg);
			if (station.transport.kind === 'cloudflare' && isRevokedOrMismatch) {
				fail(
					gen,
					new PeerConnectError('pairing-revoked', CLOUDFLARE_TUNNEL_CHANGED_MESSAGE, label),
					false
				);
				return;
			}
			fail(
				gen,
				new PeerConnectError(
					isRevokedOrMismatch ? 'pairing-revoked' : 'connect-failed',
					msg,
					label
				),
				!isRevokedOrMismatch
			);
			return;
		}
		if (!isCurrent()) return;

		if (!credential) {
			fail(
				gen,
				new PeerConnectError(
					'pairing-revoked',
					`Saved pairing credentials for "${label}" were not found. Pair again to reconnect.`,
					label
				),
				false
			);
			return;
		}

		try {
			if (station.transport.kind === 'cloudflare') {
				if (originUrl.protocol !== 'https:') {
					fail(
						gen,
						new PeerConnectError('connect-failed', CLOUDFLARE_TUNNEL_CHANGED_MESSAGE, label),
						false
					);
					return;
				}
				const wsUrl = `${originUrl.origin.replace(/^https:/, 'wss:')}${CONNECT_PATH}/ws`;
				attempts = 0;
				setState({
					status: 'up',
					endpoint: {
						kind: 'paired',
						wsUrl,
						credential,
					},
				});
				return;
			}

			const controller = new AbortController();
			activeAbort = controller;
			const relayEndpoint = new URL(CONNECT_PATH, originUrl.origin);
			const onBindingError = (bindingError: Error): void => {
				if (!isCurrent()) return;
				fail(gen, new PeerConnectError('connect-failed', bindingError.message, label), true);
			};

			let opened: { url: URL; tunnel: RelayTunnel };
			if (station.transport.kind === 'tailscale') {
				if (!station.transport.tailscaleNodeId) {
					fail(
						gen,
						new PeerConnectError(
							'pairing-revoked',
							`Tailscale node identity is missing for paired station "${label}". Pair again to reconnect.`,
							label
						),
						false
					);
					return;
				}
				opened = await tailnetOpener(
					relayEndpoint,
					credential,
					controller.signal,
					station.transport.tailscaleNodeId,
					undefined,
					true,
					onBindingError
				);
			} else {
				opened = await lanOpener(
					relayEndpoint,
					credential,
					controller.signal,
					undefined,
					true,
					onBindingError
				);
			}

			if (!isCurrent()) {
				await opened.tunnel.stop().catch(() => undefined);
				return;
			}
			activeTunnel = opened.tunnel;
			attempts = 0;
			const relayPort = opened.url.port;
			setState({
				status: 'up',
				endpoint: {
					kind: 'paired',
					wsUrl: `ws://127.0.0.1:${relayPort}${CONNECT_PATH}/ws`,
					credential,
				},
			});
		} catch (error) {
			if (!isCurrent()) return;
			const msg = error instanceof Error ? error.message : String(error);
			const redacted = credential ? msg.split(credential).join('***') : msg;
			const nonRetryable = /node identity changed|invalid paired/i.test(redacted);
			fail(
				gen,
				new PeerConnectError(nonRetryable ? 'pairing-revoked' : 'connect-failed', redacted, label),
				!nonRetryable
			);
		}
	};

	const start = (): void => {
		const gen = ++generation;
		running = running.then(() => run(gen));
	};

	start();

	return {
		remoteId: station.stationId,
		state: () => current,
		ready: () => {
			if (current.status === 'up') return Promise.resolve(current.endpoint);
			if (current.status === 'down') return Promise.reject(current.error);
			if (current.status === 'stopped') {
				return Promise.reject(new Error('The paired transport was stopped.'));
			}
			return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
		},
		onChange: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		restart: () => {
			if (stopped) return;
			clearRetry();
			attempts = 0;
			if (current.status === 'down') setState({ status: 'starting' });
			start();
		},
		setBackoffCeiling: (ms: number | undefined) => {
			const next = ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : undefined;
			if (next === ceilingMs) return;
			ceilingMs = next;
			if (
				current.status === 'down' &&
				retryTimer !== undefined &&
				current.retryInMs !== undefined &&
				current.retryInMs > ceilingFor()
			) {
				clearRetry();
				attempts = 0;
				setState({ status: 'starting' });
				start();
			}
		},
		release: async () => {
			if (stopped) return;
			stopped = true;
			generation++;
			clearRetry();
			await closeTunnel();
			await running;
			await closeTunnel();
			setState({ status: 'stopped' });
			listeners.clear();
		},
	};
}
