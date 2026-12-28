/**
 * Broadcast Service for Web Server
 *
 * This module contains all broadcast methods extracted from web-server.ts.
 * It handles outgoing messages to web clients including session state changes,
 * theme updates, tab changes, and Auto Run state.
 *
 * Broadcast Types:
 * - session_live/session_offline: Session live status changes
 * - session_state_change: Session state transitions (idle, busy, error, connecting)
 * - session_added/session_removed: Session lifecycle events
 * - sessions_list: Full sessions list (for initial sync or bulk updates)
 * - active_session_changed: Active session change in desktop
 * - tabs_changed: Tab array or active tab changes
 * - theme: Theme updates
 * - custom_commands: Custom AI commands updates
 * - autorun_state: Auto Run batch processing state
 * - autorun_docs_changed: Auto Run document list changes
 * - user_input: User input from desktop (for web client sync)
 * - session_output: Session output data
 * - tool_event: Tool execution updates (subscribers only)
 * - thinking_chunk: Live reasoning and partial answer text (subscribers only)
 */

import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';
import { logger } from '../../utils/logger';
import { isSparseRow, isSparseRowArray } from '../../../shared/sessionPersistenceMerge';
import {
	PUSH_FRAME_TYPES,
	type PushFrame,
	type PushFrameType,
} from '../../../shared/typedProtocol';
import { sendBounded } from './socket-send';
import type { WebLoginPolicyContext } from '../auth/web-login-policy';
import type { CliAudience } from '../queue-change-broadcast';
import type {
	Theme,
	WebClient,
	CustomAICommand,
	AITabData,
	SessionBroadcastData,
	AutoRunState,
	AutoRunDocument,
	CliActivity,
	NotificationEvent,
	WebSettings,
	GroupData,
	GroupChatMessage,
	GroupChatState,
	CueActivityEntry,
	CueSubscriptionInfo,
} from '../types';

// Re-export types for backwards compatibility
export type {
	CustomAICommand,
	AITabData,
	SessionBroadcastData,
	AutoRunState,
	CliActivity,
} from '../types';

// Logger context for broadcast service logs
const LOG_CONTEXT = 'BroadcastService';

// Replay buffer bounds for resuming a dropped web-desktop socket. A gap that
// outruns the ring (a long sleep, a very busy agent) falls back to the page
// reload it replaced; raise both if that bites.
const REPLAY_MAX_FRAMES = 2000;
const REPLAY_MAX_BYTES = 8 * 1024 * 1024;
/** Bounded replay budget for bridge-mode clients (`?bridgeChunks=1`) so mobile resumes stay fast. */
export const BRIDGE_REPLAY_MAX_BYTES = 2 * 1024 * 1024;
/** Hard per-frame safety cap for non-subscribed legacy broadcast frames (256 KiB). */
export const LEGACY_BROADCAST_MAX_FRAME_BYTES = 256 * 1024;
// The `cli` frames (`queue_changed`) keep their own, smaller replay, so they never push a
// browser's frames out of its replay: a client the CLI secret admitted that misses more than this
// resyncs from scratch, and reads the queues again.
const CLI_REPLAY_MAX_FRAMES = 500;
const CLI_REPLAY_MAX_BYTES = 2 * 1024 * 1024;
// Keep replay rings warm for this long after the last client disconnects so a brief
// mobile lock/network drop still resumes cleanly; once expired, clear the rings to free RAM.
export const RESUME_GRACE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Who a broadcast frame is for. Recorded beside each buffered frame so a
 * resume delivers exactly what the client would have received live: the shared
 * delivery policy ({@link evaluateFrameDelivery} / {@link frameReaches})
 * decides both the live send and the replay, so the two cannot drift. Without
 * it a client subscribed to session A was handed session B's frames on
 * reconnect, tool events included.
 */
type BridgeScope =
	| { kind: 'all' }
	| { kind: 'browser' }
	/** Every client but a web-desktop window, which reads the same change from a `bridge.event`. */
	| { kind: 'non-bridge' }
	/** Subscribers of the session, plus unsubscribed (dashboard) clients. */
	| { kind: 'session'; sessionId: string }
	/** Subscribers of the session only: tool events are high-volume. */
	| { kind: 'subscribers'; sessionId: string }
	/**
	 * Subscribers of the session on a typed socket that has no CLI or Federation admission (a phone
	 * client). Those admitted get their own `cli` frame of the same change, never both.
	 */
	| { kind: 'typed-subscribers'; sessionId: string }
	/**
	 * Clients admitted by the per-boot CLI secret only (`maestro-cli` and Federation clients): a
	 * frame no browser reads, such as `queue_changed`, never reaches a phone over the tunnel.
	 * `audience` narrows it to those that read queue changes, or to the rest (M28).
	 */
	| { kind: 'cli'; audience?: CliAudience };

/** Frame types consumed by the web-desktop/Lite bridge shim (`src/web-desktop/electron-shim.ts`). */
const BRIDGE_CONSUMED_TYPES = new Set(['bridge.event', 'tabs_changed', 'autorun_state']);

function isBridgeConsumedMessage(message: object): boolean {
	const type = (message as { type?: unknown }).type;
	return typeof type === 'string' && BRIDGE_CONSUMED_TYPES.has(type);
}

function isBridgeEventMessage(message: object): boolean {
	return (message as { type?: unknown }).type === 'bridge.event';
}

/**
 * Extract a coalescing key for single-session, baseline-free full snapshot
 * `sessions:lifecycleSync` bridge events so repeated consecutive snapshots for
 * the same session collapse to the latest entry in `bridgeReplay`.
 *
 * Returns `undefined` for sparse deltas or any payload carrying `baselines`:
 * replacing queued delta A->B with B->C would leave a resuming client at state
 * A receiving a delta whose baseline is B, causing three-way merge to reject it.
 */
