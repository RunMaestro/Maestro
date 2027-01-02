import type { ClosedTabTarget } from '../../shared/closedTabCommands';
/**
 * Where a hosted agent's AI work goes. A hosted agent draws and behaves like any agent (its Left
 * Bar record, kept in step by `startHostedAgentSync()`); the one difference is that a turn runs on
 * its Federation host instead of over SSH from here. The normal composer, Stop, and tab strip call
 * in here for a record with a `liftedTo` pointer:
 *
 * - `sendHostedTurn()`: the composer's send, with images and this tab's own model, effort,
 *   read-only, and save to History as the sender's `TurnOverrides`, and any context a merge or
 *   session recovery left for the turn. A busy tab queues on the host.
 * - `interruptHostedTurn()`: Stop (the pill, the shortcut, `maestro-cli interrupt`).
 * - `openHostedTab()`, `closeHostedTab()`, `renameHostedTab()`, `starHostedTab()`: the strip.
 * - `startHostedConversation()`: a new tab this machine built (Fork, Summarize & Continue).
 * - `updateHostedTab()`: a tab setting the host must hold before a turn starts (thinking).
 * - `settleHostedWizardTab()`: a wizard kept in this window hands its tab name and session to the host.
 * - `startHostedAutoRun()`, `controlHostedAutoRun()`: the Auto Run panel's Run, Stop, and pause
 *   choices. The host runs the loop; its progress draws here as this record's run
 *   (`hostedAgentSync.ts`).
 *
 * Every call goes through `services/peerMirror.ts` (`actOnMirroredAgent()`), which toasts a
 * failure and never queues here: a host that is down refuses at once.
 */

