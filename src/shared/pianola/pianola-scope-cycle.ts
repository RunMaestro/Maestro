/**
 * One durable scope cycle, NODE ONLY. Its scope worker must call this serially;
 * discovery uses metadata and only changed working tabs need history.
 * Transports must enforce the supplied guard at final admission. There is no
 * unguarded fallback, including for a delayed manager reply.
 */
import { createHash } from 'crypto';
import {
	isCurrentTurnCursor,
	sameCurrentTurnCursor,
	isNativeQuestionRequest,
	nativeQuestionMessage,
	type NativeQuestionRequest,
	type CurrentTurnRead,
} from '../currentTurn';
import { canonicalJson } from '../canonicalJson';
import type { DesktopSessionsSnapshot } from '../desktopTabs';
import type { PianolaFsStore } from './fs-store';
import {
	isPianolaWatchSelection,
	resolvePianolaScopeOwnership,
	type PianolaScopeCandidate,
	type PianolaScopeOwner,
	type PianolaScopeTab,
} from './pianola-scope';
import {
	PIANOLA_CURSOR_UNAVAILABLE,
	validatePianolaScopeCheckpoint,
	isPianolaScopeCursor,
	type PianolaScopeCheckpoint,
	type PianolaScopeCheckpointTab,
	type PianolaScopeCursor,
} from './pianola-scope-checkpoint';
import {
	initialWatchState,
	rehydrateWatchState,
	runWatchIteration,
	type IterationResult,
	type PianolaJudgmentRequest,
	type WatchDeps,
	type WatchTarget,
} from './pianola-watcher';
import type { PianolaDecisionRecord, PianolaSupervisedTarget } from './storage';
import { maxRisk } from './pianola-risk';
import { AUTO_DRIVE_ANSWERS_REASON, autoDriveOwnsAsk, decide } from './pianola-policy';
import type { PianolaMessage } from './types';
import {
	startPianolaDecision,
	updatePianolaDecision,
	reconcilePianolaDecision,
	releaseHandedTurn,
	pausePianolaScopeDecisions,
} from './pianola-decision-lifecycle';
import { ONLY_WATCHES, onlyWatches } from './pianola-standing';

export interface PianolaScopeSnapshotTab extends PianolaScopeTab {
	agentSessionId?: string | null;
	/** Host creation time, never the provider session's creation time. */
	createdAt: number;
	busy: boolean;
	nativeQuestion?: NativeQuestionRequest;
	enrollment?: CurrentTurnRead['cursor'];
	/** Persisted history plus a bound incomplete native turn may establish a handover fence. */
	historicalHandover?: CurrentTurnRead['cursor'];
	/** Where the host stood when it looked at an idle chat it cannot read yet. */
	turnBarrier?: CurrentTurnRead['cursor'];
	/** Where the host stood right before the chat's latest turn ran. Only a turn it can prove. */
	turnStart?: CurrentTurnRead['cursor'];
	runStartedRevision?: number;
	cursorAvailable: boolean;
	cursor: PianolaScopeCursor | null;
}

export interface PianolaScopeSnapshot {
	/** Host time captured with the complete owner/tab snapshot. */
	capturedAt: number;
	complete: boolean;
	owners: PianolaScopeOwner[];
	tabs: PianolaScopeSnapshotTab[];
}

export interface PianolaScopeDeliveryGuard {
	/** Binds delayed replies across selection edits, including remove/re-add. */
	enrollmentRevision?: number;
	scopeId: string;
	configurationFingerprint: string;
	bindingFingerprint: string;
	agentId: string;
	tabId: string;
	messageId: string;
	decisionId: string;
	nativeQuestion?: NativeQuestionRequest;
	ruleRevision?: string;
	cursor: PianolaScopeCursor;
}

/** Only a definitive admission rejection permits the watcher's bounded retry. */
export type PianolaScopeDeliveryResult =
	| { status: 'accepted' }
	| { status: 'rejected'; error: string }
	| { status: 'unknown'; error: string };

export interface PianolaScopeCycleDeps {
	store: Pick<
		PianolaFsStore,
		'readSupervisorTargets' | 'readScopeCheckpoint' | 'writeScopeCheckpoint' | 'readDecisions'
	>;
	/** Unavailable/incomplete metadata must throw or return complete:false. */
	readSnapshot: () => Promise<PianolaScopeSnapshot>;
	/** All log entries in native order, with stable IDs. A bounded fetch may refuse. */
	readTranscript: (
		target: WatchTarget,
		expected?: import('../currentTurn').CurrentTurnCursor
	) => Promise<{
		agentId: string;
		tabId: string;
		messages: PianolaMessage[];
		currentTurn?: CurrentTurnRead;
	}>;
	watch: Omit<WatchDeps, 'dispatch' | 'requestJudgment'>;
	dispatch: (
		target: WatchTarget,
		answer: string,
		guard: PianolaScopeDeliveryGuard
	) => Promise<PianolaScopeDeliveryResult>;
	requestJudgment?: (
		request: PianolaJudgmentRequest,
		guard: PianolaScopeDeliveryGuard
	) => Promise<PianolaScopeDeliveryResult>;
}

export interface PianolaScopeCycleResult {
	status: PianolaScopeCheckpoint['status'];
	iterations: Array<{ agentId: string; tabId: string; result: IterationResult }>;
	/** Metadata, history or delivery uncertainty, suitable for scope health. */
	issues: string[];
	/** Continue the current bounded sweep before revisiting an open decision. */
	moreWork?: boolean;
	nextDueAt?: number;
}

function fingerprint(value: unknown): string {
	return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Labels and polling cadence do not change consent; unordered selections are sets. */
export function pianolaScopeConfigurationFingerprint(scope: PianolaScopeCandidate): string {
	const { selection } = scope;
	return fingerprint({
		managerAgentId: scope.managerAgentId,
		mode: selection.mode,
		...(selection.mode === 'agents-and-groups'
			? {
					agentIds: [...selection.agentIds].sort(),
					groupIds: [...selection.groupIds].sort(),
					...(selection.futureLocalAgents === true
						? {
								futureLocalAgents: true,
								futureAgentBaselineIds: [...(selection.futureAgentBaselineIds ?? [])].sort(),
							}
						: {}),
				}
			: selection.mode === 'everything'
				? { excludedGroupIds: [...selection.excludedGroupIds].sort() }
				: {
						projectRoots: [...selection.projectRoots].sort(),
						ownerRoots: selection.ownerRoots,
						includeWorktrees: selection.includeWorktrees,
					}),
		excludedAgentIds: [...selection.excludedAgentIds].sort(),
	});
}

/** All registry entries that can change ownership; labels/cadence are immaterial. */
export function pianolaCoverageRegistryFingerprint(targets: PianolaSupervisedTarget[]): string {
	return fingerprint(
		targets
			.filter((target) => target.kind === 'watch-scope' || target.kind === 'watch')
			.map((target) =>
				target.kind === 'watch-scope'
					? {
							id: target.id,
							enabled: target.enabled,
							createdAt: target.createdAt,
							configuration:
								target.selection && target.managerAgentId
									? pianolaScopeConfigurationFingerprint({
											...target,
											selection: target.selection,
											managerAgentId: target.managerAgentId,
										})
									: null,
						}
					: {
							id: target.id,
							enabled: target.enabled,
							agentId: target.agentId,
							tabId: target.tabId,
							migratedToScopeId: target.migratedToScopeId ?? null,
						}
			)
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
	);
}

/**
 * Extract configured scopes from an unambiguous registry. Duplicate IDs or missing
 * selection/manager configuration throw rather than yielding partial ownership information.
 */
function scopesFrom(targets: PianolaSupervisedTarget[]) {
	if (new Set(targets.map((target) => target.id)).size !== targets.length)
		throw new Error('Ambiguous Pianola registry IDs');
	return targets
		.filter((target) => target.kind === 'watch-scope')
		.map((target) => {
			if (!target.selection || !target.managerAgentId)
				throw new Error('Incomplete Pianola scope configuration');
			return { ...target, selection: target.selection, managerAgentId: target.managerAgentId };
		});
}

/**
 * Require a complete, bounded census with unique owners and tabs. Validate native
 * question/cursor bindings and empty-enrollment shape; malformed evidence raises a census
 * error before ownership or delivery work.
 */
function assertSnapshot(snapshot: PianolaScopeSnapshot): void {
	if (
		snapshot.complete !== true ||
		!Number.isSafeInteger(snapshot.capturedAt) ||
		snapshot.capturedAt < 0 ||
		snapshot.tabs.length > 10000 ||
		new Set(snapshot.owners.map((owner) => owner.id)).size !== snapshot.owners.length ||
		snapshot.tabs.some(
			(tab) =>
				typeof tab.paused !== 'boolean' ||
				typeof tab.consult !== 'boolean' ||
				typeof tab.ephemeral !== 'boolean' ||
				typeof tab.busy !== 'boolean' ||
				(tab.nativeQuestion !== undefined &&
					(!isNativeQuestionRequest(tab.nativeQuestion) ||
						!tab.busy ||
						tab.nativeQuestion.cursor.agentId !== tab.agentId ||
						tab.nativeQuestion.cursor.tabId !== tab.tabId ||
						!sameCurrentTurnCursor(tab.nativeQuestion.cursor, tab.cursor?.native))) ||
				typeof tab.cursorAvailable !== 'boolean' ||
				(tab.enrollment !== undefined &&
					(!isCurrentTurnCursor(tab.enrollment) ||
						tab.enrollment.runId !== null ||
						tab.enrollment.turnId !== null)) ||
				!isPianolaScopeCursor(tab.cursor)
		) ||
		new Set(snapshot.tabs.map((tab) => canonicalJson([tab.agentId, tab.tabId]))).size !==
			snapshot.tabs.length
	)
		throw new PianolaCensusError('Incomplete or ambiguous Pianola scope snapshot');
}

/** A census could not be obtained or was incomplete; the worker may retry it. */
export class PianolaCensusError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PianolaCensusError';
	}
}

