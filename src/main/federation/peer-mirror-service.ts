/**
 * The desktop's mirror of its Federation peers (FED-SSH-05), and the input path to them (FED-SSH-06).
 *
 * For every SSH remote with `federation` on, the service holds the SSH forward (FED-SSH-01) and a
 * `MaestroClient` attached to the host behind it, and folds the host's events into a
 * `MirroredPeer` (`src/shared/maestro-lib/client/peer-mirror.ts`). It pushes each change to every
 * window as `federation:event` and answers reads (`peers`, `snapshot`, `transcript`) for the IPC
 * handler and the CLI bridge. `act()` drives a mirrored agent over the same held client.
 *
 * Each agent's host queue rides the host's `queue.changed` events. Those are live only: whenever
 * the mirror may have missed some (a first attach, a resync, a wake), the service reads every
 * agent's queue again (`refreshQueues`), so the window shows what waits on the host right now.
 *
 * Hard rules:
 * - Memory only. A mirrored agent never reaches `sessionStore`, `maestro-sessions.json`, or any
 *   persisted store. The service has no reference to one; its only outputs are its own memory
 *   and the `push` / `reset` callbacks.
 * - One remote at a time. Connects, reloads, and reconnects run through ONE queue, strictly in
 *   sequence, so no two discovery or forward ssh processes start at once (decision D8: tailcat
 *   remotes fail under concurrent dials). A remote without `federation` is never dialed.
 * - No tight retry loop of its own. Once attached, the client heartbeats, reconnects, and resyncs,
 *   and the lease restarts the forward; the service only records what they report. A remote that
 *   answered with no host (`not-installed`, `host-down`) or could not be reached is probed once,
 *   then again only after a wake, a change to the stored remotes, a reconnect, a host setup
 *   (`setupHostFromDesktop`), an action on one of its agents (at most once per
 *   `MIRROR_ACT_PROBE_COOLDOWN_MS`), or the slow re-probe (`MIRROR_REPROBE_INTERVAL_MS`). A peer
 *   that should have answered and did not (`connect-failed`, `forward-failed`, `lost`) is first
 *   tried a few more times on a short backoff (`MIRROR_RETRY_DELAYS_MS`), in the same queue.
 *
 * Federation is opportunistic: every enabled SSH remote that has not opted out is probed, and only
 * the ones that run a host count as peers (`isPeerFederated()`). The mirror holds each host's whole
 * roster; the Left Bar shows only the agents a local record points at (`liftedAgentKeys()`). Constructed once at boot
 * (`createFederationRuntime`).
 */

import * as os from 'os';

import { logger } from '../utils/logger';
import { collapseWhitespace } from '../../shared/stringUtils';
import { generateUUID } from '../../shared/uuid';
import { isPairedStationRemoteId } from '../../shared/executionTarget';
import { withOwnHostAsLocal } from '../../shared/history';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../shared/federationCommands';
import type { PairedStationConfig } from '../../shared/federationCommands';
import type { AgentLinkFrame } from '../../shared/agentLinks';
import type { StationAgentLink } from './agent-links-runtime';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import type { ExplicitHostEndpoint } from '../../shared/maestro-lib/client/discovery';
import {
	PeerConnectError,
	connectTransportPeerClient,
	federationPeersOf,
	type PeerClient,
	type PeerTransportLease,
	type PeerTransportLeaseState,
} from '../../shared/maestro-lib/client/peer-connection';
import {
	applyPeerEvent,
	clearTabStale,
	createMirroredPeer,
	endUnconfirmedAutoRuns,
	markAllTabsStale,
	MIRROR_HISTORY_PUSH_MERGE_MS,
	replacePeerAgents,
	setAgentQueue,
	withReadQueueImages,
	setPeerConnection,
	setPeerTakesRunSettings,
	summarizePeer,
	type MirrorContext,
	type MirrorEvent,
	type MirrorPeerSummary,
	type MirrorPush,
	type MirrorStep,
	type MirroredPeer,
	type PeerMirrorConnection,
	type MirroredPeerAddress,
} from '../../shared/maestro-lib/client/peer-mirror';
import { coalesceTurnEvents, liveTurnKey } from '../../shared/maestro-lib/client/live-turn';
import {
	peerActionErrorMessage,
	runPeerAgentAction,
	type PeerAgentAction,
	type PeerAgentActionResult,
} from '../../shared/maestro-lib/client/peer-actions';
import type { SshForwardLease } from '../../shared/maestro-lib/client/ssh-forward';
import type {
	AgentCreateInput,
	AgentPatchField,
	ClientErrorCode,
	MaestroClient,
	ProviderInfo,
	MaestroEvent,
	TurnEvent,
} from '../../shared/maestro-lib/client/types';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { LogEntryRecord } from '../../shared/maestro-lib/store/transcript';
import type { HistoryEntry } from '../../shared/types';
import type { SshRemoteConfig } from '../../shared/types';
import type { ProjectTokenUsage, ProjectTokenUsageProject } from '../../shared/projectTokenUsage';
import { STREAM_FLUSH_INTERVAL_MS } from '../../shared/streamFlushInterval';
import { takeShellRunEnv } from '../utils/shell-run-env';
import { isLocalStation, type DirectStationConfig } from '../../shared/federationCommands';
import { formatPairedConnectError } from './paired-transport';

/**
 * Per-tab turn pushes are batched this long, so a fast stream is not one IPC per chunk: the cadence
 * a local tab flushes its output at, so a hosted reply renders (and commits) as often as a local
 * one, not four times as often (R34).
 */
export const MIRROR_TURN_COALESCE_MS = STREAM_FLUSH_INTERVAL_MS;
/** Transcripts served, kept for a second read of the same tab (another window, a re-open). */
export const MIRROR_TRANSCRIPT_CACHE_SIZE = 20;
/** Entries a transcript read returns when the caller does not say. */
export const MIRROR_TRANSCRIPT_DEFAULT_TAIL = 500;
/**
 * How long an action waits for a peer that is reconnecting right now (the host came back, the
 * client has not attached yet), or for a remote with no host to be probed again, before it is
 * refused.
 */
export const MIRROR_ACT_RECONNECT_WAIT_MS = 10_000;
/**
 * How long after a probe an action made found no host the next action is refused without another:
 * a burst of sends or automatic retries never dials a dead host once each.
 */
export const MIRROR_ACT_PROBE_COOLDOWN_MS = 30_000;
/**
 * How often a remote that answered with no host is probed again, so a host started there some
 * other way (a service manager, `remote-host start`, a reboot) shows up without a click.
 */
export const MIRROR_REPROBE_INTERVAL_MS = 15 * 60_000;
/**
 * When a peer that should answer did not (a boot-time attach over a busy tunnel, a dropped host),
 * it is tried again after each of these in turn, then only by the slow re-probe. Reset once the
 * peer connects, after a wake, and when the user reconnects it.
 */
export const MIRROR_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 2 * 60_000, 5 * 60_000];
/**
 * The failures a retry can fix: the host was found but did not attach, the SSH forward did not
 * open, or a connected host dropped. Not `host-down` (nothing runs there to reach), `not-installed`
 * or `outdated`: those wait for the slow re-probe or the user.
 */
const RETRYABLE_CONNECTIONS: ReadonlySet<PeerMirrorConnection> = new Set([
	'connect-failed',
	'forward-failed',
	'lost',
]);
/**
 * The redial ceiling of a host that went down while nothing on this machine is hosted on it (or
 * hosted agents are off): the forward's wait doubles up to this instead of its usual 30 s. An
 * explicit act (Check Now, a send, Move to Host) dials at once and starts the wait over.
 */
export const MIRROR_IDLE_REDIAL_MAX_MS = 5 * 60_000;
/**
 * How long a History read is kept for a host that has not said it writes History
 * (`history.changed`): an older host writes a turn's synopsis after the turn's end and says
 * nothing, so its list is read again this soon. A host that says it keeps the list until it does.
 */
export const MIRROR_UNANNOUNCED_HISTORY_TTL_MS = 5_000;
export { MIRROR_HISTORY_PUSH_MERGE_MS };

export interface PeerMirrorServiceDeps {
	/** The stored SSH remotes. Read on every reconcile; nothing is cached. */
	readRemotes(): SshRemoteConfig[];
	/** Call `onChange` when the stored SSH remotes change. Returns the unsubscribe. */
	watchRemotes?(onChange: () => void): () => void;
	/** Optional paired (zero-SSH) Federation stations. Read on every reconcile when provided. */
	readPairedStations?(): DirectStationConfig[];
	/** Call `onChange` when the stored paired stations change. Returns the unsubscribe. */
	watchPairedStations?(onChange: () => void): () => void;
	acquireForward(remote: SshRemoteConfig): SshForwardLease;
	/** Acquire a transport lease for a paired Federation station. */
	acquirePairedTransport?(station: DirectStationConfig): PeerTransportLease;
	createClient(endpoint: () => Promise<ExplicitHostEndpoint>): MaestroClient;
	/** Send one change to every window. */
	push(payload: MirrorPush): void;
	/** Tell every window to drop everything (the feature turned off). */
	reset(): void;
	now?(): number;
	newId?(): string;
	/** Report a failure that is not a peer's own state (a bug, not a down host). */
	onError?(error: unknown, operation: string): void;
	/** This machine's hostname, stamped on the History of a turn sent from here. Default `os.hostname()`. */
	originHost?: string;
	/** Test seam for the turn coalescing timer. */
	setTimer?(callback: () => void, ms: number): unknown;
	clearTimer?(handle: unknown): void;
	/** Re-probe interval for remotes with no host. Default `MIRROR_REPROBE_INTERVAL_MS`; 0 turns it off. */
	reprobeIntervalMs?: number;
	/** Delays of the quick retries after a failure. Default `MIRROR_RETRY_DELAYS_MS`; [] turns them off. */
	retryDelaysMs?: readonly number[];
	/**
	 * Whether an agent on this machine runs on the host `peerId` (a hosted agent, with hosted agents
	 * on): the one predicate the outage tracker reads. A host it says no to redials slowly while it
	 * stays down (`MIRROR_IDLE_REDIAL_MAX_MS`). Absent: every host redials at the forward's own pace.
	 */
	hostsAgents?(peerId: string, remoteId: string): boolean;
	/** Join a connected paired station to the agent link (`agent-links-runtime.ts`). */
	connectAgentLink?(
		station: PairedStationConfig,
		send: (frame: AgentLinkFrame) => boolean
	): StationAgentLink;
	/** Settings -> Environment on this machine: a `!command` on an SSH remote's host gets them. */
	readShellEnvVars?(): Record<string, string>;
}