import { joinPath } from '../../shared/formatters';
import { goalVerifyCommandField } from '../../shared/goalDriven/goalVerification';
import {
	hostedPointer,
	peerOfHostedPointer,
	readLiftedTo,
	type LiftedToPointer,
} from '../../shared/maestro-lib/agents/lift-pointer';
import {
	hostReportIsCurrent,
	type MirroredPeer,
	type MirroredRemoteAddress,
} from '../../shared/maestro-lib/client/peer-mirror';
import { DEFAULT_TAB_DEFAULTS } from '../../shared/maestro-lib/agents/rules';
import { autoResumeFields } from '../../shared/maestro-lib/autorun/launch';
import { parseMaestroBuiltinCommand } from '../../shared/maestroBuiltinCommands';
import type { AutoRunControl, PeerAgentAction } from '../../shared/maestro-lib/client/peer-actions';
import type {
	TabPatch,
	TurnOverrides,
	TurnSendReceipt,
} from '../../shared/maestro-lib/client/types';
import type { AgentRecord, AITabRecord } from '../../shared/maestro-lib/store/records';
import type { BatchRunConfig } from '../../shared/types';
import type { SteeringCommandInput } from '../../shared/autoRunSteeringCommands';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { notifyToast } from '../stores/notificationStore';
import { useSettingsStore } from '../stores/settingsStore';
import {
	selectSessionById,
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../stores/sessionStore';
import type { AITab, LogEntry, ModalSaveOutcome, Session, UnifiedTabRef } from '../types';
import { mirrorTab } from '../utils/peerMirrorView';
import { sameImages, type HostTabEdit } from '../utils/hostedSession';
import { normalizeMessagePins, sameMessagePins, type MessagePin } from '../../shared/messagePins';
import { appendBlockToDraft } from '../utils/quoteSelection';
import { closeTab, focusAiTabInSession, insertAiTabAtUnifiedIndex } from '../utils/tabHelpers';
import { generateId } from '../utils/ids';
import { getRetryEntry } from '../stores/retryStore';
import { insertAfterActiveInUnifiedTabOrder } from '../utils/unifiedTabOrderUtils';
import {
	collectLeafTabRefs,
	normalizeTabGroups,
	removeLeafByTabRef,
	retargetLeafTab,
} from '../utils/panelLayout';
import {
	actOnMirroredAgent,
	actOnMirroredAgentQuietly,
	callMirroredAgentAction,
	interruptMirroredAgent,
	renameMirrorTab,
	reopenMirrorClosedTab,
	sendToMirroredTab,
	settleMirroredAnswer,
	steerMirrorAutoRun,
	type MirroredActionAnswer,
	type MirroredStopAnswer,
	type MirrorSteeringAnswer,
} from './peerMirror';
import { requestTabAutoNameForMessage } from './tabAutoNaming';
import { linkedStationRemoteId } from './federationStations';
import {
	hostedTranscriptBaseline,
	watchHostedHistoryCommand,
	watchHostedTurnSynopsis,
} from './historyEntryToast';
import type { ConsultChain } from '../../shared/consultBudget';
import { sentFromFields } from './thisComputer';

export interface HostedTarget {
	peerId: string;
	agentId: string;
	/** Use the row's exact SSH remote for station-bound actions. */
	address?: MirroredRemoteAddress;
	/** Pin operations that use host tab IDs to the SSH remote that supplied them. */
	tabPeer: MirroredRemoteAddress | '';
	/** The host's record, when the mirror holds it. */
	agent?: AgentRecord;
}

/**
 * Whether hosted agents are on (`federationHostedAgents`, Settings > SSH Hosts). Off unless the
 * setting is exactly `true` (opt-in). Off, host sync stops and station rows remain remote-only.
 */
export function hostingEnabled(): boolean {
	return useSettingsStore.getState().federationHostedAgents === true;
}

function resolveHostedTarget(
	pointer: LiftedToPointer,
	peers: Readonly<Record<string, MirroredPeer>>
): HostedTarget {
	const remoteId = linkedStationRemoteId(pointer, undefined, Object.values(peers));
	const peer = remoteId === null ? undefined : peerOfHostedPointer(pointer, peers, remoteId);
	const peerId = remoteId === null ? '' : (peer?.peerId ?? pointer.peer);
	const tabRemoteId = remoteId || peer?.remoteId;
	return {
		// Keep ambiguous pointers hosted so callers cannot fall back to a local turn.
		peerId,
		agentId: pointer.agentId,
		address: remoteId ? { remoteId } : undefined,
		tabPeer: tabRemoteId ? { remoteId: tabRemoteId } : '',
		agent: peer?.agents.find((candidate) => candidate.id === pointer.agentId),
	};
}

/** Where a record's AI work runs, or undefined for an agent that is not hosted. */
export function hostedTargetOf(
	session:
		| { liftedTo?: unknown; sessionSshRemoteConfig?: Session['sessionSshRemoteConfig'] }
		| null
		| undefined
): HostedTarget | undefined {
	const enabled = hostingEnabled();
	const pointer = session ? hostedPointer(session, enabled) : undefined;
	if (!pointer) return undefined;
	return resolveHostedTarget(pointer, enabled ? usePeerMirrorStore.getState().peers : {});
}

/**
 * Tabs `openHostedTab()` opened, keyed by SSH remote, host agent and tab. The host's answer can
 * reach this machine before its update lists the tab; a send must not open a second one.
 */
const openedHostTabs = new Set<string>();
export const hostTabKey = (
	{ tabPeer, agentId }: Pick<HostedTarget, 'tabPeer' | 'agentId'>,
	tabId: string
) => `${tabPeer ? tabPeer.remoteId : ''}/${agentId}/${tabId}`;

/**
 * The longest a tab opened on the host is held as opening while the host's reports leave it out.
 * Past it the tab is projected as any other (a blank one the host never lists is dropped), so a
 * tab closed elsewhere before its first report never stays here (CodeRabbit on #2293).
 */
export const OPENING_HOST_TAB_MAX_MS = 30_000;

/**
 * Tabs opened on the host that its reports have not listed yet, with when the
 * host answered. Settled (forgotten) once a report lists the tab, it is closed here, or
 * `OPENING_HOST_TAB_MAX_MS` passes; `openedHostTabs` keeps the long-lived record.
 */
const openingHostTabs = new Map<string, number>();

/** Record a tab the host just opened for this machine: a host tab, and opening until listed. */
function noteHostTabOpened(target: HostedTarget, tabId: string): void {
	const key = hostTabKey(target, tabId);
	openedHostTabs.add(key);
	openingHostTabs.set(key, Date.now());
}

/** Whether `tabId` is one of the host's tabs (a lift keeps tab ids, so most local tabs are). */
export function isHostTab(target: HostedTarget, tabId: string | undefined): boolean {
	if (!tabId) return false;
	return (
		openedHostTabs.has(hostTabKey(target, tabId)) ||
		!!target.agent?.aiTabs?.some((tab) => tab.id === tabId)
	);
}

/** The tab's own composer settings as this sender's overrides for one turn. */
export function hostedTurnOverrides(tab: AITab | undefined): TurnOverrides | undefined {
	if (!tab) return undefined;
	const overrides: TurnOverrides = {};
	if (tab.customModel) overrides.model = tab.customModel;
	if (tab.customEffort) overrides.effort = tab.customEffort;
	if (tab.cyberAccessProgram) overrides.cyberAccessProgram = tab.cyberAccessProgram;
	if (tab.readOnlyMode !== undefined) overrides.readOnly = tab.readOnlyMode === true;
	if (tab.saveToHistory !== undefined) overrides.saveToHistory = tab.saveToHistory === true;
	return Object.keys(overrides).length > 0 ? overrides : undefined;
}

/** Where a new host tab goes in the strip, and what it carries until the host's update fills it. */
export interface HostedTabPlacement {
	/** Right after this tab, as a local tab created at a position goes. */
	afterTabId?: string;
	/** At this position of the strip: a reopened tab's old slot, as a local reopen restores it. */
	slot?: number;
	/**
	 * Fields only this record holds (a permission mode, a local-only notice in `logs`). The host's
	 * update keeps them: a projection takes the name, session, and state from the host, and merges
	 * local-only log entries with the host's in time order (`mergeHostedLogs()`).
	 */
	fields?: Partial<Omit<AITab, 'id'>>;
	/** Leave the visible tab alone (`maestro-cli tab compact --background`). */
	background?: boolean;
}

/** How `focusHostTab()` places the tab when the placement names no anchor and no slot. */
type HostTabArrival =
	/** A tab the host just made: where a local new tab goes (`newTabPlacement`). */
	| 'new'
	/** A tab coming back from the host: where it already is, else at the end. */
	| 'existing';

/** `list` with `item` moved (or added) right after the first element `isAnchor` matches. */
function placeAfter<T>(
	list: readonly T[],
	item: T,
	isItem: (x: T) => boolean,
	isAnchor: (x: T) => boolean
): T[] {
	const rest = list.filter((x) => !isItem(x));
	const at = rest.findIndex(isAnchor);
	return at === -1 ? [...rest, item] : [...rest.slice(0, at + 1), item, ...rest.slice(at + 1)];
}

/**
 * `session` with `tab` placed in the strip by the rule a local tab of the same kind follows: after
 * an anchor (a fork), at its old slot (a reopen), or where a local new tab goes. The host's update
 * may have appended the tab already; it is moved, never doubled.
 */
function placeHostTab(
	session: Session,
	tab: AITab,
	placement: HostedTabPlacement,
	arrival: HostTabArrival
): Session {
	const isTab = (candidate: AITab) => candidate.id === tab.id;
	const isRef = (ref: UnifiedTabRef) => ref.type === 'ai' && ref.id === tab.id;
	const ref: UnifiedTabRef = { type: 'ai', id: tab.id };
	const { afterTabId, slot } = placement;
	if (afterTabId) {
		return {
			...session,
			aiTabs: placeAfter(session.aiTabs, tab, isTab, (candidate) => candidate.id === afterTabId),
			unifiedTabOrder: placeAfter(
				session.unifiedTabOrder ?? [],
				ref,
				isRef,
				(candidate) => candidate.type === 'ai' && candidate.id === afterTabId
			),
		};
	}
	if (slot !== undefined) return { ...session, ...insertAiTabAtUnifiedIndex(session, tab, slot) };
	const existing = session.aiTabs.some(isTab);
	const aiTabs = existing
		? session.aiTabs.map((candidate) => (isTab(candidate) ? tab : candidate))
		: [...session.aiTabs, tab];
	if (arrival === 'existing' && (session.unifiedTabOrder ?? []).some(isRef)) {
		return { ...session, aiTabs };
	}
	const rest = {
		...session,
		unifiedTabOrder: (session.unifiedTabOrder ?? []).filter((r) => !isRef(r)),
	};
	return {
		...session,
		aiTabs,
		unifiedTabOrder:
			arrival === 'new'
				? insertAfterActiveInUnifiedTabOrder(rest, ref)
				: [...rest.unifiedTabOrder, ref],
	};
}

/**
 * Show `tabId` on the record, adding a blank tab for it until the host's update fills it in. The
 * host's update may land first (it appends the tab); the placement then moves it into place.
 */
export function focusHostTab(
	sessionId: string,
	tabId: string,
	placement: HostedTabPlacement = {},
	arrival: HostTabArrival = 'existing'
): void {
	updateSessionWith(sessionId, (session) => {
		const { afterTabId, slot, fields } = placement;
		const existing = session.aiTabs.find((tab) => tab.id === tabId);
		let next = session;
		if (!existing || afterTabId || slot !== undefined || fields || arrival === 'new') {
			const base = existing ?? mirrorTab({ id: tabId });
			const seededLogs = fields?.logs ?? [];
			const tab: AITab = {
				...base,
				...fields,
				logs: [
					...seededLogs,
					...(base.logs ?? []).filter((log) => !seededLogs.some((s) => s.id === log.id)),
				],
			};
			next = placeHostTab(session, tab, placement, arrival);
		}
		if (placement.background) return next;
		return focusAiTabInSession(next, tabId);
	});
}

/**
 * Open a tab on the host and show it, at `placement` when given. Answers the new tab's id, or null
 * when the host refused. The tab starts with Save to History and thinking as `createTab()` starts
 * a local one: what `placement.fields` sets (New Tab passes the user's defaults, a fork its source
 * tab's), else `DEFAULT_TAB_DEFAULTS`. The host's tab is given the same, so the pills show what the
 * host will do.
 */
export async function openHostedTab(
	session: Pick<Session, 'id' | 'liftedTo' | 'sessionSshRemoteConfig'>,
	placement: HostedTabPlacement = {}
): Promise<string | null> {
	const target = hostedTargetOf(session);
	if (!target) return null;
	const result = await actOnMirroredAgent(target.tabPeer, target.agentId, {
		kind: 'new-tab',
	});
	if (result?.kind !== 'new-tab') return null;
	const current = selectSessionById(session.id)(useSessionStore.getState());
	const currentHost = hostedTargetOf(current);
	if (!currentHost || hostTabKey(currentHost, '') !== hostTabKey(target, '')) return null;
	noteHostTabOpened(target, result.tabId);
	const saveToHistory = placement.fields?.saveToHistory ?? DEFAULT_TAB_DEFAULTS.saveToHistory;
	const showThinking = placement.fields?.showThinking ?? DEFAULT_TAB_DEFAULTS.showThinking;
	focusHostTab(
		session.id,
		result.tabId,
		{ ...placement, fields: { ...placement.fields, saveToHistory, showThinking } },
		'new'
	);
	void actOnMirroredAgent(target.tabPeer, target.agentId, {
		kind: 'update-tab',
		tabId: result.tabId,
		patch: { saveToHistory, thinking: showThinking },
	});
	return result.tabId;
}

/**
 * New Tab on a hosted agent, as a local or SSH agent's New Tab: the tab opens at once. With the
 * host connected it is made there (`openHostedTab()`). With the host not connected it opens here
 * under an id drawn here (`AITab.pendingHostTab`), and is made on the host under that same id when
 * the link is back (`createPendingHostTabs()`) or at its first send, whichever comes first, so a
 * message typed in it is kept like any other. The tab's id, or null when the host refused.
 */
export async function openHostedTabOrHere(
	session: Pick<Session, 'id' | 'liftedTo' | 'sessionSshRemoteConfig'>,
	placement: HostedTabPlacement = {}
): Promise<string | null> {
	const target = hostedTargetOf(session);
	if (!target) return null;
	if (
		target.agent &&
		usePeerMirrorStore.getState().peers[target.peerId]?.connection === 'connected'
	) {
		return openHostedTab(session, placement);
	}
	const tabId = generateId();
	const saveToHistory = placement.fields?.saveToHistory ?? DEFAULT_TAB_DEFAULTS.saveToHistory;
	const showThinking = placement.fields?.showThinking ?? DEFAULT_TAB_DEFAULTS.showThinking;
	focusHostTab(
		session.id,
		tabId,
		{
			...placement,
			fields: { ...placement.fields, saveToHistory, showThinking, pendingHostTab: true },
		},
		'new'
	);
	return tabId;
}

/** Pending tabs being made on the host now, one request per tab. */
const pendingTabCreations = new Map<string, Promise<string | null>>();
/**
 * Pending tabs closed here while the host was making them: the host's tab is
 * closed as soon as it answers, and is never drawn back meanwhile (`closingHostTabIds()`).
 */
const closedWhilePending = new Set<string>();
/** Pending tabs asked of the host whose answer has not come yet. */
const awaitingHostAnswer = new Set<string>();
interface OwedHostTabClose {
	target: Pick<HostedTarget, 'tabPeer' | 'agentId'>;
	rowId: string;
	peerLabel?: string;
	retryAt?: number;
	wasListed?: boolean;
	inFlight?: boolean;
}
/** Pending tabs closed here that the host may still list after a timeout or dropped link. */
const closeWhenListed = new Map<string, OwedHostTabClose>();

/** Whether a refused action may still have been done by the host (its answer was lost). */
export function mayHaveBeenDone(answer: MirroredActionAnswer | null): boolean {
	if (!answer || answer.ok || answer.notSent) return false;
	return (
		answer.unknown === true ||
		answer.code === undefined ||
		answer.code === 'host-lost' ||
		answer.code === 'timeout' ||
		answer.code === 'host-unavailable'
	);
}
/**
 * The host tab an older host made under its own id for a pending tab that stays a copy here (a kept
 * message or a retry is keyed on the copy): the copy's sends go into
 * that tab (`sendHostedTurn()`), never into yet another one.
 */
const copyHostTabs = new Map<string, string>();
/**
 * The provider session a tab made on the host from here has to resume, by host tab key, until the
 * host took it: a past conversation reopened here (`resumesOnHost()`). Nothing is sent to the tab
 * before that, since a turn that ran first would start a new conversation without a word.
 */
const owedHostSessions = new Map<string, string>();
/** When making a pending tab last failed: the link-back path waits a while. */
const pendingTabFailedAt = new Map<string, number>();
/** How long the link-back path waits after a failed try before it asks the host again. */
export const PENDING_HOST_TAB_RETRY_MS = 30_000;

/**
 * Make a tab opened here while the host was down (`openHostedTabOrHere()`) on the host, under the
 * id it already has, so its draft, its kept message and its retry stay on it. The host's update
 * then draws it as any host tab (`projectHostedSession()` clears `pendingHostTab`). An older host
 * that answers its own id: the tab here takes that id when nothing on this machine is keyed on it
 * yet (no retry, nothing queued for it); otherwise it stays a copy kept here, and its first send
 * goes to a new host tab as a copy from before the move does. The host's tab id, or null.
 *
 * `quiet`: no red toast on a refusal (the link-back path, which tries again later).
 */
export function createPendingHostTab(
	sessionId: string,
	tabId: string,
	opts: { quiet?: boolean } = {}
): Promise<string | null> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const target = hostedTargetOf(session);
	if (!session || !target) return Promise.resolve(null);
	const key = hostTabKey(target, tabId);
	const inFlight = pendingTabCreations.get(key);
	if (inFlight) return inFlight;
	// The tab as it is when it is asked for: the host's report of it can land before the answer
	// (the client reads the agents again first) and draw the host's blank name and pills over it.
	const asked = session.aiTabs.find((candidate) => candidate.id === tabId);
	const action = { kind: 'new-tab', tabId } as const;
	const owedClose: OwedHostTabClose = {
		target: { tabPeer: target.tabPeer, agentId: target.agentId },
		rowId: session.id,
		peerLabel: session.liftedTo?.peer,
	};
	awaitingHostAnswer.add(key);
	// Owed from the request on: the host can list the tab before it answers.
	if (asked?.agentSessionId) owedHostSessions.set(key, asked.agentSessionId);
	const made = callMirroredAgentAction(target.tabPeer, target.agentId, action);
	const created = made.then(async (answer) => {
		awaitingHostAnswer.delete(key);
		const result = opts.quiet
			? answer?.ok
				? answer.result
				: null
			: settleMirroredAnswer(action, answer);
		// Closed here while the host made it: told through `closeHostedTab()`, marked by the sync
		// (`closingHostTabIds()`), or gone from the record by any other path (the record itself still
		// here), so the host's tab is closed too.
		const record = selectSessionById(sessionId)(useSessionStore.getState());
		const pointer = readLiftedTo(record?.liftedTo);
		const currentHost =
			pointer && resolveHostedTarget(pointer, usePeerMirrorStore.getState().peers);
		const sameHost = currentHost && hostTabKey(currentHost, tabId) === key;
		const goneHere = sameHost && !record?.aiTabs.some((candidate) => candidate.id === tabId);
		const closedHere = closedWhilePending.delete(key) || goneHere;
		if (result?.kind !== 'new-tab') {
			// The host may have made it though its answer was lost: closed there once it lists it.
			if (closedHere && mayHaveBeenDone(answer)) {
				closeWhenListed.set(key, owedClose);
				// The listing may already have arrived while the creation was pending.
				usePeerMirrorStore.setState({});
			}
			if (!closedHere) pendingTabFailedAt.set(key, Date.now());
			return null;
		}
		pendingTabFailedAt.delete(key);
		noteHostTabOpened(target, result.tabId);
		if (closedHere) {
			// Closed here while it was being made: closed on the host too, and never drawn back.
			if (sameHost && result.tabId !== tabId) {
				updateSessionWith(sessionId, (current) =>
					current.aiTabs.some((candidate) => candidate.id === result.tabId)
						? (closeTab(current, result.tabId)?.session ?? current)
						: current
				);
			}
			closeHostTab(target, result.tabId, owedClose);
			return null;
		}
		if (!sameHost) return null;
		const adopted = adoptHostTabId(sessionId, tabId, result.tabId);
		if (!adopted) copyHostTabs.set(key, result.tabId);
		// The host's tab takes what the tab here holds: the adopted tab, or the copy that kept its id
		// (CodeRabbit on #2161), so its pills and name are the user's, not the host's defaults.
		const hostTabId = adopted ?? result.tabId;
		const local = selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.find(
			(candidate) => candidate.id === (adopted ?? tabId)
		);
		const owed = owedHostSessions.get(key);
		if (owed && hostTabId !== tabId) {
			owedHostSessions.delete(key);
			owedHostSessions.set(hostTabKey(target, hostTabId), owed);
		}
		void actOnMirroredAgent(target.tabPeer, target.agentId, {
			kind: 'update-tab',
			tabId: hostTabId,
			// What the tab holds now: a change made while the host made it is the one that counts
			// (the host's first report keeps a pending tab's own name and pills, projectHostedSession()).
			patch: {
				saveToHistory:
					local?.saveToHistory ?? asked?.saveToHistory ?? DEFAULT_TAB_DEFAULTS.saveToHistory,
				thinking: local?.showThinking ?? asked?.showThinking ?? DEFAULT_TAB_DEFAULTS.showThinking,
			},
		});
		// A name given here while it waited goes too: the host's update takes the name from there.
		const name = local?.name || asked?.name;
		if (name) void renameMirrorTab(target.tabPeer, target.agentId, hostTabId, name);
		// A reopened conversation keeps its star. Its pins follow once the host lists the tab
		// (`offerLocalPins()`).
		if (asked?.starred) sendHostTabEdit(target, hostTabId, 'starred', true);
		// Quiet: a refusal is said by the send that needs it, which asks again (`hostTabForInput()`).
		if (owed) await handOverHostSession(target, hostTabId, { quiet: true });
		return hostTabId;
	});
	pendingTabCreations.set(key, created);
	const settle = () => {
		if (pendingTabCreations.get(key) === created) pendingTabCreations.delete(key);
	};
	created.then(() => {
		settle();
		// A quiet host sends no update, so nothing else would arm the next retry.
		if (pendingTabFailedAt.has(key)) usePeerMirrorStore.setState({});
	}, settle);
	return created;
}