function extractLifecycleCoalesceKey(
	sourceMessage: object,
	scope: BridgeScope,
	sparseMessage?: object
): string | undefined {
	if (sparseMessage) return undefined;
	const candidate = sourceMessage as { type?: unknown; channel?: unknown; args?: unknown };
	if (candidate.type !== 'bridge.event' || candidate.channel !== 'sessions:lifecycleSync') {
		return undefined;
	}
	if (!Array.isArray(candidate.args) || candidate.args.length !== 1) return undefined;
	const payload = candidate.args[0] as {
		added?: unknown;
		removedIds?: unknown;
		updated?: unknown;
		baselines?: unknown;
	} | null;
	if (!payload || typeof payload !== 'object') return undefined;
	if (Array.isArray(payload.added) && payload.added.length > 0) return undefined;
	if (Array.isArray(payload.removedIds) && payload.removedIds.length > 0) return undefined;
	if (Array.isArray(payload.baselines) && payload.baselines.length > 0) return undefined;
	if (!Array.isArray(payload.updated) || payload.updated.length !== 1) return undefined;
	const firstUpdated = payload.updated[0] as Record<string, unknown> | null;
	if (!firstUpdated || typeof firstUpdated !== 'object' || typeof firstUpdated.id !== 'string') {
		return undefined;
	}
	const sessionId = firstUpdated.id;
	if (isSparseRow(firstUpdated)) return undefined;
	for (const value of Object.values(firstUpdated)) {
		if (isSparseRowArray(value)) return undefined;
	}

	return `${scope.kind}:sessions:lifecycleSync:${sessionId}`;
}

function canCoalesceReplayFrame(prev: ReplayFrame, next: ReplayFrame): boolean {
	if (!next.coalesceKey || prev.coalesceKey !== next.coalesceKey) return false;
	return prev.sparseData === undefined && next.sparseData === undefined;
}

interface ReplayFrame {
	seq: number;
	data: string;
	/** UTF-8 size on the wire. `data.length` counts UTF-16 code units. */
	bytes: number;
	/** Optional sparse wire payload for bridge clients advertising `?sparseLifecycle=1`. */
	sparseData?: string;
	sparseBytes?: number;
	scope: BridgeScope;
	/** True when `electron-shim.ts` handles this frame type. */
	bridgeConsumed: boolean;
	/** True when `message.type === 'bridge.event'` (Electron IPC mirror frame). */
	isBridgeEvent: boolean;
	/** Optional coalescing key for consecutive baseline-free full-snapshot `sessions:lifecycleSync` frames. */
	coalesceKey?: string;
}

function frameReaches(
	scope: BridgeScope,
	subscribedSessionId: string | undefined,
	cli: boolean,
	/** The client said at connect it reads queue changes (`QUEUE_CHANGES_QUERY_PARAM`). */
	queueChanges = false
): boolean {
	switch (scope.kind) {
		case 'all':
			return true;
		// `evaluateFrameDelivery()` keeps it from a bridge client: the frame is never `bridgeConsumed`.
		case 'non-bridge':
			return true;
		case 'browser':
			return !cli;
		case 'cli':
			return cli && (!scope.audience || scope.audience === cliAudienceOf(queueChanges));
		case 'session':
			return !subscribedSessionId || subscribedSessionId === scope.sessionId;
		case 'subscribers':
			return subscribedSessionId === scope.sessionId;
		case 'typed-subscribers':
			return !cli && subscribedSessionId === scope.sessionId;
	}
}

function cliAudienceOf(queueChanges: boolean): CliAudience {
	return queueChanges ? 'queue-changes' : 'whole-queue';
}

interface FrameDeliveryTarget {
	subscribedSessionId?: string;
	cli?: boolean;
	cliAuthenticated?: boolean;
	federationPeer?: boolean;
	readsQueueChanges?: boolean;
	bridgeClient?: boolean;
}

type FrameDeliveryMeta = Pick<ReplayFrame, 'scope' | 'bridgeConsumed' | 'isBridgeEvent' | 'bytes'>;

type FrameDeliveryDecision = 'deliver' | 'skip' | 'skip-oversized-legacy';

/**
 * Shared frame eligibility policy applied identically during live delivery and
 * {@link BroadcastService.resumeBridgeClient} replay so reconnects cannot drift
 * from live filtering (bridge-only routing, scope rules, legacy `bridge.event`
 * exclusion, and the 256 KiB cap for non-subscribed legacy broadcasts).
 */
function evaluateFrameDelivery(
	target: FrameDeliveryTarget,
	frame: FrameDeliveryMeta
): FrameDeliveryDecision {
	const isPeerOrCli = target.cliAuthenticated === true || target.federationPeer === true;
	if (target.bridgeClient === true && !frame.bridgeConsumed && frame.scope.kind !== 'cli') {
		return 'skip';
	}
	if (
		!frameReaches(
			frame.scope,
			target.subscribedSessionId,
			isPeerOrCli,
			target.readsQueueChanges === true
		)
	) {
		return 'skip';
	}
	const isLegacyClient = target.bridgeClient !== true && target.cli !== true && !isPeerOrCli;
	if (isLegacyClient) {
		// Legacy pre-bridge clients do not consume Electron IPC `bridge.event` frames.
		if (frame.isBridgeEvent) {
			return 'skip';
		}
		// Hard per-frame safety cap for non-subscribed legacy broadcast frames.
		// Never drop frames scoped to the client's explicitly subscribed session.
		const isSubscribedSessionFrame =
			target.subscribedSessionId !== undefined &&
			(frame.scope.kind === 'session' ||
				frame.scope.kind === 'subscribers' ||
				frame.scope.kind === 'typed-subscribers') &&
			frame.scope.sessionId === target.subscribedSessionId;
		if (!isSubscribedSessionFrame && frame.bytes > LEGACY_BROADCAST_MAX_FRAME_BYTES) {
			return 'skip-oversized-legacy';
		}
	}
	return 'deliver';
}

function shouldDeliverFrameToClient(
	target: FrameDeliveryTarget,
	frame: FrameDeliveryMeta
): boolean {
	return evaluateFrameDelivery(target, frame) === 'deliver';
}