/** A new chat shows these until its provider session is on disk. Its turn is proven already. */
const SETTLING_REASONS = new Set([
	'native-provider-binding-pending',
	'native-provider-announcement-unconfirmed',
]);

/** Adapt the native tab-list response without accepting a legacy/partial census. */
export function pianolaScopeSnapshotFromDesktop(raw: unknown): PianolaScopeSnapshot {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw))
		throw new PianolaCensusError('Missing native supervision snapshot');
	const response = raw as Partial<DesktopSessionsSnapshot> & { success?: boolean };
	if (
		response.success !== true ||
		response.supervisionVersion !== 1 ||
		response.complete !== true ||
		!Array.isArray(response.owners) ||
		!Array.isArray(response.sessions) ||
		response.owners.length > 10000 ||
		response.sessions.length > 10000 ||
		response.owners.some(
			(owner) =>
				!owner ||
				typeof owner.id !== 'string' ||
				!owner.id ||
				typeof owner.cwd !== 'string' ||
				!owner.cwd ||
				!(owner.parentSessionId === null || typeof owner.parentSessionId === 'string') ||
				typeof owner.isPianola !== 'boolean' ||
				typeof owner.remote !== 'boolean'
		)
	)
		throw new PianolaCensusError('Incomplete native supervision census');
	const owners = response.owners;
	if (new Set(response.sessions.map((tab) => tab?.tabId)).size !== response.sessions.length)
		throw new PianolaCensusError('Ambiguous native supervision tab IDs');
	const tabs = response.sessions.map((tab) => {
		const info = tab?.supervision;
		const owner = owners.find((candidate) => candidate.id === tab?.agentId);
		if (
			!tab ||
			typeof tab.tabId !== 'string' ||
			!tab.tabId ||
			!Number.isSafeInteger(tab.createdAt) ||
			tab.createdAt < 0 ||
			!info ||
			typeof info.lineageComplete !== 'boolean' ||
			!owner ||
			info.cwd !== owner.cwd ||
			info.parentSessionId !== owner.parentSessionId ||
			info.groupId !== owner.groupId ||
			info.isPianola !== owner.isPianola ||
			info.remote !== owner.remote ||
			typeof info.paused !== 'boolean' ||
			typeof info.busy !== 'boolean'
		)
			throw new PianolaCensusError('Incomplete native supervision tab metadata');
		const native = info.currentTurn;
		const historicalHandover =
			native?.status === 'incomplete' &&
			isCurrentTurnCursor(native.cursor) &&
			native.cursor.agentId === tab.agentId &&
			native.cursor.tabId === tab.tabId &&
			native.cursor.createdAt === tab.createdAt &&
			info.cursorAvailable === true &&
			info.cursor !== null &&
			isPianolaScopeCursor(info.cursor)
				? native.cursor
				: undefined;
		// A chat the host has no row of yet has no publisher either.
		const point = native && {
			...native.cursor,
			sourceGeneration: native.cursor.sourceGeneration || 'none',
		};
		const here =
			isCurrentTurnCursor(point) &&
			point.agentId === tab.agentId &&
			point.tabId === tab.tabId &&
			point.createdAt === tab.createdAt
				? point
				: undefined;
		// Nothing readable yet, but the host's revision still says when it looked. A
		// run that starts later is new, whatever the chat held before.
		const turnBarrier =
			(native?.status === 'incomplete' || native?.status === 'unknown') &&
			info.cursorAvailable === true
				? here
				: undefined;
		const started = native?.runStartedRevision ?? 0;
		const turnStart =
			(native?.status === 'complete' || SETTLING_REASONS.has(native?.reason ?? '')) &&
			here?.runId &&
			here.turnId &&
			started > 0 &&
			started <= here.revision
				? { ...here, revision: started - 1 }
				: undefined;
		return {
			agentId: tab.agentId,
			tabId: tab.tabId,
			createdAt: tab.createdAt,
			agentSessionId: tab.agentSessionId,
			paused: info.paused,
			busy: info.busy,
			nativeQuestion: info.nativeQuestion,
			consult: info.consult,
			ephemeral: info.ephemeral,
			enrollment: native?.enrollment,
			historicalHandover,
			turnBarrier,
			turnStart,
			runStartedRevision: native?.runStartedRevision,
			cursorAvailable: info.currentTurn
				? info.currentTurn.status === 'empty-enrollment' ||
					(info.currentTurn.status === 'complete' && !!info.currentTurn.lastEntry)
				: info.cursorAvailable,
			cursor: info.currentTurn
				? info.currentTurn.status === 'complete' && info.currentTurn.lastEntry
					? {
							...info.currentTurn.lastEntry,
							count: info.currentTurn.entryCount!,
							native: info.currentTurn.cursor,
						}
					: null
				: info.cursor,
		};
	});
	const snapshot = {
		capturedAt: response.capturedAt!,
		complete: true,
		owners,
		tabs,
	};
	assertSnapshot(snapshot);
	return snapshot;
}

/**
 * Hash the identity binding. Directory and group moves that remain selected
 * preserve cursors; changing an owner's parent lineage requires a baseline.
 * Only called after the ownership resolver has verified the entire chain.
 */
export function pianolaScopeBindingFingerprint(
	scope: PianolaScopeCandidate,
	agentId: string,
	owners: PianolaScopeOwner[]
): string {
	const chain: Array<Omit<PianolaScopeOwner, 'cwd' | 'groupId'>> = [];
	let owner = owners.find((candidate) => candidate.id === agentId)!;
	for (;;) {
		chain.push({
			id: owner.id,
			parentSessionId: owner.parentSessionId ?? null,
			isPianola: owner.isPianola,
			remote: owner.remote,
		});
		if (!owner.parentSessionId) break;
		owner = owners.find((candidate) => candidate.id === owner.parentSessionId)!;
	}
	return fingerprint({
		managerAgentId: scope.managerAgentId,
		// Widening a list to all of Maestro leaves the same owner of the same chat.
		mode: isPianolaWatchSelection(scope.selection) ? 'agents-and-groups' : scope.selection.mode,
		chain,
	});
}

/**
 * Compare all scope transcript evidence, including content revisions, question signatures
 * and native cursor. Equal message counts alone cannot certify the same awaiting turn.
 */
function sameCursor(a: PianolaScopeCursor | null, b: PianolaScopeCursor | null): boolean {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.id === b.id &&
			a.count === b.count &&
			a.textLength === b.textLength &&
			a.contentRevision === b.contentRevision &&
			a.contentSignature === b.contentSignature &&
			canonicalJson(a.questionSignatures ?? null) === canonicalJson(b.questionSignatures ?? null) &&
			a.orderMutationRevision === b.orderMutationRevision &&
			sameCurrentTurnCursor(a.native, b.native))
	);
}

/** Constant-size native proof, bound to the exact enrolled turn and ordered prefix.
 * Only a proven question-free enrollment row may develop its first question.
 * Different hashes cannot distinguish a new ask from a historical paraphrase.
 */