/**
 * Tell the host which provider session its tab resumes, when it was not told yet. True when nothing
 * is owed any more. A refusal shows as a red toast unless `quiet`.
 */
async function handOverHostSession(
	target: HostedTarget,
	hostTabId: string,
	opts: { quiet?: boolean } = {}
): Promise<boolean> {
	const key = hostTabKey(target, hostTabId);
	const agentSessionId = owedHostSessions.get(key);
	if (!agentSessionId) return true;
	const action = { kind: 'update-tab', tabId: hostTabId, patch: { agentSessionId } } as const;
	const answer = await callMirroredAgentAction(target.tabPeer, target.agentId, action);
	if (!opts.quiet) settleMirroredAnswer(action, answer);
	if (!answer?.ok) return false;
	if (owedHostSessions.get(key) === agentSessionId) owedHostSessions.delete(key);
	return true;
}

/**
 * What a past conversation reopened as a tab of `session` holds besides its content. On a hosted
 * agent the tab waits to be made on the host (`createPendingHostTab()`), under the same id and with
 * the provider session it resumes, so the conversation goes on there and every computer connected
 * to the host shows it. Nothing for an agent that runs from here.
 */
export function resumesOnHost(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'>
): Pick<AITab, 'pendingHostTab'> {
	return hostedTargetOf(session) ? { pendingHostTab: true } : {};
}

/**
 * The id a pending tab has once the host made it: its own when the host took it. Otherwise (an
 * older host) the host's, when nothing here is keyed on the tab yet; else undefined, and the tab
 * stays a copy kept here (no longer pending).
 */
function adoptHostTabId(sessionId: string, tabId: string, hostTabId: string): string | undefined {
	if (hostTabId === tabId) return tabId;
	let adopted: string | undefined;
	updateSessionWith(sessionId, (session) => {
		const keyed =
			getRetryEntry(sessionId, tabId) !== undefined ||
			(session.executionQueue ?? []).some((item) => item.tabId === tabId);
		// The host's report can land first and draw the host's tab beside this one: when this one
		// takes the host's id, it is that tab (its draft and settings kept), so the copy goes.
		const others = keyed ? session.aiTabs : session.aiTabs.filter((tab) => tab.id !== hostTabId);
		const tabs = others.map((tab) =>
			tab.id !== tabId
				? tab
				: keyed
					? { ...tab, pendingHostTab: undefined }
					: { ...tab, id: hostTabId, pendingHostTab: undefined }
		);
		if (keyed) return { ...session, aiTabs: tabs };
		adopted = hostTabId;
		const from = { type: 'ai' as const, id: tabId };
		const to = { type: 'ai' as const, id: hostTabId };
		// The drawn copy goes, its tile too, so the host's id is in one leaf at most: this tab's.
		const tabGroups = (session.tabGroups ?? []).flatMap((group) => {
			const inTile = collectLeafTabRefs(group.layout).some(
				(ref) => ref.type === 'ai' && ref.id === hostTabId
			);
			const without = inTile ? removeLeafByTabRef(group.layout, to) : group.layout;
			if (!without) return [];
			const layout = retargetLeafTab(without, from, to);
			return layout === group.layout ? [group] : [{ ...group, layout }];
		});
		return normalizeTabGroups({
			...session,
			aiTabs: tabs,
			unifiedTabOrder: (session.unifiedTabOrder ?? [])
				.filter((ref) => !(ref.type === 'ai' && ref.id === hostTabId))
				.map((ref) => (ref.type === 'ai' && ref.id === tabId ? { ...ref, id: hostTabId } : ref)),
			activeTabId: session.activeTabId === tabId ? hostTabId : session.activeTabId,
			// A tile that shows the tab keeps showing it under its new id.
			tabGroups,
		});
	});
	return adopted;
}

/** Whether this record's tab `tabId` is the one the host made (`adoptHostTabId()` took its id). */
function hostTabAdopted(sessionId: string, tabId: string): boolean {
	return !!selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.some(
		(tab) => tab.id === tabId
	);
}

/**
 * The next retry for a pending tab creation or owed close. A close needs a current roster
 * that still lists the tab. A host that is down has no deadline.
 */
