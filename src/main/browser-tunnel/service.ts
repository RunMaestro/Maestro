/**
 * Routes each browser partition to the machine its agent runs on.
 *
 * A proxy belongs to an Electron session, one session is one partition, and a partition's name
 * carries its agent. So the route comes from the partition: main looks the agent up in its own
 * store and never takes a renderer's word for where a tab may load from.
 *
 * It fails closed at every step. A tab attaches only once its route is in place
 * (`attachProblem`). The proxy it points at stays ours while the tunnel behind it is down
 * (`local-proxy.ts`), so a page errors. A route that cannot be worked out counts as down.
 */

import {
	browserRouteKey,
	browserRouteOf,
	runsOnAnotherMachine,
	type BrowserRoute,
	type BrowserTunnelEvent,
	type BrowserTunnelSessionLike,
	type BrowserTunnelStatus,
} from '../../shared/browserTunnel';
import { ipcErrorMessage } from '../../shared/serializeError';
import {
	browserPartitionAgentKey,
	sanitizeBrowserPartitionKey,
} from '../../shared/browserTabPartition';
import { openLocalProxy, type LocalProxy } from './local-proxy';
import type { RemoteTunnel, RemoteTunnelStatus } from './remote-tunnel';

/** The part of an Electron session the service uses. */
export interface PartitionSession {
	setProxy(config: {
		mode: 'system' | 'fixed_servers';
		proxyRules?: string;
		proxyBypassRules?: string;
	}): Promise<void>;
	closeAllConnections(): Promise<void>;
	clearCache(): Promise<void>;
	clearStorageData(options: { storages: ('serviceworkers' | 'cachestorage')[] }): Promise<void>;
}

/** A machine as the user configured it. */
export interface TunnelMachine {
	name: string;
	/** Changes when the record changes in a way that needs a new connection. */
	configKey: string;
	/** Why it cannot be dialed at all (no such remote, switched off). */
	problem?: string;
	open(): RemoteTunnel;
}

/**
 * The applied "route" of a partition between two routes. It is no agent's route, so nothing attaches,
 * and a change that failed half way is done again in full by the next `prepare`.
 */
const CHANGING = 'changing';

export interface BrowserTunnelDeps {
	sessions(): readonly (BrowserTunnelSessionLike & { id: string })[];
	machine(remoteId: string): TunnelMachine;
	partitionSession(partition: string): PartitionSession;
	/** Whether a page is open on this partition. */
	isPartitionOpen(partition: string): boolean;
	/**
	 * Close the pages main opened itself on this partition: they were loaded through the route that
	 * is about to go, and nothing else remounts them. The next use opens them on the new one.
	 */
	closeHostPages(partition: string): void;
	onStatus(event: BrowserTunnelEvent): void;
	/** How long a tunnel no page uses stays open. */
	idleMs?: number;
}

interface MachineEntry {
	remoteId: string;
	machine: TunnelMachine;
	proxy: LocalProxy;
	tunnel?: RemoteTunnel;
	/**
	 * Partitions that still hold what the computer behind this remote served before the remote was
	 * edited. All of them share the tunnel, so none may reach the new computer until all are clear.
	 */
	stale: Set<string>;
	lastUsedAt: number;
}

const IDLE_MS = 10 * 60_000;
const OPEN_WAIT_MS = 20_000;
const NO_MACHINE: TunnelMachine = {
	name: 'the remote machine',
	configKey: '',
	problem: 'This agent runs on another machine, but its settings do not say which one.',
	open: () => {
		throw new Error('No machine to open a tunnel to.');
	},
};

export class BrowserTunnelService {
	/** The route in place on each partition, by its key. */
	private readonly applied = new Map<string, string>();
	private readonly entries = new Map<string, Promise<MachineEntry>>();
	private readonly ready = new Map<string, MachineEntry>();
	/** One change at a time per partition, so two never interleave their proxy writes. */
	private readonly queues = new Map<string, Promise<unknown>>();
	private disposed = false;

	constructor(private readonly deps: BrowserTunnelDeps) {}

