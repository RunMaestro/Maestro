import path from 'node:path';
import {
	isLanPort,
	lanInterface,
	lanIPv4,
	lanOrigin,
	LAN_PORT,
	LAN_PORTS,
	sameLanSubnet,
} from '../lan';
import { MdnsAdvertiser } from '../discovery/advertiser';
import { PairingHost } from './host';
import type { PairedDevices } from './paired-devices';
import type { LanAccessState } from '../../../shared/remoteDesktopAccess';
import type { TailnetListener } from './direct-tailnet';
import { createPrivateJsonStore, type PrivateJsonStore } from '../private-json-store';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';

const AUTH_POLICY_VERSION_KEY = Symbol.for('maestro.authPolicyVersion');

function bumpAuthPolicyVersion(): void {
	const store = globalThis as unknown as Record<symbol, number | undefined>;
	store[AUTH_POLICY_VERSION_KEY] = (store[AUTH_POLICY_VERSION_KEY] ?? 1) + 1;
}

const EXPECTED_CONSENT_WRITE_CODES = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS']);

interface Consent {
	version: 1;
	enabled: boolean;
	instanceId: string;
	name: string;
	address: string;
	netmask: string;
	port?: number;
}
/** Persistent host consent for one existing private interface; never provisions network settings. */
export class DirectLanHost {
	state: LanAccessState = {
		enabled: false,
		ready: false,
		checking: false,
		message: 'Direct LAN access is off.',
	};
	advertising = false;
	private consent?: Consent;
	private currentHost?: PairingHost;
	private stopListener?: () => Promise<void>;
	private advertiser = new MdnsAdvertiser();
	private advertisementError?: string;
	private timer?: NodeJS.Timeout;
	private revision = 0;
	private pending?: Promise<void>;
	private controls = createKeyedWriteQueue();
	private initialized = false;
	private permanentFailure = false;
	private resumeGraceUntil = 0;
	private resumeTimers: NodeJS.Timeout[] = [];
	private activePort: number;
	/** Cached result of `lanInterface(consent.address)`, refreshed on timer/refresh/resume instead of per WS frame. */
	private cachedInterface?: ReturnType<typeof lanInterface>;
	private readonly file: string;
	private readonly store: PrivateJsonStore;
	/** Associate consent with this Maestro host and defer listener creation until activation. */
	constructor(
		directory: string,
		private devices: PairedDevices,
		private instanceId: string,
		private name: string,
		private listen?: TailnetListener,
		private onRequest?: (host: PairingHost, id: string) => void,
		private canActivate: () => boolean = () => true,
		preferredPort: number = LAN_PORT
	) {
		this.activePort = isLanPort(preferredPort) ? preferredPort : LAN_PORT;
		this.file = path.join(directory, 'lite-lan-access.json');
		this.store = createPrivateJsonStore(this.file, {
			maxLength: 4096,
			tooLargeMessage: 'Saved LAN access is invalid. Review access.',
			durable: false,
		});
	}
	/** Probe `os.networkInterfaces()` once and update the cached consented interface binding. */
	private refreshInterface(): ReturnType<typeof lanInterface> {
		const consent = this.consent;
		const selected = consent && lanInterface(consent.address);
		const matched =
			selected && selected.name === consent.name && selected.netmask === consent.netmask
				? selected
				: undefined;
		const prev = this.cachedInterface;
		const changed =
			prev?.address !== matched?.address ||
			prev?.name !== matched?.name ||
			prev?.netmask !== matched?.netmask;
		this.cachedInterface = matched;
		if (changed) bumpAuthPolicyVersion();
		return matched;
	}
	/** Require the saved address, interface name and netmask to still identify the consented network (live OS lookup for admission). */
	private currentInterface() {
		const consent = this.consent;
		const selected = consent && lanInterface(consent.address);
		return selected && selected.name === consent.name && selected.netmask === consent.netmask
			? selected
			: undefined;
	}
	private clearResumeTimers(): void {
		for (const handle of this.resumeTimers) clearTimeout(handle);
		this.resumeTimers = [];
	}
	/** True only while direct LAN access is enabled and momentarily revalidating after wake or startup. */
	isTemporarilyUnavailable(): boolean {
		if (!this.state.enabled) return false;
		if (Date.now() < this.resumeGraceUntil) return true;
		return this.state.checking && !this.permanentFailure && !this.host;
	}
	/** Trigger an immediate interface re-check after host wake from sleep. */
	onSystemResume(): void {
		if (!this.state.enabled) return;
		this.clearResumeTimers();
		if (this.state.ready) {
			this.resumeGraceUntil = Date.now() + 10_000;
			const revision = this.revision;
			for (const delay of [2_000, 5_000]) {
				const handle = setTimeout(() => {
					if (revision !== this.revision || !this.state.enabled) return;
					if (Date.now() <= this.resumeGraceUntil && this.resumeGraceUntil > 0) void this.refresh();
				}, delay);
				handle.unref?.();
				this.resumeTimers.push(handle);
			}
			// Finalize teardown right after the grace window ends if the interface never returned.
			const finalizeHandle = setTimeout(() => {
				if (revision !== this.revision || !this.state.enabled) return;
				if (this.resumeGraceUntil > 0) {
					this.resumeGraceUntil = 0;
					void this.refresh();
				}
			}, 10_100);
			finalizeHandle.unref?.();
			this.resumeTimers.push(finalizeHandle);
		}
		this.refreshInterface();
		void this.refresh();
	}
	/** Expose pairing only while consent, listener readiness and the current interface all remain valid. */
	get host(): PairingHost | undefined {
		return this.state.enabled && this.state.ready && this.canActivate() && this.currentInterface()
			? this.currentHost
			: undefined;
	}
	/** Restore this host's consent once, then periodically revalidate its interface without renewing consent. */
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
					typeof value.name !== 'string' ||
					!value.name ||
					!lanIPv4(value.address) ||
					!sameLanSubnet(value.address, value) ||
					(value.port !== undefined && !isLanPort(value.port))
				)
					throw new Error('Saved LAN access belongs to another host or is invalid.');
				this.consent = value;
				// Portless legacy consent files were bound to LAN_PORT (56036); keep that origin.
				this.activePort = value.port ?? LAN_PORT;
				this.state.enabled = value.enabled;
				this.state.interfaceAddress = value.address;
				if (value.enabled) await this.refresh();
			}
		} catch (error) {
			this.state.message =
				error instanceof Error ? error.message : 'LAN access could not be restored.';
		}
		this.timer = setInterval(() => {
			if (this.state.enabled) void this.refresh();
		}, 15000);
		this.timer.unref();
	}
	/** Atomically persist private consent before replacing the in-memory binding. */
	private async save(consent: Consent): Promise<void> {
		await this.store.writeJson(consent);
		this.consent = consent;
	}
	/** Advertise identity and origin without secrets; discovery failures preserve access and ignore superseded hosts. */
	private advertise(address: string, host: PairingHost): void {
		this.advertisementError = undefined;
		this.advertising = true;
		this.advertiser.start(address, this.instanceId, this.name, this.state.origin!, (message) => {
			if (this.currentHost !== host) return;
			this.advertising = false;
			this.advertisementError = message;
			this.state.message = message + '. LAN access remains enabled at ' + this.state.origin + '.';
		});
	}
	/** Coalesce checks, open only the consented interface, and close access when its binding becomes invalid. */
	async refresh(): Promise<void> {
		if (this.pending) return this.pending;
		if (!this.state.enabled) return;
		this.state.checking = true;
		const revision = this.revision;
		const operation = (async () => {
			try {
				if (!this.canActivate())
					throw new Error('Disable direct Tailscale or HTTPS access before enabling LAN access.');
				const selected = this.refreshInterface();
				if (!selected)
					throw new Error(
						'The selected LAN interface or network changed. Disable and review LAN access.'
					);
				this.state.origin = lanOrigin('http://' + selected.address + ':' + this.activePort);
				if (!this.currentHost) {
					if (!this.listen)
						throw new Error('The private Maestro listener is not available. Restart the host.');
					const candidates = [
						this.activePort,
						...LAN_PORTS.filter((candidate) => candidate !== this.activePort),
					];
					let boundPort = this.activePort;
					let lastError: unknown;
					let opened = false;
					for (const candidatePort of candidates) {
						try {
							this.stopListener =
								candidatePort === LAN_PORT
									? await this.listen(selected.address)
									: await this.listen(selected.address, candidatePort);
							boundPort = candidatePort;
							opened = true;
							break;
						} catch (error) {
							lastError = error;
							if ((error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
						}
					}
					if (!opened)
						throw lastError ?? new Error('All direct Maestro ports are currently in use.');
					this.activePort = boundPort;
					this.state.origin = lanOrigin('http://' + selected.address + ':' + boundPort);
					if (revision !== this.revision) {
						await this.stopListener!();
						this.stopListener = undefined;
						return;
					}
					const host = await PairingHost.create(
						this.name,
						this.instanceId,
						[this.state.origin],
						Date.now,
						true,
						this.devices,
						(authority, remote, local) => {
							const current = this.currentInterface();
							return (
								!!current &&
								this.state.enabled &&
								this.state.ready &&
								this.canActivate() &&
								authority === current.address + ':' + boundPort &&
								local?.replace(/^::ffff:/, '') === current.address &&
								sameLanSubnet(remote?.replace(/^::ffff:/, ''), current)
							);
						}
					);
					if (revision !== this.revision) {
						host.dispose();
						await this.stopListener?.();
						this.stopListener = undefined;
						return;
					}
					if (!this.refreshInterface()) {
						host.dispose();
						throw new Error(
							'The selected LAN interface or network changed. Disable and review LAN access.'
						);
					}
					host.onRequest((id) => this.onRequest?.(host, id));
					this.currentHost = host;
				}
				if (!this.advertising) this.advertise(selected.address, this.currentHost!);
				this.permanentFailure = false;
				this.resumeGraceUntil = 0;
				this.clearResumeTimers();
				this.state.ready = true;
				const boundPort = this.activePort;
				if (this.consent?.enabled && (this.consent.port ?? LAN_PORT) !== boundPort) {
					void this.controls
						.enqueue(this.file, async () => {
							if (revision !== this.revision || !this.consent?.enabled) return;
							if ((this.consent.port ?? LAN_PORT) === boundPort) return;
							const nextConsent: Consent = { ...this.consent };
							if (boundPort !== LAN_PORT) nextConsent.port = boundPort;
							else delete nextConsent.port;
							await this.save(nextConsent);
						})
						.catch((err) => {
							const code = (err as NodeJS.ErrnoException)?.code;
							logger.warn(
								`Failed to persist direct LAN port ${boundPort}: ${err instanceof Error ? err.message : String(err)}`,
								'DirectLan',
								{ code, port: boundPort }
							);
							if (!code || !EXPECTED_CONSENT_WRITE_CODES.has(code)) {
								captureException(err, {
									operation: 'direct-lan:persist-bound-port',
									transport: 'lan',
									port: boundPort,
								});
							}
						});
				}
				this.state.message = this.advertisementError
					? this.advertisementError + '. LAN access remains enabled at ' + this.state.origin + '.'
					: 'Direct LAN access is enabled on the selected network. New devices pair once; closing setup does not stop access.';
			} catch (error) {
				if (revision !== this.revision) return;
				// While waking from sleep, keep the listener and retry schedule intact while the NIC comes back.
				if (
					Date.now() < this.resumeGraceUntil &&
					this.state.enabled &&
					this.state.ready &&
					this.currentHost &&
					!this.currentInterface()
				) {
					return;
				}
				this.permanentFailure = true;
				this.resumeGraceUntil = 0;
				this.clearResumeTimers();
				this.state.ready = false;
				this.state.origin = undefined;
				this.currentHost?.dispose();
				this.currentHost = undefined;
				this.advertiser.stop();
				this.advertising = false;
				await this.stopListener?.();
				this.stopListener = undefined;
				this.state.message =
					error instanceof Error ? error.message : 'LAN access is unavailable. Access is closed.';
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
	/** Persist explicit consent before activation; changing an active interface requires disabling it first. */
	async enable(consent: boolean, address: string): Promise<void> {
		if (consent !== true) throw new Error('Review and explicitly allow direct LAN access first.');
		const revision = this.revision;
		await this.controls.enqueue(this.file, async () => {
			if (revision !== this.revision) throw new Error('LAN access request was cancelled.');
			if (!this.canActivate())
				throw new Error('Disable direct Tailscale or HTTPS access before enabling LAN access.');
			if (this.state.enabled) {
				if (address !== this.consent?.address)
					throw new Error('Disable LAN access before choosing another interface.');
				await this.refresh();
				return;
			}
			const selected = lanInterface(address);
			if (!selected) throw new Error('Choose an eligible private LAN interface.');
			const previous = this.consent;
			const next: Consent = {
				version: 1,
				enabled: true,
				instanceId: this.instanceId,
				...selected,
				...(this.activePort !== LAN_PORT ? { port: this.activePort } : {}),
			};
			await this.save(next);
			if (revision !== this.revision) {
				await this.save(previous ?? { ...next, enabled: false });
				throw new Error('LAN access request was cancelled.');
			}
			this.state.enabled = true;
			this.state.interfaceAddress = address;
			await this.refresh();
			if (this.state.ready && this.activePort !== (next.port ?? LAN_PORT)) {
				await this.save({ ...next, port: this.activePort });
			}
		});
	}
	/** Immediately revoke admissions and supersede pending activation before asynchronous listener cleanup. */
	private invalidate(): void {
		this.revision++;
		this.cachedInterface = undefined;
		this.permanentFailure = false;
		this.resumeGraceUntil = 0;
		this.clearResumeTimers();
		this.state.ready = false;
		this.currentHost?.dispose();
		this.currentHost = undefined;
		this.advertiser.stop();
		this.advertising = false;
		bumpAuthPolicyVersion();
	}
	/** Revoke access immediately, drain pending work and persist disabled consent while retaining paired devices. */
	async disable(): Promise<void> {
		this.state.enabled = false;
		this.invalidate();
		await this.controls.enqueue(this.file, async () => {
			await this.pending;
			await this.stopListener?.();
			this.stopListener = undefined;
			if (this.consent) await this.save({ ...this.consent, enabled: false });
			this.state.origin = undefined;
			this.state.message = 'Direct LAN access is off. Remembered devices were not changed.';
		});
	}
	/** Stop checks and listeners during shutdown while preserving consent for the next host startup. */
	async close(): Promise<void> {
		this.invalidate();
		clearInterval(this.timer);
		this.timer = undefined;
		await this.controls.enqueue(this.file, async () => {
			await this.pending;
			await this.stopListener?.();
			this.stopListener = undefined;
		});
	}
}