function isHistoricalNativeQuestion(
	saved: PianolaScopeCheckpointTab,
	question: NativeQuestionRequest | undefined
): boolean {
	const baseline = saved.baseline?.native;
	return (
		!!saved.historicalNativeQuestions &&
		!!baseline &&
		!!question &&
		baseline.generation === question.cursor.generation &&
		baseline.runId === question.cursor.runId &&
		baseline.turnId === question.cursor.turnId
	);
}

/**
 * An answer's own row makes its chat unreadable until the run it starts is bound to it.
 * A census in that moment must not suspend the chat or move its boundary: the final
 * spawn check would then refuse the very answer it saw arriving. Only for an admitted
 * answer whose send is still open, and only while the host still names the run and turn
 * of the question it answers. The spawn check itself stays as strict as ever.
 */
function isReplyBeingHandedOver(
	saved: PianolaScopeCheckpointTab,
	tab: PianolaScopeSnapshotTab,
	decisions: readonly PianolaDecisionRecord[]
): boolean {
	const now = tab.turnBarrier;
	if (tab.cursorAvailable || tab.busy || tab.paused || !now) return false;
	if (saved.status !== 'active' || !saved.unresolvedIntent?.admitted) return false;
	const { decisionId } = saved.unresolvedIntent;
	const life = decisions.find((record) => record.id === decisionId)?.lifecycle;
	const asked = life?.guard.cursor.native;
	return (
		life?.phase === 'answer' &&
		life.status !== 'done' &&
		life.status !== 'paused' &&
		(life.delivery === 'intent' || life.delivery === 'unknown') &&
		!!asked?.runId &&
		!!asked.turnId &&
		asked.runId === now.runId &&
		asked.turnId === now.turnId &&
		asked.generation === now.generation &&
		asked.sourceGeneration === now.sourceGeneration &&
		asked.createdAt === now.createdAt
	);
}

function isPostHandoverTurn(
	tab: PianolaScopeSnapshotTab,
	handover: CurrentTurnRead['cursor']
): boolean {
	const cursor = tab.cursor?.native;
	const started = tab.runStartedRevision;
	return (
		!!cursor?.runId &&
		!!cursor.turnId &&
		cursor.createdAt === handover.createdAt &&
		cursor.provider === handover.provider &&
		typeof started === 'number' &&
		Number.isSafeInteger(started) &&
		started > 0 &&
		started <= cursor.revision &&
		// A new host generation has no retained run from the previous generation.
		(cursor.generation !== handover.generation || started > handover.revision)
	);
}

/**
 * Whether the chat's latest turn began after this scope last looked at the chat. A quick first
 * turn can be over before the chat is ever listed, and is work like any other finished turn.
 * What ran before that look, or while the chat belonged to nobody here, stays history.
 */
function isUnseenTurn(
	tab: PianolaScopeSnapshotTab,
	saved: PianolaScopeCheckpointTab | undefined,
	bindingFingerprint: string,
	outsideTurns: readonly string[] | undefined
): boolean {
	const start = tab.turnStart;
	if (!start?.turnId || tab.paused || outsideTurns?.includes(start.turnId)) return false;
	if (!saved) return true;
	if (saved.bindingFingerprint !== bindingFingerprint) return false;
	const last = saved.lastSeen?.native;
	// Enrolled and never read: everything in that chat is still to come.
	if (!last) return saved.status === 'active' && !saved.lastSeen && !saved.baseline;
	return start.generation !== last.generation || start.revision >= last.revision;
}

function freshNativeStream(saved: PianolaScopeCheckpointTab, cursor: PianolaScopeCursor): boolean {
	const base = saved.baseline;
	return !!(
		saved.nativeStreamingBaseline &&
		base?.native &&
		cursor.native &&
		base.id === cursor.id &&
		base.count === cursor.count &&
		typeof base.contentSignature === 'string' &&
		typeof cursor.contentSignature === 'string' &&
		base.contentSignature !== cursor.contentSignature &&
		Array.isArray(base.questionSignatures) &&
		base.questionSignatures.length === 0 &&
		Array.isArray(cursor.questionSignatures) &&
		cursor.questionSignatures.length === 1 &&
		sameCurrentTurnCursor({ ...base.native, revision: cursor.native.revision }, cursor.native) &&
		Number.isSafeInteger(cursor.contentRevision) &&
		cursor.contentRevision! > base.native.revision &&
		cursor.contentRevision! <= cursor.native.revision &&
		Number.isSafeInteger(cursor.orderMutationRevision) &&
		cursor.orderMutationRevision! <= base.native.revision
	);
}

function atCursor(messages: PianolaMessage[], cursor: PianolaScopeCursor | null): boolean {
	if (!cursor) return true;
	const message = messages[cursor.count - 1];
	return message?.id === cursor.id && message.content.length >= cursor.textLength;
}

function deliveryOutcome(result: PianolaScopeDeliveryResult): { success: boolean; error?: string } {
	if (result.status === 'accepted') return { success: true };
	if (result.status === 'rejected' && typeof result.error === 'string')
		return { success: false, error: result.error };
	throw new Error('Delivery outcome unknown; automatic retry suspended');
}

/**
 * Restores the checkpoint on every invocation. Persistence failures propagate;
 * the next cycle must read durable state, never continue with an uncommitted
 * in-memory cursor. A thrown/uncertain send retains its intent and is not retried.
 */
