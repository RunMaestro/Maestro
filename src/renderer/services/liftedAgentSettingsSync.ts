/**
 * Federation settings sync, the driver: every hosted agent's settings follow its host, and a
 * change made here reaches the host, which broadcasts it to every conductor.
 *
 * The host owns a hosted agent's settings (`lift-settings-sync.ts`). The peer mirror loads its
 * agents on connect and folds in every change the host broadcasts afterwards; this driver watches
 * the mirror and the two local copies a conductor can edit:
 *
 * - The pointer a lift left (`sessionStore`). Edit Agent, the bookmark, and `maestro-cli
 *   update-agent` (through the remote config handler) still edit it. A change made there is sent;
 *   a change made on the host is written onto it.
 * - Pending edits on a mirrored agent (`hostedAgentSettingsStore.pending`), saved by the mirror's
 *   former settings editor (removed with the separate hosted-agent view). Edits already stored
 *   still go out at once when the peer is connected, and wait for it otherwise.
 *
 * A field both sides changed, or one that differs on the first sync of an agent, is a conflict:
 * nothing moves until the person picks the host's value, theirs, or a merge
 * (`FederationSettingsConflictsModal`, `maestro-cli federation conflicts`). A host that refuses a
 * change keeps its value, and it comes back here with a toast. A peer that is down holds every
 * change for later; the connection coming back runs the sync again. A connected host that does
 * not answer (its window is gone or stuck) is asked the same thing again only after a wait that
 * doubles each time, not on every mirror refresh: each ask holds one of its renderer callbacks.
 *
 * One writer: only the lifecycle owner runs it (`useLiftedAgentSettingsSync`). The pointer's
 * agreed state (the baseline) is kept per agent in this window's local storage.
 */

import { useSettingsStore } from '../stores/settingsStore';
import {
	applyLiftSyncPull,
	buildLiftPeerIdMap,
	describeFederationFields,
	fromStored,
	hostEnvUnknown,
	isUnreadHostEnv,
	liftSyncAgentValues,
	liftSyncPendingIds,
	overlaySyncValues,
	planLiftedSettingsSync,
	readLiftSyncBaseline,
	settleLiftSyncBaseline,
	type LiftPeerIdMap,
	type LiftSyncBaseline,
	type LiftSyncEcho,
	type LiftSyncPlan,
	type LiftSyncPush,
} from '../../shared/maestro-lib/agents/lift-settings-sync';
import { peerOfHostedPointer, readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import {
	hostReportIsCurrent,
	mirrorKey,
	type MirroredPeer,
	type MirroredPeerAddress,
} from '../../shared/maestro-lib/client/peer-mirror';
import type { ClientErrorCode } from '../../shared/maestro-lib/client/types';
import type {
	FederationWindowReply,
	FederationWindowRequest,
	HostedSettingsConflictSummary,
} from '../../shared/federationCommands';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { Session } from '../types';
import { useSessionStore, updateSessionWith } from '../stores/sessionStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import {
	useHostedAgentSettingsStore,
	type PendingHostedEdit,
} from '../stores/hostedAgentSettingsStore';
import { notifyToast } from '../stores/notificationStore';
import { safeStorageGet, safeStorageSet } from '../utils/safeLocalStorage';
import { callMirroredAgentAction, type MirroredActionAnswer } from './peerMirror';
import { linkedStationRemoteId, useFederationStationStore } from './federationStations';

const STORAGE_KEY = 'maestro:federation:lifted-settings-baseline:v1';
/** Coalesces a burst of store changes (a modal saving many fields) into one pass. */
const RUN_DELAY_MS = 250;
/** How long a sent value may take to come back in the host's record before the host's wins. */
const ECHO_WAIT_MS = 30_000;
/** Failures that say nothing about the value: the change is sent again once the peer is back. */
const TRANSIENT_CODES: ReadonlySet<ClientErrorCode> = new Set([
	'host-unavailable',
	'host-lost',
	'timeout',
	'unauthorized',
]);
/** The first wait before a host that did not answer is sent the same pushes again. */
const HOLD_BASE_MS = 30_000;
/** The longest wait: a host that recovers takes its held change within this. */
const HOLD_MAX_MS = 5 * 60_000;

