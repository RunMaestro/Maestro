import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { invalidateTailnetCache, readTailnet, type TailnetState } from '../tailnet';
import { isTailnetPort, TAILNET_PORT, TAILNET_PORTS, tailnetIPv4 } from '../tailnet-origin';
import { PairingHost } from './host';
import type { PairedDevices } from './paired-devices';
import { createPrivateJsonStore, type PrivateJsonStore } from '../private-json-store';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';

const EXPECTED_CONSENT_WRITE_CODES = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS']);

interface Consent {
	version: 1;
	enabled: boolean;
	instanceId: string;
	device: string;
	tailnet: string;
	address: string;
	port?: number;
}
export interface DirectAccessState {
	enabled: boolean;
	ready: boolean;
	checking: boolean;
	message: string;
	origin?: string;
}
export type TailnetListener = (address: string, port?: number) => Promise<() => Promise<void>>;

const SNAPSHOT_MAX_AGE_MS = 60_000;
const RESUME_GRACE_MS = 20_000;
const RESUME_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const ON_DEMAND_REFRESH_COOLDOWN_MS = 3_000;
const ON_DEMAND_PER_IP_COOLDOWN_MS = 10_000;
const MAX_TRANSIENT_POLL_FAILURES = 2;

function isTransientTailnetError(error: unknown, inResumeGrace = false): boolean {
	if (!error || typeof error !== 'object') return false;
	const status = (error as { status?: string }).status;
	if (status === 'unavailable') return true;
	const code = (error as NodeJS.ErrnoException).code;
	if (code === 'ETIMEDOUT' || code === 'EAGAIN' || code === 'EBUSY') return true;
	const message = error instanceof Error ? error.message : '';
	if (/timed out|could not complete/i.test(message)) return true;
	if (
		inResumeGrace &&
		(status === 'offline' || /open tailscale|not running|interface is unavailable/i.test(message))
	)
		return true;
	return false;
}

