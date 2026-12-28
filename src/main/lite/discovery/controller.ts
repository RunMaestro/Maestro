import { DiscoveryManager } from './manager';
import type { DiscoveryConfig } from './types';
import type { Candidate } from '../../../shared/lite-discovery';
import { PairingClient } from '../pairing/client';
import type { PairedDevicePurpose } from '../pairing/protocol';
import { pairingTransport, resolvePrivateRoute } from '../pairing/transport';
import type { LiteProfile } from '../../../shared/lite-control';
import type { DeviceCredentials } from '../device-credentials';
import type { DiscoveryPairingState } from '../../../shared/lite-discovery';
import { invalidateTailnetCache } from '../tailnet';
import { hostname } from 'node:os';

const TRANSIENT_POLL_ERRORS = new Set([
	'connection-timeout',
	'connection-lost',
	'tailnet-connection-failed',
	'lan-connection-failed',
	'tls-or-connection-failed',
	'private-route-required',
]);
const MAX_TRANSIENT_POLL_FAILURES = 4;
export interface DiscoveredConnection {
	profile: LiteProfile;
	capabilities: readonly string[];
	credential: string;
	peerId?: string;
}
export class DiscoveryController {
	readonly discovery: DiscoveryManager;
	private client?: PairingClient;
	private timer?: ReturnType<typeof setInterval>;
	private polling = false;
	private pollFailures = 0;
	private revision = 0;
	private delivered = false;
	private selected?: Candidate;
	private lastError?: string;
	constructor(
		private changed: () => void,
		private profiles: () => LiteProfile[],
		private connect: (connection: DiscoveredConnection) => void,
		private revoked: (reason: string) => void,
		private credentials: DeviceCredentials,
		private purpose?: PairedDevicePurpose,
		private selfInstanceId?: () => string | undefined
	) {
		this.discovery = new DiscoveryManager(changed, () => {
			void this.cancel('network-changed');
		});
	}
	selectedOrigin(): string | undefined {
		return this.selected?.endpoint;
	}
	isSearchingTailscalePeers(): boolean {
		return this.discovery.isSearchingTailscalePeers();
	}
	isSearchingLan(): boolean {
		return this.discovery.isSearchingLan();
	}
	snapshot(): DiscoveryPairingState {
		return {
			discovery: this.discovery.snapshot(),
			pairing: this.delivered
				? { phase: 'connected', instanceId: this.selected?.id }
				: this.lastError
					? { phase: 'cancelled', error: this.lastError }
					: (this.client?.snapshot() ?? { phase: 'idle' }),
		};
	}
	/** Hand a compatible paired host to the native connector, preserving LAN/Tailscale transport provenance. */
	private deliver(row: Candidate, credential: string): void {
		if (!row.connection) throw new Error('No compatible host connection.');
		const selfId = this.selfInstanceId?.();
		if (selfId && row.id === selfId) {
			throw new Error('Cannot pair this Maestro instance with itself.');
		}
		this.delivered = true;
		this.connect({
			profile: {
				id: 'discovered-' + this.revision,
				name: row.name,
				transport: row.endpoint.startsWith('http:')
					? row.source === 'lan'
						? 'lan'
						: 'tailscale'
					: 'https',
				url: row.endpoint + row.connection.path,
				instanceId: row.id,
			},
			credential,
			peerId: row.peerId,
			capabilities: row.connection.capabilities,
		});
	}
	/** Route discovery/pairing actions; verify saved host and private-network identities before credential reuse. */
	async control(action: string, payload: unknown): Promise<void> {
		if (action === 'discovery-start') {
			if (!payload || typeof payload !== 'object')
				throw new Error('Discovery configuration required');
			await this.discovery.start(payload as DiscoveryConfig);
		} else if (action === 'discovery-import') {
			if (typeof payload !== 'string') throw new Error('Host invitation required');
			await this.discovery.importInvitation(payload);
		} else if (action === 'discovery-stop') {
			this.discovery.stop();
		} else if (action === 'network-changed') {
			invalidateTailnetCache();
			this.discovery.stop();
		} else if (action === 'pair-forget') {
			const origin =
				payload &&
				typeof payload === 'object' &&
				typeof (payload as { origin?: unknown }).origin === 'string'
					? (payload as { origin: string }).origin
					: this.selected?.endpoint;
			await this.cancel();
			if (origin) {
				await (this.purpose
					? this.credentials.forget(origin, undefined, this.purpose)
					: this.credentials.forget(origin));
			}
			this.client = undefined;
		} else if (action === 'pair-request') {
			const p = payload as {
				key: string;
				generation: number;
				name: string;
				silent?: boolean;
				skipSavedCredential?: boolean;
			};
			const row = this.discovery.select(p.key, p.generation);
			const selfId = this.selfInstanceId?.();
			if (selfId && row.id === selfId) {
				throw new Error('Cannot pair this Maestro instance with itself.');
			}
			await this.cancel();
			this.lastError = undefined;
			this.client = undefined;
			this.pollFailures = 0;
			this.selected = row;
			const revision = ++this.revision;
			const saved = this.profiles().filter(
				(profile) =>
					(profile.transport === 'https' ||
						profile.transport === 'tailscale' ||
						profile.transport === 'lan') &&
					new URL(profile.url).origin === row.endpoint &&
					profile.instanceId
			);
			const identities = new Set(saved.map((profile) => profile.instanceId));
			if (identities.size > 1 || (saved[0]?.instanceId && saved[0].instanceId !== row.id))
				throw new Error(
					'Saved host identity differs from discovered host. Verify its identity before pairing.'
				);
			await resolvePrivateRoute(row, {
				signal: AbortSignal.timeout(5000),
				peerMismatchError: 'Tailscale node identity changed. Refresh and verify this host.',
			});
			const credential = p.skipSavedCredential
				? undefined
				: await (this.purpose
						? this.credentials.get(row.id, row.endpoint, row.peerId, this.purpose)
						: this.credentials.get(row.id, row.endpoint, row.peerId));
			if (revision !== this.revision) return;
			if (credential) {
				this.deliver(row, credential);
				this.changed();
				return;
			}
			if (p.silent) {
				throw new Error('Saved pairing is missing. Select this host to pair again.');
			}
			const computerName =
				hostname()
					.replace(/[\x00-\x1f\x7f]/g, '')
					.trim()
					.slice(0, 64) || (this.purpose === 'federation' ? 'Maestro' : 'Maestro Lite');
			const client = new PairingClient(
				pairingTransport(row),
				row,
				computerName,
				Date.now,
				this.purpose
			);
			this.client = client;
			try {
				await client.begin(saved[0]?.instanceId ?? row.id);
			} finally {
				this.changed();
			}
			if (revision !== this.revision) {
				await client.cancel();
				return;
			}
			this.timer = setInterval(() => {
				void this.poll();
			}, 1000);
		} else if (action === 'pair-submit') {
			if (!this.client || typeof payload !== 'string')
				throw new Error('Active request and PIN required');
			await this.client.submit(payload);
		} else if (action === 'pair-read') {
			if (!this.client) throw new Error('No pairing proof');
			await this.client.read();
		} else if (action === 'pair-cancel') await this.cancel();
		else if (action !== 'discovery-status') throw new Error('Unknown discovery action');
		this.changed();
	}
	private async poll(): Promise<void> {
		if (this.polling || !this.client) return;
		this.polling = true;
		const client = this.client,
			revision = this.revision,
			row = this.selected;
		try {
			await client.poll();
			if (this.client !== client || !row || client.snapshot().phase !== 'paired') {
				this.pollFailures = 0;
				return;
			}
			const metadata = await client.read();
			this.pollFailures = 0;
			if (this.client !== client || revision !== this.revision) return;
			if (metadata.instanceId !== row.id || metadata.connection.path !== row.connection?.path)
				throw new Error('Host identity or connection changed');
			const credential = client.connectionAdmission();
			await (this.purpose
				? this.credentials.save(row.id, row.endpoint, credential, row.peerId, this.purpose)
				: this.credentials.save(row.id, row.endpoint, credential, row.peerId));
			if (this.client !== client || revision !== this.revision) {
				await (this.purpose
					? this.credentials.forget(row.endpoint, credential, this.purpose)
					: this.credentials.forget(row.endpoint, credential));
				await client.cancel();
				return;
			}
			clearInterval(this.timer);
			this.client = undefined;
			this.deliver(row, credential);
		} catch (error) {
			if (this.client === client) {
				const code = error instanceof Error ? error.message : '';
				if (TRANSIENT_POLL_ERRORS.has(code) && ++this.pollFailures <= MAX_TRANSIENT_POLL_FAILURES) {
					return;
				}
				this.pollFailures = 0;
				await this.cancel('pairing-failed');
				this.lastError = error instanceof Error ? error.message : 'Pairing failed.';
			}
		} finally {
			this.polling = false;
			this.changed();
		}
	}
	private async cancel(reason = 'cancelled'): Promise<void> {
		this.revision++;
		clearInterval(this.timer);
		if (this.delivered) {
			this.delivered = false;
			this.revoked(reason);
		}
		await this.client?.cancel(reason);
		this.changed();
	}
	close(): void {
		this.discovery.stop();
		clearInterval(this.timer);
	}
}