/** What `snapshot()` answers: every peer with its agents, live turns, and monotonic watermarks. */
export interface PeerMirrorSnapshot {
	peers: MirroredPeer[];
	revision?: number;
	generation?: number;
}

export interface PeerReconnectResult {
	ok: boolean;
	error?: string;
	peer?: MirrorPeerSummary;
}

/**
 * What `act()` answers. `unknown`: the host may have taken a send; do not resend blindly. `code`
 * says why it failed: `host-unavailable` when the peer was not connected and nothing was sent.
 */
export type PeerActionAnswer =
	| { ok: true; result: PeerAgentActionResult }
	| {
			ok: false;
			error: string;
			unknown?: boolean;
			code?: ClientErrorCode;
			/**
			 * The service refused before handing anything to the client: the peer was not connected.
			 * The one refusal a caller may retry without any risk of the host running it twice. A
			 * client-level `host-unavailable` (a client closed while a send was pending) never sets it.
			 */
			notSent?: true;
			/** `update-agent` only: the fields the host applied before it refused the rest. */
			appliedFields?: AgentPatchField[];
	  };

export interface TranscriptReadOptions {
	tail?: number;
}

type PeerEntrySource =
	| { kind: 'ssh'; remote: SshRemoteConfig }
	| { kind: 'paired'; station: DirectStationConfig };

/** One mirrored remote or paired station: its state and, while attached, its client. */
interface PeerEntry {
	/** Remote ID (SSH) or stationId (paired). */
	id: string;
	source: PeerEntrySource;
	state: MirroredPeer;
	connection?: PeerClient;
	/** The agent link over this connection. It lives exactly as long as the connection does. */
	agentLink?: StationAgentLink;
	/** Unsubscribes for the client's events and the lease's state. */
	unsubscribes: Array<() => void>;
	/** Set when the entry is dropped, so a queued task or a late event for it does nothing. */
	dropped: boolean;
	/**
	 * Bumped per agent on every `queue.changed`, so a queue read that started before one cannot
	 * overwrite it with an older answer.
	 */
	queueVersions: Map<string, number>;
	/** Actions waiting for a reconnect in progress; called when the connection settles or the entry drops. */
	linkWaiters: Set<() => void>;
	/** When a probe an action asked for last ended with no host (`probeForAction()`). */
	actionProbeFailedAt?: number;
	/**
	 * The host said it wrote an agent's History (`history.changed`) since the connection came up, so
	 * it says every write: its History reads are kept until it does. Unset for an older host.
	 */
	announcesHistory?: true;
	/**
	 * The agents whose `agent.history` push waits out `MIRROR_HISTORY_PUSH_MERGE_MS`, with its
	 * timer: more History writes meanwhile join that one push.
	 */
	historyPushes?: Map<string, { timer: unknown }>;
	/** Short bounded retry timer for transient initial paired-station dial failures. */
	pairedRetryTimer?: ReturnType<typeof setTimeout>;
	pairedRetryAttempts?: number;
	/** The failures warned about since the peer was last connected: a redial that fails the same way is debug. */
	warnedFailures: Set<string>;
	/** Events received per running turn (key `liveTurnKey`), for the line that ends it in the log. */
	turnEvents: Map<string, number>;
}

interface PeerHistoryClient {
	entry: PeerEntry;
	client: MaestroClient;
}

const LOG_CONTEXT = 'Federation';

/** Timeout for remote `create_session` calls so desktop creation never times out at 10s. */
const MIRROR_CREATE_AGENT_TIMEOUT_MS = 60_000;
/** Budget for optional post-create roster hydration before falling back to the acknowledged ID. */
const MIRROR_CREATE_AGENT_ROSTER_BUDGET_MS = 2_500;
/** Initial delay and max attempts for transient initial paired dial retries. */
const MIRROR_PAIRED_INITIAL_RETRY_BASE_MS = 2_000;
const MIRROR_PAIRED_INITIAL_RETRY_MAX_ATTEMPTS = 5;
/** Bounded concurrent paired-station dials (independent of serialized SSH queue). */
const MAX_CONCURRENT_PAIRED_DIALS = 4;
/** Monotonic generation counter unique per PeerMirrorService instance. */
let nextServiceGeneration = 1;

export class PeerMirrorService {
	private readonly deps: PeerMirrorServiceDeps;
	private readonly ctx: MirrorContext;
	private readonly generation = nextServiceGeneration++;
	private revision = 0;
	/** By remote id / station id, in stored order. */
	private readonly entries = new Map<string, PeerEntry>();
	/** The one queue every SSH dial runs through (decision D8). */
	private queue: Promise<void> = Promise.resolve();
	/** Queued (not yet started) SSH tasks by remote id, so a task is never queued twice. */
	private readonly pending = new Map<string, Promise<void>>();
	/** Per-station task chains for paired stations (never blocking SSH dials). */
	private readonly pairedChains = new Map<string, Promise<void>>();
	/** Queued (not yet started) paired station tasks by station id. */
	private readonly pairedPending = new Map<PeerEntry, Promise<void>>();
	private activePairedDials = 0;
	private readonly pairedDialWaiters: Array<() => void> = [];
	private readonly turnBuffer = new Map<
		string,
		{ peerId: string; agentId: string; tabId: string; events: TurnEvent[] }
	>();
	private turnTimer: unknown = null;
	private readonly transcriptCache = new Map<string, LogEntryRecord[]>();
	/**
	 * When each tab's cached transcript (key `peerId` NUL `liveTurnKey`) or a whole peer's (key
	 * `peerId`) was last dropped, as a count of drops (`transcriptDrops`). A read that started before
	 * a drop of its tab or peer is behind the host: it neither clears the tab's stale mark nor fills
	 * the cache, so a turn that ended while it was out is read again (#2291).
	 */
	private readonly transcriptDroppedAt = new Map<string, number>();
	private transcriptDrops = 0;
	/**
	 * Each mirrored agent's History as the host last sent it, by `peerId` NUL `agentId`, with when it
	 * was read. Dropped when the host says it wrote the agent's History, when a turn of the agent
	 * ends, and for the whole peer on a reload, so the next read is fresh; a read from a host that
	 * never said it is kept `MIRROR_UNANNOUNCED_HISTORY_TTL_MS` only.
	 */
	private readonly historyCache = new Map<
		string,
		{ read: Promise<HistoryEntry[]>; readAt: number }
	>();
	private unwatchRemotes: (() => void) | null = null;
	private unwatchPairedStations: (() => void) | null = null;
	private reprobeTimer: ReturnType<typeof setTimeout> | null = null;
	/** The quick retries under way, by remote id: how many ran, and the one armed. */
	private readonly retries = new Map<string, { attempt: number; timer: unknown }>();
	private started = false;
	private stopped = false;
	/**
	 * Transport leases a `connect()` holds while it is still in flight (discovery, the first attach).
	 * The connection is not saved on its entry until the connect returns, so `stop()` releases these
	 * itself: a stop mid-discovery ends the lease before it can dial.
	 */
	private readonly connectingLeases = new Set<PeerTransportLease>();

	constructor(deps: PeerMirrorServiceDeps) {
		this.deps = deps;
		this.ctx = { now: deps.now ?? (() => Date.now()), newId: deps.newId ?? generateUUID };
	}

	/** Start mirroring every opted-in remote and paired station, and watch for changes. */
	start(): void {
		if (this.started || this.stopped) return;
		this.started = true;
		this.unwatchRemotes = this.deps.watchRemotes?.(() => this.reconcile()) ?? null;
		this.unwatchPairedStations = this.deps.watchPairedStations?.(() => this.reconcile()) ?? null;
		this.reconcile();
		this.scheduleReprobe();
	}