export function nextPendingHostTabRetryAt(sessions: readonly Session[]): number | undefined {
	if (!usePeerMirrorStore.getState().enabled) return undefined;
	let soonest: number | undefined;
	for (const session of sessions) {
		const target = hostedTargetOf(session);
		if (!target?.agent) continue;
		const peer = usePeerMirrorStore.getState().peers[target.peerId];
		if (!peer || peer.connection !== 'connected') continue;
		if (hostReportIsCurrent(peer)) {
			for (const tab of target.agent.aiTabs ?? []) {
				const at = closeWhenListed.get(hostTabKey(target, tab.id))?.retryAt;
				if (at !== undefined && (soonest === undefined || at < soonest)) soonest = at;
			}
		}
		for (const tab of session.aiTabs) {
			if (!tab.pendingHostTab) continue;
			const key = hostTabKey(target, tab.id);
			// A retry already in flight carries its own RPC timeout; do not spin 1ms rechecks.
			// Its failure wakes the sync, which arms the next one (`createPendingHostTab()`).
			if (pendingTabCreations.has(key)) continue;
			const failedAt = pendingTabFailedAt.get(key);
			if (failedAt === undefined) continue;
			const at = failedAt + PENDING_HOST_TAB_RETRY_MS;
			if (soonest === undefined || at < soonest) soonest = at;
		}
	}
	return soonest;
}

/**
 * Forget what the pending-tab path keeps for a tab or agent that is gone (R28): a copy's
 * host tab and a failed try once the tab here is closed, and a close owed to a host tab once no
 * record points at that hosted agent, or a fresh host report no longer lists it. A disabled
 * mirror or an absent peer tells us nothing about the agent, so keep its owed close (CodeRabbit
 * on #2164). The sync calls this with every record after each pass.
 */
export function pruneHostedTabBooks(sessions: readonly Session[]): void {
	const mirror = usePeerMirrorStore.getState();
	const canConfirmGone = hostingEnabled() && mirror.enabled;
	const agents = new Set<string>();
	const tabs = new Set<string>();
	const unboundRows = new Map<string, LiftedToPointer>();
	const peersByRemote = new Map(Object.values(mirror.peers).map((peer) => [peer.remoteId, peer]));
	const agentIsGone = ({ tabPeer, agentId }: Pick<HostedTarget, 'tabPeer' | 'agentId'>) => {
		if (!canConfirmGone || !tabPeer) return false;
		const peer = peersByRemote.get(tabPeer.remoteId);
		return peer && hostReportIsCurrent(peer) && !peer.agents.some((agent) => agent.id === agentId);
	};
	for (const session of sessions) {
		const pointer = readLiftedTo(session.liftedTo);
		if (!pointer) continue;
		const target = resolveHostedTarget(pointer, mirror.peers);
		if (!pointer.stationRemoteId && !pointer.hostRemoteId) unboundRows.set(session.id, pointer);
		if (!target.tabPeer || agentIsGone(target)) continue;
		agents.add(hostTabKey(target, ''));
		for (const tab of session.aiTabs) tabs.add(hostTabKey(target, tab.id));
	}
	for (const key of [...copyHostTabs.keys()]) if (!tabs.has(key)) copyHostTabs.delete(key);
	for (const key of [...pendingTabFailedAt.keys()]) {
		if (!tabs.has(key)) pendingTabFailedAt.delete(key);
	}
	// The host's tab for a copy may not be listed yet: its session is still owed.
	const copies = [...copyHostTabs.values()];
	for (const key of [...owedHostSessions.keys()]) {
		if (tabs.has(key) || copies.some((id) => key.endsWith(`/${id}`))) continue;
		owedHostSessions.delete(key);
	}
	for (const key of [...offeredPins]) if (!tabs.has(key)) offeredPins.delete(key);
	for (const [key, owed] of closeWhenListed) {
		const { target, rowId, peerLabel } = owed;
		const peer = target.tabPeer && peersByRemote.get(target.tabPeer.remoteId);
		if ((owed.inFlight || owed.wasListed) && canConfirmGone && peer && hostReportIsCurrent(peer)) {
			const agent = peer.agents.find((candidate) => candidate.id === target.agentId);
			const listed = agent?.aiTabs?.some((tab) => hostTabKey(target, tab.id) === key);
			if (listed) owed.wasListed = true;
			else if (owed.wasListed) {
				// A current report settles a close of a tab the host had already listed.
				closeWhenListed.delete(key);
				continue;
			}
		}
		if (agents.has(hostTabKey(target, ''))) continue;
		// A label-only row can lose its mirror during reconnect. Keep the debt on the original
		// SSH remote while the row still has its saved pointer and that host has not removed it.
		const pointer = unboundRows.get(rowId);
		if (pointer?.peer === peerLabel && pointer?.agentId === target.agentId && !agentIsGone(target))
			continue;
		closeWhenListed.delete(key);
	}
	for (const key of [...pendingHostTabEdits.keys()]) {
		if (!tabs.has(key)) pendingHostTabEdits.delete(key);
	}
	for (const key of [...openingHostTabs.keys()]) {
		if (!tabs.has(key)) openingHostTabs.delete(key);
	}
}

/** Test-only: how many entries the pending-tab path keeps, by book. */
export function __hostedTabBookSizesForTests(): {
	copies: number;
	failedTries: number;
	closesOwed: number;
	edits: number;
} {
	return {
		copies: copyHostTabs.size,
		failedTries: pendingTabFailedAt.size,
		closesOwed: closeWhenListed.size,
		edits: pendingHostTabEdits.size,
	};
}

/**
 * The link to the host is back: make every pending tab of `session` on the host. A tab whose last
 * try failed waits `PENDING_HOST_TAB_RETRY_MS`, so a host that refuses is not asked on every sync.
 */
export function createPendingHostTabs(session: Session): void {
	const target = hostedTargetOf(session);
	if (!target) return;
	const now = Date.now();
	// A tab closed here whose making the host may have done: close against a fresh roster.
	const peer = usePeerMirrorStore.getState().peers[target.peerId];
	if (target.agent && peer && hostReportIsCurrent(peer)) {
		for (const tab of target.agent.aiTabs ?? []) {
			const key = hostTabKey(target, tab.id);
			const owed = closeWhenListed.get(key);
			if (!owed || owed.inFlight || (owed.retryAt !== undefined && now < owed.retryAt)) continue;
			closeHostTab(target, tab.id, owed);
		}
	}
	for (const tab of session.aiTabs) {
		if (!tab.pendingHostTab || isHostTab(target, tab.id)) continue;
		const failedAt = pendingTabFailedAt.get(hostTabKey(target, tab.id));
		if (failedAt !== undefined && now - failedAt < PENDING_HOST_TAB_RETRY_MS) continue;
		void createPendingHostTab(session.id, tab.id, { quiet: true });
	}
}

/**
 * Reopen a closed tab of a hosted agent on its host (Cmd+Shift+T, Quick Chat), as a local agent
 * reopens one here: the conversation continues on the host. The newest, or the one closed as
 * `tabId`. It shows here at once and the host's update fills it; `placement.background` keeps the
 * view where it is. The tab open now, or null when the host refused (a red toast).
 */
export async function reopenHostedClosedTab(
	session: Pick<Session, 'id' | 'liftedTo' | 'sessionSshRemoteConfig'>,
	target: ClosedTabTarget,
	placement?: HostedTabPlacement,
	onRefused?: (message: string) => void
): Promise<{ tabId: string; wasDuplicate?: boolean } | null> {
	const host = hostedTargetOf(session);
	if (!host) return null;
	const reopened = await reopenMirrorClosedTab(
		host.tabPeer || host.peerId,
		host.agentId,
		target,
		onRefused
	);
	if (!reopened) return null;
	const current = selectSessionById(session.id)(useSessionStore.getState());
	const currentHost = hostedTargetOf(current);
	if (!currentHost || currentHost.agentId !== host.agentId) return null;
	if (
		host.tabPeer
			? hostTabKey(currentHost, '') !== hostTabKey(host, '')
			: currentHost.peerId !== host.peerId
	)
		return null;
	noteHostTabOpened(host, reopened.tabId);
	focusHostTab(session.id, reopened.tabId, placement);
	return reopened;
}

/**
 * A new conversation that starts from what this machine built: a fork of a hosted tab (with a
 * first turn), or a compacted tab (Summarize & Continue, whose summary is its transcript).
 */
export interface HostedConversationStart extends HostedTabPlacement {
	/** The tab's name, on the host too (the host's update would clear a name only held here). */
	name: string;
	/**
	 * The first turn's prompt. The host records it as the tab's first user message. Absent: the
	 * tab opens and waits for the person's first message, as a local compacted tab does.
	 */
	prompt?: string;
}

/**
 * Start a conversation in a new host tab, as a local fork or compaction starts one in a new tab:
 * the tab opens where `start` places it and takes its name on the host. With a prompt, its first
 * turn runs there with the tab's own model, effort, read-only, and save to History. The new tab's
 * id, or null when the host refused the tab or its first turn (a refusal shows as a toast). A
 * refused first turn leaves the open tab with the prompt as its draft, ready to send again. Null
 * for an agent that is not hosted.
 */
export async function startHostedConversation(
	session: Pick<Session, 'id' | 'liftedTo' | 'sessionSshRemoteConfig'>,
	start: HostedConversationStart
): Promise<string | null> {
	const target = hostedTargetOf(session);
	if (!target) return null;
	const tabId = await openHostedTab(session, {
		afterTabId: start.afterTabId,
		fields: { ...start.fields, name: start.name },
		...(start.background ? { background: true } : {}),
	});
	if (!tabId) return null;
	await renameMirrorTab(target.tabPeer, target.agentId, tabId, start.name);
	if (start.prompt === undefined) return tabId;
	const tab = selectSessionById(session.id)(useSessionStore.getState())?.aiTabs.find(
		(candidate) => candidate.id === tabId
	);
	const receipt = await sendToMirroredTab(
		target.tabPeer,
		target.agentId,
		tabId,
		start.prompt,
		hostedTurnOverrides(tab)
	);
	if (receipt) return tabId;
	// The host opened the tab but refused its first turn (the refusal is already a toast). Keep
	// the prompt as the tab's draft, so the context is not lost and Enter sends it again. Text the
	// person typed while the send was pending stays too, after the prompt.
	const prompt = start.prompt;
	updateAiTab(session.id, tabId, (current) => ({
		...current,
		inputValue: appendBlockToDraft(prompt, current.inputValue ?? ''),
	}));
	return null;
}