/** Stands in for whichever session a client subscribes to (see {@link pushFramesFor}). */
const DECLARED_SESSION_ID = 'declared-session';

/**
 * Push frames that do not reach every client, with each scope they are sent under. Any other type
 * is judged with the `all` scope.
 */
const NARROW_SCOPES: Partial<Record<PushFrameType, readonly BridgeScope[]>> = {
	queue_changed: [{ kind: 'cli' }, { kind: 'typed-subscribers', sessionId: DECLARED_SESSION_ID }],
	thinking_chunk: [{ kind: 'subscribers', sessionId: DECLARED_SESSION_ID }],
	tool_event: [{ kind: 'subscribers', sessionId: DECLARED_SESSION_ID }],
};
const EVERY_CLIENT: readonly BridgeScope[] = [{ kind: 'all' }];

/**
 * The push frames this client can be sent on this connection, for its
 * `host_capabilities` reply. Asked of the live delivery policy, so a rule that
 * stops sending a client a frame drops it from that client's list too. It is
 * asked as if the client were subscribed to the frame's session: a client reads
 * the list once, before it subscribes, so the list must not change with the
 * subscription (`PUSH_FRAME_TYPES` says which frame needs one).
 */
export function pushFramesFor(client: FrameDeliveryTarget): PushFrameType[] {
	const subscribed = { ...client, subscribedSessionId: DECLARED_SESSION_ID };
	return PUSH_FRAME_TYPES.filter(
		(type) =>
			// Sent straight to every socket when it opens, not broadcast.
			type === 'connected' ||
			(NARROW_SCOPES[type] ?? EVERY_CLIENT).some((scope) =>
				shouldDeliverFrameToClient(subscribed, {
					scope,
					bridgeConsumed: BRIDGE_CONSUMED_TYPES.has(type),
					isBridgeEvent: type === 'bridge.event',
					bytes: 0,
				})
			)
	);
}

/**
 * The most recent frames, bounded by count and bytes, oldest first. `evictedThrough` is the
 * highest seq it let go: a client that last saw a seq below it may have missed a frame it holds.
 *
 * Uses a head-index deque so eviction is amortized O(1) rather than O(N) `Array.prototype.shift`.
 */
class ReplayBuffer {
	private buffer: Array<ReplayFrame | undefined> = [];
	private head = 0;
	private count = 0;
	private bytes = 0;
	evictedThrough = 0;

	constructor(
		private readonly maxFrames: number,
		private readonly maxBytes: number,
		private readonly coalesceConsecutive = false
	) {}

	get length(): number {
		return this.count;
	}

	get byteLength(): number {
		return this.bytes;
	}

	push(frame: ReplayFrame): void {
		const frameBytes = frame.bytes + (frame.sparseBytes ?? 0);
		if (this.coalesceConsecutive && this.count > 0 && frame.coalesceKey) {
			const tailIdx = this.buffer.length - 1;
			const prev = this.buffer[tailIdx];
			if (prev && canCoalesceReplayFrame(prev, frame)) {
				this.bytes -= prev.bytes + (prev.sparseBytes ?? 0);
				this.buffer[tailIdx] = frame;
				this.bytes += frameBytes;
				while (this.count > this.maxFrames || this.bytes > this.maxBytes) {
					const dropped = this.buffer[this.head];
					this.buffer[this.head] = undefined;
					this.head++;
					this.count--;
					if (!dropped) break;
					this.bytes -= dropped.bytes + (dropped.sparseBytes ?? 0);
					this.evictedThrough = Math.max(this.evictedThrough, dropped.seq);
				}
				if (
					this.head > 0 &&
					(this.count === 0 || (this.head >= 256 && this.head * 2 >= this.buffer.length))
				) {
					this.buffer = this.count === 0 ? [] : this.buffer.slice(this.head);
					this.head = 0;
				}
				return;
			}
		}
		this.buffer.push(frame);
		this.count++;
		this.bytes += frameBytes;
		while (this.count > this.maxFrames || this.bytes > this.maxBytes) {
			const dropped = this.buffer[this.head];
			this.buffer[this.head] = undefined;
			this.head++;
			this.count--;
			if (!dropped) break;
			this.bytes -= dropped.bytes + (dropped.sparseBytes ?? 0);
			this.evictedThrough = Math.max(this.evictedThrough, dropped.seq);
		}
		if (
			this.head > 0 &&
			(this.count === 0 || (this.head >= 256 && this.head * 2 >= this.buffer.length))
		) {
			this.buffer = this.count === 0 ? [] : this.buffer.slice(this.head);
			this.head = 0;
		}
	}

	/** Drop all buffered frames and record that everything up to `evictThroughSeq` is gone. */
	clear(evictThroughSeq: number): void {
		if (this.count > 0) {
			this.buffer = [];
			this.head = 0;
			this.count = 0;
			this.bytes = 0;
		}
		if (evictThroughSeq > this.evictedThrough) {
			this.evictedThrough = evictThroughSeq;
		}
	}

	/** Mark a skipped frame's seq as evicted without buffering it. */
	noteSkipped(seq: number): void {
		if (seq > this.evictedThrough) {
			this.evictedThrough = seq;
		}
	}

	forEach(fn: (frame: ReplayFrame) => void): void {
		for (let i = this.head; i < this.buffer.length; i++) {
			const frame = this.buffer[i];
			if (frame) fn(frame);
		}
	}

	toArray(): ReplayFrame[] {
		if (this.count === 0) return [];
		return this.buffer.slice(this.head) as ReplayFrame[];
	}
}

/**
 * Web client connection info (alias for backwards compatibility)
 */
export type WebClientInfo = WebClient;

/**
 * Callback to get all connected web clients
 */
export type GetWebClientsCallback = () => Map<string, WebClientInfo>;

/**
 * Broadcast Service Class
 *
 * Handles all outgoing WebSocket broadcasts to web clients.
 * Uses dependency injection for the web clients map to maintain separation from WebServer class.
 */