/** Owns application consent and a tailnet-only listener. Never reads/writes Serve, ACLs or certificates. */
export class DirectTailnetHost {
	state: DirectAccessState = {
		enabled: false,
		ready: false,
		checking: true,
		message: 'Direct Tailscale access is off.',
	};
	private consent?: Consent;
	private snapshot?: TailnetState;
	private currentHost?: PairingHost;
	private stopListener?: () => Promise<void>;
	private timer?: NodeJS.Timeout;
	private revision = 0;
	private pending?: Promise<void>;
	private controls = createKeyedWriteQueue();
	private initialized = false;
	private consecutiveTransientFailures = 0;
	private transientFailure = false;
	private permanentFailure = false;
	private resumeGraceUntil = 0;
	private suspendSnapshotFresh?: boolean;
	private resumeTimers: NodeJS.Timeout[] = [];
	private lastOnDemandRefreshAt = 0;
	private lastRefreshByIp = new Map<string, number>();
	private activePort: number;
	private readonly file: string;
	private readonly store: PrivateJsonStore;
	constructor(
		directory: string,
		private devices: PairedDevices,
		private instanceId: string,
		private name: string,
		private backendPort: () => number | undefined,
		private listen?: TailnetListener,
		private onRequest?: (host: PairingHost, id: string) => void,
		preferredPort: number = TAILNET_PORT
	) {
		this.activePort = isTailnetPort(preferredPort) ? preferredPort : TAILNET_PORT;
		this.file = path.join(directory, 'lite-tailnet-access.json');
		this.store = createPrivateJsonStore(this.file, {
			maxLength: 4096,
			tooLargeMessage: 'Saved direct access is invalid. Review access.',
			durable: false,
		});
	}
	private snapshotFresh(state: TailnetState | undefined): state is TailnetState {
		if (!state) return false;
		const now = Date.now();
		return now - state.checkedAt < SNAPSHOT_MAX_AGE_MS || now < this.resumeGraceUntil;
	}
	get host(): PairingHost | undefined {
		return this.state.enabled && this.state.ready && this.snapshotFresh(this.snapshot)
			? this.currentHost
			: undefined;
	}
	private clearResumeTimers(): void {
		for (const handle of this.resumeTimers) clearTimeout(handle);
		this.resumeTimers = [];
	}
	/** True only while direct Tailscale access is enabled and experiencing a brief transient refresh/wake transition. */
	isTemporarilyUnavailable(): boolean {
		if (!this.state.enabled) return false;
		const now = Date.now();
		if (this.transientFailure || now < this.resumeGraceUntil) return true;
		// After a host blackout (>60s) without a resume event, the cached snapshot can expire
		// before the 15s interval ticks. Return 503 and kick off an immediate rate-limited refresh
		// instead of misclassifying paired devices as permanently revoked (403).
		if (
			!this.permanentFailure &&
			this.state.ready &&
			!!this.currentHost &&
			!!this.snapshot &&
			!this.snapshotFresh(this.snapshot)
		) {
			if (now - this.lastOnDemandRefreshAt >= ON_DEMAND_REFRESH_COOLDOWN_MS) {
				this.lastOnDemandRefreshAt = now;
				invalidateTailnetCache();
				void this.refresh();
			}
			return true;
		}
		return this.state.checking && !this.permanentFailure && !this.host;
	}
	/** Record snapshot freshness before host sleep so stale pre-sleep snapshots do not receive wake grace. */
	onSystemSuspend(): void {
		this.suspendSnapshotFresh =
			!!this.snapshot && Date.now() - this.snapshot.checkedAt < SNAPSHOT_MAX_AGE_MS;
	}
	/** Trigger an immediate refresh after host wake while giving active sockets a short grace window and quick retries. */
	onSystemResume(): void {
		if (!this.state.enabled) return;
		invalidateTailnetCache();
		const freshBeforeSleep =
			this.suspendSnapshotFresh !== undefined
				? this.suspendSnapshotFresh
				: !!this.snapshot && Date.now() - this.snapshot.checkedAt < SNAPSHOT_MAX_AGE_MS;
		this.suspendSnapshotFresh = undefined;
		this.clearResumeTimers();
		if (this.snapshot && this.state.ready && freshBeforeSleep) {
			this.resumeGraceUntil = Date.now() + RESUME_GRACE_MS;
			const revision = this.revision;
			for (const delay of RESUME_RETRY_DELAYS_MS) {
				const handle = setTimeout(() => {
					if (revision !== this.revision || !this.state.enabled) return;
					if (Date.now() <= this.resumeGraceUntil && this.resumeGraceUntil > 0) {
						invalidateTailnetCache();
						void this.refresh();
					}
				}, delay);
				handle.unref?.();
				this.resumeTimers.push(handle);
			}
			// Finalize teardown right after the wake grace window ends if Tailscale never recovered.
			const finalizeHandle = setTimeout(() => {
				if (revision !== this.revision || !this.state.enabled) return;
				if (this.resumeGraceUntil > 0) {
					this.resumeGraceUntil = 0;
					invalidateTailnetCache();
					void this.refresh();
				}
			}, RESUME_GRACE_MS + 100);
			finalizeHandle.unref?.();
			this.resumeTimers.push(finalizeHandle);
		}
		void this.refresh();
	}
	async initialize(): Promise<void> {
		if (this.initialized) return;
		this.initialized = true;
		try {
			const value = (await this.store.readJson()) as Consent | undefined;
			if (value) {
				if (
					value.version !== 1 ||
					typeof value.enabled !== 'boolean' ||
					value.instanceId !== this.instanceId ||
					![value.device, value.tailnet, value.address].every(
						(v) => typeof v === 'string' && !!v
					) ||
					(value.port !== undefined && !isTailnetPort(value.port))
				)
					throw new Error('Saved direct access belongs to another host or is invalid.');
				this.consent = value;
				// Portless legacy consent files were bound to TAILNET_PORT (56036); keep that origin.
				this.activePort = value.port ?? TAILNET_PORT;
				this.state.enabled = value.enabled;
				if (value.enabled) await this.refresh();
			}
		} catch (error) {
			this.state.message = error instanceof Error ? error.message : 'Access could not be restored.';
		}
		this.timer = setInterval(() => {
			if (this.state.enabled) void this.refresh();
		}, 15000);
		this.timer.unref();
	}
	private async save(consent: Consent): Promise<void> {
		await mkdir(path.dirname(this.file), { recursive: true });
		await writeFile(this.file + '.tmp', JSON.stringify(consent), { mode: 0o600 });
		await rename(this.file + '.tmp', this.file);
		this.consent = consent;
	}
	async refresh(): Promise<void> {
		if (this.pending) return this.pending;
		this.state.checking = true;
		const revision = this.revision;
		const operation = (async () => {
			try {
				const state = await readTailnet(new AbortController().signal);
				if (revision !== this.revision) return;
				if (
					this.state.enabled &&
					this.consent &&
					(state.device !== this.consent.device ||
						state.tailnet !== this.consent.tailnet ||
						state.address !== this.consent.address)
				)
					throw new Error(
						'Tailscale device or network changed. Disable and review direct access; no network configuration was changed.'
					);
				this.consecutiveTransientFailures = 0;
				this.transientFailure = false;
				this.permanentFailure = false;
				this.resumeGraceUntil = 0;
				this.clearResumeTimers();
				this.snapshot = state;
				const port = this.activePort;
				this.state.origin = 'http://' + state.address + ':' + port;
				if (this.state.enabled) await this.activate(revision);
				this.state.message = this.state.enabled
					? 'Direct Tailscale access is enabled. New devices pair once; closing setup does not stop access.'
					: 'Tailscale is connected. Enable direct access to let Lite discover and request pairing.';
			} catch (error) {
				if (revision !== this.revision) return;
				const inResumeGrace = Date.now() < this.resumeGraceUntil;
				// Tolerate brief transient CLI/adapter hiccups while already active or waking from sleep.
				if (
					this.state.enabled &&
					this.state.ready &&
					this.currentHost &&
					this.snapshot &&
					isTransientTailnetError(error, inResumeGrace) &&
					(inResumeGrace || ++this.consecutiveTransientFailures <= MAX_TRANSIENT_POLL_FAILURES)
				) {
					this.transientFailure = true;
					return;
				}
				this.consecutiveTransientFailures = 0;
				this.transientFailure = false;
				this.permanentFailure = true;
				this.resumeGraceUntil = 0;
				this.clearResumeTimers();
				this.state.ready = false;
				this.snapshot = undefined;
				this.state.origin = undefined;
				this.currentHost?.dispose();
				this.currentHost = undefined;
				await this.stopListener?.();
				this.stopListener = undefined;
				this.state.message =
					error instanceof Error ? error.message : 'Tailscale is unavailable. Access is closed.';
			}
		})();
		this.pending = operation;
		try {
			await operation;
		} finally {
			if (this.pending === operation) {
				this.pending = undefined;
				this.state.checking = false;
			}
		}
	}
	private async activate(revision: number): Promise<void> {
		if (this.currentHost) {
			this.state.ready = true;
			return;
		}
		const candidates = [
			this.activePort,
			...TAILNET_PORTS.filter((candidate) => candidate !== this.activePort),
		];
		let boundPort = this.activePort;
		if (this.backendPort() !== boundPort) {
			if (!this.listen)
				throw new Error('The private Maestro listener is not available. Restart the host.');
			let lastError: unknown;
			let opened = false;
			for (const candidatePort of candidates) {
				if (this.backendPort() === candidatePort) {
					boundPort = candidatePort;
					opened = true;
					break;
				}
				try {
					this.stopListener =
						candidatePort === TAILNET_PORT
							? await this.listen(this.snapshot!.address)
							: await this.listen(this.snapshot!.address, candidatePort);
					boundPort = candidatePort;
					opened = true;
					break;
				} catch (error) {
					lastError = error;
					if ((error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
				}
			}
			if (!opened) throw lastError ?? new Error('All direct Maestro ports are currently in use.');
		}
		this.activePort = boundPort;
		this.state.origin = 'http://' + this.snapshot!.address + ':' + boundPort;
		const host = await PairingHost.create(
			this.name,
			this.instanceId,
			[this.state.origin],
			Date.now,
			true,
			this.devices,
			(authority, remote, local) => {
				const state = this.snapshot;
				const normalized = (address?: string) => address?.replace(/^::ffff:/, '');
				const remoteIp = normalized(remote);
				if (
					!this.snapshotFresh(state) ||
					!this.state.enabled ||
					!this.state.ready ||
					authority !== state.address + ':' + boundPort ||
					normalized(local) !== state.address
				)
					return false;
				if (remoteIp && state.peers.has(remoteIp)) return true;
				// A waking or DERP-reconnecting laptop on this tailnet may briefly drop from state.peers.
				// Signal 'unavailable' so valid paired devices get a retryable 503/1012 while revoked/unpaired callers still get 403/4403.
				if (remoteIp && tailnetIPv4(remoteIp)) {
					const now = Date.now();
					const lastIpRefresh = this.lastRefreshByIp.get(remoteIp) ?? 0;
					if (
						now - this.lastOnDemandRefreshAt >= ON_DEMAND_REFRESH_COOLDOWN_MS &&
						now - lastIpRefresh >= ON_DEMAND_PER_IP_COOLDOWN_MS
					) {
						this.lastOnDemandRefreshAt = now;
						if (this.lastRefreshByIp.size >= 64) this.lastRefreshByIp.clear();
						this.lastRefreshByIp.set(remoteIp, now);
						invalidateTailnetCache();
						void this.refresh();
					}
					return 'unavailable';
				}
				return false;
			}
		);
		if (revision !== this.revision) {
			host.dispose();
			await this.stopListener?.();
			this.stopListener = undefined;
			return;
		}
		host.onRequest((id) => this.onRequest?.(host, id));
		this.currentHost = host;
		this.state.ready = true;
		if (this.consent?.enabled && (this.consent.port ?? TAILNET_PORT) !== boundPort) {
			void this.controls
				.enqueue(this.file, async () => {
					if (revision !== this.revision || !this.consent?.enabled) return;
					if ((this.consent.port ?? TAILNET_PORT) === boundPort) return;
					const nextConsent: Consent = { ...this.consent };
					if (boundPort !== TAILNET_PORT) nextConsent.port = boundPort;
					else delete nextConsent.port;
					await this.save(nextConsent);
				})
				.catch((err) => {
					const code = (err as NodeJS.ErrnoException)?.code;
					logger.warn(
						`Failed to persist direct Tailscale port ${boundPort}: ${err instanceof Error ? err.message : String(err)}`,
						'DirectTailnet',
						{ code, port: boundPort }
					);
					if (!code || !EXPECTED_CONSENT_WRITE_CODES.has(code)) {
						captureException(err, {
							operation: 'direct-tailnet:persist-bound-port',
							transport: 'tailscale',
							port: boundPort,
						});
					}
				});
		}
	}
	async enable(consent: boolean): Promise<void> {
		if (consent !== true)
			throw new Error('Review and explicitly allow direct Tailscale access first.');
		const revision = this.revision;
		await this.controls.enqueue(this.file, async () => {
			if (revision !== this.revision) throw new Error('Direct access request was cancelled.');
			if (this.state.enabled && this.state.ready) return;
			await this.refresh();
			if (revision !== this.revision) throw new Error('Direct access request was cancelled.');
			if (!this.snapshot || !this.snapshotFresh(this.snapshot)) throw new Error(this.state.message);
			const state = this.snapshot;
			const previousConsent = this.consent;
			const nextConsent: Consent = {
				version: 1,
				enabled: true,
				instanceId: this.instanceId,
				device: state.device,
				tailnet: state.tailnet,
				address: state.address,
				...(this.activePort !== TAILNET_PORT ? { port: this.activePort } : {}),
			};
			await this.save(nextConsent);
			if (revision !== this.revision) {
				// Undo only this unacknowledged enable before shutdown can finish.
				await this.save(previousConsent ?? { ...nextConsent, enabled: false });
				throw new Error('Direct access request was cancelled.');
			}
			this.state.enabled = true;
			await this.refresh();
			if (this.state.ready && this.activePort !== (nextConsent.port ?? TAILNET_PORT)) {
				await this.save({ ...nextConsent, port: this.activePort });
			}
		});
	}
	async disable(): Promise<void> {
		this.state.enabled = false;
		this.state.ready = false;
		this.consecutiveTransientFailures = 0;
		this.transientFailure = false;
		this.permanentFailure = false;
		this.resumeGraceUntil = 0;
		this.clearResumeTimers();
		this.revision++;
		this.currentHost?.dispose();
		this.currentHost = undefined;
		// Invalidate immediately, then wait for an older consent write before saving the revocation.
		await this.controls.enqueue(this.file, async () => {
			await this.pending;
			await this.stopListener?.();
			this.stopListener = undefined;
			if (this.consent) await this.save({ ...this.consent, enabled: false });
			this.state.message =
				'Direct Tailscale access is off. Tailscale routes, policy and remembered devices were not changed.';
		});
	}
	async close(): Promise<void> {
		this.revision++;
		clearInterval(this.timer);
		this.timer = undefined;
		this.state.ready = false;
		this.consecutiveTransientFailures = 0;
		this.transientFailure = false;
		this.permanentFailure = false;
		this.resumeGraceUntil = 0;
		this.clearResumeTimers();
		this.currentHost?.dispose();
		this.currentHost = undefined;
		await this.controls.enqueue(this.file, async () => {
			await this.pending;
			await this.stopListener?.();
			this.stopListener = undefined;
		});
	}
}