/** A message whose receipt was lost, so the host may have it (`mayHaveBeenDone()`). */
interface UnconfirmedSend {
	entryId: string;
	text: string;
	images: readonly string[];
	at: number;
}
/** The unconfirmed messages of each host tab, by `hostTabKey()`. */
const unconfirmedSends = new Map<string, UnconfirmedSend[]>();
/** How long the same words sent again are taken as that message, not as a new one. */
export const UNCONFIRMED_SEND_MS = 10 * 60_000;

/** Forget the unconfirmed messages of a tab that `settled` names. */
function settleUnconfirmed(key: string, settled: (sent: UnconfirmedSend) => boolean): void {
	const left = (unconfirmedSends.get(key) ?? []).filter((sent) => !settled(sent));
	if (left.length > 0) unconfirmedSends.set(key, left);
	else unconfirmedSends.delete(key);
}

/**
 * Remember a message whose receipt was lost. Dropped on its own when it expires, since its tab may
 * never send again and the record holds the message's images.
 */
function rememberUnconfirmed(key: string, sent: UnconfirmedSend): void {
	const { entryId, at } = sent;
	settleUnconfirmed(key, (other) => other.entryId === entryId);
	unconfirmedSends.set(key, [...(unconfirmedSends.get(key) ?? []), sent]);
	// The id and time only: a message settled before then must not stay in memory for its timer.
	setTimeout(
		() => settleUnconfirmed(key, (other) => other.entryId === entryId && other.at === at),
		UNCONFIRMED_SEND_MS
	);
}

/**
 * The entry id a message must go out under when it is one of the tab's unconfirmed ones sent again:
 * the host knows the id and never runs that message twice. Undefined for any other message, and
 * once the tab shows the first copy, since the same words after that are a new message. Read by a
 * send, and by a message kept while the host is away (`keepTurnForHost()`).
 */
export function unconfirmedEntryId(
	session: Pick<Session, 'id' | 'liftedTo' | 'sessionSshRemoteConfig'>,
	tabId: string,
	text: string,
	images: readonly string[]
): string | undefined {
	const target = hostedTargetOf(session);
	if (!target) return undefined;
	const key = hostTabKey(target, tabId);
	if (!unconfirmedSends.has(key)) return undefined;
	const shown = new Set(
		selectSessionById(session.id)(useSessionStore.getState())
			?.aiTabs.find((tab) => tab.id === tabId)
			?.logs.map((entry) => entry.id)
	);
	const now = Date.now();
	settleUnconfirmed(key, (sent) => now - sent.at > UNCONFIRMED_SEND_MS || shown.has(sent.entryId));
	return unconfirmedSends
		.get(key)
		?.find((sent) => sent.text === text && sameImages(sent.images, images))?.entryId;
}

/**
 * Draw a sent message in its tab at once, as a local send draws it, and return its id. The host
 * writes the message under this id (`TurnInput.entryId`), so its copy takes the bubble's place
 * (`mergeHostedLogs()`) instead of the message showing only when the answer comes back.
 */
function drawSentBubble(
	sessionId: string,
	tabId: string,
	text: string,
	images: readonly string[],
	originHost: string | undefined,
	entryId: string = generateId()
): string {
	const bubble: LogEntry = {
		id: entryId,
		timestamp: Date.now(),
		source: 'user',
		text,
		...(images.length > 0 ? { images: [...images] } : {}),
		...sentFromFields(originHost),
		sentToHost: true,
	};
	updateAiTab(sessionId, tabId, (tab) => ({ ...tab, logs: [...tab.logs, bubble] }));
	return bubble.id;
}

/**
 * Take back a bubble `drawSentBubble()` drew, for a message no turn started for. Never the host's
 * own copy of it, which has the same id and may have taken its place already.
 */
function eraseSentBubble(sessionId: string, tabId: string, bubbleId: string): void {
	const drawnHere = (entry: LogEntry) => entry.id === bubbleId && entry.sentToHost === true;
	updateAiTab(sessionId, tabId, (tab) =>
		tab.logs.some(drawnHere) ? { ...tab, logs: tab.logs.filter((entry) => !drawnHere(entry)) } : tab
	);
}

/**
 * The host tab that takes a message or a command typed in `tabId`, opened there first when the tab
 * is not on the host yet: a tab made while the host was away, or a past conversation, which the host
 * resumes from its provider session. A copy with no session to resume goes on in a new tab, and a
 * toast says so. Null when no tab could be opened or told its session, which its own toast says.
 * `localTabId` is this machine's tab the input came from.
 */
export async function hostTabForInput(
	session: Session,
	target: HostedTarget,
	tabId: string | undefined,
	tab = session.aiTabs.find((candidate) => candidate.id === tabId)
): Promise<{ hostTabId: string; localTabId: string | undefined } | null> {
	let hostTabId = tabId;
	// The id of this machine's tab the input came from: the pending tab's own, or the host's once
	// this record's tab took it (an older host, nothing keyed on the tab). Its merged context is
	// read and spent there (CodeRabbit on #2161).
	let localTabId = tabId;
	const key = tabId ? hostTabKey(target, tabId) : undefined;
	const onHost = isHostTab(target, tabId);
	// A conversation with a provider session the host does not have a tab for (one kept from before
	// the move, or reopened while hosted agents were off): this tab is made there and resumes it.
	const resumes =
		!!tab?.agentSessionId && !tab.pendingHostTab && !onHost && !!key && !copyHostTabs.has(key);
	if (resumes && tabId) {
		updateAiTab(session.id, tabId, (current) => ({ ...current, pendingHostTab: true }));
	}
	if (
		tabId &&
		((!onHost && (tab?.pendingHostTab || resumes)) ||
			// Listed by the host already, but not told yet which conversation it resumes.
			(key && owedHostSessions.has(key) && pendingTabCreations.has(key)))
	) {
		// A tab opened here while the host was not connected: made on the host now, under its id.
		hostTabId = (await createPendingHostTab(session.id, tabId)) ?? undefined;
		if (!hostTabId) return null;
		const tabsNow = selectSessionById(session.id)(useSessionStore.getState())?.aiTabs ?? [];
		if (!tabsNow.some((candidate) => candidate.id === tabId)) localTabId = hostTabId;
		if (hostTabId !== tabId && !hostTabAdopted(session.id, hostTabId)) {
			// An older host gave it its own id while this tab holds a kept message: a copy here.
			notifyToast({
				flashWhenToastsOff: true,
				color: 'theme',
				title: 'Sent in a new tab',
				message: `The Maestro host on ${target.peerId} made that tab under its own id, so the message continues in a new tab there.`,
			});
		}
	}
	// The copy of a pending tab an older host made under its own id (the link-back path made it):
	// its message goes into that host tab, as the first send would have.
	const madeForCopy = tabId ? copyHostTabs.get(hostTabKey(target, tabId)) : undefined;
	if (!isHostTab(target, hostTabId) && madeForCopy && isHostTab(target, madeForCopy)) {
		hostTabId = madeForCopy;
		notifyToast({
			flashWhenToastsOff: true,
			color: 'theme',
			title: 'Sent in a new tab',
			message: `The Maestro host on ${target.peerId} made that tab under its own id, so the message continues in a new tab there.`,
		});
	}
	if (!isHostTab(target, hostTabId)) {
		hostTabId = (await openHostedTab(session)) ?? undefined;
		if (!hostTabId) return null;
		notifyToast({
			flashWhenToastsOff: true,
			color: 'theme',
			title: 'Sent in a new tab',
			message: `That conversation is the copy kept from before the move, so it continues in a new tab on ${target.peerId}.`,
		});
	}
	if (!hostTabId || !(await handOverHostSession(target, hostTabId))) return null;
	return { hostTabId, localTabId };
}

/**
 * Send what the person typed to the host. A tab the host does not have is made there first
 * (`hostTabForInput()`). The host's receipt
 * when it took the message (ran, queued, or held), null when it did not; the caller clears the
 * composer on a receipt. A `queued` receipt names the host's queue item (what a steer acts on).
 * `opts.held` is Queue Held: the host queues the message paused, even on an idle tab.
 * `opts.overrides` are a sender's own chips for this one message (a Federation client's
 * `TurnInput.overrides`); they win over the tab's settings, as they do on a local queued item.
 * `opts.nameFrom` is the text the tab is named from once the host took the message, through the
 * namer a local send calls (`requestTabAutoNameForMessage()`), so a hosted tab gets its name from
 * its first message as a local one does. The caller leaves it out where a local send does not name
 * (a matched slash command, a consult's note).
 */