export class BroadcastService {
	private getWebClients: GetWebClientsCallback | null = null;
	private previousAutoRunStates: Map<string, { running: boolean; completedTasks: number }> =
		new Map();

	// Bridge resume. Every frame that reaches a web-desktop client carries a
	// monotonically increasing `seq`, and the most recent frames are kept so a
	// client whose socket dropped can pick up exactly where it left off instead
	// of reloading the page. Mobile browsers suspend the socket on every app
	// switch and screen lock, so without this every return to the tab was a
	// full reload, even when nothing had happened in between. `bridgeEpoch` is
	// minted per server instance: a client that last spoke to a different run
	// cannot be resumed, because that run's counter means nothing here.
	readonly bridgeEpoch = randomUUID();
	private bridgeSeq = 0;
	private replay = new ReplayBuffer(REPLAY_MAX_FRAMES, REPLAY_MAX_BYTES);
	/** Dedicated replay ring for bridge-mode clients (`?bridgeChunks=1`) so legacy unbatched frames cannot evict bridge events. */
	private bridgeReplay = new ReplayBuffer(REPLAY_MAX_FRAMES, BRIDGE_REPLAY_MAX_BYTES, true);
	private cliReplay = new ReplayBuffer(CLI_REPLAY_MAX_FRAMES, CLI_REPLAY_MAX_BYTES);
	/** Wall-clock deadline until which replay rings stay warm after the last client disconnects. */
	private resumeGraceUntil = 0;
	/** Wall-clock deadline until which sparse lifecycle wire frames are built. */
	private sparseResumeGraceUntil = 0;
	/** Wall-clock deadline until which non-sparse clients remain resumable. */
	private nonSparseResumeGraceUntil = 0;
	/** Wall-clock deadline until which legacy/CLI (non-bridge) clients remain resumable. */
	private nonBridgeResumeGraceUntil = 0;
	private connectedClientListeners = new Set<(hasConnectedClients: boolean) => void>();
	private lastNotifiedConnectedClients = false;

	/**
	 * Set the callback for getting web clients
	 */
	setGetWebClientsCallback(callback: GetWebClientsCallback): void {
		this.getWebClients = callback;
	}

	/**
	 * Subscribe to live connected WebSocket client presence transitions (0 <-> >0).
	 * Independent of the post-disconnect resume grace window so callers observe
	 * reconnects that occur while replay buffers are still warm.
	 */
	onConnectedClientsChanged(listener: (hasConnectedClients: boolean) => void): () => void {
		this.connectedClientListeners.add(listener);
		return () => {
			this.connectedClientListeners.delete(listener);
		};
	}

	/** True when at least one WebSocket client is currently connected (excludes resume grace). */
	hasConnectedClients(): boolean {
		const clients = this.getWebClients?.();
		return Boolean(clients && clients.size > 0);
	}

	private emitConnectedClientsIfChanged(connectedNow: boolean): void {
		if (connectedNow === this.lastNotifiedConnectedClients) return;
		this.lastNotifiedConnectedClients = connectedNow;
		for (const listener of [...this.connectedClientListeners]) {
			try {
				listener(connectedNow);
			} catch (error) {
				logger.warn(
					`Connected-client listener failed: ${error instanceof Error ? error.message : String(error)}`,
					LOG_CONTEXT
				);
			}
		}
	}

	/** Mark that a client is connected (opens the resume grace window). */
	noteClientConnected(client?: Pick<WebClientInfo, 'sparseLifecycle' | 'bridgeClient'>): void {
		const until = Date.now() + RESUME_GRACE_WINDOW_MS;
		if (until > this.resumeGraceUntil) this.resumeGraceUntil = until;
		if (client?.sparseLifecycle === true) {
			if (until > this.sparseResumeGraceUntil) this.sparseResumeGraceUntil = until;
		} else if (until > this.nonSparseResumeGraceUntil) {
			this.nonSparseResumeGraceUntil = until;
		}
		if (client?.bridgeClient !== true && until > this.nonBridgeResumeGraceUntil) {
			this.nonBridgeResumeGraceUntil = until;
		}
		const clients = this.getWebClients?.();
		this.emitConnectedClientsIfChanged(clients ? clients.size > 0 : true);
	}

	/** Mark that a client disconnected (keeps replay warm for the bounded resume grace window). */
	noteClientDisconnected(client?: Pick<WebClientInfo, 'sparseLifecycle' | 'bridgeClient'>): void {
		const until = Date.now() + RESUME_GRACE_WINDOW_MS;
		if (until > this.resumeGraceUntil) this.resumeGraceUntil = until;
		if (client?.sparseLifecycle === true) {
			if (until > this.sparseResumeGraceUntil) this.sparseResumeGraceUntil = until;
		} else if (until > this.nonSparseResumeGraceUntil) {
			this.nonSparseResumeGraceUntil = until;
		}
		if (client?.bridgeClient !== true && until > this.nonBridgeResumeGraceUntil) {
			this.nonBridgeResumeGraceUntil = until;
		}
		const clients = this.getWebClients?.();
		this.emitConnectedClientsIfChanged(clients ? clients.size > 0 : false);
	}