export async function runPianolaScopeCycle(
	scopeId: string,
	deps: PianolaScopeCycleDeps,
	options: { dryRun: boolean; maxTabs?: number; shouldStop?: () => boolean; sweep?: Set<string> }
): Promise<PianolaScopeCycleResult> {
	const targets = deps.store.readSupervisorTargets();
	const scopes = scopesFrom(targets);
	const scope = scopes.find((candidate) => candidate.id === scopeId);
	let checkpoint = deps.store.readScopeCheckpoint(scopeId);
	// Coverage clocks/reasons may be refreshed after transcript reads. Only an
	// enrollment/authority change needs the pre-work membership barrier.
	const enrollmentState = (value: PianolaScopeCheckpoint): string =>
		canonicalJson({
			...value,
			lastSnapshotAt: undefined,
			outsideTurns: undefined,
			nextTabIndex: undefined,
			tabs: value.tabs.map(({ coverage: _coverage, ...tab }) => tab),
		});
	const enrolledAtStart = checkpoint ? enrollmentState(checkpoint) : null;
	const result: PianolaScopeCycleResult = { status: 'suspended', iterations: [], issues: [] };
	let persistenceFailed = false;
	let lastPersistedStatus = checkpoint?.status;
	let externallySuspended = false;
	/**
	 * Persist cycle progress while respecting a host suspension or newer enrollment. Carry
	 * forward durable admitted intents and latch write failure so an older in-memory cycle
	 * cannot restore send authority.
	 */
	const persist = (durable = false): void => {
		try {
			// The host may suspend the scope while this child awaits I/O. Never
			// overwrite that pause with an older in-memory armed checkpoint.
			const current = deps.store.readScopeCheckpoint(scopeId);
			if ((current?.enrollmentRevision ?? 0) > (checkpoint?.enrollmentRevision ?? 0))
				throw new Error('Scope enrollment changed; discard the old cycle and reload');
			if (current?.status === 'suspended' && lastPersistedStatus !== 'suspended')
				externallySuspended = true;
			if (
				externallySuspended ||
				!deps.store
					.readSupervisorTargets()
					.some((target) => target.id === scopeId && target.enabled)
			)
				checkpoint!.status = 'suspended';
			const currentTabs = new Map(
				current?.tabs.map((tab) => [canonicalJson([tab.agentId, tab.tabId]), tab])
			);
			for (const saved of checkpoint!.tabs) {
				const durable = currentTabs.get(canonicalJson([saved.agentId, saved.tabId]));
				if (
					saved.unresolvedIntent &&
					durable?.unresolvedIntent?.decisionId === saved.unresolvedIntent.decisionId &&
					durable.unresolvedIntent.admitted
				)
					saved.unresolvedIntent.admitted = true;
			}
			deps.store.writeScopeCheckpoint(checkpoint!, durable);
			lastPersistedStatus = checkpoint!.status;
		} catch (error) {
			persistenceFailed = true;
			throw error;
		}
	};
	if (!scope?.enabled) {
		pausePianolaScopeDecisions(
			scopeId,
			{ readDecisions: deps.store.readDecisions, appendDecision: deps.watch.recordDecision },
			deps.watch.now()
		);
		if (checkpoint) {
			checkpoint.status = 'suspended';
			persist();
		}
		return result;
	}
	if (!isPianolaWatchSelection(scope.selection)) {
		// Do not infer consent from old directory roots or replay its checkpoint
		// under a broader whole-agent selection. Explicit reconfiguration follows.
		if (checkpoint) {
			checkpoint.status = 'suspended';
			persist();
		}
		result.issues.push('Legacy scope requires explicit agent/group selection');
		return result;
	}
	const configurationFingerprint = pianolaScopeConfigurationFingerprint(scope);
	let snapshot: PianolaScopeSnapshot;
	try {
		snapshot = await deps.readSnapshot();
		assertSnapshot(snapshot);
		if (checkpoint && snapshot.capturedAt < (checkpoint.lastSnapshotAt ?? checkpoint.activatedAt))
			throw new Error('Pianola host clock precedes activation; scope remains inert');
	} catch (error) {
		// Keep the last successful census as historical evidence, while exposing
		// the most recent failure immediately (even within its freshness window).
		const observedAt = Date.parse(deps.watch.now());
		if (!checkpoint)
			checkpoint = {
				version: 1,
				scopeId,
				configurationFingerprint,
				activatedAt: observedAt,
				status: 'suspended',
				tabs: [],
			};
		checkpoint.lastCycleError = {
			observedAt,
			reason: (error instanceof Error ? error.message : 'Native census unavailable').slice(0, 4000),
		};
		persist();
		throw error;
	}
	const firstActivation = !checkpoint;
	const resume = checkpoint?.status !== 'armed';
	if (!checkpoint) {
		checkpoint = {
			version: 1,
			scopeId,
			configurationFingerprint,
			activatedAt: snapshot.capturedAt,
			status: 'baselining',
			tabs: [],
		};
		persist();
	} else if (!validatePianolaScopeCheckpoint(checkpoint, scopeId)) {
		throw new Error('Invalid Pianola scope checkpoint');
	}
	const configurationChanged = checkpoint.configurationFingerprint !== configurationFingerprint;
	const decisions = deps.store.readDecisions();
	for (const record of decisions) {
		if (record.lifecycle?.guard.scopeId !== scopeId || record.lifecycle.status === 'done') continue;
		const tab = snapshot.tabs.find(
			(candidate) => candidate.agentId === record.agentId && candidate.tabId === record.tabId
		);
		const ownership = tab
			? resolvePianolaScopeOwnership(
					tab,
					snapshot.owners,
					scopes,
					targets.filter((target) => target.kind === 'watch')
				)
			: null;
		if (!tab || tab.paused || ownership?.kind !== 'scope' || ownership.scopeId !== scopeId) {
			const status = !tab ? 'blocked' : 'paused';
			if (record.lifecycle.status !== status)
				deps.watch.recordDecision(
					updatePianolaDecision(
						record,
						{
							status,
							nextActor: !tab ? 'operator' : 'none',
							nextAction: !tab
								? 'Restore the original requesting agent/tab; never redirect its answer'
								: 'Resume the selected agent/scope, then revalidate the original ask',
						},
						deps.watch.now()
					)
				);
		}
	}
	const savedByKey = new Map(
		checkpoint.tabs.map((tab) => [canonicalJson([tab.agentId, tab.tabId]), tab])
	);
	const liveKeys = new Set(snapshot.tabs.map((tab) => canonicalJson([tab.agentId, tab.tabId])));
	for (const saved of checkpoint.tabs) {
		if (!liveKeys.has(canonicalJson([saved.agentId, saved.tabId]))) {
			delete saved.handover;
			delete saved.emptyEnrollment;
			saved.status = 'closed';
			saved.coverage = {
				observedAt: snapshot.capturedAt,
				status: 'closed',
				ownerScopeId: null,
				reason: 'Tab absent from the complete native census',
				nextActor: 'none',
				nextAction: 'Re-enroll with a fresh baseline if the tab returns',
			};
		}
	}
	const working: Array<{ tab: PianolaScopeSnapshotTab; saved: PianolaScopeCheckpointTab }> = [];
	const outsideTurns: string[] = [];
	for (const tab of snapshot.tabs) {
		const key = canonicalJson([tab.agentId, tab.tabId]);
		let saved = savedByKey.get(key);
		// Paused members are included in the enrollment baseline, never in work.
		const ownership = resolvePianolaScopeOwnership(
			{ ...tab, paused: false },
			snapshot.owners,
			scopes,
			targets.filter((target) => target.kind === 'watch')
		);
		if (ownership.kind !== 'scope' || ownership.scopeId !== scopeId) {
			if (tab.turnStart?.turnId) outsideTurns.push(tab.turnStart.turnId);
			if (saved) {
				delete saved.handover;
				delete saved.emptyEnrollment;
				saved.status = 'suspended';
				saved.coverage = {
					observedAt: snapshot.capturedAt,
					status: 'excluded',
					ownerScopeId: ownership.kind === 'scope' ? ownership.scopeId : null,
					reason: ownership.kind === 'excluded' ? ownership.reason : `Owned by ${ownership.kind}`,
					nextActor: 'none',
					nextAction: 'Coverage belongs to the current selection/owner',
				};
			}
			continue;
		}
		const firstNativeTurn =
			!!saved?.emptyEnrollment &&
			!!tab.enrollment &&
			canonicalJson(saved.emptyEnrollment) === canonicalJson(tab.enrollment) &&
			!tab.paused &&
			!resume &&
			!configurationChanged &&
			!firstActivation;
		if (!tab.enrollment || tab.paused) {
			if (saved) delete saved.emptyEnrollment;
		}
		if (!tab.cursorAvailable && firstNativeTurn) continue;
		const binding = pianolaScopeBindingFingerprint(scope, tab.agentId, snapshot.owners);
		const observedBinding = tab.cursor?.native ?? tab.historicalHandover ?? tab.enrollment;
		if (
			saved?.handover &&
			(tab.paused ||
				resume ||
				configurationChanged ||
				saved.bindingFingerprint !== binding ||
				tab.createdAt !== saved.handover.createdAt ||
				(observedBinding && observedBinding.provider !== saved.handover.provider))
		) {
			delete saved.handover;
			saved.status = 'suspended';
		}
		if (saved && isReplyBeingHandedOver(saved, tab, decisions)) continue;
		const unseen =
			!resume &&
			!configurationChanged &&
			!firstActivation &&
			isUnseenTurn(tab, saved, binding, checkpoint.outsideTurns);
		const atHandover = saved?.handover;
		const firstHandoverTurn = !!atHandover && isPostHandoverTurn(tab, atHandover);
		// Proven empty, a chat needs no such point: it is enrolled as new below.
		if (tab.cursor && atHandover && !firstHandoverTurn) continue;
		// Only the name of its provider session is not on disk yet. What is known of it stands.
		if (
			!tab.cursorAvailable &&
			tab.turnStart &&
			!tab.paused &&
			!resume &&
			!configurationChanged &&
			!atHandover &&
			saved?.status === 'active' &&
			saved.bindingFingerprint === binding
		)
			continue;
		if (!tab.cursorAvailable) {
			// Persist even first-enrollment failures: otherwise a missing cursor
			// disappears from the status API entirely.
			if (!saved) {
				saved = {
					agentId: tab.agentId,
					tabId: tab.tabId,
					baseline: null,
					lastSeen: null,
					state: initialWatchState(),
					status: 'suspended',
					unresolvedIntent: null,
				};
				checkpoint.tabs.push(saved);
				savedByKey.set(key, saved);
			}
			if (!atHandover) saved.status = 'suspended';
			// The first turn started after this census is tracked from its first word, and so
			// is one that ran already when nobody here had looked at it.
			const from = unseen ? tab.turnStart : tab.busy && tab.turnStart ? undefined : tab.turnBarrier;
			if (!saved.handover && !tab.paused && from) {
				saved.handover = from;
				saved.bindingFingerprint = binding;
			}
			saved.coverage = {
				observedAt: snapshot.capturedAt,
				status: tab.paused ? 'paused' : 'blocked',
				ownerScopeId: scopeId,
				reason: PIANOLA_CURSOR_UNAVAILABLE,
				nextActor: tab.paused ? 'none' : 'operator',
				nextAction: tab.paused
					? 'Resume the tab to enroll it'
					: 'Restore native transcript cursor access; next census baselines this tab',
			};
			result.issues.push(`Transcript cursor unavailable: ${tab.agentId}/${tab.tabId}`);
			continue;
		}
		// A handover is an enrollment barrier even if an older worker overwrote
		// its prepared checkpoint. Busy historical asks never become new work.
		const historicalAtHandover =
			!unseen &&
			((scope.legacyMigration !== undefined &&
				tab.createdAt <= scope.legacyMigration.completedAt) ||
				// A late/imported future identity is not evidence of a new current ask.
				// Only tabs created after the last native census may expose first work.
				((scope.selection.mode === 'everything' || scope.selection.futureLocalAgents === true) &&
					!saved &&
					tab.createdAt <= (checkpoint.lastSnapshotAt ?? checkpoint.activatedAt)) ||
				// A host-prepared historical baseline stays historical on resume, even
				// when the same assistant entry grew while its tab was busy/paused.
				(!!saved?.baseline &&
					saved.baselineBusy === false &&
					tab.cursor?.id === saved.baseline.id &&
					tab.cursor.count === saved.baseline.count));
		const needsBaseline =
			!firstHandoverTurn &&
			(firstActivation ||
				resume ||
				saved?.status !== 'active' ||
				saved.bindingFingerprint !== binding ||
				(!firstNativeTurn &&
					!!tab.cursor?.native &&
					(!saved?.lastSeen?.native ||
						canonicalJson({
							...saved.lastSeen.native,
							revision: 0,
							runId: null,
							turnId: null,
							agentSessionId: null,
						}) !==
							canonicalJson({
								...tab.cursor.native,
								revision: 0,
								runId: null,
								turnId: null,
								agentSessionId: null,
							}))));
		if (!saved) {
			// Only a genuinely new host-created tab may expose its first ask, or one whose
			// turn the host saw run. An old/unknown timestamp, re-enrollment or ownership
			// change baselines it.
			const createdAfterActivation =
				unseen ||
				(!firstActivation &&
					!resume &&
					!configurationChanged &&
					checkpoint.lastSnapshotAt !== undefined &&
					tab.createdAt > checkpoint.lastSnapshotAt &&
					tab.createdAt <= snapshot.capturedAt);
			saved = {
				agentId: tab.agentId,
				tabId: tab.tabId,
				bindingFingerprint: binding,
				emptyEnrollment: tab.enrollment,
				baseline: createdAfterActivation && !tab.paused ? null : tab.cursor,
				historicalNativeQuestions: !createdAfterActivation && historicalAtHandover,
				nativeStreamingBaseline:
					!!tab.cursor?.native &&
					tab.busy &&
					!tab.paused &&
					(firstActivation || !resume) &&
					!historicalAtHandover,
				baselineBusy: !tab.cursor?.native && tab.busy && !tab.paused && !historicalAtHandover,
				lastSeen: createdAfterActivation && !tab.paused ? null : tab.cursor,
				state:
					createdAfterActivation && !tab.paused
						? rehydrateWatchState(
								decisions.filter((decision) => decision.agentId === tab.agentId),
								tab.tabId
							)
						: initialWatchState(),
				status: tab.paused ? 'suspended' : 'active',
				unresolvedIntent: null,
			};
			checkpoint.tabs.push(saved);
			savedByKey.set(key, saved);
		} else if (needsBaseline || tab.paused) {
			delete saved.handover;
			saved.emptyEnrollment = tab.enrollment;
			saved.baseline = unseen ? null : tab.cursor;
			saved.historicalNativeQuestions =
				!unseen &&
				!!tab.cursor?.native &&
				(historicalAtHandover || tab.paused || resume || saved.status !== 'active');
			saved.nativeStreamingBaseline =
				!!tab.cursor?.native &&
				tab.busy &&
				!tab.paused &&
				(firstActivation || !resume) &&
				!historicalAtHandover;
			saved.baselineBusy = !tab.cursor?.native && tab.busy && !tab.paused && !historicalAtHandover;
			saved.lastSeen = unseen ? null : tab.cursor;
			saved.bindingFingerprint = binding;
			saved.state = unseen
				? rehydrateWatchState(
						decisions.filter((decision) => decision.agentId === tab.agentId),
						tab.tabId
					)
				: initialWatchState();
			saved.status = tab.paused ? 'suspended' : 'active';
			// An unresolved intent survives loss of ownership, disable and close.
		}
		if (firstHandoverTurn && saved.status === 'suspended') saved.status = 'active';
		// A renewed scope cannot reuse a streaming exception from its old enrollment.
		if (configurationChanged) saved.nativeStreamingBaseline = false;
		// A transcript failure persists until an actual successful retry. An
		// unchanged cursor alone must never clear the previous failure.
		if (
			tab.paused ||
			!saved.coverage ||
			(saved.coverage.status !== 'blocked' && saved.coverage.status !== 'covered') ||
			needsBaseline
		) {
			saved.coverage = {
				observedAt: snapshot.capturedAt,
				status: tab.paused ? 'paused' : 'covered',
				ownerScopeId: scopeId,
				reason: tab.paused ? 'Tab paused' : 'Enrolled in current native census',
				nextActor: tab.paused ? 'none' : 'worker',
				nextAction: tab.paused
					? 'Resume the tab to continue monitoring'
					: 'Continue bounded transcript monitoring',
			};
		}
		const nativeQuestion =
			tab.nativeQuestion && !isHistoricalNativeQuestion(saved, tab.nativeQuestion);
		const openDecision = decisions.some(
			(record) =>
				record.agentId === tab.agentId &&
				record.tabId === tab.tabId &&
				record.lifecycle?.guard.scopeId === scopeId &&
				record.lifecycle.status !== 'done'
		);
		if (
			!tab.paused &&
			(!tab.busy || nativeQuestion || openDecision) &&
			(nativeQuestion ||
				saved.coverage?.status === 'blocked' ||
				!sameCursor(saved.lastSeen, tab.cursor) ||
				saved.baselineBusy ||
				saved.state.pendingRetry ||
				saved.state.pendingHandoff ||
				openDecision)
		)
			working.push({ tab, saved });
	}
	if (checkpoint.tabs.length > 10000) throw new Error('Pianola scope checkpoint membership limit');
	checkpoint.configurationFingerprint = configurationFingerprint;
	checkpoint.lastSnapshotAt = snapshot.capturedAt;
	checkpoint.outsideTurns = outsideTurns.length ? outsideTurns : undefined;
	checkpoint.coverageRegistryFingerprint = pianolaCoverageRegistryFingerprint(targets);
	checkpoint.status = 'armed';
	delete checkpoint.lastCycleError;
	// Commit changed membership/baselines before any rule, handoff or notice.
	if (enrollmentState(checkpoint) !== enrolledAtStart) persist(true);
	result.status = checkpoint.status;
	if (checkpoint.status !== 'armed') return result;
	// Rotate over the census, not just changed tabs, so a failing/active prefix
	// cannot starve later agents. One scope child does serial, bounded work.
	const start = (checkpoint.nextTabIndex ?? 0) % Math.max(1, snapshot.tabs.length);
	const maxTabs = Math.max(1, Math.min(100, Math.floor(options.maxTabs ?? 20)));
	const positions = new Map(snapshot.tabs.map((tab, index) => [tab, index]));
	const eligible = working.filter(
		({ tab }) => !options.sweep?.has(canonicalJson([tab.agentId, tab.tabId]))
	);
	result.moreWork = eligible.length > maxTabs;
	eligible.sort(
		(a, b) =>
			((positions.get(a.tab)! - start + snapshot.tabs.length) % snapshot.tabs.length) -
			((positions.get(b.tab)! - start + snapshot.tabs.length) % snapshot.tabs.length)
	);
	const unattempted = new Set(
		eligible
			.filter(({ saved }) => saved.coverage?.status !== 'blocked')
			.map(({ tab }) => canonicalJson([tab.agentId, tab.tabId]))
	);
	for (const { tab, saved } of eligible.slice(0, maxTabs)) {
		if (options.shouldStop?.() || externallySuspended) break;
		options.sweep?.add(canonicalJson([tab.agentId, tab.tabId]));
		checkpoint.nextTabIndex = (positions.get(tab)! + 1) % snapshot.tabs.length;
		unattempted.delete(canonicalJson([tab.agentId, tab.tabId]));
		const nativeQuestion = isHistoricalNativeQuestion(saved, tab.nativeQuestion)
			? undefined
			: tab.nativeQuestion;
		try {
			const target: WatchTarget = {
				agentId: tab.agentId,
				tabId: tab.tabId,
				projectPath: snapshot.owners.find((owner) => owner.id === tab.agentId)!.cwd,
				groupId: snapshot.owners.find((owner) => owner.id === tab.agentId)!.groupId,
			};
			const history = await deps.readTranscript(target, tab.cursor?.native);
			const messages = [...history.messages];
			if (
				history.agentId !== tab.agentId ||
				history.tabId !== tab.tabId ||
				messages.length !== (tab.cursor?.count ?? 0) ||
				new Set(messages.map((message) => message.id)).size !== messages.length ||
				messages.some((message) => !message.id) ||
				(!tab.cursor?.native && !atCursor(messages, tab.cursor)) ||
				(!tab.cursor?.native && !atCursor(messages, saved.baseline)) ||
				(!tab.cursor?.native && !atCursor(messages, saved.lastSeen)) ||
				(tab.cursor?.native &&
					(!sameCurrentTurnCursor(history.currentTurn?.cursor, tab.cursor.native) ||
						history.currentTurn?.lastEntry?.contentRevision !== tab.cursor.contentRevision ||
						history.currentTurn?.lastEntry?.contentSignature !== tab.cursor.contentSignature ||
						history.currentTurn?.lastEntry?.orderMutationRevision !==
							tab.cursor.orderMutationRevision)) ||
				(!tab.cursor?.native &&
					tab.cursor &&
					messages[messages.length - 1]?.content.length !== tab.cursor.textLength)
			)
				throw new Error('Transcript cursor gap or changed snapshot');
			// Classify the full transcript so earlier assistant intent in the current
			// turn still raises risk. Eligibility is separate: unchanged history must
			// never become actionable just because a tool/system entry was appended.
			const offset =
				tab.cursor?.native &&
				saved.baseline?.native &&
				tab.cursor.native.turnId !== saved.baseline.native.turnId
					? 0
					: (saved.baseline?.count ?? 0);
			if (
				tab.cursor?.native &&
				saved.baseline?.native &&
				tab.cursor.native.turnId === saved.baseline.native.turnId &&
				messages[saved.baseline.count - 1]?.id !== saved.baseline.id
			)
				throw new Error('Enrollment boundary lost in current turn');
			const actionableIds = new Set(messages.slice(offset).map((message) => message.id));
			if (
				(saved.baselineBusy || (tab.cursor && freshNativeStream(saved, tab.cursor))) &&
				saved.baseline
			) {
				const streamed = messages[offset - 1];
				if (streamed?.id === saved.baseline.id && streamed.role === 'assistant')
					actionableIds.add(streamed.id);
			}
			// A native request is its own single-use question generation. This is a
			// classification projection, never a fabricated captured transcript entry.
			if (nativeQuestion) {
				if (messages.some((m) => m.id === nativeQuestion.requestId))
					throw new Error('Request/log identity collision');
				messages.push(nativeQuestionMessage(nativeQuestion));
				actionableIds.add(nativeQuestion.requestId);
			}
			// Settle earlier decisions before classifying another ask. Authorship is
			// established only by the controlled resolution path, never guessed.
			const currentRecords = deps.store.readDecisions();
			let pending = false;
			for (const record of currentRecords) {
				if (
					record.agentId !== tab.agentId ||
					record.tabId !== tab.tabId ||
					record.lifecycle?.guard.scopeId !== scopeId ||
					record.lifecycle.status === 'done'
				)
					continue;
				let observed = reconcilePianolaDecision(record, tab, messages, deps.watch.now());
				if (
					scope.drive !== true &&
					observed.drive?.outcome === 'reading' &&
					observed.lifecycle!.status === 'mira_processing'
				)
					observed = releaseHandedTurn(observed, ONLY_WATCHES, deps.watch.now());
				const life = observed.lifecycle!;
				// A selection edit can leave the same ask and owner in place. Rebind
				// only an unsent answer (or an already delivered judgment), never an
				// answer whose delivery may have reached the recipient.
				if (
					(life.guard.configurationFingerprint !== configurationFingerprint ||
						(life.guard.enrollmentRevision ?? 0) !== (checkpoint.enrollmentRevision ?? 0)) &&
					life.guard.bindingFingerprint === saved.bindingFingerprint &&
					life.managerAgentId === scope.managerAgentId &&
					!life.acknowledgedAt &&
					!saved.unresolvedIntent &&
					!tab.busy &&
					sameCursor(life.guard.cursor, tab.cursor) &&
					actionableIds.has(life.guard.messageId) &&
					messages.some(
						(message) => message.id === life.guard.messageId && message.role === 'assistant'
					) &&
					((life.phase === 'none' && life.delivery === 'not_sent') ||
						(life.phase === 'judgment' && life.delivery === 'accepted') ||
						(life.phase === 'answer' && life.delivery === 'rejected'))
				) {
					const currentTargets = deps.store.readSupervisorTargets();
					const currentScopes = scopesFrom(currentTargets);
					const currentScope = currentScopes.find((candidate) => candidate.id === scopeId);
					const current = await deps.readSnapshot();
					assertSnapshot(current);
					const currentTab = current.tabs.find(
						(candidate) => candidate.agentId === tab.agentId && candidate.tabId === tab.tabId
					);
					const owner =
						currentTab &&
						resolvePianolaScopeOwnership(
							currentTab,
							current.owners,
							currentScopes,
							currentTargets.filter((candidate) => candidate.kind === 'watch')
						);
					// A native resolver may have claimed or settled the decision while
					// the fresh census was in flight. Never overwrite that writer.
					if (
						canonicalJson(
							deps.store.readDecisions().find((candidate) => candidate.id === record.id)
						) !== canonicalJson(record)
					) {
						pending = true;
						continue;
					}
					if (
						currentScope?.enabled &&
						current.capturedAt >= snapshot.capturedAt &&
						pianolaScopeConfigurationFingerprint(currentScope) === configurationFingerprint &&
						currentTab &&
						!currentTab.busy &&
						!currentTab.paused &&
						currentTab.cursorAvailable &&
						sameCursor(currentTab.cursor, tab.cursor) &&
						owner?.kind === 'scope' &&
						owner.scopeId === scopeId &&
						pianolaScopeBindingFingerprint(currentScope, tab.agentId, current.owners) ===
							saved.bindingFingerprint &&
						!options.shouldStop?.() &&
						!externallySuspended &&
						deps.store.readScopeCheckpoint(scopeId)?.status === 'armed'
					) {
						observed = updatePianolaDecision(
							observed,
							{
								guard: {
									...life.guard,
									configurationFingerprint,
									enrollmentRevision: checkpoint.enrollmentRevision,
								},
							},
							deps.watch.now()
						);
					}
				}
				if (observed !== record) {
					deps.watch.recordDecision(observed);
					const timedOut =
						record.lifecycle.status === 'mira_processing' &&
						observed.lifecycle!.status === 'waiting_human' &&
						record.lifecycle.deadlineAt !== undefined &&
						Date.parse(deps.watch.now()) >= record.lifecycle.deadlineAt;
					if (!options.dryRun && timedOut)
						await deps.watch.notify?.({
							kind: 'handoff_timeout',
							target,
							classification: record.classification,
							highRisk: record.classification.risk === 'high',
						});
				}
				if (observed.lifecycle!.acknowledgedAt)
					saved.state = {
						lastHandledMessageId: record.classification.evidence.messageId,
						pendingHandoff: null,
						pendingRetry: null,
					};
				const retryingRejectedAnswer =
					observed.lifecycle!.phase === 'answer' &&
					observed.lifecycle!.delivery === 'rejected' &&
					saved.state.pendingRetry?.messageId === record.classification.evidence.messageId;
				if (
					observed.lifecycle!.status !== 'done' &&
					!observed.lifecycle!.acknowledgedAt &&
					!retryingRejectedAnswer
				)
					pending = true;
				if (
					saved.unresolvedIntent?.decisionId === record.id &&
					(observed.lifecycle!.delivery === 'accepted' ||
						observed.lifecycle!.delivery === 'rejected' ||
						observed.lifecycle!.acknowledgedAt)
				)
					saved.unresolvedIntent = null;
			}
			saved.coverage = {
				observedAt: snapshot.capturedAt,
				status: saved.unresolvedIntent ? 'blocked' : 'covered',
				ownerScopeId: scopeId,
				reason: saved.unresolvedIntent ? 'Delivery outcome unknown' : 'Transcript cursor verified',
				nextActor: saved.unresolvedIntent ? 'operator' : 'worker',
				nextAction: saved.unresolvedIntent
					? 'Reconcile the native receipt or recipient transcript before any retry'
					: 'Continue bounded transcript monitoring',
			};
			if (saved.unresolvedIntent || pending || (tab.busy && !nativeQuestion)) {
				// Native decision lifecycle/deadline owns an in-flight handoff.
				// A stale watcher retry must not keep waking an acknowledged decision.
				saved.nextWatchAt = undefined;
				saved.lastSeen = tab.cursor;
				if (saved.unresolvedIntent || pending) persist();
				if (saved.unresolvedIntent)
					result.issues.push(`Delivery outcome unknown: ${tab.agentId}/${tab.tabId}`);
				continue;
			}
			if (
				saved.state.pendingRetry &&
				saved.nextWatchAt !== undefined &&
				Date.parse(deps.watch.now()) < saved.nextWatchAt
			)
				continue;
			let latestRecord: PianolaDecisionRecord | undefined;
			/**
			 * Capture the exact decision, enrollment, binding and transcript evidence required for
			 * delivery. Native questions also pin the request and rule revision used to authorize an
			 * answer.
			 */
			const deliveryGuard = (record: PianolaDecisionRecord): PianolaScopeDeliveryGuard => ({
				scopeId,
				enrollmentRevision: checkpoint.enrollmentRevision,
				configurationFingerprint,
				bindingFingerprint: saved.bindingFingerprint!,
				agentId: tab.agentId,
				tabId: tab.tabId,
				messageId: record.classification.evidence.messageId!,
				decisionId: record.id,
				...(nativeQuestion
					? {
							nativeQuestion,
							ruleRevision:
								latestRecord?.lifecycle?.guard.ruleRevision ?? fingerprint(deps.watch.readRules()),
						}
					: {}),
				cursor: tab.cursor!,
			});
			/**
			 * Recheck actionable post-baseline evidence against a fresh registry and native census
			 * before delivery. Reject changed ownership, pause, cursor or question rules and return a
			 * guard bound to the current decision.
			 */
			const guard = async (): Promise<PianolaScopeDeliveryGuard> => {
				const messageId = latestRecord?.classification.evidence.messageId;
				if (
					!messageId ||
					!actionableIds.has(messageId) ||
					!messages.some((message) => message.id === messageId && message.role === 'assistant') ||
					!tab.cursor
				)
					throw new Error('Missing post-baseline delivery evidence');
				if (options.shouldStop?.() || externallySuspended) throw new Error('Scope worker stopping');
				const currentTargets = deps.store.readSupervisorTargets();
				const currentScopes = scopesFrom(currentTargets);
				const currentScope = currentScopes.find((candidate) => candidate.id === scopeId);
				const current = await deps.readSnapshot();
				assertSnapshot(current);
				const currentTab = current.tabs.find(
					(candidate) => candidate.agentId === tab.agentId && candidate.tabId === tab.tabId
				);
				if (
					!currentScope?.enabled ||
					current.capturedAt < snapshot.capturedAt ||
					pianolaScopeConfigurationFingerprint(currentScope) !== configurationFingerprint ||
					!currentTab ||
					(currentTab.busy && !nativeQuestion) ||
					(nativeQuestion &&
						(canonicalJson(currentTab.nativeQuestion ?? null) !== canonicalJson(nativeQuestion) ||
							fingerprint(deps.watch.readRules()) !==
								latestRecord!.lifecycle?.guard.ruleRevision)) ||
					!currentTab.cursorAvailable ||
					!sameCursor(currentTab.cursor, tab.cursor)
				)
					throw new Error('Scope or awaiting transcript changed before delivery');
				const winner = resolvePianolaScopeOwnership(
					currentTab,
					current.owners,
					currentScopes,
					currentTargets.filter((candidate) => candidate.kind === 'watch')
				);
				if (
					winner.kind !== 'scope' ||
					winner.scopeId !== scopeId ||
					pianolaScopeBindingFingerprint(currentScope, tab.agentId, current.owners) !==
						saved.bindingFingerprint
				)
					throw new Error('Scope ownership changed before delivery');
				saved.unresolvedIntent = { decisionId: latestRecord!.id, messageId };
				persist(true);
				return {
					scopeId,
					enrollmentRevision: checkpoint.enrollmentRevision,
					configurationFingerprint,
					bindingFingerprint: saved.bindingFingerprint!,
					agentId: tab.agentId,
					tabId: tab.tabId,
					messageId,
					decisionId: latestRecord!.id,
					...(nativeQuestion
						? {
								nativeQuestion,
								ruleRevision:
									latestRecord!.lifecycle?.guard.ruleRevision ??
									fingerprint(deps.watch.readRules()),
							}
						: {}),
					cursor: tab.cursor,
				};
			};
			const iteration = await runWatchIteration(
				messages,
				target,
				saved.state,
				{
					...deps.watch,
					autoDriveAnswers: () =>
						autoDriveOwnsAsk(
							snapshot.owners.find((owner) => owner.id === tab.agentId),
							nativeQuestion
						),
					/**
					 * Journal the worker's decision without overwriting a native admission or response received
					 * during an await. Preserve revision checks and mark definite pre-admission refusal rejected
					 * so it is not misread as unknown delivery.
					 */
					recordDecision: (record) => {
						const current = deps.store
							.readDecisions()
							.find((candidate) => candidate.id === record.id);
						// Native admission owns receipt/actor changes. A worker outcome
						// must not overwrite a manager response received during its await.
						if (
							current?.lifecycle &&
							(current.lifecycle.status === 'done' ||
								current.deliveryStatus === 'admitted' ||
								current.lifecycle.delivery !== 'intent')
						) {
							latestRecord = current;
							return;
						}
						const expectedRevision =
							latestRecord?.id === record.id ? latestRecord.mutationRevision : undefined;
						latestRecord = startPianolaDecision(
							record,
							deliveryGuard(record),
							scope.managerAgentId,
							snapshot.owners.find((owner) => owner.id === tab.agentId)?.groupId ?? null
						);
						latestRecord.mutationRevision = expectedRevision;
						// A definitive refusal before native admission has no native
						// outcome writer. Keep it retryable instead of inventing an
						// interrupted/unknown delivery on the next poll.
						if (record.error && !record.dispatched)
							latestRecord = updatePianolaDecision(
								latestRecord,
								{ delivery: 'rejected' },
								record.timestamp
							);
						deps.watch.recordDecision(latestRecord);
					},
					dispatch: async (destination, answer) =>
						deliveryOutcome(await deps.dispatch(destination, answer, await guard())),
					requestJudgment: deps.requestJudgment
						? async (request) =>
								deliveryOutcome(await deps.requestJudgment!(request, await guard()))
						: undefined,
				},
				{
					...options,
					drive: scope.drive === true,
					onlyWatch: onlyWatches(scope),
					canActOnMessage: (messageId) => actionableIds.has(messageId),
					observedRisk: tab.cursor?.native
						? maxRisk(
								history.currentTurn?.observedRisk ?? 'high',
								nativeQuestion?.observedRisk ?? 'low'
							)
						: undefined,
				}
			);
			if (iteration.result.record?.error) {
				saved.coverage = {
					observedAt: snapshot.capturedAt,
					status: 'blocked',
					ownerScopeId: scopeId,
					reason: iteration.result.record.error.slice(0, 4000),
					nextActor: 'operator',
					nextAction:
						'Inspect native delivery refusal; bounded retry and explicit human escalation remain in force',
				};
			}
			saved.state = iteration.state;
			saved.nextWatchAt = iteration.state.pendingRetry
				? Date.parse(deps.watch.now()) + 5000
				: undefined;
			saved.baselineBusy = false;
			saved.lastSeen = tab.cursor;
			delete saved.handover;
			saved.unresolvedIntent = null;
			if (iteration.result.record || saved.state.pendingRetry || saved.state.pendingHandoff)
				persist(true);
			result.iterations.push({ agentId: tab.agentId, tabId: tab.tabId, result: iteration.result });
		} catch (error) {
			if (saved.unresolvedIntent) {
				const record = deps.store
					.readDecisions()
					.find((candidate) => candidate.id === saved.unresolvedIntent!.decisionId);
				if (
					record?.lifecycle &&
					record.lifecycle.status !== 'done' &&
					record.lifecycle.status !== 'paused' &&
					(record.lifecycle.delivery === 'intent' || record.lifecycle.delivery === 'unknown')
				)
					deps.watch.recordDecision(
						updatePianolaDecision(
							record,
							{
								delivery: 'unknown',
								status: 'blocked',
								nextActor: 'operator',
								nextAction: 'Reconcile the native receipt or recipient transcript before any retry',
							},
							deps.watch.now()
						)
					);
			}
			// Do not persist a cleared intent on failure: the durable copy is the
			// recovery authority even if the send succeeded before an outcome failed.
			result.issues.push(
				`${tab.agentId}/${tab.tabId}: ${error instanceof Error ? error.message : 'scope cycle failed'}`
			);
			if (persistenceFailed) throw error;
			saved.coverage = {
				observedAt: snapshot.capturedAt,
				status: 'blocked',
				ownerScopeId: scopeId,
				reason: (error instanceof Error ? error.message : 'Scope cycle failed').slice(0, 4000),
				nextActor: 'operator',
				nextAction: saved.unresolvedIntent
					? 'Reconcile the native receipt or recipient transcript before any retry'
					: 'Restore transcript access/cursor consistency; worker retries this tab on the next cycle',
			};
			// Isolate an unavailable/stale tab, preserving any durable uncertain
			// intent, so another healthy tab in this scope can still make progress.
		}
	}
	persist();
	const now = Date.parse(deps.watch.now());
	const due = [
		...checkpoint.tabs
			.filter((tab) => tab.status === 'active' && !!tab.state.pendingRetry)
			.map((tab) => ({ at: tab.nextWatchAt, key: canonicalJson([tab.agentId, tab.tabId]) })),
		...deps.store
			.readDecisions()
			.filter(
				(record) =>
					record.lifecycle?.guard.scopeId === scopeId &&
					record.lifecycle.status === 'mira_processing'
			)
			.map((record) => ({
				at: record.lifecycle?.deadlineAt,
				key: canonicalJson([record.agentId, record.tabId]),
			})),
	].flatMap(({ at, key }) => {
		if (at === undefined) return [];
		if (at > now) return [at];
		// Only healthy work omitted by the bounded sweep needs another drain.
		// Due work already attempted (including failed reads) uses the existing
		// recovery census; a past deadline alone must never drive a 50ms loop.
		return unattempted.has(key) ? [now + 50] : [];
	});
	if (due.length) result.nextDueAt = Math.min(...due);
	return result;
}