export async function sendHostedTurn(
	session: Session,
	tabId: string | undefined,
	text: string,
	images: readonly string[],
	opts: {
		held?: boolean;
		overrides?: TurnOverrides;
		nameFrom?: { text: string; label?: string };
		/**
		 * Takes a refusal that sent nothing because the host is not connected, instead of the red
		 * toast, so the caller can keep the message for a retry (`keepTurnForHost()`).
		 */
		onHostUnavailable?: (message: string) => void;
		/** Told why nothing was sent, beside the toast (`sendToMirroredTab()`). */
		onRefused?: (message: string) => void;
		/**
		 * Agent-only text for this one turn: ahead of the message (a released consult's replies,
		 * `QueuedItem.agentContext`) and behind it (the `@mention` notes). The host's transcript
		 * shows `text` alone, as a local transcript does.
		 */
		agentContext?: string;
		agentNotes?: string;
		/** The transcript entry the message already is (`QueuedItem.hostEntryId`): drawn once. */
		entryId?: string;
		/** The computer that sent it, when this one only passes it on (`QueuedItem.originHost`). */
		originHost?: string;
		/** No person typed it (`QueuedItem.automated`): the host leaves the nudge off. */
		automated?: boolean;
		/** The consult chain it was dispatched in (`QueuedItem.consultChain`), which the host keeps. */
		consultChain?: ConsultChain;
	} = {}
): Promise<TurnSendReceipt | null> {
	const target = hostedTargetOf(session);
	if (!target) return null;
	const refuse = (message: string): null => {
		opts.onRefused?.(message);
		notifyToast({ flashWhenToastsOff: true, color: 'red', title: 'Message not sent', message });
		return null;
	};
	if (!target.peerId) {
		return refuse('This agent’s Federation station could not be identified.');
	}
	const connection = usePeerMirrorStore.getState().peers[target.peerId]?.connection;
	if (target.address && !hostingEnabled()) {
		return refuse('Enable hosted agents to send to this linked Federation station.');
	}
	if (!target.agent || ((target.address || opts.onHostUnavailable) && connection !== 'connected')) {
		// Nothing is sent to a host that is not connected, including the steps ahead of the send
		// (a new host tab, merged context): the caller keeps the message for a retry, or it is told.
		// Worded as the outage dialog names the cause (`SshUnreachableModal`).
		const message = `Can't reach the Maestro host on "${target.peerId}"${connection ? ` (${connection})` : ''}. Nothing was sent.`;
		if (opts.onHostUnavailable) {
			opts.onHostUnavailable(message);
			return null;
		}
		return refuse(message);
	}
	const tab = session.aiTabs.find((candidate) => candidate.id === tabId);
	// Tab creation and context handoff can wait for the host. Keep the whole send on
	// the owning SSH remote even if its peer label is reused during either wait.
	const peer = target.tabPeer;
	// Not awaited for a tab the host has: the message is drawn in the same tick it was sent.
	const placed =
		tabId && isHostTab(target, tabId) && !owedHostSessions.has(hostTabKey(target, tabId))
			? { hostTabId: tabId, localTabId: tabId }
			: await hostTabForInput(session, target, tabId, tab);
	if (!placed) return null;
	const { hostTabId, localTabId } = placed;
	// The message drawn now, as a local send draws it before the agent answers (`drawSentBubble()`).
	// Not a slash command: the host may run or expand it under an entry of its own, and a bubble no
	// host entry replaces would stay drawn twice.
	const builtin = parseMaestroBuiltinCommand(text, session.toolType);
	const sendKey = hostTabKey(target, hostTabId as string);
	const sentBubbleId =
		opts.entryId || opts.held || text.trimStart().startsWith('/')
			? undefined
			: drawSentBubble(
					session.id,
					hostTabId as string,
					text,
					images,
					opts.originHost,
					unconfirmedEntryId(session, hostTabId as string, text, images)
				);
	const entryId = opts.entryId ?? sentBubbleId;
	// Merge context, Send to Agent, and session recovery leave context for the tab's next turn. A
	// local send prepends it to the prompt (`takePendingMergedContext()`); the host does the same
	// from its own tab, so it goes there first and the transcript shows only the typed message.
	// Read from the store, not the caller's snapshot: a send that waited behind an earlier one of
	// this tab must not hand over context that send already spent.
	const liveTab = selectSessionById(session.id)(useSessionStore.getState())?.aiTabs.find(
		(candidate) => candidate.id === localTabId
	);
	const mergedContext = (liveTab ?? tab)?.pendingMergedContext;
	if (mergedContext) {
		const handed = await actOnMirroredAgent(peer, target.agentId, {
			kind: 'update-tab',
			tabId: hostTabId as string,
			patch: { mergedContext },
		});
		if (!handed) {
			if (sentBubbleId) eraseSentBubble(session.id, hostTabId as string, sentBubbleId);
			return null;
		}
	}
	// `/history`: the host saves the entry; the toast a local `/history` raises is raised here.
	const historyCommand = !opts.held && builtin?.name === '/history';
	const historyBaseline = historyCommand
		? await hostedTranscriptBaseline(target, hostTabId as string)
		: undefined;
	const receipt = await sendToMirroredTab(
		peer,
		target.agentId,
		hostTabId as string,
		text,
		opts.overrides ? { ...hostedTurnOverrides(tab), ...opts.overrides } : hostedTurnOverrides(tab),
		images,
		opts.held,
		{
			...(opts.agentContext ? { agentContext: opts.agentContext } : {}),
			...(opts.agentNotes ? { agentNotes: opts.agentNotes } : {}),
			...(entryId ? { entryId } : {}),
			...(opts.originHost ? { originHost: opts.originHost } : {}),
			...(opts.automated ? { automated: true } : {}),
			...(opts.consultChain ? { consultChain: opts.consultChain } : {}),
		},
		opts.onHostUnavailable,
		(message, answer) => {
			if (sentBubbleId && mayHaveBeenDone(answer)) {
				rememberUnconfirmed(sendKey, { entryId: sentBubbleId, text, images, at: Date.now() });
			}
			opts.onRefused?.(message);
		}
	);
	if (receipt) {
		settleUnconfirmed(sendKey, (sent) => sent.entryId === entryId);
	}
	// Only a turn that started keeps the bubble: the host writes the message under its id, and that
	// copy takes its place. A message the host already had (its first receipt was lost) is there too. Queued, the host's queue card shows it, as a local queued message is a
	// card until it runs. Refused, the caller keeps the draft or a kept bubble of its own.
	const onHostTranscript =
		receipt?.status === 'started' ||
		receipt?.status === 'answered' ||
		receipt?.status === 'retrying';
	if (sentBubbleId && !onHostTranscript) {
		eraseSentBubble(session.id, hostTabId as string, sentBubbleId);
	}
	// Spent here once the host took the turn, as a local send spends it at spawn. A refused send
	// keeps it, so the retry hands it over again (the host's copy is overwritten, not doubled).
	// A message the host had already answered ran nothing now: nothing was spent, nothing to name.
	const ranNow = receipt !== null && receipt.status !== 'answered';
	if (ranNow && mergedContext && localTabId) {
		updateAiTab(session.id, localTabId, (candidate) =>
			candidate.pendingMergedContext === mergedContext
				? { ...candidate, pendingMergedContext: undefined }
				: candidate
		);
	}
	// No baseline (the read before the send failed): no toast rather than an earlier run's.
	if (historyCommand && historyBaseline && receipt?.status === 'ran' && hostTabId) {
		watchHostedHistoryCommand(session.id, target, hostTabId, { baseline: historyBaseline });
	}
	// A turn that saves to History raises the "Synopsis" toast here once the host saved its entry,
	// as a local turn's exit synopsis raises it in the window that runs it (U3).
	// The host's rule: only an explicit "off" records nothing (`createTurnRecorder()`).
	const savesToHistory = (opts.overrides?.saveToHistory ?? tab?.saveToHistory) !== false;
	if (
		savesToHistory &&
		hostTabId &&
		(receipt?.status === 'started' || receipt?.status === 'queued')
	) {
		watchHostedTurnSynopsis(
			session.id,
			target,
			hostTabId,
			receipt.status === 'queued' ? { queuedItemId: receipt.itemId } : {}
		);
	}
	// The tab the message landed in: a kept tab's message opened a new host tab above.
	if (ranNow && opts.nameFrom && hostTabId) {
		requestTabAutoNameForMessage(session, hostTabId, opts.nameFrom.text, opts.nameFrom.label);
	}
	return receipt;
}

/** Stop the host's turn on one tab, or every busy tab without `tabId`. */
export async function interruptHostedTurn(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'>,
	tabId?: string
): Promise<MirroredStopAnswer | undefined> {
	const target = hostedTargetOf(session);
	return target ? interruptMirroredAgent(target.tabPeer, target.agentId, tabId) : undefined;
}

/**
 * Tabs closed here whose close the host has not reported yet, by `peer/agent/tab`. Until the host's
 * update drops the tab, the sync must not draw it back (`HostedProjectionInput.closing`).
 */
const closingHostTabs = new Set<string>();

/**
 * Tabs opened on `target` from here that the host has not listed yet: the host's answer can draw
 * the tab here before its report does, and the projection keeps it in the meantime. A tab the
 * host has listed once is settled and forgotten, so a later report that drops it (closed by
 * another client) is not read as opening; one never listed is held `OPENING_HOST_TAB_MAX_MS` at
 * most.
 */
export function openingHostTabIds(target: HostedTarget, now = Date.now()): Set<string> {
	const prefix = hostTabKey(target, '');
	const listed = new Set((target.agent?.aiTabs ?? []).map((tab) => tab.id));
	const opening = new Set<string>();
	for (const [key, openedAt] of [...openingHostTabs]) {
		if (!key.startsWith(prefix)) continue;
		const tabId = key.slice(prefix.length);
		if (listed.has(tabId) || now - openedAt > OPENING_HOST_TAB_MAX_MS) {
			openingHostTabs.delete(key);
			// The host's list says from here on whether it has the tab (closed on another computer, a
			// woken copy of it here is no host tab).
			if (listed.has(tabId)) openedHostTabs.delete(key);
		} else {
			opening.add(tabId);
		}
	}
	return opening;
}

/**
 * The tabs of `target` closed here that the host still lists. A close the host has reported (it no
 * longer lists the tab) is settled and forgotten here.
 */
export function closingHostTabIds(
	target: HostedTarget,
	local?: Pick<Session, 'aiTabs'>
): Set<string> {
	const prefix = hostTabKey(target, '');
	// A pending tab the host is making that left this record by a path that never told the host:
	// marked closed now, before the host's report of it could draw it back.
	if (local) {
		for (const key of awaitingHostAnswer) {
			if (!key.startsWith(prefix)) continue;
			const tabId = key.slice(prefix.length);
			if (!local.aiTabs.some((tab) => tab.id === tabId)) closedWhilePending.add(key);
		}
	}
	const listed = new Set((target.agent?.aiTabs ?? []).map((tab) => tab.id));
	const closing = new Set<string>();
	for (const key of [...closingHostTabs]) {
		if (!key.startsWith(prefix)) continue;
		const tabId = key.slice(prefix.length);
		if (target.agent && !listed.has(tabId)) closingHostTabs.delete(key);
		else closing.add(tabId);
	}
	// A pending tab closed while the host makes it (or may have made it): never drawn when listed.
	for (const key of [...closedWhilePending, ...closeWhenListed.keys()]) {
		if (key.startsWith(prefix)) closing.add(key.slice(prefix.length));
	}
	return closing;
}