	/**
	 * Settle the mirrored set against the stored SSH remotes and paired stations: a newly opted-in
	 * remote or enabled paired station is queued for connect; one that was deleted, disabled, or
	 * opted out is dropped. A peer whose peer id or paired transport changed is dropped and mirrored
	 * again cleanly.
	 */
	reconcile(): void {
		if (!this.started || this.stopped) return;
		const wantedSsh = federationPeersOf(this.deps.readRemotes());
		const enabledPaired = (this.deps.readPairedStations?.() ?? []).filter(
			(station) => station.enabled !== false
		);

		const reservedLower = new Set<string>();
		for (const { peer, remote } of wantedSsh) {
			reservedLower.add(peer.toLowerCase());
			reservedLower.add(remote.name.toLowerCase());
		}
		const pairedStationIdsLower = new Set(
			enabledPaired.map((station) => station.stationId.toLowerCase())
		);
		const pairedNameCounts = new Map<string, number>();
		for (const station of enabledPaired) {
			const lower = (station.displayName.trim() || station.stationId).toLowerCase();
			pairedNameCounts.set(lower, (pairedNameCounts.get(lower) ?? 0) + 1);
		}
		const wantedPaired = enabledPaired.map((station) => {
			const candidate = station.displayName.trim() || station.stationId;
			const lower = candidate.toLowerCase();
			const ownIdLower = station.stationId.toLowerCase();
			const shadowsAnotherStationId =
				(pairedStationIdsLower.has(lower) || isPairedStationRemoteId(candidate)) &&
				lower !== ownIdLower;
			const collides =
				reservedLower.has(lower) ||
				(pairedNameCounts.get(lower) ?? 0) > 1 ||
				shadowsAnotherStationId;
			const peer = collides ? station.stationId : candidate;
			reservedLower.add(peer.toLowerCase());
			return {
				peer,
				station,
			};
		});

		const wantedSshById = new Map(wantedSsh.map((item) => [item.remote.id, item]));
		const wantedPairedById = new Map(wantedPaired.map((item) => [item.station.stationId, item]));

		for (const [entryId, entry] of [...this.entries]) {
			if (entry.source.kind === 'ssh') {
				const match = wantedSshById.get(entryId);
				if (!match || match.peer !== entry.state.peerId) {
					this.drop(entryId);
				}
			} else {
				const match = wantedPairedById.get(entryId);
				if (
					!match ||
					match.peer !== entry.state.peerId ||
					!samePairedStationTransport(entry.source.station, match.station)
				) {
					this.drop(entryId);
				}
			}
		}

		for (const { peer, remote } of wantedSsh) {
			const entry = this.entries.get(remote.id);
			if (entry && entry.source.kind === 'ssh') {
				entry.source = { kind: 'ssh', remote };
				if (entry.state.name !== remote.name) {
					this.commit(entry, { peer: { ...entry.state, name: remote.name }, push: [] });
					this.emit(entry, { type: 'peer.state', peer: summarizePeer(entry.state) });
				}
				continue;
			}
			const created: PeerEntry = {
				id: remote.id,
				source: { kind: 'ssh', remote },
				state: createMirroredPeer({
					peerId: peer,
					remoteId: remote.id,
					name: remote.name,
					transport: 'ssh',
					transportKind: 'ssh',
				}),
				unsubscribes: [],
				dropped: false,
				queueVersions: new Map(),
				linkWaiters: new Set(),
				warnedFailures: new Set(),
				turnEvents: new Map(),
			};
			this.entries.set(remote.id, created);
			this.emit(created, { type: 'peer.state', peer: summarizePeer(created.state) });
			void this.enqueue(remote.id, () => this.connect(created));
		}

		for (const { peer, station } of wantedPaired) {
			const entry = this.entries.get(station.stationId);
			if (entry && entry.source.kind === 'paired') {
				entry.source = { kind: 'paired', station };
				if (entry.state.name !== station.displayName) {
					this.commit(entry, { peer: { ...entry.state, name: station.displayName }, push: [] });
					this.emit(entry, { type: 'peer.state', peer: summarizePeer(entry.state) });
				}
				continue;
			}
			const created: PeerEntry = {
				id: station.stationId,
				source: { kind: 'paired', station },
				state: createMirroredPeer({
					peerId: peer,
					remoteId: station.stationId,
					name: station.displayName,
					transport: 'paired',
					transportKind: station.transport.kind,
					instanceId: station.instanceId,
					...(station.transport.kind === 'cloudflare' ? { temporary: true } : {}),
				}),
				unsubscribes: [],
				dropped: false,
				queueVersions: new Map(),
				linkWaiters: new Set(),
				warnedFailures: new Set(),
				turnEvents: new Map(),
			};
			this.entries.set(station.stationId, created);
			this.emit(created, { type: 'peer.state', peer: summarizePeer(created.state) });
			void this.enqueuePaired(created, () => this.connect(created));
		}
	}

	/**
	 * Force a paired station to tear down and rebuild its transport lease (for example after
	 * re-pairing a host whose previous credential was revoked at the same address).
	 */
	reconnectPairedStation(stationId: string): void {
		const existing = this.entries.get(stationId);
		if (existing?.source.kind === 'paired') {
			this.drop(stationId);
		}
		this.reconcile();
	}

	/**
	 * Whether this service holds a live connection to the peer on `remoteId` right now. The SSH
	 * reachability tracker reads it: a held connection proves the remote is up, so a failed dial
	 * beside it is a transport hiccup, not an outage.
	 */
	isRemoteConnected(remoteId: string): boolean {
		const entry = this.entries.get(remoteId);
		return !!entry && !entry.dropped && entry.state.connection === 'connected';
	}

	/**
	 * What this machine hosts changed (an agent moved to or back from a host, hosted agents switched
	 * on or off): each held forward takes its redial pace again. A host that now runs an agent of
	 * this machine and waits out a slow redial dials at once.
	 */
	noteHostedAgentsChanged(): void {
		for (const entry of this.entries.values()) this.applyRedialPace(entry);
	}

	/**
	 * Restart a held forward that is down, skipping its backoff (an explicit act on the peer).
	 * Returns true when it did.
	 */
	private redialNow(entry: PeerEntry): boolean {
		const lease = entry.connection?.lease;
		const forward = lease?.state().status;
		if (!lease || (forward !== 'down' && forward !== 'stopped')) return false;
		lease.restart();
		return true;
	}

	/** The forward's redial ceiling for this peer: slow while nothing here is hosted on it. */
	private applyRedialPace(entry: PeerEntry): void {
		const lease = entry.connection?.lease;
		if (!lease || entry.dropped || !this.deps.hostsAgents) return;
		const idle = !this.deps.hostsAgents(entry.state.peerId, entry.state.remoteId);
		lease.setBackoffCeiling?.(idle ? MIRROR_IDLE_REDIAL_MAX_MS : undefined);
	}

	/** Every mirrored peer, in stored order. The same answer the CLI's `federation peers` prints. */
	peers(): MirrorPeerSummary[] {
		return [...this.entries.values()].map((entry) => summarizePeer(entry.state));
	}

	/** Every peer with its agents, live turns, and monotonic watermarks, for a window that just loaded. */
	snapshot(): PeerMirrorSnapshot {
		// Flush buffered turn pushes before capturing the watermark so snapshot().revision
		// covers every chunk already folded into entry.state and no delayed flush can
		// re-emit that chunk later with a newer revision.
		this.flushTurns();
		return {
			peers: [...this.entries.values()].map((entry) => entry.state),
			revision: this.revision,
			generation: this.generation,
		};
	}

	/**
	 * Minimal read-only accessor for Federation Crew Mirror (Floor #7).
	 * Exposes local authoritative SSH `peerId` + `hostLabel` alongside the held
	 * `MaestroClient` without exposing any mutation or persistence handles.
	 */
	getConnectedPeerClients(): Array<{
		peerId: string;
		hostLabel: string;
		connection: MirroredPeer['connection'];
		client: MaestroClient | null;
		error?: string;
	}> {
		return [...this.entries.values()]
			.filter((entry) => !entry.dropped)
			.map((entry) => ({
				peerId: entry.state.peerId,
				hostLabel: entry.state.name,
				connection: entry.state.connection,
				client: entry.connection?.client ?? null,
				...(entry.state.error ? { error: entry.state.error } : {}),
			}));
	}

	/**
	 * Whether the host runs a turn on one of its agent's tabs, as this mirror last heard it: the
	 * tab's state in the host's record, or a live turn the host streams. Undefined when the peer is
	 * not mirrored or not connected, or the host has no such tab: this machine cannot tell.
	 */
	hostedTabBusy(peer: MirroredPeerAddress, agentId: string, tabId: string): boolean | undefined {
		let entry: PeerEntry;
		try {
			entry = this.entryForPeer(peer);
		} catch {
			return undefined;
		}
		if (entry.state.connection !== 'connected') return undefined;
		if (entry.state.liveTurns[liveTurnKey(agentId, tabId)]?.busy) return true;
		const agent = entry.state.agents.find((candidate) => candidate.id === agentId);
		const tab = agent?.aiTabs?.find((candidate) => candidate.id === tabId);
		return tab ? tab.state === 'busy' : undefined;
	}

	/**
	 * Whether the peer host drives Pianola turns for this agent itself (`hostPianolaEnabled`), so
	 * a connected desktop leaves its turns alone and never double-answers them.
	 */
	hostedAgentDrivesPianola(peer: MirroredPeerAddress, agentId: string): boolean {
		let entry: PeerEntry;
		try {
			entry = this.entryForPeer(peer);
		} catch {
			return false;
		}
		if (entry.state.connection !== 'connected') return false;
		const agent = entry.state.agents.find((candidate) => candidate.id === agentId);
		return agent?.hostPianolaDrives === true;
	}

	/**
	 * A tab's transcript as the host persisted it, newest `tail` entries. Clears the tab's stale
	 * mark. A peer that is not attached is an error that names it.
	 */
	async transcript(
		peer: MirroredPeerAddress,
		agentId: string,
		tabId: string,
		options: TranscriptReadOptions = {}
	): Promise<LogEntryRecord[]> {
		const entry = this.entryForPeer(peer);
		const { peerId } = entry.state;
		const client = entry.connection?.client;
		if (!client) {
			throw new Error(
				`Peer "${peerId}" is not connected.${entry.state.error ? ` ${entry.state.error}` : ''}`
			);
		}
		const tail = options.tail ?? MIRROR_TRANSCRIPT_DEFAULT_TAIL;
		const cacheKey = `${peerId}\u0000${liveTurnKey(agentId, tabId)}\u0000${tail}`;
		const stale = entry.state.staleTabs[liveTurnKey(agentId, tabId)] === true;
		const cached = this.transcriptCache.get(cacheKey);
		if (cached && !stale) {
			this.transcriptCache.delete(cacheKey);
			this.transcriptCache.set(cacheKey, cached);
			return cached;
		}
		const readFrom = this.transcriptDrops;
		const read = await client.tabs.transcript(agentId, tabId, { tail });
		if (!read.ok) throw new Error(`Peer "${peerId}": ${read.error.message}`);
		// A turn that ended (or a resync) while the read was out made what it read stale: keep the mark
		// and leave the cache empty, so the next read goes to the host for the newer entries.
		const behind =
			Math.max(
				this.transcriptDroppedAt.get(peerId) ?? 0,
				this.transcriptDroppedAt.get(`${peerId}\u0000${liveTurnKey(agentId, tabId)}`) ?? 0
			) > readFrom;
		if (!entry.dropped && !behind) {
			entry.state = clearTabStale(entry.state, agentId, tabId);
			this.transcriptCache.delete(cacheKey);
			this.transcriptCache.set(cacheKey, read.value);
			while (this.transcriptCache.size > MIRROR_TRANSCRIPT_CACHE_SIZE) {
				const oldest = this.transcriptCache.keys().next().value as string;
				this.transcriptCache.delete(oldest);
			}
		}
		return read.value;
	}