/**
 * Synchronous native admission before invoking the renderer's normal send path.
 * Persist a claim first: duplicate admissions and unknown receipts stay blocked.
 * This is for rule answers; manager decisions use the decision lifecycle adapter.
 */
export function validatePianolaScopeDelivery(
	raw: unknown,
	snapshot: PianolaScopeSnapshot,
	store: Pick<
		PianolaFsStore,
		| 'readSupervisorTargets'
		| 'readScopeCheckpoint'
		| 'writeScopeCheckpoint'
		| 'readDecisions'
		| 'readRules'
		| 'appendDecision'
	>,
	requireIntent = true
) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Missing scope guard');
	const guard = raw as PianolaScopeDeliveryGuard;
	if (
		![
			'scopeId',
			'configurationFingerprint',
			'bindingFingerprint',
			'agentId',
			'tabId',
			'messageId',
			'decisionId',
		].every((key) => typeof (raw as Record<string, unknown>)[key] === 'string') ||
		!guard.cursor ||
		!isPianolaScopeCursor(guard.cursor)
	)
		throw new Error('Invalid scope guard');
	assertSnapshot(snapshot);
	const targets = store.readSupervisorTargets();
	const scopes = scopesFrom(targets);
	const scope = scopes.find((candidate) => candidate.id === guard.scopeId);
	const tab = snapshot.tabs.find(
		(candidate) => candidate.agentId === guard.agentId && candidate.tabId === guard.tabId
	);
	if (
		!scope?.enabled ||
		!isPianolaWatchSelection(scope.selection) ||
		pianolaScopeConfigurationFingerprint(scope) !== guard.configurationFingerprint ||
		!tab ||
		(tab.busy && !guard.nativeQuestion) ||
		(guard.nativeQuestion !== undefined &&
			(!isNativeQuestionRequest(guard.nativeQuestion) ||
				!tab.busy ||
				canonicalJson(tab.nativeQuestion ?? null) !== canonicalJson(guard.nativeQuestion) ||
				guard.messageId !== guard.nativeQuestion.requestId ||
				guard.ruleRevision !== fingerprint(store.readRules()))) ||
		!tab.cursorAvailable ||
		!sameCursor(tab.cursor, guard.cursor)
	)
		throw new Error('Scope or pending ask changed');
	const owner = resolvePianolaScopeOwnership(
		tab,
		snapshot.owners,
		scopes,
		targets.filter((target) => target.kind === 'watch')
	);
	if (
		owner.kind !== 'scope' ||
		owner.scopeId !== scope.id ||
		pianolaScopeBindingFingerprint(scope, tab.agentId, snapshot.owners) !== guard.bindingFingerprint
	)
		throw new Error('Scope ownership changed');
	const checkpoint = store.readScopeCheckpoint(scope.id);
	const saved = checkpoint?.tabs.find(
		(candidate) => candidate.agentId === tab.agentId && candidate.tabId === tab.tabId
	);
	if (
		!checkpoint ||
		checkpoint.status !== 'armed' ||
		(checkpoint.enrollmentRevision ?? 0) !== (guard.enrollmentRevision ?? 0) ||
		checkpoint.configurationFingerprint !== guard.configurationFingerprint ||
		snapshot.capturedAt < (checkpoint.lastSnapshotAt ?? checkpoint.activatedAt) ||
		!saved ||
		(saved.handover !== undefined && !isPostHandoverTurn(tab, saved.handover)) ||
		isHistoricalNativeQuestion(saved, guard.nativeQuestion) ||
		(!guard.nativeQuestion &&
			(requireIntent || !!guard.cursor.native) &&
			!saved.baselineBusy &&
			!freshNativeStream(saved, guard.cursor) &&
			saved.baseline !== null &&
			guard.cursor.count <= saved.baseline.count &&
			(!guard.cursor.native || guard.cursor.native.turnId === saved.baseline.native?.turnId)) ||
		saved.status !== 'active' ||
		saved.bindingFingerprint !== guard.bindingFingerprint ||
		(requireIntent &&
			(saved.unresolvedIntent?.decisionId !== guard.decisionId ||
				saved.unresolvedIntent.messageId !== guard.messageId ||
				saved.unresolvedIntent.admitted))
	)
		throw new Error('Scope intent missing or already admitted');
	const record = store.readDecisions().find((candidate) => candidate.id === guard.decisionId);
	if (
		!record ||
		record.dryRun ||
		record.agentId !== tab.agentId ||
		record.tabId !== tab.tabId ||
		record.classification.evidence.messageId !== guard.messageId
	)
		throw new Error('Missing pending decision');
	if (record.lifecycle && canonicalJson(record.lifecycle.guard) !== canonicalJson(guard))
		throw new Error('Decision recipient binding changed');
	return { guard, scope, tab, checkpoint, saved, record };
}