	/**
	 * Put the partition's route in place and answer its status. A tab calls this before it mounts
	 * its page. The answer does not wait for the tunnel: a status that is not `up` yet is followed
	 * by an event.
	 */
	prepare(partition: string): Promise<BrowserTunnelStatus> {
		const next = (this.queues.get(partition) ?? Promise.resolve())
			.catch(() => undefined)
			.then(() => this.applyRoute(partition));
		this.queues.set(partition, next);
		const forget = () => {
			if (this.queues.get(partition) === next) this.queues.delete(partition);
		};
		next.then(forget, forget);
		return next;
	}

	/**
	 * {@link prepare}, then wait for the tunnel to settle: for a page that loads as soon as it
	 * exists and has nobody to show it a "connecting" state.
	 */
	async open(partition: string, timeoutMs = OPEN_WAIT_MS): Promise<BrowserTunnelStatus> {
		const known = this.ownersOf(partition).length > 0 || this.isTunneled(partition);
		let status = await this.prepare(partition);
		const deadline = Date.now() + timeoutMs;
		while (status.route === 'remote' && status.state === 'connecting' && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			// The agent can move to another machine meanwhile, and that one's state says nothing about
			// a partition that is not on it yet.
			status = this.attachProblem(partition)
				? await this.prepare(partition)
				: this.status(partition);
		}
		// Nobody's partition reads as local, but this URL was meant for the agent's machine.
		if (known && !this.ownersOf(partition).length) {
			throw new Error('The agent of this page was removed.');
		}
		return status;
	}

	/** Why a page may not attach to this partition now, or null. Synchronous: the attach gate is. */
	attachProblem(partition: string): string | null {
		const key = browserRouteKey(this.routeOf(partition).route);
		const applied = this.applied.get(partition);
		if (applied === key || (applied === undefined && key === 'local')) return null;
		return `its browser route (${key}) is not in place`;
	}

	/** Whether the partition's pages load through another machine. */
	isTunneled(partition: string): boolean {
		return (this.applied.get(partition) ?? 'local') !== 'local';
	}

	status(partition: string): BrowserTunnelStatus {
		const { route } = this.routeOf(partition);
		const routeKey = browserRouteKey(route);
		if (route.kind === 'local') return { route: 'local' };
		const entry = this.ready.get(route.remoteId ?? '');
		const machine = entry?.machine ?? this.machineOf(route);
		const status = entry?.tunnel?.status() ?? ({ state: 'down' } as RemoteTunnelStatus);
		const error = machine.problem ?? status.error;
		return {
			route: 'remote',
			routeKey,
			machine: machine.name,
			state: machine.problem ? 'down' : status.state,
			...(error ? { error } : {}),
			...(!machine.problem && status.refused ? { refused: true } : {}),
		};
	}

	/** Dial the partition's machine again now. */
	async retry(partition: string): Promise<BrowserTunnelStatus> {
		const status = await this.prepare(partition);
		const { route } = this.routeOf(partition);
		const entry = route.kind === 'remote' ? this.ready.get(route.remoteId ?? '') : undefined;
		// Another agent that could not be cleared holds the shared tunnel closed, and may have no
		// view of its own to retry from.
		for (const blocking of [...(entry?.stale ?? [])]) await this.prepare(blocking);
		if (entry && !entry.tunnel) this.openTunnel(entry);
		entry?.tunnel?.retry();
		return status.route === 'local' ? status : this.status(partition);
	}