	/**
	 * A mirrored agent's History, newest first: what the host recorded and the shared History of
	 * the agent's project (`client.history.list`). Read once and kept until the host says it wrote
	 * the agent's History, a turn of the agent ends, or the peer reloads; from a host that never says
	 * it, a few seconds only (its synopsis lands after the turn's end). The History panel pages and
	 * filters it (`peer-history.ts`). A peer that is not attached is an error that names it.
	 */
	async history(peer: MirroredPeerAddress, agentId: string): Promise<HistoryEntry[]> {
		const { entry, client } = this.historyClient(peer);
		const { peerId } = entry.state;
		const key = `${peerId}\u0000${agentId}`;
		const cached = this.historyCache.get(key);
		const now = this.ctx.now();
		if (
			cached &&
			(entry.announcesHistory || now - cached.readAt < MIRROR_UNANNOUNCED_HISTORY_TTL_MS)
		) {
			return cached.read;
		}
		const read = (async () => {
			const listed = await client.history.list(agentId);
			if (!listed.ok) throw new Error(`Peer "${peerId}": ${listed.error.message}`);
			// A turn sent from here carries this machine's name (`originHost`); it reads as local.
			return withOwnHostAsLocal(listed.value, this.deps.originHost ?? os.hostname());
		})();
		const held = { read, readAt: now };
		this.historyCache.set(key, held);
		// A failed read is not kept: the next open asks again.
		read.catch(() => {
			if (this.historyCache.get(key) === held) this.historyCache.delete(key);
		});
		return read;
	}

	/**
	 * Delete one entry of a mirrored agent's History on its host (the History panel's Delete, the
	 * same edit `history:delete` makes for a local agent). False when the host's own History of
	 * the agent has no such entry. The cached History is dropped either way, so the next page reads
	 * what the host now holds.
	 */
	async historyRemove(
		peer: MirroredPeerAddress,
		agentId: string,
		entryId: string
	): Promise<boolean> {
		const { entry, client } = this.historyClient(peer);
		const { peerId } = entry.state;
		const result = await client.history.remove(agentId, entryId);
		this.forgetHistory(entry, agentId);
		if (!result.ok) throw new Error(`Peer "${peerId}": ${result.error.message}`);
		return result.value.removed;
	}

	/**
	 * The token usage of `projects` on the host of the remote on `remoteId`, computed there
	 * (`get_project_token_usage`): the Usage Dashboard counts an SSH or hosted agent's
	 * conversations this way. Undefined, never a throw, when the remote has no host attached, the
	 * host is older than the message, or it does not answer within `timeoutMs`: the caller leaves
	 * those agents "not counted".
	 */
	async projectTokenUsage(
		remoteId: string,
		projects: ProjectTokenUsageProject[],
		timeoutMs: number
	): Promise<ProjectTokenUsage | undefined> {
		const entry = this.entries.get(remoteId);
		const usage = entry?.connection?.client.usage;
		if (!entry || entry.dropped || entry.state.connection !== 'connected' || !usage) {
			return undefined;
		}
		const result = await usage.projectTokens(projects, { timeoutMs });
		return result.ok ? result.value : undefined;
	}

	/** The peer's client for a History call. A peer that is not attached is an error that names it. */
	private historyClient(peer: MirroredPeerAddress): PeerHistoryClient {
		const entry = this.entryForPeer(peer);
		const { peerId } = entry.state;
		const client = entry.connection?.client;
		if (!client) {
			throw new Error(
				`Peer "${peerId}" is not connected.${entry.state.error ? ` ${entry.state.error}` : ''}`
			);
		}
		return { entry, client };
	}

	/**
	 * Drive a mirrored agent (FED-SSH-06): send, Stop, new tab, rename or star a tab, change the
	 * agent's or a tab's settings, through the
	 * same `runPeerAgentAction()` the CLI's `peer:agent` verbs run. Never queued: a peer that is
	 * reconnecting right now is asked to try at once and waited for, up to
	 * `MIRROR_ACT_RECONNECT_WAIT_MS`; a remote whose last probe found no host is probed again within
	 * the same bound, since its host may have started meanwhile. Any other peer that is not connected
	 * answers an error at once (`notSent`), and nothing is held for a later reconnect. The host's
	 * own events then update the mirror (a new tab, a rename, the turn's stream).
	 */
	async act(
		peer: MirroredPeerAddress,
		agentId: string,
		action: PeerAgentAction
	): Promise<PeerActionAnswer> {
		let entry: PeerEntry;
		try {
			entry = this.entryForPeer(peer);
		} catch (error) {
			if (typeof peer !== 'string') {
				return {
					ok: false,
					code: 'host-unavailable',
					notSent: true,
					error: 'The linked Federation station is unavailable.',
				};
			}
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		const peerId = entry.state.peerId;
		// A send (or any act, an auto-retry too) on a peer whose forward waits out a backoff: dial now
		// and start the wait over, as Check Now does, and wait for that dial as for a reconnect in
		// progress (bounded by `MIRROR_ACT_RECONNECT_WAIT_MS`), never failing ahead of it.
		const failure = await this.settleLink(entry);
		const client = entry.connection?.client;
		if (entry.dropped || !client || entry.state.connection !== 'connected') {
			return {
				ok: false,
				code: 'host-unavailable',
				notSent: true,
				error: notConnectedMessage(entry.state, 'Nothing was sent.', failure),
			};
		}
		const agent = entry.state.agents.find((candidate) => candidate.id === agentId);
		if (!agent) {
			return { ok: false, error: `Peer "${peerId}" has no agent ${agentId}.` };
		}
		// Defense-in-depth anti-loop guard (P0.5): never forward actions to an agent that is
		// itself a remote pointer on the peer host.
		if (readLiftedTo(agent.liftedTo)) {
			return {
				ok: false,
				code: 'rejected',
				notSent: true,
				error: `Agent "${agent.name || agentId}" on peer "${peerId}" is a remote pointer and cannot be driven across another Federation hop.`,
			};
		}
		const result = await runPeerAgentAction(client, agent, this.withShellEnv(entry, action), {
			originHost: this.deps.originHost ?? os.hostname(),
		});
		if (!result.ok) {
			return {
				ok: false,
				error: peerActionErrorMessage(peerId, result.error),
				code: result.error.code,
				...(result.error.unknown ? { unknown: true } : {}),
				...(result.error.appliedFields ? { appliedFields: result.error.appliedFields } : {}),
			};
		}
		return { ok: true, result: result.value };
	}

	/**
	 * A `!command` with the variables the same command over SSH gets: the remote's own, then
	 * Settings -> Environment, then what the sender added. Read here because a browser window is
	 * never told their values, the sender's included when another computer sent the command here
	 * (`shell-run-env.ts`). A paired station is no SSH remote, and gets the sender's alone.
	 */
	private withShellEnv(entry: PeerEntry, action: PeerAgentAction): PeerAgentAction {
		if (action.kind !== 'chat-shell' || action.action !== 'run') return action;
		const remote = this.deps.readRemotes().find(({ id }) => id === entry.state.remoteId);
		const env = {
			...(remote ? { ...remote.remoteEnv, ...this.deps.readShellEnvVars?.() } : {}),
			...takeShellRunEnv(action.runId),
			...action.env,
		};
		return Object.keys(env).length > 0 ? { ...action, env } : action;
	}

	/**
	 * Create a new agent on a connected peer host, using the 60s desktop create timeout and
	 * reconciling the new record against the peer's mirrored roster.
	 */
	async createAgent(
		peer: MirroredPeerAddress,
		input: AgentCreateInput
	): Promise<{ ok: true; agent: AgentRecord } | { ok: false; error: string }> {
		const resolved = await this.resolveConnectedPeer(peer, 'Agent was not created.');
		if (!resolved.ok) return resolved;
		const { entry, client } = resolved;
		const created = await client.agents.create(input, {
			timeoutMs: MIRROR_CREATE_AGENT_TIMEOUT_MS,
		});
		if (!created.ok) {
			return { ok: false, error: created.error.message };
		}
		const { agentId } = created.value;
		const existing = entry.state.agents.find((candidate) => candidate.id === agentId);
		if (existing) return { ok: true, agent: existing };

		// Bound optional roster hydration so the acknowledged agentId is returned well before
		// the 65s CLI deadline even when creation itself took close to 60s.
		const rosterDeadline = Date.now() + MIRROR_CREATE_AGENT_ROSTER_BUDGET_MS;
		const awaitWithBudget = async <T>(promise: Promise<T>): Promise<T | undefined> => {
			const remaining = rosterDeadline - Date.now();
			if (remaining <= 0) return undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					promise.catch(() => undefined),
					new Promise<undefined>((resolve) => {
						timer = setTimeout(() => resolve(undefined), remaining);
						timer.unref?.();
					}),
				]);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		};

		if (typeof client.agents.get === 'function') {
			const fetched = await awaitWithBudget(client.agents.get(agentId));
			if (fetched?.ok && fetched.value) {
				if (!entry.dropped && !this.stopped) {
					this.commit(
						entry,
						applyPeerEvent(entry.state, { type: 'agent.updated', agent: fetched.value }, this.ctx)
					);
				}
				return { ok: true, agent: fetched.value };
			}
		}

		if (typeof client.agents.list === 'function') {
			const listed = await awaitWithBudget(client.agents.list());
			if (listed?.ok) {
				const found = listed.value.find((candidate) => candidate.id === agentId);
				if (found) {
					if (!entry.dropped && !this.stopped) {
						this.commit(
							entry,
							applyPeerEvent(entry.state, { type: 'agent.updated', agent: found }, this.ctx)
						);
					}
					return { ok: true, agent: found };
				}
			}
		}