/**
 * Close a host tab too (the local close is the caller's). A kept local tab has none. The tab stays
 * closed here while the host catches up; a close the host refused (a red toast) lets the host's
 * tab show again, because the host still has it.
 */
export function closeHostedTab(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'>,
	tabId: string
): void {
	const target = hostedTargetOf(session);
	if (target) closeHostTab(target, tabId);
}

function closeHostTab(target: HostedTarget, tabId: string, owed?: OwedHostTabClose): void {
	const key = hostTabKey(target, tabId);
	if (awaitingHostAnswer.has(key)) {
		// The roster can list the tab before creation answers. Its completion owns the close.
		closedWhilePending.add(key);
		return;
	}
	if (!isHostTab(target, tabId)) return;
	openedHostTabs.delete(key);
	openingHostTabs.delete(key);
	closingHostTabs.add(key);
	let pendingClose: OwedHostTabClose | undefined;
	if (owed) {
		const remote = target.tabPeer;
		const peer =
			remote &&
			Object.values(usePeerMirrorStore.getState().peers).find(
				(candidate) => candidate.remoteId === remote.remoteId && hostReportIsCurrent(candidate)
			);
		const agent = peer
			? peer.agents.find((candidate) => candidate.id === target.agentId)
			: undefined;
		pendingClose = {
			...owed,
			inFlight: true,
			retryAt: undefined,
			wasListed: owed.wasListed || agent?.aiTabs?.some((tab) => tab.id === tabId),
		};
		closeWhenListed.set(key, pendingClose);
	}
	const action = { kind: 'close-tab', tabId } as const;
	void callMirroredAgentAction(target.tabPeer, target.agentId, action).then((answer) => {
		if (pendingClose && closeWhenListed.get(key) === pendingClose) {
			if (!answer?.ok && (!answer || answer.notSent || mayHaveBeenDone(answer))) {
				pendingClose.inFlight = false;
				pendingClose.retryAt = Date.now() + PENDING_HOST_TAB_RETRY_MS;
			} else {
				closeWhenListed.delete(key);
			}
		}
		if (answer?.ok) return;
		closingHostTabs.delete(key);
		if (pendingClose && (!answer || answer.notSent || mayHaveBeenDone(answer))) {
			// A quiet host can still list the tab. Wake the sync to arm the retry.
			usePeerMirrorStore.setState({});
			return;
		}
		settleMirroredAnswer(action, answer);
		// The tab is still on the host: wake the sync so it draws it again.
		usePeerMirrorStore.setState({});
	});
}

/** One field of a tab edited here and sent to its host, with the request that sent it. */
interface PendingHostTabField<T> {
	value: T;
	/** The request that sent `value`: only its own answer or wait settles the field. */
	token: number;
	/** That request was answered: the host took it, so its report of `value` is the echo. */
	answered: boolean;
}

interface PendingHostTabEdit {
	name?: PendingHostTabField<string>;
	starred?: PendingHostTabField<boolean>;
	pinnedMessages?: PendingHostTabField<MessagePin[]>;
}

type HostTabEditField = keyof PendingHostTabEdit;
type HostTabEditValue = string | boolean | MessagePin[];

const HOST_TAB_EDIT_FIELDS: readonly HostTabEditField[] = ['name', 'starred', 'pinnedMessages'];

/**
 * Name, star and pin edits sent to a host that it has not reported back yet. A
 * local tab draws its own edit at once; a hosted tab's next sync drew the host's older value until
 * the host's update landed, so a new name or star blinked back for a frame, each blink a commit of
 * the whole window (L36). A field is kept until the host reports its value after taking its own
 * request (a report before the answer may still be the value from before), the host refuses it
 * (its value stands), or `HOST_TAB_EDIT_ECHO_MS` after the host took it (a host that never reports
 * it must not hide a later change made elsewhere). A newer edit of the same field replaces an older
 * one, and the older request's answer and wait leave the newer one alone.
 */
const pendingHostTabEdits = new Map<string, PendingHostTabEdit>();
let lastHostTabEditToken = 0;

/** How long an edit the host took is drawn while its update is on the way. */
export const HOST_TAB_EDIT_ECHO_MS = 2000;

const sameHostName = (a: string | null | undefined, b: string | null | undefined) =>
	(a || null) === (b || null);

function hostReportsField(
	field: HostTabEditField,
	value: HostTabEditValue,
	host: Pick<AITabRecord, HostTabEditField> | undefined
): boolean {
	if (!host) return false;
	if (field === 'pinnedMessages') {
		return (
			host.pinnedMessages !== undefined &&
			sameMessagePins(normalizeMessagePins(host.pinnedMessages), value as MessagePin[])
		);
	}
	return field === 'name'
		? sameHostName(host.name, value as string)
		: (host.starred === true) === value;
}

/**
 * The edits of `target`'s tabs the host has not reported yet, by tab id, for the sync to draw
 * (`HostedProjectionInput.editing`). An edit the host took and now reports is settled here.
 */
export function hostTabEditsOf(target: HostedTarget): Map<string, HostTabEdit> {
	const prefix = hostTabKey(target, '');
	const edits = new Map<string, HostTabEdit>();
	for (const [key, pending] of [...pendingHostTabEdits]) {
		if (!key.startsWith(prefix)) continue;
		const tabId = key.slice(prefix.length);
		const host = target.agent?.aiTabs?.find((tab) => tab.id === tabId);
		const left: PendingHostTabEdit = { ...pending };
		for (const field of HOST_TAB_EDIT_FIELDS) {
			const entry = left[field];
			if (entry?.answered && hostReportsField(field, entry.value, host)) delete left[field];
		}
		if (Object.keys(left).length === 0) {
			pendingHostTabEdits.delete(key);
			continue;
		}
		pendingHostTabEdits.set(key, left);
		edits.set(tabId, {
			...(left.name ? { name: left.name.value } : {}),
			...(left.starred ? { starred: left.starred.value } : {}),
			...(left.pinnedMessages ? { pinnedMessages: left.pinnedMessages.value } : {}),
		});
	}
	return edits;
}

/** Draw `value` for `field` of `key` until its request settles. Returns the request's token. */
function holdHostTabField(
	key: string,
	field: HostTabEditField,
	value: HostTabEditValue,
	answered: boolean
): number {
	const token = ++lastHostTabEditToken;
	pendingHostTabEdits.set(key, {
		...pendingHostTabEdits.get(key),
		[field]: { value, token, answered },
	});
	return token;
}

/** Apply `change` to `field` of `key` when it still holds the request `token`, then wake the sync. */
function settleHostTabField(
	key: string,
	field: HostTabEditField,
	token: number,
	change: 'answered' | 'drop'
): void {
	const pending = pendingHostTabEdits.get(key);
	const entry = pending?.[field];
	if (!pending || !entry || entry.token !== token) return;
	const left: PendingHostTabEdit = { ...pending };
	if (change === 'drop') delete left[field];
	else Object.assign(left, { [field]: { ...entry, answered: true } });
	if (Object.keys(left).length === 0) pendingHostTabEdits.delete(key);
	else pendingHostTabEdits.set(key, left);
	// The host may already report it, or its own value is drawn again: wake the sync.
	usePeerMirrorStore.setState({});
}

/** End the field's wait `HOST_TAB_EDIT_ECHO_MS` after the host took the request `token`. */
function endHostTabFieldWait(key: string, field: HostTabEditField, token: number): void {
	setTimeout(() => settleHostTabField(key, field, token, 'drop'), HOST_TAB_EDIT_ECHO_MS);
}

/** The host took the request `token`: its report settles the field, or the wait ends it. */
function hostTookTabField(key: string, field: HostTabEditField, token: number): void {
	settleHostTabField(key, field, token, 'answered');
	endHostTabFieldWait(key, field, token);
}

/**
 * Send a tab's name, star or pins to its host, and draw them as edited until the host reports them.
 * Pins sent to a host too old to keep them (`message-pins`) stay on this machine, and nothing is
 * said: they work here as they did before. `quiet`: no red toast on any other refusal either.
 */
function sendHostTabEdit(
	target: HostedTarget,
	tabId: string,
	field: HostTabEditField,
	value: HostTabEditValue,
	opts: { quiet?: boolean } = {}
): void {
	const key = hostTabKey(target, tabId);
	const token = holdHostTabField(key, field, value, false);
	const action: PeerAgentAction =
		field === 'name'
			? { kind: 'rename-tab', tabId, name: value as string }
			: field === 'starred'
				? { kind: 'star-tab', tabId, starred: value === true }
				: { kind: 'update-tab', tabId, patch: { pinnedMessages: value as MessagePin[] } };
	void callMirroredAgentAction(target.tabPeer, target.agentId, action).then((answer) => {
		// Held for this run, so a list the old host's own user keeps does not replace this one.
		if (field === 'pinnedMessages' && answer?.ok === false && answer.code === 'unsupported') return;
		if (!opts.quiet) settleMirroredAnswer(action, answer);
		if (answer?.ok) hostTookTabField(key, field, token);
		else settleHostTabField(key, field, token, 'drop');
	});
}

/** Give a host tab the pins this machine's tab has now, for every computer connected to the host. */
export function pinHostedTab(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'>,
	tabId: string,
	pins: MessagePin[]
): void {
	const target = hostedTargetOf(session);
	if (target && isHostTab(target, tabId)) sendHostTabEdit(target, tabId, 'pinnedMessages', pins);
}