/** Claim synchronously on the desktop before its normal renderer send. */
export function admitPianolaScopeReply(
	raw: unknown,
	answer: string,
	snapshot: PianolaScopeSnapshot,
	store: Parameters<typeof validatePianolaScopeDelivery>[2],
	judgment = false
): PianolaScopeDeliveryGuard {
	const { guard, tab, checkpoint, saved, record } = validatePianolaScopeDelivery(
		raw,
		snapshot,
		store
	);
	if (
		store
			.readDecisions()
			.some(
				(candidate) =>
					candidate.agentId === tab.agentId &&
					candidate.tabId === tab.tabId &&
					candidate.classification.evidence.messageId === guard.messageId &&
					!candidate.dryRun &&
					candidate.lifecycle?.delivery !== 'rejected' &&
					(candidate.dispatched || candidate.deliveryStatus === 'admitted')
			)
	)
		throw new Error('Ask already admitted or answered');
	// Auto Drive may have been switched on since the worker decided.
	if (
		autoDriveOwnsAsk(
			snapshot.owners.find((owner) => owner.id === tab.agentId),
			guard.nativeQuestion
		)
	)
		throw new Error(AUTO_DRIVE_ANSWERS_REASON);
	if (judgment) {
		if (
			!record.lifecycle ||
			record.lifecycle.phase !== 'judgment' ||
			record.lifecycle.delivery !== 'intent' ||
			// A driven turn is rated by what comes next, when it is read.
			(record.classification.risk === 'high' && !record.drive)
		)
			throw new Error('Missing eligible judgment intent');
	} else {
		if (
			record.dispatched ||
			record.decision.action !== 'auto_answer' ||
			record.decision.answer !== answer
		)
			throw new Error('Missing rule answer intent');
		const currentDecision = decide(record.classification, store.readRules(), {
			tabId: tab.tabId,
			agentId: tab.agentId,
			groupId: snapshot.owners.find((owner) => owner.id === tab.agentId)!.groupId,
			projectPath: snapshot.owners.find((candidate) => candidate.id === tab.agentId)!.cwd,
		});
		if (
			currentDecision.action !== 'auto_answer' ||
			currentDecision.matchedRuleId !== record.decision.matchedRuleId ||
			currentDecision.answer !== answer
		)
			throw new Error('Rule answer no longer authorized');
	}
	store.appendDecision({ ...record, deliveryStatus: 'admitted' });
	saved.unresolvedIntent!.admitted = true;
	store.writeScopeCheckpoint(checkpoint);
	return guard;
}