/** Pushes a transient failure stopped: sent again unchanged only once `until` passes. */
interface PushHold {
	signature: string;
	attempt: number;
	until: number;
}

type FailedAnswer = Extract<MirroredActionAnswer, { ok: false }>;

/** The baselines of the running sync, so a field's pending state reads what the sync agreed. */
let liveBaselines: Map<string, LiftSyncBaseline> | undefined;

function loadBaselines(): Map<string, LiftSyncBaseline> {
	const map = new Map<string, LiftSyncBaseline>();
	const raw = safeStorageGet(STORAGE_KEY);
	if (!raw) return map;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object') return map;
		for (const [agentId, value] of Object.entries(parsed as Record<string, unknown>)) {
			const baseline = readLiftSyncBaseline(value);
			if (baseline) map.set(agentId, baseline);
		}
	} catch {
		// A damaged entry only costs the baseline: the next pass compares the two records afresh.
	}
	return map;
}

function saveBaselines(map: Map<string, LiftSyncBaseline>): void {
	safeStorageSet(STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
}

/** A failure the sync should retry later, rather than give the host's value back. */
function isTransient(answer: FailedAnswer): boolean {
	// No code: the IPC call itself failed, so the host never saw it.
	return answer.code === undefined || TRANSIENT_CODES.has(answer.code);
}

/** The pushed field ids the host applied before it refused the rest of an `update-agent`. */
function appliedIds(push: LiftSyncPush, answer: FailedAnswer): string[] {
	return (answer.appliedFields ?? []).flatMap((field) => push.fieldIds?.[field] ?? []);
}

/** The field ids a pull writes, in the ids the plan uses. */
function pulledIds(plan: LiftSyncPlan): string[] {
	return [
		...Object.keys(plan.pull.agent),
		...Object.keys(plan.pull.env).map((key) => `env:${key}`),
		...Object.entries(plan.pull.tabs).flatMap(([tabId, fields]) =>
			Object.keys(fields).map((field) => `tab:${tabId}:${field}`)
		),
	];
}

/**
 * Resolution keys settled by this sync pass: pushed fields the host answered,
 * pulled fields (including tab metadata) not still awaiting a push, and
 * fields compared and found equal. A pick for a field the planner could not
 * compare (a secret env key the host does not hold) stays for when it can.
 */
function settledResolutionIds(plan: LiftSyncPlan, outcomeSettled: readonly string[]): string[] {
	return [...outcomeSettled, ...pulledIds(plan).filter((id) => !(id in plan.pushed)), ...plan.same];
}

/** Keep linked settings keys disjoint from legacy peer:agent keys, even for arbitrary labels. */
function settingsTargetKey(peerId: string, agentId: string, remoteId?: string): string {
	return remoteId
		? `station/${encodeURIComponent(remoteId)}/${encodeURIComponent(agentId)}`
		: mirrorKey(peerId, agentId);
}

interface ConnectedSettingsTarget {
	peer: MirroredPeer;
	host: AgentRecord;
	remoteId?: string;
}

/** Match a queued edit to an authoritative report for its exact station. */
function connectedHostAgent(
	peers: Readonly<Record<string, MirroredPeer>>,
	key: string
): ConnectedSettingsTarget | undefined {
	const links = useFederationStationStore.getState().links;
	for (const peer of Object.values(peers)) {
		if (peer.connection !== 'connected') continue;
		const exact = peer.agents.find(
			(agent) => settingsTargetKey(peer.peerId, agent.id, peer.remoteId) === key
		);
		if (exact) {
			return hostReportIsCurrent(peer) ? { peer, host: exact, remoteId: peer.remoteId } : undefined;
		}
		// Old label-keyed edits carry no proof of ownership when a station claims that label.
		if (
			links.some(
				(link) => link.linked && (link.remoteId === peer.remoteId || link.peerId === peer.peerId)
			)
		) {
			continue;
		}
		const host = peer.agents.find((agent) => settingsTargetKey(peer.peerId, agent.id) === key);
		if (host) return { peer, host };
	}
	return undefined;
}

/**
 * How this machine's agents name the agents of one host: every local agent lifted to `peerId`,
 * and the agents its mirror holds. Peer rows on a pointer are compared and sent through it.
 */
export function liftPeerIdMapFor(peerId: string): LiftPeerIdMap {
	const peer = usePeerMirrorStore.getState().peers[peerId];
	return buildLiftPeerIdMap(
		useSessionStore.getState().sessions as unknown as AgentRecord[],
		peerId,
		(peer?.agents ?? []).map((agent) => agent.id)
	);
}

/** The sync field ids of one hosted agent that wait: on the host (pending) or on a person. */
export interface HostedFieldState {
	pendingIds: string[];
	conflictIds: string[];
}

/**
 * What waits for one hosted agent (`mirrorKey()` of its host agent): the edits this machine made
 * that the host has not taken, and the fields in conflict. The settings badge and `maestro-cli
 * show agent --json` both read this.
 */
export function hostedFieldState(peerId: string, agentId: string): HostedFieldState {
	const key = mirrorKey(peerId, agentId);
	const store = useHostedAgentSettingsStore.getState();
	const resolved = store.resolutions[key] ?? {};
	const conflictIds = (store.conflicts[key]?.conflicts ?? [])
		.map((conflict) => conflict.id)
		.filter((id) => !resolved[id]);
	const pointer = liftedPointerFor(peerId, agentId);
	if (pointer) {
		const baseline = (liveBaselines ?? loadBaselines()).get(pointer.id);
		const pendingIds = liftSyncPendingIds(
			pointer as unknown as AgentRecord,
			baseline,
			liftPeerIdMapFor(peerId)
		).filter((id) => !conflictIds.includes(id));
		return { pendingIds, conflictIds };
	}
	return { pendingIds: Object.keys(store.pending[key]?.values ?? {}), conflictIds };
}

/** The lifted local agent that points at a host agent, if this machine holds one. */
export function liftedPointerFor(peerId: string, agentId: string): Session | undefined {
	return useSessionStore.getState().sessions.find((session) => {
		const pointer = readLiftedTo(session.liftedTo);
		return pointer?.peer === peerId && pointer.agentId === agentId;
	});
}

let scheduleSync: (() => void) | undefined;

/** Run a sync pass soon (after a resolution or a save). A no-op while the sync is not running. */
export function requestHostedSettingsSync(): void {
	scheduleSync?.();
}

/** The conflicts waiting for a person, as the CLI and the modal list them. */
export function listHostedSettingsConflicts(): HostedSettingsConflictSummary[] {
	const { conflicts, resolutions } = useHostedAgentSettingsStore.getState();
	return Object.entries(conflicts).map(([key, set]) => ({
		agent: key,
		peerId: set.peerId,
		agentId: set.agentId,
		agentName: set.agentName,
		// A field already settled here is no longer asked about; the next pass sends it.
		conflicts: set.conflicts.filter((conflict) => !resolutions[key]?.[conflict.id]),
	}));
}

/** `peer:agentId` (a `mirrorKey()`) back to its two parts, or undefined when it is not one. */
function parseMirrorKey(key: string): { peerId: string; agentId: string } | undefined {
	// An agent id holds no colon; a peer id might.
	const at = key.lastIndexOf(':');
	if (at <= 0 || at === key.length - 1) return undefined;
	return { peerId: key.slice(0, at), agentId: key.slice(at + 1) };
}

/**
 * Answer `maestro-cli federation conflicts|resolve` and the field states `show agent` reads
 * (asked by main through the window). A
 * resolution is the one the modal's buttons record, so the next sync pass carries it out.
 */
export function answerHostedSettingsRequest(
	request: Extract<FederationWindowRequest, { action: 'list' | 'resolve' | 'fields' }>
): FederationWindowReply {
	if (request.action === 'fields') {
		const target = parseMirrorKey(request.agent);
		if (!target) {
			return {
				success: false,
				error: `Name the hosted agent as peer:agent, not "${request.agent}".`,
			};
		}
		return {
			success: true,
			fields: describeFederationFields(hostedFieldState(target.peerId, target.agentId)),
		};
	}
	if (request.action === 'resolve') {
		const store = useHostedAgentSettingsStore.getState();
		const set = store.conflicts[request.agent];
		if (!set) {
			return { success: false, error: `No settings conflict for ${request.agent}.` };
		}
		const conflict = set.conflicts.find((entry) => entry.id === request.field);
		if (!conflict) {
			const fields = set.conflicts.map((entry) => entry.id).join(', ');
			return {
				success: false,
				error: `${request.agent} has no conflict on "${request.field}". Fields waiting: ${fields}.`,
			};
		}
		if (request.resolution.take === 'value' && !conflict.mergeable) {
			return {
				success: false,
				error: `${conflict.label} is not free text: take host or local instead.`,
			};
		}
		store.resolve(request.agent, request.field, request.resolution);
		requestHostedSettingsSync();
	}
	return { success: true, conflicts: listHostedSettingsConflicts() };
}

/**
 * Start syncing every hosted agent this machine edits. Answers the stop function. Call once, in
 * the window that owns app-wide side effects.
 */
export function startLiftedAgentSettingsSync(): () => void {
	const baselines = loadBaselines();
	liveBaselines = baselines;
	const awaiting = new Map<string, Record<string, LiftSyncEcho>>();
	const inFlight = new Set<string>();
	const pointersInFlight = new Set<string>();
	/** Conflict ids already announced per target, so a toast is raised once per new conflict. */
	const announced = new Map<string, Set<string>>();
	/** Per target, the pushes a host did not answer, so a mirror refresh does not resend them. */
	const holds = new Map<string, PushHold>();
	let rerun = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const laterTimers = new Set<ReturnType<typeof setTimeout>>();
	let disposed = false;

	const schedule = () => {
		if (disposed || timer) return;
		timer = setTimeout(() => {
			timer = undefined;
			runAll();
		}, RUN_DELAY_MS);
	};
	scheduleSync = schedule;

	/** Run a pass after `ms` (an echo wait or a hold ends). */
	const scheduleLater = (ms: number) => {
		const laterTimer = setTimeout(() => {
			laterTimers.delete(laterTimer);
			schedule();
		}, ms);
		laterTimers.add(laterTimer);
	};

	const runAll = () => {
		const { sessions, sessionsReadOk } = useSessionStore.getState();
		// Before the registry is read, an empty list is not "no lifted agents".
		if (disposed || !sessionsReadOk) return;
		// Hosted agents switched off: each works as its SSH agent, so nothing is sent to a host.
		if (useSettingsStore.getState().federationHostedAgents !== true) return;
		const peers = usePeerMirrorStore.getState().peers;
		const reports = Object.values(peers);
		const links = useFederationStationStore.getState().links;
		const hosted = useHostedAgentSettingsStore.getState();
		const targets = new Set<string>();
		const lifted = new Set<string>();
		for (const session of sessions) {
			const pointer = readLiftedTo(session.liftedTo);
			if (!pointer) continue;
			lifted.add(session.id);
			const remoteId = linkedStationRemoteId(pointer, links, reports);
			if (remoteId === null) continue;
			const peer = peerOfHostedPointer(pointer, peers, remoteId);
			const key = settingsTargetKey(peer?.peerId ?? pointer.peer, pointer.agentId, remoteId);
			targets.add(key);
			if (inFlight.has(key) || pointersInFlight.has(session.id)) {
				rerun = true;
				continue;
			}
			if (peer?.connection !== 'connected') {
				// A link that drops and comes back sends what it holds at once.
				holds.delete(key);
				continue;
			}
			if (remoteId && !hostReportIsCurrent(peer)) continue;
			const host = peer.agents.find((agent) => agent.id === pointer.agentId);
			if (host) void syncPointer(key, session, peer, host, remoteId);
		}
		for (const [key, edit] of Object.entries(hosted.pending)) {
			if (targets.has(key)) continue;
			targets.add(key);
			if (inFlight.has(key)) {
				rerun = true;
				continue;
			}
			const found = connectedHostAgent(peers, key);
			if (found) void syncPending(key, found, edit);
			else holds.delete(key);
		}
		for (const key of [...holds.keys()]) {
			if (!targets.has(key)) holds.delete(key);
		}
		// Conflicts of an agent nothing here edits any more have nothing left to settle.
		for (const key of Object.keys(hosted.conflicts)) {
			if (!targets.has(key)) hosted.setConflicts(key, null);
		}
		for (const [key, resolutions] of Object.entries(hosted.resolutions)) {
			if (!targets.has(key) && !inFlight.has(key)) {
				hosted.clearResolutions(key, Object.keys(resolutions));
			}
		}
		let pruned = false;
		for (const agentId of [...baselines.keys()]) {
			if (lifted.has(agentId)) continue;
			baselines.delete(agentId);
			pruned = true;
		}
		if (pruned) saveBaselines(baselines);
	};

	const reportConflicts = (
		key: string,
		peerId: string,
		host: AgentRecord,
		plan: LiftSyncPlan,
		remoteId?: string
	) => {
		const store = useHostedAgentSettingsStore.getState();
		store.setConflicts(
			key,
			plan.conflicts.length > 0
				? { peerId, remoteId, agentId: host.id, agentName: host.name, conflicts: plan.conflicts }
				: null
		);
		const seen = announced.get(key) ?? new Set<string>();
		const fresh = plan.conflicts.filter((conflict) => !seen.has(conflict.id));
		announced.set(key, new Set(plan.conflicts.map((conflict) => conflict.id)));
		if (fresh.length === 0) return;
		const firstSync = fresh.every((conflict) => conflict.firstSync);
		notifyToast({
			color: 'yellow',
			title: `${host.name}: settings differ from ${peerId}`,
			message: `${fresh.map((conflict) => conflict.label).join(', ')} ${
				firstSync ? 'differ from the host.' : 'changed here and on the host.'
			} Click to choose which to keep.`,
			onClick: () => useHostedAgentSettingsStore.getState().setConflictsOpen(true),
		});
	};

	const syncPointer = async (
		key: string,
		session: Session,
		{ peerId, hostKind, takesRunSettings }: MirroredPeer,
		host: AgentRecord,
		remoteId?: string
	): Promise<void> => {
		inFlight.add(key);
		pointersInFlight.add(session.id);
		let again = false;
		try {
			const now = Date.now();
			const echoes = liveEchoes(key, now);
			const resolutions = useHostedAgentSettingsStore.getState().resolutions[key];
			// The pointer names peers by this machine's ids; the host's ids are compared and sent.
			const peerIds = liftPeerIdMapFor(peerId);
			const plan = planLiftedSettingsSync({
				local: session as unknown as AgentRecord,
				host,
				peerIds,
				baseline: baselines.get(session.id),
				awaiting: echoes,
				resolutions,
				envUnknown: hostEnvUnknown(hostKind, host),
				hostTakesRunSettings: takesRunSettings,
				now,
			});
			reportConflicts(key, peerId, host, plan, remoteId);
			if (plan.pulls) {
				updateSessionWith(
					session.id,
					(current) =>
						applyLiftSyncPull(
							current as unknown as AgentRecord,
							plan.pull,
							peerIds
						) as unknown as Session
				);
			}
			const outcome = await sendPushes(
				key,
				session.name,
				peerId,
				host.id,
				plan,
				echoes,
				remoteId ? { remoteId } : peerId
			);
			again = outcome.refused;
			// A merged value is pulled AND pushed: its pick stays until the host has taken it.
			const settled = settledResolutionIds(plan, outcome.settledIds);
			useHostedAgentSettingsStore.getState().clearResolutions(key, settled);
			baselines.set(session.id, outcome.baseline);
			awaiting.set(key, echoes);
			saveBaselines(baselines);
		} finally {
			inFlight.delete(key);
			pointersInFlight.delete(session.id);
			if (again || rerun) {
				rerun = false;
				schedule();
			}
		}
	};

	const syncPending = async (
		key: string,
		{ peer, host, remoteId }: ConnectedSettingsTarget,
		edit: PendingHostedEdit
	): Promise<void> => {
		inFlight.add(key);
		let again = false;
		try {
			const resolutions = useHostedAgentSettingsStore.getState().resolutions[key];
			const envUnknown = hostEnvUnknown(peer.hostKind, host);
			const plan = planLiftedSettingsSync({
				local: overlaySyncValues(host, edit.values),
				host,
				baseline: { values: edit.base, envKeys: edit.envKeys },
				resolutions,
				envUnknown,
				hostTakesRunSettings: peer.takesRunSettings,
				now: Date.now(),
			});
			reportConflicts(key, peer.peerId, host, plan, remoteId);
			const outcome = await sendPushes(
				key,
				host.name,
				peer.peerId,
				host.id,
				plan,
				{},
				remoteId ? { remoteId } : peer.peerId
			);
			again = outcome.refused;
			// What the host took, refused, or already holds is no pending edit any more.
			const done = new Set(settledResolutionIds(plan, outcome.settledIds));
			const hostValues = liftSyncAgentValues(host);
			for (const id of Object.keys(edit.values)) {
				if (isUnreadHostEnv(id, host, envUnknown)) continue;
				if (fromStored(edit.values[id]) === hostValues[id]) done.add(id);
			}
			const store = useHostedAgentSettingsStore.getState();
			store.clearResolutions(key, [...done]);
			const current = store.pending[key];
			if (current) {
				const values = { ...current.values };
				const base = { ...current.base };
				for (const id of done) {
					// An edit made again while this pass ran is newer than what it sent: keep it.
					if (values[id] !== edit.values[id]) continue;
					delete values[id];
					delete base[id];
				}
				store.setPending(key, { values, base, envKeys: current.envKeys });
			}
		} finally {
			inFlight.delete(key);
			if (again || rerun) {
				rerun = false;
				schedule();
			}
		}
	};

	const liveEchoes = (key: string, now: number): Record<string, LiftSyncEcho> =>
		Object.fromEntries(
			Object.entries(awaiting.get(key) ?? {}).filter(([, echo]) => echo.until > now)
		);

	/**
	 * Run the plan's host calls in order; stop at the first one the peer could not take. Calls a
	 * host did not answer are held under `key`: the same calls go again only once the hold ends.
	 */
	const sendPushes = async (
		key: string,
		agentName: string,
		peerId: string,
		hostAgentId: string,
		plan: LiftSyncPlan,
		echoes: Record<string, LiftSyncEcho>,
		address: MirroredPeerAddress = peerId
	): Promise<{ baseline: LiftSyncBaseline; refused: boolean; settledIds: string[] }> => {
		let baseline = plan.baseline;
		let refused = false;
		const settledIds: string[] = [];
		const signatureFrom = (index: number) =>
			JSON.stringify(plan.pushes.slice(index).map((push) => push.action));
		const hold = holds.get(key);
		if (hold && hold.signature === signatureFrom(0) && Date.now() < hold.until) {
			return { baseline, refused, settledIds };
		}
		holds.delete(key);
		const expect = (ids: readonly string[]) => {
			const until = Date.now() + ECHO_WAIT_MS;
			for (const id of ids) {
				const entry = plan.pushed[id];
				if (entry) echoes[id] = { before: entry.host, until };
			}
			// If the host's record never changes, the wait ends and the host's value is read again.
			if (ids.length > 0) scheduleLater(ECHO_WAIT_MS + RUN_DELAY_MS);
		};
		for (const [index, push] of plan.pushes.entries()) {
			if (typeof address !== 'string') {
				const peer = Object.values(usePeerMirrorStore.getState().peers).find(
					(candidate) => candidate.remoteId === address.remoteId
				);
				if (
					!peer ||
					!hostReportIsCurrent(peer) ||
					!peer.agents.some((agent) => agent.id === hostAgentId)
				)
					break;
			}
			const answer = await callMirroredAgentAction(address, hostAgentId, push.action);
			if (!answer) break;
			if (answer.ok) {
				baseline = settleLiftSyncBaseline(plan, baseline, push.ids);
				settledIds.push(...push.ids);
				expect(push.ids);
				if (answer.result.kind === 'update-agent' && answer.result.notices?.length) {
					notifyToast({
						color: 'yellow',
						title: `${agentName} changed on ${peerId}`,
						message: answer.result.notices.join('\n'),
					});
				}
				continue;
			}
			if (isTransient(answer)) {
				// The host may be back on the next refresh, or stuck for hours: wait longer each time
				// the same calls go unanswered, so a stuck host is not asked every few seconds.
				const signature = signatureFrom(index);
				const attempt = hold?.signature === signature ? hold.attempt + 1 : 0;
				const wait = Math.min(HOLD_MAX_MS, HOLD_BASE_MS * 2 ** attempt);
				holds.set(key, { signature, attempt, until: Date.now() + wait });
				scheduleLater(wait + RUN_DELAY_MS);
				break;
			}
			// Refused: every pushed field settles at the value sent, so next pass the host's value
			// reads as the change and comes back here. What the host did apply waits for its echo.
			refused = true;
			baseline = settleLiftSyncBaseline(plan, baseline, push.ids);
			settledIds.push(...push.ids);
			expect(appliedIds(push, answer));
			notifyToast({
				color: 'red',
				title: `${agentName}: host kept its settings`,
				message: `${answer.error} The agent shows the host's value again.`,
			});
		}
		return { baseline, refused, settledIds };
	};

	const offSessions = useSessionStore.subscribe((state, previous) => {
		if (state.sessions !== previous.sessions || state.sessionsReadOk !== previous.sessionsReadOk) {
			schedule();
		}
	});
	const offPeers = usePeerMirrorStore.subscribe((state, previous) => {
		if (state.peers !== previous.peers) schedule();
	});
	const offLinks = useFederationStationStore.subscribe(schedule);
	const offSettings = useSettingsStore.subscribe((state, previous) => {
		if (state.federationHostedAgents !== previous.federationHostedAgents) schedule();
	});
	const offHosted = useHostedAgentSettingsStore.subscribe((state, previous) => {
		if (state.pending !== previous.pending || state.resolutions !== previous.resolutions) {
			schedule();
		}
	});
	schedule();

	return () => {
		disposed = true;
		if (scheduleSync === schedule) scheduleSync = undefined;
		if (liveBaselines === baselines) liveBaselines = undefined;
		offSessions();
		offPeers();
		offLinks();
		offSettings();
		offHosted();
		if (timer) clearTimeout(timer);
		for (const laterTimer of laterTimers) clearTimeout(laterTimer);
		laterTimers.clear();
	};
}