	/**
	 * Evaluate whether any client is connected or still inside the post-disconnect
	 * resume grace window. Once the grace window expires with 0 clients, clear all
	 * replay rings immediately to return buffered RAM to GC.
	 */
	private refreshClientActivity(): {
		activeOrResumable: boolean;
		sparseActiveOrResumable: boolean;
		nonSparseActiveOrResumable: boolean;
		nonBridgeActiveOrResumable: boolean;
		hasConnectedClients: boolean;
	} {
		const clients = this.getWebClients?.();
		const now = Date.now();
		let hasConnectedClients = false;
		let hasSparse = false;
		let hasNonSparse = false;
		let hasOpenNonBridge = false;
		if (clients && clients.size > 0) {
			hasConnectedClients = true;
			for (const client of clients.values()) {
				if (client.sparseLifecycle === true) {
					hasSparse = true;
				} else {
					hasNonSparse = true;
				}
				if (client.socket.readyState === WebSocket.OPEN && client.bridgeClient !== true) {
					hasOpenNonBridge = true;
				}
			}
		}
		if (hasConnectedClients) {
			this.resumeGraceUntil = now + RESUME_GRACE_WINDOW_MS;
		}
		if (hasSparse) {
			this.sparseResumeGraceUntil = now + RESUME_GRACE_WINDOW_MS;
		}
		if (hasNonSparse) {
			this.nonSparseResumeGraceUntil = now + RESUME_GRACE_WINDOW_MS;
		}
		if (hasOpenNonBridge) {
			this.nonBridgeResumeGraceUntil = now + RESUME_GRACE_WINDOW_MS;
		}
		const activeOrResumable = hasConnectedClients || now < this.resumeGraceUntil;
		const sparseActiveOrResumable = hasSparse || now < this.sparseResumeGraceUntil;
		const nonSparseActiveOrResumable = hasNonSparse || now < this.nonSparseResumeGraceUntil;
		const nonBridgeActiveOrResumable = hasOpenNonBridge || now < this.nonBridgeResumeGraceUntil;
		if (!nonSparseActiveOrResumable && this.nonSparseResumeGraceUntil > 0) {
			this.nonSparseResumeGraceUntil = 0;
		}
		if (!nonBridgeActiveOrResumable && this.nonBridgeResumeGraceUntil > 0) {
			this.nonBridgeResumeGraceUntil = 0;
		}
		if (!activeOrResumable && this.resumeGraceUntil > 0) {
			this.replay.clear(this.bridgeSeq);
			this.bridgeReplay.clear(this.bridgeSeq);
			this.cliReplay.clear(this.bridgeSeq);
			this.resumeGraceUntil = 0;
			this.sparseResumeGraceUntil = 0;
			this.nonSparseResumeGraceUntil = 0;
			this.nonBridgeResumeGraceUntil = 0;
		}
		return {
			activeOrResumable,
			sparseActiveOrResumable,
			nonSparseActiveOrResumable,
			nonBridgeActiveOrResumable,
			hasConnectedClients,
		};
	}

	/** True while at least one client is connected or within the post-disconnect resume grace window. */
	hasActiveOrResumableClients(): boolean {
		return this.refreshClientActivity().activeOrResumable;
	}

	/** True when at least one legacy/CLI (non-bridge) WebSocket client is open or within its post-disconnect resume grace window. */
	hasNonBridgeClients(): boolean {
		return this.refreshClientActivity().nonBridgeActiveOrResumable;
	}

	/**
	 * Advance `bridgeSeq` and `evictedThrough` for a broadcast skipped because no
	 * clients are active or resumable. Ensures fresh clients start at the latest
	 * seq and stale clients trying to resume across the gap get `null` (clean reload).
	 */
	recordSkippedBroadcast(scopeKind: BridgeScope['kind'], bridgeConsumed = false): void {
		const seq = ++this.bridgeSeq;
		if (scopeKind === 'cli') {
			this.cliReplay.noteSkipped(seq);
		} else {
			this.replay.noteSkipped(seq);
			if (bridgeConsumed) {
				this.bridgeReplay.noteSkipped(seq);
			}
		}
	}

	/**
	 * Serialize a frame for the wire, stamping it with the next `seq` and
	 * recording it for {@link resumeBridgeClient}. Returns `null` when no clients
	 * are active or resumable so callers skip serialization and buffering.
	 */
	private stampForBridge(
		message: PushFrame,
		scope: BridgeScope,
		sparseMessage?: PushFrame
	): ReplayFrame | null {
		const activity = this.refreshClientActivity();
		const bridgeConsumed = scope.kind !== 'non-bridge' && isBridgeConsumedMessage(message);
		if (
			!activity.activeOrResumable ||
			(!bridgeConsumed && scope.kind !== 'cli' && !activity.nonBridgeActiveOrResumable)
		) {
			this.recordSkippedBroadcast(scope.kind, bridgeConsumed);
			return null;
		}
		const seq = ++this.bridgeSeq;
		const isBridgeEvent = isBridgeEventMessage(message);
		const sparseData =
			sparseMessage && activity.sparseActiveOrResumable
				? JSON.stringify({ ...sparseMessage, seq })
				: undefined;
		const sparseBytes = sparseData !== undefined ? Buffer.byteLength(sparseData) : undefined;
		const needsFullData =
			!sparseData || activity.nonSparseActiveOrResumable || scope.kind === 'cli';
		const data = needsFullData ? JSON.stringify({ ...message, seq }) : '';
		const bytes = needsFullData ? Buffer.byteLength(data) : 0;
		const coalesceKey = isBridgeEvent
			? extractLifecycleCoalesceKey(
					needsFullData ? message : (sparseMessage ?? message),
					scope,
					sparseData !== undefined ? sparseMessage : undefined
				)
			: undefined;
		const frame: ReplayFrame = {
			seq,
			data,
			bytes,
			...(sparseData !== undefined ? { sparseData, sparseBytes } : {}),
			scope,
			bridgeConsumed,
			isBridgeEvent,
			...(coalesceKey !== undefined ? { coalesceKey } : {}),
		};
		if (scope.kind === 'cli') {
			this.cliReplay.push(frame);
		} else {
			if (activity.nonBridgeActiveOrResumable) {
				this.replay.push(frame);
			} else {
				this.replay.noteSkipped(seq);
			}
			if (bridgeConsumed) {
				this.bridgeReplay.push(frame);
			}
		}
		return frame;
	}