		const fallback: AgentRecord = {
			id: agentId,
			name: input.name.trim(),
			toolType: input.provider,
			cwd: input.cwd,
			aiTabs: [],
		};
		return { ok: true, agent: fallback };
	}

	/** List providers reported by a connected peer host. */
	async listProviders(
		peer: MirroredPeerAddress
	): Promise<{ ok: true; providers: ProviderInfo[] } | { ok: false; error: string }> {
		const resolved = await this.resolveConnectedPeer(peer, 'Could not list providers.');
		if (!resolved.ok) return resolved;
		const { client } = resolved;
		if (!client.providers || typeof client.providers.list !== 'function') {
			return { ok: false, error: 'The peer client does not support provider listing.' };
		}
		const listed = await client.providers.list();
		return listed.ok
			? { ok: true, providers: listed.value }
			: { ok: false, error: listed.error.message };
	}

	/** List models for a provider on a connected peer host. */
	async listModels(
		peer: MirroredPeerAddress,
		providerId: string,
		refresh?: boolean
	): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
		const resolved = await this.resolveConnectedPeer(peer, 'Could not list models.');
		if (!resolved.ok) return resolved;
		const { client } = resolved;
		if (!client.providers || typeof client.providers.models !== 'function') {
			return { ok: false, error: 'The peer client does not support model listing.' };
		}
		const listed = await client.providers.models(
			providerId,
			refresh !== undefined ? { refresh } : undefined
		);
		return listed.ok
			? { ok: true, models: listed.value }
			: { ok: false, error: listed.error.message };
	}

	private async resolveConnectedPeer(
		peer: MirroredPeerAddress,
		outcome: string
	): Promise<{ ok: true; entry: PeerEntry; client: MaestroClient } | { ok: false; error: string }> {
		let entry: PeerEntry;
		try {
			entry = this.entryForPeer(peer);
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		const failure = await this.settleLink(entry);
		const client = entry.connection?.client;
		if (entry.dropped || !client || entry.state.connection !== 'connected') {
			return { ok: false, error: notConnectedMessage(entry.state, outcome, failure) };
		}
		return { ok: true, entry, client };
	}

	/**
	 * The held client of the peer on `remoteId`, for a call that is not an agent action (the
	 * desktop's Lift, `src/main/federation/lift.ts`). Borrowed, never dialed: a peer that is not
	 * connected right now is an error that names it, so no second ssh starts beside the queue.
	 */
	hostClient(remoteId: string): { peer: string; client: MaestroClient } {
		const entry = this.entries.get(remoteId);
		if (!entry) {
			throw new Error(
				`SSH remote ${remoteId} is not a mirrored Federation peer. Turn Federation on for it first.`
			);
		}
		const client = entry.connection?.client;
		if (!client || entry.state.connection !== 'connected') {
			throw new Error(notConnectedMessage(entry.state, 'Nothing moved.'));
		}
		return { peer: entry.state.peerId, client };
	}

	/**
	 * Force a reload of one peer: restart the transport when it is down, reconnect the client when it
	 * is not attached, then read the whole agent list again. SSH peers run in the one SSH queue;
	 * paired stations run independently without blocking SSH dials.
	 */
	async reconnect(peerId: string): Promise<PeerReconnectResult> {
		let entry: PeerEntry;
		try {
			entry = this.entryForPeer(peerId);
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		this.resetRetry(entry);
		await this.restartAndReload(entry);
		const summary = summarizePeer(entry.state);
		return summary.connection === 'connected'
			? { ok: true, peer: summary }
			: {
					ok: false,
					error: summary.error ?? `Peer "${peerId}" is ${summary.connection}.`,
					peer: summary,
				};
	}

	/**
	 * After a wake: every peer reconnects when it is not attached and reloads its whole
	 * agent list; every tab is marked stale. Idempotent against the several `resume` events one
	 * wake raises: a reload already queued for a peer is not queued again.
	 */
	reloadAfterWake(): void {
		if (!this.started || this.stopped) return;
		for (const entry of this.entries.values()) {
			if (entry.state.connection === 'pairing-revoked') continue;
			this.resetRetry(entry);
			void this.enqueueForEntry(entry, () => this.reload(entry));
		}
	}

	/**
	 * Run `task` in the one SSH queue, after every dial queued before it and before any queued after
	 * it, so a call that opens its own ssh (installing or starting a host) never dials beside a probe.
	 */
	exclusive<T>(task: () => Promise<T>): Promise<T> {
		// A task still queued when the service stopped (hosting turned off) never runs.
		const run = this.queue.then(() => {
			if (this.stopped) throw new Error(FEDERATION_NOT_RUNNING_MESSAGE);
			return task();
		});
		this.queue = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	}

	/** `reconnect()` by SSH remote id: the peer on that remote, probed again now. */
	async reconnectRemote(remoteId: string): Promise<PeerReconnectResult> {
		const entry = this.entries.get(remoteId);
		if (!entry) {
			return { ok: false, error: `SSH remote ${remoteId} is not a Federation peer.` };
		}
		return this.reconnect(entry.state.peerId);
	}

	/** Close every client, drop every forward, forget everything, and tell every window. */
	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (this.reprobeTimer !== null) {
			clearTimeout(this.reprobeTimer);
			this.reprobeTimer = null;
		}
		for (const entry of this.entries.values()) this.resetRetry(entry);
		this.unwatchRemotes?.();
		this.unwatchRemotes = null;
		this.unwatchPairedStations?.();
		this.unwatchPairedStations = null;
		if (this.turnTimer !== null) {
			(this.deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout)))(
				this.turnTimer
			);
			this.turnTimer = null;
		}
		this.turnBuffer.clear();
		this.transcriptCache.clear();
		this.transcriptDroppedAt.clear();
		this.historyCache.clear();
		const entries = [...this.entries.values()];
		for (const entry of entries) this.clearPairedRetry(entry);
		this.entries.clear();
		this.pending.clear();
		this.pairedPending.clear();
		this.pairedChains.clear();
		for (const wake of this.pairedDialWaiters.splice(0)) wake();
		const connecting = [...this.connectingLeases];
		this.connectingLeases.clear();
		await Promise.all([
			...entries.map((entry) => this.detach(entry)),
			...connecting.map((lease) => lease.release()),
		]);
		this.deps.reset();
	}

	// -------------------------------------------------------------------------

	/** Probe again every remote or paired station that answered with no host or was unreachable. */
	private reprobeIdle(): void {
		if (!this.started || this.stopped) return;
		for (const entry of this.entries.values()) {
			const { connection } = entry.state;
			if (entry.connection) continue;
			if (
				connection === 'connecting' ||
				connection === 'connected' ||
				connection === 'pairing-revoked'
			) {
				continue;
			}
			void this.enqueueForEntry(entry, () => this.reload(entry));
		}
	}

	/**
	 * Arm the next quick retry when the peer just fell into a failure a retry can fix, and forget
	 * the count once it connects. One retry is armed at a time; it runs in the one queue. SSH peers
	 * only: a paired station retries its own dial (`schedulePairedInitialRetry()`).
	 */
	private followRetry(entry: PeerEntry): void {
		const { connection } = entry.state;
		if (connection === 'connected') {
			this.resetRetry(entry);
			return;
		}
		if (entry.source.kind !== 'ssh') return;
		if (!RETRYABLE_CONNECTIONS.has(connection) || this.stopped || entry.dropped) return;
		const key = entry.id;
		const retry = this.retries.get(key) ?? { attempt: 0, timer: null };
		if (retry.timer !== null) return;
		const delays = this.deps.retryDelaysMs ?? MIRROR_RETRY_DELAYS_MS;
		const delay = delays[retry.attempt];
		if (delay === undefined) return;
		const setTimer =
			this.deps.setTimer ??
			((callback: () => void, ms: number) => {
				const timer = setTimeout(callback, ms);
				timer.unref?.();
				return timer;
			});
		retry.attempt += 1;
		retry.timer = setTimer(() => {
			retry.timer = null;
			if (this.stopped || entry.dropped) return;
			void this.restartAndReload(entry);
		}, delay);
		this.retries.set(key, retry);
	}

	/** Restart the peer's transport when it is down, then reload the peer in its queue. */
	private restartAndReload(entry: PeerEntry): Promise<void> {
		this.redialNow(entry);
		return this.enqueueForEntry(entry, () => this.reload(entry));
	}

	/** Disarm the peer's quick retry and start its count again. */
	private resetRetry(entry: PeerEntry): void {
		const retry = this.retries.get(entry.id);
		if (!retry) return;
		if (retry.timer !== null) {
			(this.deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout)))(retry.timer);
		}
		this.retries.delete(entry.id);
	}

	private scheduleReprobe(): void {
		const interval = this.deps.reprobeIntervalMs ?? MIRROR_REPROBE_INTERVAL_MS;
		if (interval <= 0 || this.stopped) return;
		this.reprobeTimer = setTimeout(() => {
			this.reprobeTimer = null;
			this.reprobeIdle();
			this.scheduleReprobe();
		}, interval);
		this.reprobeTimer.unref?.();
	}

	/**
	 * Give an action its best chance at a connected peer, within `MIRROR_ACT_RECONNECT_WAIT_MS`: dial
	 * now a forward that waits out a backoff, probe again a remote that had no host, or wait for the
	 * connect in progress. Returns the reason a reconnect tried here failed, if one did.
	 */
	private async settleLink(entry: PeerEntry): Promise<string | undefined> {
		if (await this.probeForAction(entry)) return undefined;
		if (this.redialNow(entry)) {
			this.commit(entry, setPeerConnection(entry.state, 'reconnecting', entry.state.error));
		}
		return this.awaitReconnect(entry);
	}

	/**
	 * Probe a remote that has no connection (its last probe found no host, or could not reach it),
	 * for an action that needs it now rather than at the next slow re-probe. It takes its turn in the
	 * one dial queue; a probe that ends with no host holds the next one off for
	 * `MIRROR_ACT_PROBE_COOLDOWN_MS`. False when there was nothing to probe.
	 */
	private async probeForAction(entry: PeerEntry): Promise<boolean> {
		const { connection } = entry.state;
		if (entry.connection || entry.dropped || this.stopped) return false;
		if (connection === 'pairing-revoked' || isLinkInProgress(connection)) return false;
		const failedAt = entry.actionProbeFailedAt;
		if (failedAt !== undefined && this.ctx.now() - failedAt < MIRROR_ACT_PROBE_COOLDOWN_MS) {
			return false;
		}
		const probe = this.enqueueForEntry(entry, () => this.reload(entry)).then(() => {
			entry.actionProbeFailedAt = entry.connection ? undefined : this.ctx.now();
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const bound = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, MIRROR_ACT_RECONNECT_WAIT_MS);
			timer.unref?.();
		});
		try {
			await Promise.race([probe, bound]);
		} finally {
			clearTimeout(timer);
		}
		return true;
	}

	/**
	 * Wait, bounded by `MIRROR_ACT_RECONNECT_WAIT_MS`, for a peer that is connecting or reconnecting
	 * right now, and ask a held client to try at once rather than at its next backoff step. Returns
	 * the reason a reconnect tried here failed (what discovery found), if one did.
	 */
	private async awaitReconnect(entry: PeerEntry): Promise<string | undefined> {
		if (!isLinkInProgress(entry.state.connection) || entry.dropped) return undefined;
		const done = Promise.withResolvers<void>();
		const waiter = () => done.resolve();
		entry.linkWaiters.add(waiter);
		const timer = setTimeout(waiter, MIRROR_ACT_RECONNECT_WAIT_MS);
		timer.unref?.();
		let failure: string | undefined;
		const client = entry.connection?.client;
		const tried = client?.connection.reconnect().then(
			(result) => {
				if (entry.dropped || this.stopped) return;
				if (!result.ok) {
					failure = result.error.message;
				} else if (
					entry.connection?.client === client &&
					client.connection.state() === 'connected'
				) {
					// The client reports `host.connected` itself; make sure the state says so.
					this.commit(entry, setPeerConnection(entry.state, 'connected'));
				}
			},
			(error: unknown) => {
				failure = error instanceof Error ? error.message : String(error);
			}
		);
		try {
			await Promise.race(tried ? [done.promise, tried] : [done.promise]);
		} finally {
			clearTimeout(timer);
			entry.linkWaiters.delete(waiter);
		}
		return failure;
	}

	private entryForPeer(peer: MirroredPeerAddress): PeerEntry {
		if (typeof peer !== 'string') {
			const entry = this.entries.get(peer.remoteId);
			if (entry) return entry;
			throw new Error(`Not a mirrored SSH remote: ${peer.remoteId}`);
		}
		for (const entry of this.entries.values()) {
			if (entry.state.peerId === peer) return entry;
		}
		throw new Error(`Not a mirrored peer: ${peer}`);
	}

	private enqueueForEntry(entry: PeerEntry, task: () => Promise<void>): Promise<void> {
		return entry.source.kind === 'ssh'
			? this.enqueue(entry.id, task)
			: this.enqueuePaired(entry, task);
	}

	/** Run `task` for `remoteId` in the one SSH queue, unless one is already waiting for it. */
	private enqueue(remoteId: string, task: () => Promise<void>): Promise<void> {
		const waiting = this.pending.get(remoteId);
		if (waiting) return waiting;
		const run = this.queue.then(async () => {
			this.pending.delete(remoteId);
			if (this.stopped) return;
			try {
				await task();
			} catch (error) {
				this.deps.onError?.(error, 'federation:queue');
			}
		});
		this.pending.set(remoteId, run);
		this.queue = run;
		return run;
	}

	/**
	 * Run `task` for a paired station without blocking the serialized SSH queue, serialized per
	 * `stationId` and bounded across stations by `MAX_CONCURRENT_PAIRED_DIALS`.
	 */
	private enqueuePaired(entry: PeerEntry, task: () => Promise<void>): Promise<void> {
		const waiting = this.pairedPending.get(entry);
		if (waiting) return waiting;
		const stationId = entry.id;
		const prev = this.pairedChains.get(stationId) ?? Promise.resolve();
		const run = prev.then(async () => {
			this.pairedPending.delete(entry);
			if (this.stopped || entry.dropped) return;
			await this.acquirePairedDialSlot();
			if (this.stopped || entry.dropped) {
				this.releasePairedDialSlot();
				return;
			}
			try {
				await task();
			} catch (error) {
				this.deps.onError?.(error, 'federation:paired-queue');
			} finally {
				this.releasePairedDialSlot();
			}
		});
		this.pairedPending.set(entry, run);
		this.pairedChains.set(stationId, run);
		return run;
	}

	private async acquirePairedDialSlot(): Promise<void> {
		if (this.activePairedDials < MAX_CONCURRENT_PAIRED_DIALS) {
			this.activePairedDials++;
			return;
		}
		await new Promise<void>((resolve) => {
			this.pairedDialWaiters.push(resolve);
		});
		this.activePairedDials++;
	}

	private releasePairedDialSlot(): void {
		this.activePairedDials = Math.max(0, this.activePairedDials - 1);
		const next = this.pairedDialWaiters.shift();
		next?.();
	}

	private clearPairedRetry(entry: PeerEntry): void {
		if (entry.pairedRetryTimer !== undefined) {
			clearTimeout(entry.pairedRetryTimer);
			entry.pairedRetryTimer = undefined;
		}
	}

	private schedulePairedInitialRetry(entry: PeerEntry): void {
		if (entry.dropped || this.stopped || entry.source.kind !== 'paired') return;
		if ((this.deps.reprobeIntervalMs ?? MIRROR_REPROBE_INTERVAL_MS) <= 0) return;
		const nextAttempt = (entry.pairedRetryAttempts ?? 0) + 1;
		if (nextAttempt > MIRROR_PAIRED_INITIAL_RETRY_MAX_ATTEMPTS) return;
		this.clearPairedRetry(entry);
		entry.pairedRetryAttempts = nextAttempt;
		const delayMs = MIRROR_PAIRED_INITIAL_RETRY_BASE_MS * 2 ** (nextAttempt - 1);
		entry.pairedRetryTimer = setTimeout(() => {
			entry.pairedRetryTimer = undefined;
			if (entry.dropped || this.stopped || entry.connection) return;
			void this.enqueuePaired(entry, () => this.connect(entry));
		}, delayMs);
		entry.pairedRetryTimer.unref?.();
	}

	/** Open the transport lease and attach a client. A failure is the peer's state, not a throw. */
	private async connect(entry: PeerEntry): Promise<void> {
		if (entry.dropped || this.stopped) return;
		this.clearPairedRetry(entry);
		this.commit(entry, setPeerConnection(entry.state, 'connecting'));
		const unsubscribes: Array<() => void> = [];
		let connectingLease: PeerTransportLease | undefined;
		let opened: PeerClient;
		const isPaired = entry.source.kind === 'paired';
		try {
			opened = await connectTransportPeerClient(entry.state.peerId, {
				acquireLease: () => {
					let lease: PeerTransportLease;
					if (entry.source.kind === 'ssh') {
						lease = this.deps.acquireForward(entry.source.remote);
					} else {
						if (!this.deps.acquirePairedTransport) {
							throw new PeerConnectError(
								'connect-failed',
								'Paired Federation transport is not configured.',
								entry.state.peerId
							);
						}
						lease = this.deps.acquirePairedTransport(entry.source.station);
					}
					connectingLease = lease;
					this.connectingLeases.add(lease);
					unsubscribes.push(lease.onChange((state) => this.onLeaseState(entry, state)));
					return lease;
				},
				// Subscribe before `connect()`, so the snapshot that follows the first attach is not missed.
				createClient: (endpoint) => {
					const client = this.deps.createClient(endpoint);
					unsubscribes.push(client.events.subscribe((event) => this.onEvent(entry, event)));
					return client;
				},
				isPaired,
			});
		} catch (error) {
			if (connectingLease) this.connectingLeases.delete(connectingLease);
			for (const unsubscribe of unsubscribes) unsubscribe();
			if (entry.dropped || this.stopped) return;
			if (entry.source.kind === 'paired') {
				const formatted = formatPairedConnectError(entry.source.station, entry.state.peerId, error);
				this.commit(entry, setPeerConnection(entry.state, formatted.code, formatted.message));
				if (formatted.code !== 'pairing-revoked') {
					this.schedulePairedInitialRetry(entry);
				}
				return;
			}
			if (error instanceof PeerConnectError) {
				this.commit(entry, setPeerConnection(entry.state, error.code, error.message));
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			this.commit(entry, setPeerConnection(entry.state, 'connect-failed', message));
			this.deps.onError?.(error, 'federation:connect');
			return;
		}
		if (connectingLease) this.connectingLeases.delete(connectingLease);
		if (entry.dropped || this.stopped) {
			for (const unsubscribe of unsubscribes) unsubscribe();
			await opened.release();
			return;
		}
		entry.connection = opened;
		entry.pairedRetryAttempts = 0;
		entry.unsubscribes = unsubscribes;
		this.applyRedialPace(entry);
		// The client reports `host.connected` from inside `connect()`; make sure the state says so.
		this.commit(entry, setPeerConnection(entry.state, 'connected'));
		this.learnCapabilities(entry);
		this.openAgentLink(entry);
		// The snapshot that came with the attach carries no queues: read what waits.
		await this.refreshQueues(entry);
	}

	/**
	 * Ask the attached host what it can do, for the windows' settings sync. No answer leaves what is
	 * known: the sync then leaves those settings alone, and the next attach asks again.
	 */
	private learnCapabilities(entry: PeerEntry): void {
		const client = entry.connection?.client;
		client?.connection
			.capabilities?.()
			.then((said) => {
				if (!said.ok || entry.dropped || this.stopped || entry.connection?.client !== client)
					return;
				this.commit(
					entry,
					setPeerTakesRunSettings(entry.state, said.value.includes('agent-run-settings'))
				);
			})
			.catch((error) => this.deps.onError?.(error, 'federation:capabilities'));
	}

	/** Start the agent link on a connection that just came up. An SSH peer and the local host have none. */
	private openAgentLink(entry: PeerEntry): void {
		this.closeAgentLink(entry);
		const { source } = entry;
		const api = entry.connection?.client.agentLink;
		if (source.kind !== 'paired' || isLocalStation(source.station) || !api) return;
		entry.agentLink = this.deps.connectAgentLink?.(source.station, (frame) => api.send(frame));
	}

	private closeAgentLink(entry: PeerEntry): void {
		entry.agentLink?.close();
		entry.agentLink = undefined;
	}

	/** Reconnect when needed, then replace the whole agent list and mark every tab stale. */
	private async reload(entry: PeerEntry): Promise<void> {
		if (entry.dropped || this.stopped) return;
		if (entry.connection && entry.state.connection === 'pairing-revoked') {
			await this.releaseEntryConnection(entry);
			if (entry.dropped || this.stopped) return;
		}
		if (!entry.connection) {
			await this.connect(entry);
			if (!entry.connection) return;
		}
		const { client } = entry.connection;
		if (client.connection.state() !== 'connected') {
			const attached = await client.connection.reconnect();
			if (entry.dropped || this.stopped) return;
			if (!attached.ok) {
				if (attached.error.code === 'pairing-revoked') {
					const message =
						entry.source.kind === 'paired'
							? formatPairedConnectError(
									entry.source.station,
									entry.state.peerId,
									new PeerConnectError(
										'pairing-revoked',
										attached.error.message,
										entry.state.peerId
									)
								).message
							: attached.error.message;
					this.commit(entry, setPeerConnection(entry.state, 'pairing-revoked', message));
				} else {
					this.commit(entry, setPeerConnection(entry.state, 'lost', attached.error.message));
				}
				return;
			}
		}
		const [agents, groups] = await Promise.all([client.agents.list(), client.groups.list()]);
		if (entry.dropped || this.stopped) return;
		// A reload begun on a lost link cannot establish membership on its successor.
		if (client.connection.state() !== 'connected' || entry.state.connection !== 'connected') return;
		if (!agents.ok) {
			this.commit(entry, setPeerConnection(entry.state, 'lost', agents.error.message));
			return;
		}
		this.commit(
			entry,
			replacePeerAgents(
				entry.state,
				agents.value,
				groups.ok ? groups.value : entry.state.groups,
				this.ctx.now()
			)
		);
		this.commit(entry, setPeerConnection(entry.state, 'connected'));
		// The reconnect and the reads are done: every frame the host replayed is applied.
		this.commit(entry, endUnconfirmedAutoRuns(entry.state));
		this.commit(entry, markAllTabsStale(entry.state));
		await this.refreshQueues(entry);
	}

	/**
	 * Read every agent's host queue and replace what the mirror holds. A read that fails (the host
	 * dropped, the agent went away) leaves that agent's queue as it was: the connection state says
	 * why, and the next attach reads again.
	 */
	private async refreshQueues(entry: PeerEntry): Promise<void> {
		const client = entry.connection?.client;
		if (!client || entry.dropped || this.stopped) return;
		const agents = entry.state.agents;
		if (agents.length === 0) return;

		const applyRead = (
			agentId: string,
			version: number,
			items: Parameters<typeof setAgentQueue>[2]
		): void => {
			if ((entry.queueVersions.get(agentId) ?? 0) !== version) {
				// A `queue.changed` landed while the read was out: its list is newer than this answer,
				// so keep it. The read still covered a stretch whose named exits this mirror may have
				// missed (a start while the link was down), and that change names only its own exit:
				// commit the kept list as a whole read, so the gap is counted (`queueReads`) here and in
				// every window, and an item last seen waiting is judged by the tab's state (M19). A host
				// that names no exits has no gap to count.
				// The kept list also takes the read's images for an item the change said were unchanged
				// while this mirror held none (M26).
				const held = entry.state.queues[agentId] ?? [];
				const kept = withReadQueueImages(held, items);
				if (entry.state.queueExits?.[agentId] || kept !== held) {
					this.commit(entry, setAgentQueue(entry.state, agentId, [...kept]));
				}
				return;
			}
			this.commit(entry, setAgentQueue(entry.state, agentId, items));
		};

		if (typeof client.turns.queue.listAll === 'function') {
			const versions = new Map<string, number>();
			for (const agent of agents) {
				versions.set(agent.id, entry.queueVersions.get(agent.id) ?? 0);
			}
			const allRead = await client.turns.queue.listAll();
			if (entry.dropped || this.stopped) return;
			if (allRead.ok) {
				for (const agent of agents) {
					if (entry.dropped || this.stopped) return;
					applyRead(agent.id, versions.get(agent.id) ?? 0, allRead.value[agent.id] ?? []);
				}
				return;
			}
		}

		const reads = agents.map(async (agent) => {
			const version = entry.queueVersions.get(agent.id) ?? 0;
			const read = await client.turns.queue.list(agent.id);
			return { agentId: agent.id, version, read };
		});
		for (const { agentId, version, read } of await Promise.all(reads)) {
			if (entry.dropped || this.stopped) return;
			if (!read.ok) continue;
			applyRead(agentId, version, read.value);
		}
	}

	private onEvent(entry: PeerEntry, event: Parameters<typeof applyPeerEvent>[1]): void {
		if (entry.dropped || this.stopped) return;
		if (event.type === 'agentLink.frame') {
			entry.agentLink?.receive(event.frame);
			return;
		}
		if (event.type === 'host.lost') this.closeAgentLink(entry);
		if (event.type === 'queue.changed') {
			entry.queueVersions.set(event.agentId, (entry.queueVersions.get(event.agentId) ?? 0) + 1);
		}
		if (event.type === 'host.reconnecting') {
			this.log(
				'debug',
				entry,
				`reconnect attempt ${event.attempt} in ${event.delayMs} ms${event.reason ? `, last one failed: ${event.reason}` : ''}`
			);
		} else if (event.type === 'turn') {
			this.logTurn(entry, event.agentId, event.tabId, event.event);
		}
		this.commit(
			entry,
			applyPeerEvent(entry.state, event, this.ctx),
			event.type === 'host.connected' ? describeAttach(event) : undefined
		);
		// The client delivers the frames it held during the attach right after the snapshot, in the
		// same synchronous run: a run the host replayed is confirmed before this ends the rest.
		if (event.type === 'snapshot') {
			queueMicrotask(() => {
				if (entry.dropped || this.stopped) return;
				this.commit(entry, endUnconfirmedAutoRuns(entry.state));
			});
		}
		// The client attached again by itself: the host may have come back as another build.
		if (event.type === 'host.connected' && entry.connection) {
			this.learnCapabilities(entry);
			this.openAgentLink(entry);
		}
		// A resync after a connection that could not resume: the queues may have moved meanwhile.
		// The first attach reads them itself, once `connect()` holds the client.
		if (event.type === 'snapshot' && entry.connection) {
			this.refreshQueues(entry).catch((error) =>
				this.deps.onError?.(error, 'federation:queue-refresh')
			);
		}
	}

	private onLeaseState(entry: PeerEntry, state: PeerTransportLeaseState): void {
		if (entry.dropped || this.stopped) return;
		if (state.status === 'down') {
			if (state.error instanceof PeerConnectError && state.error.code === 'pairing-revoked') {
				this.commit(entry, setPeerConnection(entry.state, 'pairing-revoked', state.error.message));
				return;
			}
			this.commit(entry, setPeerConnection(entry.state, 'lost', state.error.message));
		} else if (state.status === 'stopped') {
			this.commit(
				entry,
				setPeerConnection(
					entry.state,
					'lost',
					entry.source.kind === 'paired'
						? 'The paired transport stopped.'
						: 'The SSH forward stopped.'
				)
			);
		}
	}

	/** Every line about a peer goes through here: it can quote the peer's own text, so it is kept to one line. */
	private log(level: 'debug' | 'info' | 'warn', entry: PeerEntry, text: string): void {
		logger[level](collapseWhitespace(`${peerLabel(entry.state)} ${text}`), LOG_CONTEXT);
	}

	/** One line when a turn starts and one when it ends, with how many events came: none per event. */
	private logTurn(entry: PeerEntry, agentId: string, tabId: string, event: TurnEvent): void {
		const key = liveTurnKey(agentId, tabId);
		const where = `on tab ${tabId} of agent ${agentId}`;
		if (event.kind === 'started') {
			entry.turnEvents.set(key, 0);
			this.log('debug', entry, `turn started ${where}`);
			return;
		}
		if (event.kind === 'gap' && event.transcriptChanged) {
			this.log('debug', entry, `transcript changed outside a turn ${where}`);
			return;
		}
		// No count yet: the turn was already running when this peer was attached.
		const received = entry.turnEvents.get(key) ?? 0;
		if (event.kind !== 'outcome' && event.kind !== 'gap') {
			entry.turnEvents.set(key, received + 1);
			return;
		}
		entry.turnEvents.delete(key);
		this.log(
			'debug',
			entry,
			`turn ${event.kind === 'gap' ? 'cut short by a reload' : 'ended'} ${where}, events received: ${received}`
		);
	}

	/**
	 * One line per change of the connection. Each failure is a warning once until the peer connects
	 * again, so a host that stays down does not fill the log. A reconnect logs its attempts instead.
	 */
	private logConnection(entry: PeerEntry, before: MirroredPeer, attach?: string): void {
		const { connection, error } = entry.state;
		if (connection === before.connection && error === before.error) return;
		if (connection === 'reconnecting') return;
		const text = `${connection}${attach ? ` (${attach})` : ''}${error ? `: ${error}` : ''}`;
		if (connection === 'connected') {
			entry.warnedFailures.clear();
			this.log('info', entry, text);
		} else if (connection === 'connecting' || entry.warnedFailures.has(text)) {
			this.log('debug', entry, text);
		} else {
			entry.warnedFailures.add(text);
			this.log('warn', entry, text);
		}
	}

	/** Take the reducer's result: keep the state, drop stale cache lines, and push the changes. */
	private commit(entry: PeerEntry, step: MirrorStep, attach?: string): void {
		const before = entry.state;
		entry.state = step.peer;
		if (entry.state.connection !== before.connection) this.followRetry(entry);
		this.logConnection(entry, before, attach);
		if (entry.linkWaiters.size > 0 && !isLinkInProgress(entry.state.connection)) {
			for (const waiter of [...entry.linkWaiters]) waiter();
		}
		for (const event of step.push) {
			if (event.type === 'tab.stale') {
				this.log(
					'debug',
					entry,
					`transcript of tab ${event.tabId} of agent ${event.agentId} is stale`
				);
				this.forgetTranscript(entry, event.agentId, event.tabId);
				// A turn ended: it wrote a History entry on the host.
				this.forgetHistory(entry, event.agentId);
			} else if (event.type === 'agent.history') {
				// The host wrote it, often a synopsis after the turn's end: the next read is fresh.
				entry.announcesHistory = true;
				this.forgetHistory(entry, event.agentId);
				this.mergeHistoryPush(entry, event.agentId);
				continue;
			} else if (event.type === 'agent.removed') {
				this.forgetHistory(entry, event.agentId);
			} else if (event.type === 'peer.stale' || event.type === 'peer.agents') {
				if (event.type === 'peer.stale') {
					this.log('debug', entry, 'every transcript is stale');
				}
				this.forgetTranscripts(entry);
				this.forgetHistory(entry);
				// A connection that could not resume may have reached another build of the host. A
				// History push still waiting would tell the windows that build announces its writes;
				// the stale push already makes every open panel read again.
				if (event.type === 'peer.stale') {
					delete entry.announcesHistory;
					this.cancelHistoryPushes(entry);
				}
			}
			this.emit(entry, event);
		}
	}

	private emit(entry: PeerEntry, event: MirrorEvent): void {
		const peerId = entry.state.peerId;
		if (event.type === 'turn') {
			const key = `${peerId}\u0000${liveTurnKey(event.agentId, event.tabId)}`;
			const buffered = this.turnBuffer.get(key);
			if (buffered) buffered.events.push(event.event);
			else {
				this.turnBuffer.set(key, {
					peerId,
					agentId: event.agentId,
					tabId: event.tabId,
					events: [event.event],
				});
			}
			this.armTurnTimer();
			return;
		}
		// Anything else goes out after the turn events before it, so a window sees them in order.
		this.flushTurns();
		this.pushEvent(peerId, event);
	}

	private pushEvent(peerId: string, event: MirrorEvent): void {
		this.deps.push({
			peerId,
			event,
			revision: ++this.revision,
			generation: this.generation,
		});
	}

	/**
	 * Tell the windows an agent's History moved, once per burst of host writes: the first write
	 * starts the wait, and the ones within `MIRROR_HISTORY_PUSH_MERGE_MS` join its push. Each write
	 * already dropped the cached list; it is dropped once more as the push leaves, so a read taken
	 * inside the burst is not what the panel's read gets.
	 */
	private mergeHistoryPush(entry: PeerEntry, agentId: string): void {
		const pushes = (entry.historyPushes ??= new Map());
		if (pushes.has(agentId)) return;
		const setTimer =
			this.deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
		const wait: { timer: unknown } = { timer: null };
		pushes.set(agentId, wait);
		wait.timer = setTimer(() => {
			// Cancelled meanwhile (a resync, a drop): another push may be waiting in its place.
			if (pushes.get(agentId) !== wait) return;
			pushes.delete(agentId);
			if (entry.dropped || this.stopped) return;
			this.forgetHistory(entry, agentId);
			this.emit(entry, { type: 'agent.history', agentId });
		}, MIRROR_HISTORY_PUSH_MERGE_MS);
	}

	/** Drop the History pushes still waiting out their merge, and their timers. */
	private cancelHistoryPushes(entry: PeerEntry): void {
		const clearTimer =
			this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
		for (const wait of entry.historyPushes?.values() ?? []) clearTimer(wait.timer);
		entry.historyPushes?.clear();
	}

	private armTurnTimer(): void {
		if (this.turnTimer !== null) return;
		const setTimer =
			this.deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
		this.turnTimer = setTimer(() => {
			this.turnTimer = null;
			this.flushTurns();
		}, MIRROR_TURN_COALESCE_MS);
	}

	private flushTurns(): void {
		if (!this.turnBuffer.size) return;
		const batches = [...this.turnBuffer.values()];
		this.turnBuffer.clear();
		for (const { peerId, agentId, tabId, events } of batches) {
			for (const event of coalesceTurnEvents(events)) {
				this.pushEvent(peerId, { type: 'turn', agentId, tabId, event });
			}
		}
	}

	private forgetTranscript(entry: PeerEntry, agentId: string, tabId: string): void {
		const tabKey = `${entry.state.peerId}\u0000${liveTurnKey(agentId, tabId)}`;
		this.transcriptDroppedAt.set(tabKey, ++this.transcriptDrops);
		const prefix = `${tabKey}\u0000`;
		for (const key of [...this.transcriptCache.keys()]) {
			if (key.startsWith(prefix)) this.transcriptCache.delete(key);
		}
	}

	private forgetTranscripts(entry: PeerEntry): void {
		const peerId = entry.state.peerId;
		const prefix = `${peerId}\u0000`;
		// The peer's mark covers its tabs from here on.
		for (const key of [...this.transcriptDroppedAt.keys()]) {
			if (key.startsWith(prefix)) this.transcriptDroppedAt.delete(key);
		}
		this.transcriptDroppedAt.set(peerId, ++this.transcriptDrops);
		for (const key of [...this.transcriptCache.keys()]) {
			if (key.startsWith(prefix)) this.transcriptCache.delete(key);
		}
	}

	/** Forget one agent's cached History, or every agent's of the peer. */
	private forgetHistory(entry: PeerEntry, agentId?: string): void {
		const prefix = `${entry.state.peerId}\u0000${agentId ?? ''}`;
		for (const key of [...this.historyCache.keys()]) {
			if (agentId !== undefined ? key === prefix : key.startsWith(prefix)) {
				this.historyCache.delete(key);
			}
		}
	}

	/** Stop mirroring one remote: close its client, drop its forward, tell every window. */
	private drop(remoteId: string): void {
		const entry = this.entries.get(remoteId);
		if (!entry) return;
		this.clearPairedRetry(entry);
		this.entries.delete(remoteId);
		this.forgetTranscripts(entry);
		this.forgetHistory(entry);
		for (const key of [...this.turnBuffer.keys()]) {
			if (key.startsWith(`${entry.state.peerId}\u0000`)) this.turnBuffer.delete(key);
		}
		this.log('info', entry, 'is no longer mirrored');
		this.emit(entry, { type: 'peer.removed' });
		void this.detach(entry);
	}

	private async releaseEntryConnection(entry: PeerEntry): Promise<void> {
		for (const unsubscribe of entry.unsubscribes) unsubscribe();
		entry.unsubscribes = [];
		this.closeAgentLink(entry);
		const connection = entry.connection;
		entry.connection = undefined;
		try {
			await connection?.release();
		} catch (error) {
			this.deps.onError?.(error, 'federation:release');
		}
	}

	private async detach(entry: PeerEntry): Promise<void> {
		entry.dropped = true;
		this.resetRetry(entry);
		this.cancelHistoryPushes(entry);
		for (const waiter of [...entry.linkWaiters]) waiter();
		await this.releaseEntryConnection(entry);
	}
}