	/** The agents or the machines changed: move every partition whose route is no longer right. */
	async reconcile(): Promise<void> {
		for (const entry of this.ready.values()) {
			const next = this.machineOf({ kind: 'remote', remoteId: entry.remoteId });
			if (next.configKey === entry.machine.configKey && next.problem === entry.machine.problem) {
				entry.machine = next;
				continue;
			}
			entry.machine = next;
			this.closeTunnel(entry);
			// The same remote can be another computer now, so what the old one served goes before
			// this one is dialed: its partitions take their route again below, as if it were new.
			const key = browserRouteKey({ kind: 'remote', remoteId: entry.remoteId });
			for (const [partition, route] of this.applied) {
				if (route !== key) continue;
				this.applied.set(partition, CHANGING);
				entry.stale.add(partition);
			}
			this.publish(entry.remoteId);
		}
		const moved = [...this.applied].filter(
			([partition, key]) => browserRouteKey(this.routeOf(partition).route) !== key
		);
		const failures: unknown[] = [];
		for (const [partition] of moved) {
			try {
				this.deps.onStatus({ partition, status: await this.prepare(partition) });
			} catch (error) {
				// It stays refused, whatever its new machine's tunnel says. The others still move.
				failures.push(error);
				const status = this.status(partition);
				if (status.route === 'local') continue;
				this.deps.onStatus({
					partition,
					status: { ...status, state: 'down', error: ipcErrorMessage(error) },
				});
			}
		}
		if (failures.length) throw failures[0];
	}

	/** Whether a partition is on this route, or on its way there. */
	private isRouteInUse(key: string): boolean {
		return (
			[...this.applied.values()].includes(key) ||
			[...this.queues.keys()].some(
				(partition) => browserRouteKey(this.routeOf(partition).route) === key
			)
		);
	}

	/** Close the tunnels no page has used for a while. The next `prepare` opens them again. */
	closeIdle(now = Date.now()): void {
		for (const [partition, key] of this.applied) {
			const entry = this.entryOfKey(key);
			if (entry && this.deps.isPartitionOpen(partition)) entry.lastUsedAt = now;
		}
		for (const entry of this.ready.values()) {
			if (entry.tunnel && now - entry.lastUsedAt >= (this.deps.idleMs ?? IDLE_MS)) {
				this.closeTunnel(entry);
				this.publish(entry.remoteId);
			}
		}
	}

	/** End every tunnel. The signals go out before the first await, for a process that is exiting. */
	async dispose(): Promise<void> {
		this.disposed = true;
		await Promise.all(
			[...this.ready.values()].flatMap((entry) => [this.closeTunnel(entry), entry.proxy.close()])
		);
	}

	private async applyRoute(partition: string): Promise<BrowserTunnelStatus> {
		let key: string;
		// The agent can change while its route is being put in place, and then nobody asks again.
		do {
			key = await this.applyCurrentRoute(partition);
		} while (key !== browserRouteKey(this.routeOf(partition).route));
		return this.status(partition);
	}

	/** Put the route the agent has now in place, and answer its key. */
	private async applyCurrentRoute(partition: string): Promise<string> {
		if (this.disposed) throw new Error('Maestro is closing.');
		const { route, remote } = this.routeOf(partition);
		const key = browserRouteKey(route);
		let entry: MachineEntry | undefined;
		if (route.kind === 'remote') {
			entry = await this.entryOf(route);
			entry.lastUsedAt = Date.now();
		}
		const left = this.applied.get(partition);
		// An agent that never left this machine keeps the session it always had, untouched.
		const untouched = !remote && !left;
		if (!untouched && left !== key) {
			if (left) this.deps.closeHostPages(partition);
			this.applied.set(partition, CHANGING);
			await this.deps.partitionSession(partition).setProxy(
				entry
					? {
							mode: 'fixed_servers',
							proxyRules: `socks5://127.0.0.1:${entry.proxy.port}`,
							// Chromium sends loopback names direct unless it is told not to, and
							// loopback on the other machine is the whole point. This also sends link-local
							// addresses there, and the far half refuses those (`address-filter.ts`).
							proxyBypassRules: '<-loopback>',
						}
					: { mode: 'system' }
			);
			// It also runs on the first use in each launch: the setting may have been different
			// in the last one.
			await this.dropFetched(partition);
			for (const other of this.ready.values()) {
				if (!other.stale.delete(partition) || other.stale.size || other === entry) continue;
				// This one was the last to be cleared, and went elsewhere: the rest can go on.
				if (!other.tunnel && this.isRouteInUse(`remote:${other.remoteId}`)) this.openTunnel(other);
			}
		}
		// Recorded for an untouched one too, so that a later move to a remote finds it.
		this.applied.set(partition, key);
		// A machine its last agent just left keeps no connection, rather than one that waits to
		// idle. Here and not in `reconcile`: the tab itself often asks for its new route first.
		const leftEntry = left && left !== key ? this.entryOfKey(left) : undefined;
		if (left && leftEntry && !this.isRouteInUse(left)) this.closeTunnel(leftEntry);
		// Last, so that nothing is dialed before the old machine's pages are gone, and a tunnel
		// another partition's move closed meanwhile is open again.
		if (entry && !entry.tunnel) this.openTunnel(entry);
		return key;
	}