/** Tabs whose local pins were offered to the host since it was last connected, by host tab key. */
const offeredPins = new Set<string>();

/**
 * Give the host the pins of every tab it holds no pins for: pins made before the host could keep
 * them, or brought back with a reopened conversation. Offered once per connection (`reconnected`
 * starts over), and quietly: refused, they stay here.
 */
export function offerLocalPins(session: Session, reconnected: boolean): void {
	const target = hostedTargetOf(session);
	if (!target?.agent) return;
	for (const tab of session.aiTabs) {
		if (!tab.pinnedMessages?.length) continue;
		const key = hostTabKey(target, tab.id);
		if (reconnected) offeredPins.delete(key);
		const host = target.agent.aiTabs?.find((candidate) => candidate.id === tab.id);
		if (!host || host.pinnedMessages !== undefined || offeredPins.has(key)) continue;
		offeredPins.add(key);
		sendHostTabEdit(target, tab.id, 'pinnedMessages', tab.pinnedMessages, { quiet: true });
	}
}

/** Rename a host tab too. An empty name clears it. */
export function renameHostedTab(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'> | null | undefined,
	tabId: string,
	name: string
): void {
	const target = hostedTargetOf(session);
	if (target && isHostTab(target, tabId)) sendHostTabEdit(target, tabId, 'name', name);
}

/**
 * Rename a host tab and wait for the host's answer, for Rename Tab: a name the host refused keeps
 * the modal open with what the person typed, and the reason in it (no toast). Null for a tab that
 * is not a host's (a local or SSH rename, which is applied here and cannot be refused).
 */
export function renameHostedTabSettled(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'> | null | undefined,
	tabId: string,
	name: string
): Promise<ModalSaveOutcome> | null {
	const target = hostedTargetOf(session);
	if (!target || !isHostTab(target, tabId)) return null;
	return actOnMirroredAgentQuietly(target.tabPeer, target.agentId, {
		kind: 'rename-tab',
		tabId,
		name,
	}).then((answer) => {
		if ('error' in answer) return { saved: false, reason: answer.error };
		// The host took it: this name is drawn until the host reports it, over an auto-name still
		// waiting for its own report.
		// The caller writes the name here next, so the sync need not wake for it.
		const key = hostTabKey(target, tabId);
		endHostTabFieldWait(key, 'name', holdHostTabField(key, 'name', name, true));
		return { saved: true };
	});
}

/**
 * Push one tab's composer setting to the host too. Model, effort, read-only, and save to History
 * travel with each turn (`hostedTurnOverrides()`); a setting that decides what the host's process
 * streams, such as thinking, has to be on the host's tab before the turn starts.
 */
export function updateHostedTab(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'>,
	tabId: string,
	patch: TabPatch
): void {
	const target = hostedTargetOf(session);
	if (target && isHostTab(target, tabId)) {
		void actOnMirroredAgent(target.tabPeer, target.agentId, {
			kind: 'update-tab',
			tabId,
			patch,
		});
	}
}

/**
 * A wizard that ran here for a hosted tab ends as a local one does: the tab keeps the name the
 * wizard gave it and resumes the wizard's provider session (`flattenWizardIntoTab()`). Both live
 * on the host's tab, which runs the next turn, so push whichever differs there. Reads the tab as
 * the flatten left it in the store; the host's name and session come back on the next sync. A
 * no-op for an agent that is not hosted.
 */
export function settleHostedWizardTab(sessionId: string, tabId: string): void {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const target = hostedTargetOf(session);
	if (!session || !target) return;
	const tab = session.aiTabs.find((candidate) => candidate.id === tabId);
	const hostTab = target.agent?.aiTabs?.find((candidate) => candidate.id === tabId);
	if (!tab || !hostTab) return;
	if (tab.name && tab.name !== hostTab.name) {
		void renameMirrorTab(target.tabPeer, target.agentId, tabId, tab.name);
	}
	if (tab.agentSessionId && tab.agentSessionId !== hostTab.agentSessionId) {
		void actOnMirroredAgent(target.tabPeer, target.agentId, {
			kind: 'update-tab',
			tabId,
			patch: { agentSessionId: tab.agentSessionId },
		});
	}
}

/** Star or unstar a host tab too. */
export function starHostedTab(
	session: Pick<Session, 'liftedTo' | 'sessionSshRemoteConfig'>,
	tabId: string,
	starred: boolean
): void {
	const target = hostedTargetOf(session);
	if (target && isHostTab(target, tabId)) sendHostTabEdit(target, tabId, 'starred', starred);
}

/**
 * A hosted agent's host did not start the Auto Run: `startBatchRun()` rejects with it, so a caller
 * that must answer someone (a browser client, the CLI) can say so. `startHostedAutoRun()` already
 * showed the host's own reason in a red toast, so a caller that toasts its failures skips this one.
 */
export class HostedAutoRunNotStartedError extends Error {
	constructor() {
		super("The agent's host did not start the Auto Run.");
		this.name = 'HostedAutoRunNotStartedError';
	}
}

/**
 * Start an Auto Run on the host: the Auto Run panel's Run for a hosted agent. The host runs the
 * loop, as it does for `maestro-cli auto-run`, over the same documents (the folder the panel
 * reads on the host's machine over SSH), prompt, loop, model, and effort. True when the host took it;
 * a refusal shows as a toast. A no-op (false) for an agent that is not hosted.
 *
 * Also carried: the task selection mode and the run's auto-resume fields. A worktree run comes here
 * as the worktree agent's run (`resolveAutoRunDispatchTarget()`). The host opens no pull request at
 * its end, so a run that asked for one says so.
 */
export async function startHostedAutoRun(
	session: Pick<Session, 'name' | 'liftedTo' | 'autoRunFolderPath'>,
	config: BatchRunConfig,
	folderPath: string
): Promise<boolean> {
	const target = hostedTargetOf(session);
	if (!target) return false;
	const goal = config.goalConfig;
	if (goal) {
		const result = await actOnMirroredAgent(target.address ?? target.peerId, target.agentId, {
			kind: 'goal-run',
			launch: {
				goal: goal.goal,
				...(goal.exitCriteria.trim() ? { exitCriteria: goal.exitCriteria } : {}),
				...goalVerifyCommandField(goal.verifyCommand),
				maxIterations: goal.maxIterations,
				...(typeof goal.persistHours === 'number' ? { persistHours: goal.persistHours } : {}),
				...(config.model ? { model: config.model } : {}),
				...(config.effort ? { effort: config.effort } : {}),
			},
		});
		if (result?.kind !== 'goal-run') return false;
		warnNoPullRequest(session, config);
		return true;
	}
	// The documents were listed from `folderPath`, the folder the panel reads on the host's machine
	// over SSH, so each is named by its full path under it. The host's own folder is only a fallback:
	// it can lag a folder chosen here (the settings sync keeps one outside the working directory
	// behind), and a document outside it is refused by the host instead of running the wrong file.
	const hostFolder =
		folderPath || session.autoRunFolderPath || target.agent?.autoRunFolderPath || '';
	const result = await actOnMirroredAgent(target.address ?? target.peerId, target.agentId, {
		kind: 'auto-run',
		launch: {
			documents: config.documents.map((document) => ({
				file: joinPath(hostFolder, `${document.filename}.md`),
				...(document.resetOnCompletion ? { resetOnCompletion: true } : {}),
			})),
			...(config.loopEnabled ? { loop: true } : {}),
			...(config.loopEnabled && typeof config.maxLoops === 'number'
				? { maxLoops: config.maxLoops }
				: {}),
			...(config.model ? { model: config.model } : {}),
			...(config.effort ? { effort: config.effort } : {}),
			...(config.prompt.trim() ? { prompt: config.prompt } : {}),
			...(config.ignoreModelHints ? { ignoreModelHints: true } : {}),
			...(config.taskSelectionMode === 'document'
				? { taskSelectionMode: 'document' as const }
				: {}),
			...autoResumeFields(config),
		},
	});
	if (result?.kind !== 'auto-run') return false;
	warnNoPullRequest(session, config);
	return true;
}

/** The run was asked to open a pull request, which a run on a host does not do. */
function warnNoPullRequest(session: Pick<Session, 'name'>, config: BatchRunConfig): void {
	if (!config.worktree?.createPROnCompletion) return;
	notifyToast({
		color: 'yellow',
		title: 'No pull request will be opened',
		message: `"${session.name}" runs on its host, which opens no pull request when the run ends. Create it from the worktree agent's git menu (branch ${config.worktree.branchName}) once the run is done.`,
		flashWhenToastsOff: true,
	});
}

/**
 * Steer a hosted agent's run on the host that runs it (the Thought Stream's Steer). Undefined for
 * an agent that is not hosted, so the caller steers its own run; otherwise what the host said
 * (`steerMirrorAutoRun()`: no toast, the caller reports a failure).
 */
export function steerHostedAutoRun(
	session: Pick<Session, 'liftedTo'> | null | undefined,
	input: SteeringCommandInput
): Promise<MirrorSteeringAnswer> | undefined {
	const target = hostedTargetOf(session);
	if (!target) return undefined;
	return steerMirrorAutoRun(target.address ?? target.peerId, target.agentId, input);
}

/**
 * Stop a hosted agent's run, or answer its pause, on the host that runs it. A refusal shows as a
 * toast. False for an agent that is not hosted, so the caller acts on its own run instead.
 */
export function controlHostedAutoRun(
	session: Pick<Session, 'liftedTo'> | null | undefined,
	control: AutoRunControl
): boolean {
	const target = hostedTargetOf(session);
	if (!target) return false;
	void actOnMirroredAgent(target.address ?? target.peerId, target.agentId, {
		kind: 'auto-run-control',
		control,
	});
	return true;
}
