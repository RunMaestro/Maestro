import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { displayName, connectionOrigin } from '../discovery/types';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { createPrivateJsonStore, type PrivateJsonStore } from '../private-json-store';
import { isValidDeviceCredential, type PairedDevicePurpose } from './protocol';

export interface PairedDevice {
	id: string;
	name: string;
	instanceId: string;
	origin: string;
	createdAt: number;
	purpose?: PairedDevicePurpose;
	/**
	 * Whether this device's browser tabs may open connections from this computer. Absent is no: a
	 * pairing made before the question existed never answered it.
	 */
	networkAccess?: boolean;
	/**
	 * This computer's side of the agent link (`src/shared/agentLinks.ts`): its agents and that
	 * computer's may consult and delegate to each other once both sides are on. Absent is off, and
	 * a pairing never sets it.
	 */
	agentLink?: boolean;
}
/** What an owner may allow one paired Federation computer. */
type DevicePermission = 'networkAccess' | 'agentLink';
interface DeviceRecord extends PairedDevice {
	verifier: string;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** Host-only registry. Disk contains high-entropy credential verifiers, never client secrets. */
export class PairedDevices {
	private records = new Map<string, DeviceRecord>();
	private loaded?: Promise<void>;
	private writes = createKeyedWriteQueue();
	private store?: PrivateJsonStore;
	private listeners = new Set<() => void>();
	constructor(directory?: string) {
		if (directory) {
			this.store = createPrivateJsonStore(path.join(directory, 'lite-paired-devices.json'), {
				maxLength: 128 * 1024,
				tooLargeMessage: 'Paired device registry is invalid. Access remains closed.',
				bom: true,
			});
		}
	}
	/** Called when a device lost something it had. Answers the unsubscribe. */
	onReduced(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	private reduced(): void {
		for (const listener of [...this.listeners]) listener();
	}
	load(): Promise<void> {
		if (!this.loaded) {
			const loading = this.read().catch((error) => {
				if (this.loaded === loading) this.loaded = undefined;
				throw error;
			});
			this.loaded = loading;
		}
		return this.loaded;
	}
	private async read(): Promise<void> {
		if (!this.store) return;
		const rows = await this.store.readJson();
		if (rows === undefined) return;
		if (!Array.isArray(rows) || rows.length > 128)
			throw new Error('Paired device registry is invalid.');
		const records = new Map<string, DeviceRecord>();
		for (const row of rows) {
			if (
				!row ||
				!/^[A-Za-z0-9_-]{43}$/.test(row.id) ||
				!/^[a-f0-9]{64}$/.test(row.verifier) ||
				typeof row.instanceId !== 'string' ||
				!row.instanceId ||
				!Number.isSafeInteger(row.createdAt) ||
				!(row.purpose === undefined || row.purpose === 'lite' || row.purpose === 'federation') ||
				!(row.networkAccess === undefined || typeof row.networkAccess === 'boolean') ||
				!(row.agentLink === undefined || typeof row.agentLink === 'boolean') ||
				records.has(row.id)
			)
				throw new Error('Paired device registry is invalid.');
			records.set(row.id, {
				id: row.id,
				name: displayName(row.name),
				instanceId: row.instanceId,
				origin: connectionOrigin(row.origin),
				createdAt: row.createdAt,
				...(row.purpose !== undefined ? { purpose: row.purpose } : {}),
				...(row.networkAccess !== undefined ? { networkAccess: row.networkAccess } : {}),
				...(row.agentLink !== undefined ? { agentLink: row.agentLink } : {}),
				verifier: row.verifier,
			});
		}
		this.records = records;
	}
	list(instanceId: string): PairedDevice[] {
		return [...this.records.values()]
			.filter((r) => r.instanceId === instanceId)
			.map(({ verifier: _verifier, ...record }) => record);
	}
	async add(
		credential: string,
		name: string,
		instanceId: string,
		origin: string,
		purpose?: PairedDevicePurpose
	): Promise<void> {
		await this.writes.enqueue(this.store?.file ?? 'devices', async () => {
			await this.load();
			if (!isValidDeviceCredential(credential) || !instanceId)
				throw new Error('invalid-device-credential');
			if (purpose !== undefined && purpose !== 'lite' && purpose !== 'federation')
				throw new Error('invalid-device-purpose');
			if (this.records.size >= 128) throw new Error('paired-device-limit');
			const id = credential.split('.')[0];
			if (this.records.has(id)) throw new Error('device-already-paired');
			this.records.set(id, {
				id,
				name: displayName(name),
				instanceId,
				origin: connectionOrigin(origin),
				createdAt: Date.now(),
				...(purpose !== undefined ? { purpose } : {}),
				// The owner just read on the approval screen that this includes the network.
				...(purpose === 'federation' ? { networkAccess: true } : {}),
				verifier: digest(credential),
			});
			try {
				await this.persist();
			} catch (error) {
				this.records.delete(id);
				throw error;
			}
		});
	}
	resolve(credential: unknown, instanceId: string, origin: string): PairedDevice | undefined {
		if (!isValidDeviceCredential(credential)) return;
		const row = this.records.get(credential.split('.')[0]);
		if (
			!row ||
			row.instanceId !== instanceId ||
			row.origin !== origin ||
			!timingSafeEqual(Buffer.from(row.verifier, 'hex'), Buffer.from(digest(credential), 'hex'))
		)
			return;
		const { verifier: _verifier, ...device } = row;
		return device;
	}
	async revoke(id: string): Promise<void> {
		// Close live authorization immediately, including while another disk write is pending.
		this.records.delete(id);
		this.reduced();
		await this.writes.enqueue(this.store?.file ?? 'devices', async () => {
			await this.load();
			this.records.delete(id);
			await this.persist();
		});
	}
	/** Allow or refuse a Federation device's browser tabs this computer's network. */
	setNetworkAccess(id: string, allowed: boolean): Promise<PairedDevice> {
		return this.setPermission(id, 'networkAccess', allowed);
	}
	/** Turn this computer's side of the agent link with a Federation device on or off. */
	setAgentLink(id: string, allowed: boolean): Promise<PairedDevice> {
		return this.setPermission(id, 'agentLink', allowed);
	}
	/** A refusal counts at once, and a permission that could not be saved is taken back. */
	private async setPermission(
		id: string,
		permission: DevicePermission,
		allowed: boolean
	): Promise<PairedDevice> {
		const set = (value: boolean | undefined): DeviceRecord => {
			const row = this.records.get(id);
			if (row?.purpose !== 'federation') throw new Error('No such paired Federation device.');
			const next = { ...row, [permission]: value };
			this.records.set(id, next);
			return next;
		};
		if (!allowed && this.records.has(id)) {
			set(false);
			this.reduced();
		}
		return this.writes.enqueue(this.store?.file ?? 'devices', async () => {
			await this.load();
			const before = this.records.get(id)?.[permission];
			const { verifier: _verifier, ...device } = set(allowed);
			if (!allowed) this.reduced();
			try {
				await this.persist();
			} catch (error) {
				if (allowed && this.records.has(id)) set(before);
				throw error;
			}
			return device;
		});
	}
	private async persist(): Promise<void> {
		if (!this.store) return;
		await this.store.writeJson([...this.records.values()]);
	}
}