	/** Send a stamped frame to every open client its scope reaches. */
	private deliver(frame: ReplayFrame | null): boolean {
		if (!frame || !this.getWebClients) return false;
		const clients = this.getWebClients();
		if (clients.size === 0) return false;
		// This context expires with this synchronous pass; client authorization remains live.
		const policy: WebLoginPolicyContext = {};
		let delivered = false;
		let loggedOversizedLegacyDrop = false;
		for (const client of clients.values()) {
			if (client.socket.readyState !== WebSocket.OPEN || client.isAuthorized?.(policy) === false) {
				continue;
			}
			const decision = evaluateFrameDelivery(client, frame);
			if (decision === 'skip-oversized-legacy') {
				if (!loggedOversizedLegacyDrop) {
					loggedOversizedLegacyDrop = true;
					logger.warn(
						`Skipped oversized legacy broadcast frame (${frame.bytes} bytes > ${LEGACY_BROADCAST_MAX_FRAME_BYTES} byte cap) for non-subscribed client ${client.id}`,
						LOG_CONTEXT
					);
				}
				continue;
			}
			if (decision !== 'deliver') {
				continue;
			}
			const useSparse = client.sparseLifecycle === true && frame.sparseData !== undefined;
			const payload = useSparse ? frame.sparseData! : frame.data;
			if (!payload) continue;
			delivered =
				sendBounded(client.socket, payload, useSparse ? frame.sparseBytes : frame.bytes) ||
				delivered;
		}
		return delivered;
	}

	/**
	 * Frames a reconnecting web-desktop client has not seen yet, oldest first,
	 * narrowed to the ones its subscription would have received live. `null`
	 * means it cannot be resumed - it last spoke to a different server run, or
	 * the gap outran the replay buffer - and must reload to resync.
	 */
	resumeBridgeClient(
		epoch: string,
		lastSeq: number,
		subscribedSessionId?: string,
		/** The client was admitted by the CLI secret: it was sent the `cli` frames too. */
		cli = false,
		/** It reads queue changes: it was sent that audience's `cli` frames, not the whole ones. */
		queueChanges = false,
		/** Bridge-mode web-desktop/Lite client: replay only bridge-consumed frames. */
		bridgeClient = false,
		/** Bridge client opted into sparse `sessions:lifecycleSync` deltas. */
		sparseLifecycle = false
	): string[] | null {
		// Expire stale grace windows before answering a resume request.
		this.refreshClientActivity();
		if (
			epoch !== this.bridgeEpoch ||
			!Number.isInteger(lastSeq) ||
			lastSeq < 0 ||
			lastSeq > this.bridgeSeq
		) {
			return null;
		}
		if (lastSeq === this.bridgeSeq) return [];
		// A frame after `lastSeq` was let go: the client may have missed it, so it reloads. A browser
		// is judged by the frames it is sent only, so the `cli` replay's evictions never reach it.
		const primaryReplay = bridgeClient ? this.bridgeReplay : this.replay;
		if (lastSeq < primaryReplay.evictedThrough) return null;
		if (cli && lastSeq < this.cliReplay.evictedThrough) return null;
		const target: FrameDeliveryTarget = {
			subscribedSessionId,
			cli,
			cliAuthenticated: cli,
			readsQueueChanges: queueChanges,
			bridgeClient,
		};
		const out: string[] = [];
		let missingFullData = false;
		const collect = (frame: ReplayFrame) => {
			if (frame.seq > lastSeq && shouldDeliverFrameToClient(target, frame)) {
				if (sparseLifecycle && frame.sparseData !== undefined) {
					out.push(frame.sparseData);
				} else if (frame.data) {
					out.push(frame.data);
				} else {
					missingFullData = true;
				}
			}
		};
		if (cli && this.cliReplay.length > 0) {
			const merged = [...primaryReplay.toArray(), ...this.cliReplay.toArray()].sort(
				(a, b) => a.seq - b.seq
			);
			for (const frame of merged) collect(frame);
		} else {
			primaryReplay.forEach(collect);
		}
		return missingFullData ? null : out;
	}

	/**
	 * The counter as it stands right now. Sent in the `connected` frame so a
	 * fresh client starts its `lastSeq` here: nothing broadcast before it
	 * connected is a frame it missed, and without this baseline a socket that
	 * dropped before the first broadcast reconnected with `since=0`, which
	 * either replayed history from before the tab opened or forced a reload
	 * once seq 1 had been evicted.
	 */
	getBridgeSeq(): number {
		return this.bridgeSeq;
	}

	/**
	 * Broadcast a message to all connected web clients
	 */
	broadcastToAll(message: PushFrame, sparseBridgeMessage?: PushFrame): void {
		if (!this.getWebClients) return;
		this.deliver(this.stampForBridge(message, { kind: 'all' }, sparseBridgeMessage));
	}

	broadcastToBrowsers(message: PushFrame, sparseBridgeMessage?: PushFrame): void {
		if (!this.getWebClients) return;
		this.deliver(this.stampForBridge(message, { kind: 'browser' }, sparseBridgeMessage));
	}

	/**
	 * Broadcast a message to the clients admitted by the CLI secret only (see the `cli` scope), or
	 * to one audience of them: those that read queue changes, or the rest.
	 */
	broadcastToCliClients(message: PushFrame, audience?: CliAudience): void {
		if (!this.getWebClients) return;
		this.deliver(
			this.stampForBridge(message, audience ? { kind: 'cli', audience } : { kind: 'cli' })
		);
	}

	/** How many open clients the CLI secret or Federation peer grant admitted are in each audience. */
	getCliClientCounts(): Record<CliAudience, number> {
		const counts: Record<CliAudience, number> = { 'queue-changes': 0, 'whole-queue': 0 };
		if (!this.getWebClients) return counts;
		for (const client of this.getWebClients().values()) {
			if (
				client.socket.readyState !== WebSocket.OPEN ||
				(client.cliAuthenticated !== true && client.federationPeer !== true)
			) {
				continue;
			}
			counts[cliAudienceOf(client.readsQueueChanges === true)] += 1;
		}
		return counts;
	}