	/**
	 * Nothing fetched from one machine may answer for another: open sockets, cached pages, and a
	 * service worker that would serve `localhost` with no network. Cookies and logins stay.
	 */
	private async dropFetched(partition: string): Promise<void> {
		const session = this.deps.partitionSession(partition);
		await session.closeAllConnections();
		await session.clearCache();
		await session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
	}

	/** The route the partition's agent has now, and whether that agent runs on another machine. */
	private ownersOf(partition: string) {
		const agentKey = browserPartitionAgentKey(partition);
		return this.deps
			.sessions()
			.filter((session) => sanitizeBrowserPartitionKey(session.id) === agentKey);
	}

	private routeOf(partition: string): { route: BrowserRoute; remote: boolean } {
		const owners = this.ownersOf(partition);
		const routes = new Map(
			owners.map((session) => {
				const route = browserRouteOf(session);
				return [browserRouteKey(route), route];
			})
		);
		// Two agents whose ids sanitize to one name share a partition, and it can only have one
		// proxy. Neither may load through the other's machine, so neither loads.
		if (routes.size > 1) return { route: { kind: 'remote' }, remote: true };
		return {
			route: [...routes.values()][0] ?? { kind: 'local' },
			remote: owners.some(runsOnAnotherMachine),
		};
	}

	private machineOf(route: BrowserRoute & { kind: 'remote' }): TunnelMachine {
		return route.remoteId ? this.deps.machine(route.remoteId) : NO_MACHINE;
	}

	private entryOf(route: BrowserRoute & { kind: 'remote' }): Promise<MachineEntry> {
		const remoteId = route.remoteId ?? '';
		let pending = this.entries.get(remoteId);
		if (!pending) {
			pending = openLocalProxy((client) => {
				const tunnel = this.ready.get(remoteId)?.tunnel;
				if (tunnel) tunnel.handle(client);
				else client.destroy();
			}).then((proxy) => {
				const entry: MachineEntry = {
					remoteId,
					machine: this.machineOf(route),
					proxy,
					stale: new Set(),
					lastUsedAt: Date.now(),
				};
				this.ready.set(remoteId, entry);
				return entry;
			});
			pending.catch(() => this.entries.delete(remoteId));
			this.entries.set(remoteId, pending);
		}
		return pending;
	}

	private entryOfKey(key: string): MachineEntry | undefined {
		return key.startsWith('remote:') ? this.ready.get(key.slice('remote:'.length)) : undefined;
	}

	private openTunnel(entry: MachineEntry): void {
		if (entry.machine.problem || entry.stale.size || this.disposed) return;
		const tunnel = entry.machine.open();
		entry.tunnel = tunnel;
		tunnel.onChange(() => {
			if (entry.tunnel !== tunnel) return;
			// A page must not go on over a connection the tunnel no longer vouches for.
			if (tunnel.status().state !== 'up') entry.proxy.dropConnections();
			this.publish(entry.remoteId);
		});
	}

	private async closeTunnel(entry: MachineEntry): Promise<void> {
		const tunnel = entry.tunnel;
		entry.tunnel = undefined;
		entry.proxy.dropConnections();
		await tunnel?.release();
	}

	private publish(remoteId: string): void {
		for (const [partition, key] of this.applied) {
			if (key === `remote:${remoteId}`) {
				this.deps.onStatus({ partition, status: this.status(partition) });
			}
		}
	}
}