/** The peer as the log names it. A paired machine's id is generated, so its name comes first. */
function peerLabel({ name, peerId }: MirroredPeer): string {
	return name === peerId ? `Peer "${name}"` : `Peer "${name}" (${peerId})`;
}

function describeAttach(event: Extract<MaestroEvent, { type: 'host.connected' }>): string {
	// Not `host.kind`: an SSH remote's endpoint does not carry it, so a headless host reads as a desktop.
	const version = event.host.version ? `host ${event.host.version}, ` : '';
	return `${version}${event.resumed ? 'missed events replayed' : 'full reload'}`;
}

function samePairedStationTransport(a: DirectStationConfig, b: DirectStationConfig): boolean {
	return (
		a.instanceId === b.instanceId &&
		a.transport.kind === b.transport.kind &&
		a.transport.origin === b.transport.origin &&
		(isLocalStation(a) ||
			isLocalStation(b) ||
			a.transport.tailscaleNodeId === b.transport.tailscaleNodeId)
	);
}

/** A connect or a reconnect is under way: an action waits for it rather than failing. */
function isLinkInProgress(connection: MirroredPeer['connection']): boolean {
	return connection === 'connecting' || connection === 'reconnecting';
}

/**
 * Why an action on a peer that is not connected was refused. A reconnect still under way says so,
 * never the last discovery's error (it found no host before the host came back); a reconnect tried
 * here that failed gives what it found; otherwise the peer's own state and error.
 */
function notConnectedMessage(peer: MirroredPeer, outcome: string, failure?: string): string {
	if (failure) return `Could not reconnect to peer "${peer.peerId}". ${outcome} ${failure}`;
	if (isLinkInProgress(peer.connection)) {
		return `Still ${peer.connection} to peer "${peer.peerId}". ${outcome}`;
	}
	const reason = peer.error ? ` ${peer.error}` : '';
	return `Not connected to peer "${peer.peerId}" (${peer.connection}). ${outcome}${reason}`;
}