	/**
	 * Broadcast a message to clients subscribed to a specific session
	 */
	broadcastToSession(sessionId: string, message: PushFrame): void {
		if (!this.getWebClients) return;
		this.deliver(this.stampForBridge(message, { kind: 'session', sessionId }));
	}

	/** Deliver private session traffic only to authorized subscribers of that session. */
	broadcastToSubscribers(sessionId: string, message: PushFrame): boolean {
		if (!this.getWebClients) return false;
		return this.deliver(this.stampForBridge(message, { kind: 'subscribers', sessionId }));
	}

	/** To the session's subscribers with no CLI or Federation admission (`typed-subscribers`). */
	broadcastToTypedSubscribers(sessionId: string, message: PushFrame): void {
		if (!this.getWebClients) return;
		this.deliver(this.stampForBridge(message, { kind: 'typed-subscribers', sessionId }));
	}

	/** A bridge client may read or answer a private session request only while subscribed. */
	isClientSubscribed(clientId: string, sessionId: string): boolean {
		const client = this.getWebClients?.().get(clientId);
		return (
			client?.socket.readyState === WebSocket.OPEN &&
			client.isAuthorized?.() !== false &&
			client.subscribedSessionId === sessionId
		);
	}

	/**
	 * Broadcast a notification event to all connected web clients
	 */
	broadcastNotificationEvent(event: NotificationEvent): void {
		this.broadcastToAll({
			type: 'notification_event',
			...event,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast a session state change to all connected web clients
	 * Called when any session's state changes (idle, busy, error, connecting)
	 */
	broadcastSessionStateChange(
		sessionId: string,
		state: string,
		additionalData?: {
			name?: string;
			toolType?: string;
			inputMode?: string;
			cwd?: string;
			cliActivity?: CliActivity;
		}
	): void {
		this.broadcastToAll({
			type: 'session_state_change',
			sessionId,
			state,
			...additionalData,
			timestamp: Date.now(),
		});

		// Trigger notification events on state transitions
		if (state === 'idle') {
			this.broadcastNotificationEvent({
				eventType: 'agent_complete',
				sessionId,
				sessionName: additionalData?.name ?? sessionId,
				message: 'Agent finished processing',
				severity: 'info',
			});
		} else if (state === 'error') {
			this.broadcastNotificationEvent({
				eventType: 'agent_error',
				sessionId,
				sessionName: additionalData?.name ?? sessionId,
				message: 'Agent encountered an error',
				severity: 'error',
			});
		}
	}

	/**
	 * Broadcast when a session is added
	 */
	broadcastSessionAdded(session: SessionBroadcastData): void {
		this.broadcastToAll({
			type: 'session_added',
			session,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast when a session is removed
	 */
	broadcastSessionRemoved(sessionId: string): void {
		this.broadcastToAll({
			type: 'session_removed',
			sessionId,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast the full sessions list to all connected web clients
	 * Used for initial sync or bulk updates
	 */
	broadcastSessionsList(sessions: SessionBroadcastData[]): void {
		this.broadcastToAll({
			type: 'sessions_list',
			sessions,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast active session change to all connected web clients
	 * Called when the user switches sessions in the desktop app
	 */
	broadcastActiveSessionChange(sessionId: string): void {
		this.broadcastToAll({
			type: 'active_session_changed',
			sessionId,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast tab inventory to all connected web clients.
	 * `activeTabChanged` is true only for an explicit desktop selection, not for
	 * lifecycle replacements such as closing the active tab.
	 */
	broadcastTabsChange(
		sessionId: string,
		aiTabs: AITabData[],
		activeTabId: string,
		activeTabChanged = false
	): void {
		this.broadcastToAll({
			type: 'tabs_changed',
			sessionId,
			aiTabs,
			activeTabId,
			activeTabChanged,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast the tabs of the agents `read` returns to every client but a web-desktop window
	 * (`broadcastStoredTabChanges()`). With no such client open or resumable it reads nothing and
	 * records the skip, so a client back too late starts from a fresh snapshot.
	 */
	broadcastStoredTabs(
		read: () => ReadonlyArray<{
			id: string;
			aiTabs?: AITabData[];
			activeTabId?: string;
		}>
	): void {
		if (!this.getWebClients) return;
		const scope: BridgeScope = { kind: 'non-bridge' };
		if (!this.hasNonBridgeClients()) {
			this.recordSkippedBroadcast(scope.kind);
			return;
		}
		for (const session of read()) {
			this.deliver(
				this.stampForBridge(
					{
						type: 'tabs_changed',
						sessionId: session.id,
						aiTabs: session.aiTabs ?? [],
						activeTabId: session.activeTabId ?? '',
						activeTabChanged: false,
						timestamp: Date.now(),
					},
					scope
				)
			);
		}
	}

	/**
	 * Broadcast theme change to all connected web clients
	 * Called when the user changes the theme in the desktop app
	 */
	broadcastThemeChange(theme: Theme): void {
		this.broadcastToAll({
			type: 'theme',
			theme,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast Bionify reading-mode changes to all connected web clients
	 * Called when the user toggles the global reading-mode setting in the desktop app
	 */
	broadcastBionifyReadingModeChange(enabled: boolean): void {
		this.broadcastToAll({
			type: 'bionify_reading_mode',
			enabled,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast custom commands update to all connected web clients
	 * Called when the user modifies custom AI commands in the desktop app
	 */
	broadcastCustomCommands(commands: CustomAICommand[]): void {
		this.broadcastToAll({
			type: 'custom_commands',
			commands,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast settings change to all connected web clients
	 * Called when a setting is modified (from web or desktop)
	 */
	broadcastSettingsChanged(settings: WebSettings): void {
		this.broadcastToAll({
			type: 'settings_changed',
			settings,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast groups change to all connected web clients
	 * Called when groups are created, renamed, deleted, or sessions are moved
	 */
	broadcastGroupsChanged(groups: GroupData[]): void {
		this.broadcastToAll({
			type: 'groups_changed',
			groups,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast AutoRun state to all connected web clients
	 * Called when batch processing starts, progresses, or stops
	 */
	broadcastAutoRunState(sessionId: string, state: AutoRunState | null): void {
		logger.info(
			`[AutoRun Broadcast] sessionId=${sessionId}, isRunning=${state?.isRunning}, tasks=${state?.completedTasks}/${state?.totalTasks}`,
			LOG_CONTEXT
		);
		this.broadcastToAll({
			type: 'autorun_state',
			sessionId,
			state,
			timestamp: Date.now(),
		});

		// Detect transitions for notification events
		const previous = this.previousAutoRunStates.get(sessionId);
		if (state) {
			// Detect autorun_complete: running → not running
			if (previous?.running && !state.isRunning) {
				this.broadcastNotificationEvent({
					eventType: 'autorun_complete',
					sessionId,
					sessionName: sessionId,
					message: `Auto Run finished (${state.completedTasks}/${state.totalTasks} tasks)`,
					severity: 'info',
				});
			}

			// Detect autorun_task_complete: completedTasks increased
			if (previous && state.completedTasks > previous.completedTasks) {
				this.broadcastNotificationEvent({
					eventType: 'autorun_task_complete',
					sessionId,
					sessionName: sessionId,
					message: `Task ${state.completedTasks}/${state.totalTasks} completed`,
					severity: 'info',
				});
			}

			// Update previous state
			this.previousAutoRunStates.set(sessionId, {
				running: state.isRunning,
				completedTasks: state.completedTasks,
			});
		} else {
			// State cleared - remove tracking
			this.previousAutoRunStates.delete(sessionId);
		}
	}

	/**
	 * Broadcast Auto Run documents changed to all connected web clients
	 * Called when Auto Run documents are added, removed, or modified
	 */
	broadcastAutoRunDocsChanged(sessionId: string, documents: AutoRunDocument[]): void {
		this.broadcastToAll({
			type: 'autorun_docs_changed',
			sessionId,
			documents,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast user input to web clients subscribed to a session
	 * Called when a command is sent from the desktop app so web clients stay in sync
	 */
	broadcastUserInput(sessionId: string, command: string, inputMode: 'ai' | 'terminal'): void {
		this.broadcastToSession(sessionId, {
			type: 'user_input',
			sessionId,
			command,
			inputMode,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast session live status change
	 * Called when a session is marked as live (visible in web interface)
	 */
	broadcastSessionLive(sessionId: string, agentSessionId?: string): void {
		this.broadcastToAll({
			type: 'session_live',
			sessionId,
			agentSessionId,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast session offline status change
	 * Called when a session is marked as offline (no longer visible in web interface)
	 */
	broadcastSessionOffline(sessionId: string): void {
		this.broadcastToAll({
			type: 'session_offline',
			sessionId,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast a group chat message to all connected web clients
	 */
	broadcastGroupChatMessage(chatId: string, message: GroupChatMessage): void {
		this.broadcastToAll({
			type: 'group_chat_message',
			chatId,
			message,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast a group chat state change to all connected web clients
	 */
	broadcastGroupChatStateChange(chatId: string, state: Partial<GroupChatState>): void {
		this.broadcastToAll({
			type: 'group_chat_state_change',
			chatId,
			...state,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast context operation progress to all connected web clients
	 */
	broadcastContextOperationProgress(sessionId: string, operation: string, progress: number): void {
		this.broadcastToAll({
			type: 'context_operation_progress',
			sessionId,
			operation,
			progress,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast context operation completion to all connected web clients
	 */
	broadcastContextOperationComplete(sessionId: string, operation: string, success: boolean): void {
		this.broadcastToAll({
			type: 'context_operation_complete',
			sessionId,
			operation,
			success,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast a Cue activity event to all connected web clients
	 */
	broadcastCueActivity(entry: CueActivityEntry): void {
		this.broadcastToAll({
			type: 'cue_activity_event',
			entry,
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast a tool execution event for the thinking stream
	 */
	broadcastToolEvent(
		sessionId: string,
		tabId: string,
		toolLog: {
			id: string;
			timestamp: number;
			source: 'tool';
			text: string;
			metadata?: {
				toolState?: {
					name: string;
					status: 'running' | 'completed' | 'error';
					input?: Record<string, unknown>;
				};
				parentToolUseId?: string;
			};
		}
	): void {
		// Only send tool events to clients explicitly subscribed to this session.
		// Unlike broadcastToSession, this excludes unsubscribed clients (e.g., dashboard/overview)
		// to avoid unnecessary fan-out of high-volume, potentially sensitive tool data.
		// Stamped like every other frame, so a tool event lost to a dropped socket
		// is replayed on resume instead of silently vanishing from the stream.
		if (!this.getWebClients) return;
		this.deliver(
			this.stampForBridge(
				{ type: 'tool_event', sessionId, tabId, toolLog, timestamp: Date.now() },
				{ kind: 'subscribers', sessionId }
			)
		);
	}

	/**
	 * Broadcast a coalesced chunk of live reasoning, for clients that do not read
	 * the `process:thinking-chunk` bridge event. Subscribers only, for the reasons
	 * given in {@link broadcastToolEvent}.
	 *
	 * `answer: true` marks partial answer text rather than reasoning. That text
	 * arrives again, complete, as `session_output`.
	 */
	broadcastThinkingChunk(sessionId: string, tabId: string, data: string, answer = false): void {
		this.broadcastToSubscribers(sessionId, {
			type: 'thinking_chunk',
			sessionId,
			tabId,
			data,
			...(answer ? { answer: true } : {}),
			timestamp: Date.now(),
		});
	}

	/**
	 * Broadcast Cue subscriptions changed to all connected web clients
	 */
	broadcastCueSubscriptionsChanged(subscriptions: CueSubscriptionInfo[]): void {
		this.broadcastToAll({
			type: 'cue_subscriptions_changed',
			subscriptions,
			timestamp: Date.now(),
		});
	}
}
