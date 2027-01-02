/**
 * Pianola IPC Handlers
 *
 * Exposes the Pianola rules CRUD and the decision audit log to the renderer.
 * Thin transport that delegates to the main-process store
 * (src/main/pianola/pianola-store-main.ts), which reads/writes the same files
 * the CLI watcher uses.
 *
 * Gated at the handler on `encoreFeatures.pianola`. Pianola can auto-send
 * messages to agents, so when the Encore flag is off every channel throws
 * `'PianolaDisabled'` rather than returning empty data - the renderer needs to
 * distinguish "feature off" from "no rules / no decisions yet". The gate runs
 * OUTSIDE withIpcErrorLogging so the sentinel is not logged as an unexpected
 * IPC failure.
 */

import type { PianolaLegacyMigrationResult } from '../../pianola/pianola-legacy-migration';
import { broadcastRunUpdated } from '../../agent-run/broadcast';
import { ipcMain, dialog, type BrowserWindow } from 'electron';
import type { MemoryRequest } from '../../../shared/pianola/memory';
import { withIpcErrorLogging, createHandlerOpts } from '../../utils/ipcHandler';
import type { RulesLoadResult } from '../../pianola/pianola-store-main';
import type {
	PianolaProgram,
	PianolaAsk,
	PianolaAskStatus,
	PianolaBrief,
} from '../../../shared/pianola/pianola-programs';
import type { PianolaPlan } from '../../../shared/pianola/pianola-tasks';
import type {
	PianolaDecisionRecord,
	PianolaSupervisedTarget,
	PianolaSuggestionsFile,
	PianolaSuggestionCandidate,
} from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import type { PianolaScopeSnapshot } from '../../../shared/pianola/pianola-scope-cycle';
import type {
	PianolaScopeCoverage,
	PianolaScopeCheckpoint,
} from '../../../shared/pianola/pianola-scope-checkpoint';
import type { PianolaSupervisor, PianolaSupervisorHealth } from '../../pianola/pianola-supervisor';
import { generateUUID } from '../../../shared/uuid';
import { getActingUser } from '../../web-server/auth/acting-user';
import { getWebUserStore } from '../../web-server/auth/web-user-store';
import type { WebServer } from '../../web-server/WebServer';
import { canonicalJson } from '../../../shared/canonicalJson';
import {
	readPianolaAttentionChange,
	type PianolaAttention,
} from '../../../shared/pianola/pianola-attention';
import type { PianolaBriefingReport } from '../../../shared/pianola/pianola-briefing';
import {
	clearDriverReaderProblem,
	driverReaderState,
	readInstructionTexts,
	sweepWaitingChats,
	testDriverReader,
	type PianolaSweepResult,
} from '../../pianola/pianola-driver-host';
import {
	stewardDrivenPullRequests,
	type PianolaPrWatchResult,
} from '../../pianola/pianola-pr-watch';
import {
	mergeReviewedRun,
	resolveMergeRepoLockKey,
	validateReviewedMergeEligibility,
	type MergeReviewedResult,
} from '../../../shared/pianola/pianola-merge-reviewed';
import {
	hasInvalidLocalEndpoint,
	PIANOLA_READER_SETTING,
	readReaderSetting,
	type PianolaReaderState,
	type PianolaReaderTestResult,
} from '../../pianola/pianola-turn-reader';
import { changeAttention, readAttention } from '../../pianola/pianola-attention-store';
import { getGroupsStore, getLiveSessions } from '../../stores/getters';
import { createRendererBridge } from '../../web-server/callbacks/remoteRequest';
import { captureException } from '../../utils/sentry';
import { isRecord } from '../../../shared/typeGuards';
import {
	judgeAnswersAllowed,
	PIANOLA_JUDGE_ANSWERS_SETTING,
	type PianolaJudgeState,
} from '../../../shared/pianola/judge-answers';
import type { PianolaProfiles } from '../../../shared/pianola/storage';
import type { PianolaDamagedFile } from '../../pianola/pianola-files';
import { isPianolaWatchSelection } from '../../../shared/pianola/pianola-scope';
import {
	everythingTarget,
	selectionOfOne,
	watchLists,
	withLeftOut,
} from '../../../shared/pianola/pianola-everything';
import { endHold, isWorkHeld } from './pianola-off';
import {
	MAX_INSTRUCTION_CHARS,
	type PianolaInstructions,
} from '../../../shared/pianola/turn/instructions';
import { readInstructions, writeInstructions } from '../../pianola/pianola-instructions-store';

const LOG_CONTEXT = '[Pianola]';
const activeReviewedMergeLocks = new Set<string>();

/** What pressing the button means, for the dialog that the command line opens. */
const DRIVE_CONSENT =
	'It answers your agents for you and keeps them going until the work is done, by your instructions. What they cover it does without asking, also merging, deploying or paying. Before a step they do not cover and that cannot be undone, it asks you.';

interface PianolaHandlerModules {
	legacyMigration: typeof import('../../pianola/pianola-legacy-migration');
	store: typeof import('../../pianola/pianola-store-main');
	memoryHost: typeof import('../../pianola/memory-host');
	agentRunStore: typeof import('../../../cli/services/agent-run-store');
	agentRunShared: typeof import('../../../shared/agent-run');
	programs: typeof import('../../../shared/pianola/pianola-programs');
	tasks: typeof import('../../../shared/pianola/pianola-tasks');
	storage: typeof import('../../../shared/pianola/storage');
	scopeCycle: typeof import('../../../shared/pianola/pianola-scope-cycle');
	synthesis: typeof import('../../../shared/pianola/pianola-synthesis');
	transcriptMining: typeof import('../../../shared/pianola/transcript-mining');
	ownerIdentity: typeof import('../../../shared/pianola/owner-identity');
	lifecycle: typeof import('../../../shared/pianola/pianola-decision-lifecycle');
	scopeCheckpoint: typeof import('../../../shared/pianola/pianola-scope-checkpoint');
	ruleSet: typeof import('../../pianola/rule-set-revision');
	approvedRules: typeof import('../../pianola/approved-rules');
	files: typeof import('../../pianola/pianola-files');
}

let pianolaModulesPromise: Promise<PianolaHandlerModules> | null = null;
function loadPianolaModules(): Promise<PianolaHandlerModules> {
	if (!pianolaModulesPromise) {
		pianolaModulesPromise = Promise.all([
			import('../../pianola/pianola-legacy-migration'),
			import('../../pianola/pianola-store-main'),
			import('../../pianola/memory-host'),
			import('../../../cli/services/agent-run-store'),
			import('../../../shared/agent-run'),
			import('../../../shared/pianola/pianola-programs'),
			import('../../../shared/pianola/pianola-tasks'),
			import('../../../shared/pianola/storage'),
			import('../../../shared/pianola/pianola-scope-cycle'),
			import('../../../shared/pianola/pianola-synthesis'),
			import('../../../shared/pianola/transcript-mining'),
			import('../../../shared/pianola/owner-identity'),
			import('../../../shared/pianola/pianola-decision-lifecycle'),
			import('../../../shared/pianola/pianola-scope-checkpoint'),
			import('../../pianola/rule-set-revision'),
			import('../../pianola/approved-rules'),
			import('../../pianola/pianola-files'),
		])
			.then(
				([
					legacyMigration,
					store,
					memoryHost,
					agentRunStore,
					agentRunShared,
					programs,
					tasks,
					storage,
					scopeCycle,
					synthesis,
					transcriptMining,
					ownerIdentity,
					lifecycle,
					scopeCheckpoint,
					ruleSet,
					approvedRules,
					files,
				]) => ({
					legacyMigration,
					store,
					memoryHost,
					agentRunStore,
					agentRunShared,
					programs,
					tasks,
					storage,
					scopeCycle,
					synthesis,
					transcriptMining,
					ownerIdentity,
					lifecycle,
					scopeCheckpoint,
					ruleSet,
					approvedRules,
					files,
				})
			)
			.catch((err) => {
				pianolaModulesPromise = null;
				throw err;
			});
	}
	return pianolaModulesPromise;
}

/** Snapshot returned by every supervisor channel: persisted targets + live health. */
export interface PianolaSupervisorSnapshot {
	migration?: PianolaLegacyMigrationResult;
	targets: PianolaSupervisedTarget[];
	health: PianolaSupervisorHealth[];
	checkpoints: Array<{
		scopeId: string;
		checkpoint: PianolaScopeCheckpoint | null;
		error?: string;
		coverage?: PianolaScopeCoverage;
	}>;
	/** The caller is the owner, so the host accepts its choice of agents. */
	canConfigure: boolean;
	/** Lists whose approval predates the current rules. Their tasks wait for a new one. */
	rulesChangedFor: string[];
	/** The rules those approvals were given for, by list. Null when no copy was kept. */
	approvedRules: Record<string, PianolaRule[] | null>;
	/** Whether, and where, questions no rule fits may be judged instead of brought to the user. */
	judge: PianolaJudgeState;
	/** The model that reads finished turns while Pianola drives. */
	reader: PianolaReaderState;
}

const handlerOpts = createHandlerOpts(LOG_CONTEXT);

/**
 * Dependencies for Pianola handlers. Only the settings store is needed, for the
 * Encore gate.
 */
export interface PianolaHandlerDependencies {
	settingsStore: {
		get: (key: string) => unknown;
		set?: (key: string, value: unknown) => void;
	};
	getAppWindows?: () => BrowserWindow[];
	/** Trusted native dialog adapter; never supplied by IPC payloads. */
	confirmScopeConfiguration?: (
		window: BrowserWindow,
		detail: string,
		signal: AbortSignal
	) => Promise<boolean>;
	/** The desktop supervised daemon; supervisor channels drive its reconcile. */
	supervisor: PianolaSupervisor;
	getWebServer?: () => WebServer | null;
}

/**
 * Returns true only when `encoreFeatures.pianola` is explicitly enabled. Read on
 * every call so a toggle change takes effect without an app restart.
 */
function isPianolaEnabled(settingsStore: { get: (key: string) => unknown }): boolean {
	const ef = (settingsStore.get('encoreFeatures') ?? {}) as Record<string, unknown>;
	return ef.pianola === true;
}

/**
 * Register the Pianola IPC handlers.
 */
export function registerPianolaHandlers(deps: PianolaHandlerDependencies): void {
	const { settingsStore, supervisor } = deps;
	const isNativeOwnerTransport = (event: unknown): boolean => {
		if (!isRecord(event) || event.type === 'bridge' || getActingUser()) return false;
		return (deps.getAppWindows?.() ?? []).some((win) => {
			if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
			return (
				win.webContents.getType() === 'window' &&
				event.sender === win.webContents &&
				event.senderFrame === win.webContents.mainFrame
			);
		});
	};
	/** The desktop owner, or the web account the desktop named as its owner. Read at each use. */
	const isOwnerCaller = (event: unknown, mods: PianolaHandlerModules): boolean => {
		const identity = mods.ownerIdentity.readPianolaOwnerIdentity(
			settingsStore.get('pianolaLearningIdentity')
		);
		const user = getActingUser();
		return (
			(isNativeOwnerTransport(event) && identity.desktopIsOwner) ||
			(isRecord(event) &&
				event.type === 'bridge' &&
				event.cli !== true &&
				!!user &&
				!!identity.ownerWebUserId &&
				user.id === identity.ownerWebUserId)
		);
	};
	const forCaller = async (
		event: unknown,
		read: Promise<PianolaSupervisorSnapshot>
	): Promise<PianolaSupervisorSnapshot> => {
		const mods = await loadPianolaModules();
		return { ...(await read), canConfigure: isOwnerCaller(event, mods) };
	};
	ipcMain.handle('pianola:memory', async (event, request: MemoryRequest) => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		if (request.action === 'approve' && !isNativeOwnerTransport(event)) {
			throw new Error('Only the desktop owner can approve memories');
		}
		const { memoryHost } = await loadPianolaModules();
		return memoryHost.getPianolaMemory().request(request);
	});

	/** A request that an agent or a script made through the authenticated command line. */
	const isActiveCli = (event: unknown): boolean =>
		isRecord(event) &&
		event.type === 'bridge' &&
		event.cli === true &&
		typeof event.isCallerActive === 'function' &&
		event.isCallerActive() === true;

	/**
	 * Ask the person at the desktop to allow what the command line may not decide.
	 * The answer holds for a minute, for the same caller, window and owner.
	 */
	const askOwner = async (
		event: unknown,
		mods: PianolaHandlerModules,
		question: { title: string; message: string; detail: string; approve: string }
	): Promise<
		| { approved: true; stillValid: () => boolean }
		| { approved: false; status: 'Denied' | 'Unknown'; reason: string }
	> => {
		const refused = (status: 'Denied' | 'Unknown', reason: string) =>
			({ approved: false, status, reason }) as const;
		const desktopIsOwner = (): boolean =>
			mods.ownerIdentity.readPianolaOwnerIdentity(settingsStore.get('pianolaLearningIdentity'))
				.desktopIsOwner;
		if (!desktopIsOwner())
			return refused('Denied', 'Desktop owner identity is restricted; use the configured owner');
		const identity = canonicalJson(settingsStore.get('pianolaLearningIdentity') ?? null);
		const usable = (win: BrowserWindow): boolean =>
			!win.isDestroyed() && !win.webContents.isDestroyed();
		const window = deps
			.getAppWindows?.()
			.find((win) => usable(win) && win.webContents.getType() === 'window');
		if (!window) return refused('Unknown', 'Native owner window unavailable');
		const controller = new AbortController();
		const deadline = Date.now() + 60_000;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const { signal } = controller;
			const approved = await Promise.race([
				deps.confirmScopeConfiguration
					? deps.confirmScopeConfiguration(window, question.detail, signal)
					: dialog
							.showMessageBox(window, {
								type: 'question',
								title: question.title,
								message: question.message,
								detail: question.detail,
								buttons: ['Cancel', question.approve],
								defaultId: 0,
								cancelId: 0,
								noLink: true,
								signal,
							})
							.then(({ response }) => response === 1),
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => {
						controller.abort();
						resolve(false);
					}, 60_000);
				}),
			]);
			if (!approved) return refused('Denied', 'Native owner approval cancelled or timed out');
		} finally {
			clearTimeout(timer);
		}
		return {
			approved: true,
			stillValid: () =>
				Date.now() < deadline &&
				usable(window) &&
				(deps.getAppWindows?.() ?? []).includes(window) &&
				isActiveCli(event) &&
				isPianolaEnabled(settingsStore) &&
				desktopIsOwner() &&
				canonicalJson(settingsStore.get('pianolaLearningIdentity') ?? null) === identity,
		};
	};

	const judgeState = (mods: PianolaHandlerModules): PianolaJudgeState => {
		const profiles = mods.store.readProfiles();
		return {
			allowed: judgeAnswersAllowed(settingsStore.get(PIANOLA_JUDGE_ANSWERS_SETTING)),
			everywhere: !!profiles.global,
			projects: Object.keys(profiles.projects),
		};
	};

	const census = (): PianolaScopeSnapshot =>
		deps.getWebServer?.()?.getPianolaScopeSnapshot() ?? {
			complete: false,
			capturedAt: Date.now(),
			owners: [],
			tabs: [],
		};

	/** Current persisted targets + live health, returned by every supervisor channel. */
	const snapshot = (mods: PianolaHandlerModules): PianolaSupervisorSnapshot => {
		const targets = mods.store.readSupervisorTargets();
		const health = supervisor.getHealth();
		const now = Date.now();
		const registryFingerprint = mods.scopeCycle.pianolaCoverageRegistryFingerprint(targets);
		const rules = mods.store.readRulesResult();
		const revision = rules.malformed ? null : mods.ruleSet.pianolaRuleSetRevision(rules.rules);
		const outdated = targets.flatMap(({ id, delegationPolicy }) =>
			revision !== null && delegationPolicy && delegationPolicy.ruleSetRevision !== revision
				? [{ id, approvedFor: delegationPolicy.ruleSetRevision }]
				: []
		);
		return {
			targets,
			health,
			canConfigure: false,
			rulesChangedFor: outdated.map(({ id }) => id),
			approvedRules: Object.fromEntries(
				outdated.map(({ id, approvedFor }) => [
					id,
					mods.approvedRules.readApprovedRules(mods.store.pianolaDir(), approvedFor),
				])
			),
			judge: judgeState(mods),
			reader: driverReaderState(settingsStore.get(PIANOLA_READER_SETTING)),
			checkpoints: targets
				.filter((target) => target.kind === 'watch-scope')
				.map((target) => {
					let checkpoint: PianolaScopeCheckpoint | null = null;
					let error: string | undefined;
					try {
						checkpoint = mods.store.readScopeCheckpoint(target.id);
					} catch (cause) {
						error = cause instanceof Error ? cause.message : 'Checkpoint unavailable';
					}
					const worker = health.find((item) => item.id === target.id);
					const configurationFingerprint =
						target.selection && target.managerAgentId
							? mods.scopeCycle.pianolaScopeConfigurationFingerprint({
									...target,
									selection: target.selection,
									managerAgentId: target.managerAgentId,
								})
							: null;
					const censusAt = checkpoint?.lastSnapshotAt ?? null;
					const ageMs = censusAt === null ? null : now - censusAt;
					// Three missed polls with a 30s floor; this measures metadata
					// freshness, never answer delivery or recipient acknowledgment.
					const staleAfterMs = Math.max(30_000, (target.intervalSeconds ?? 5) * 3000);
					const fresh =
						ageMs !== null &&
						ageMs >= 0 &&
						ageMs <= staleAfterMs &&
						checkpoint?.configurationFingerprint === configurationFingerprint &&
						checkpoint?.coverageRegistryFingerprint === registryFingerprint &&
						(worker?.startedAt === undefined || censusAt! >= worker.startedAt);
					let status: PianolaScopeCoverage['status'];
					let reason: string;
					let nextActor: PianolaScopeCoverage['nextActor'] = 'operator';
					let nextAction: string;
					if (!target.enabled) {
						status = 'paused';
						reason = 'Scope disabled';
						nextActor = 'none';
						nextAction = 'Explicitly resume the scope to continue monitoring';
					} else if (
						error ||
						checkpoint?.lastCycleError ||
						!isPianolaWatchSelection(target.selection) ||
						worker?.state !== 'running'
					) {
						status = 'blocked';
						reason =
							error ??
							checkpoint?.lastCycleError?.reason ??
							(!isPianolaWatchSelection(target.selection)
								? 'Legacy scope requires explicit agent/group selection'
								: (worker?.lastError ?? `Worker ${worker?.state ?? 'not registered'}`));
						nextAction = error
							? 'Repair the checkpoint before resuming; preserve uncertain delivery intents'
							: checkpoint?.lastCycleError
								? 'Restore complete native census access; worker retries on its next cycle'
								: 'Restore valid native selection and a running scope worker';
					} else if (!fresh) {
						status = 'stale';
						reason = 'No fresh census for the current configuration and worker';
						nextAction =
							'Obtain a complete native census with the current registry; inspect worker errors if it remains stale';
					} else if (checkpoint?.status !== 'armed') {
						status = 'blocked';
						reason = `Checkpoint ${checkpoint?.status ?? 'missing'}`;
						nextAction = 'Restore the native census and arm the scope through its worker';
					} else {
						status = 'covered';
						reason = 'Fresh native census for current selection';
						nextActor = 'worker';
						nextAction = 'Continue bounded transcript monitoring';
					}
					const tabs: PianolaScopeCoverage['tabs'] = (checkpoint?.tabs ?? []).map((tab) => {
						const observation = tab.coverage;
						const historicalStatus =
							tab.status === 'closed' ? 'closed' : (observation?.status ?? 'stale');
						const overridden = historicalStatus !== 'closed' && status !== 'covered';
						return {
							agentId: tab.agentId,
							tabId: tab.tabId,
							status: overridden ? (status === 'blocked' ? 'suspended' : status) : historicalStatus,
							ownerScopeId: overridden || !fresh ? null : (observation?.ownerScopeId ?? null),
							observedAt: observation?.observedAt ?? null,
							reason: overridden
								? reason
								: (observation?.reason ?? 'Historical tab without current coverage observation'),
							nextActor: overridden ? nextActor : (observation?.nextActor ?? 'operator'),
							nextAction: overridden
								? nextAction
								: (observation?.nextAction ?? 'Obtain a fresh native census'),
							...(observation?.status === 'blocked' ? { error: observation.reason } : {}),
							...(observation?.reason === mods.scopeCheckpoint.PIANOLA_CURSOR_UNAVAILABLE &&
							!tab.unresolvedIntent
								? { awaitingTurn: true as const }
								: {}),
						};
					});
					if (
						status === 'covered' &&
						tabs.some((tab) => tab.status === 'blocked' || tab.status === 'stale')
					) {
						status = 'blocked';
						reason = 'One or more tabs have incomplete or failed coverage';
						nextActor = 'operator';
						nextAction =
							'Resolve the per-agent/tab errors below; healthy tabs continue independently';
					}
					return {
						scopeId: target.id,
						checkpoint,
						...(error ? { error } : {}),
						coverage: {
							configurationFingerprint,
							checkpointFingerprint: checkpoint?.configurationFingerprint ?? null,
							censusAt,
							ageMs,
							staleAfterMs,
							fresh,
							status,
							reason,
							nextActor,
							nextAction,
							tabs,
						},
					};
				}),
		};
	};

	/** Keep a copy of the rules an approval was just given for, to show later what changed. */
	const rememberApprovedRules = (mods: PianolaHandlerModules): void => {
		const { rules, malformed } = mods.store.readRulesResult();
		if (malformed) return;
		const current = mods.ruleSet.pianolaRuleSetRevision(rules);
		const inUse = mods.store
			.readSupervisorTargets()
			.flatMap(({ delegationPolicy }) => delegationPolicy?.ruleSetRevision ?? []);
		const dir = mods.store.pianolaDir();
		if (!inUse.includes(current) || mods.approvedRules.readApprovedRules(dir, current)) return;
		try {
			mods.approvedRules.writeApprovedRules(dir, rules, inUse);
		} catch (error) {
			// The approval itself is saved. Only the later comparison is lost.
			void captureException(error, { operation: 'remember approved Pianola rules' });
		}
	};

	const wrappedGetRules = withIpcErrorLogging(
		handlerOpts('getRules'),
		// Returns { rules, malformed } so the UI can warn before overwriting a
		// corrupt hand-edited file rather than silently showing "no rules".
		async (): Promise<RulesLoadResult> => (await loadPianolaModules()).store.readRulesResult()
	);
	const wrappedSaveRules = withIpcErrorLogging(
		handlerOpts('saveRules'),
		// writeRules validates the untrusted payload at the persistence boundary.
		async (rules: unknown): Promise<PianolaRule[]> =>
			(await loadPianolaModules()).store.writeRules(rules)
	);
	const wrappedGetDecisions = withIpcErrorLogging(
		handlerOpts('getDecisions'),
		// The recent tail, plus every older ask that still waits on the human: a
		// busy fleet must never push an unanswered question out of the window.
		async (limit?: number): Promise<PianolaDecisionRecord[]> => {
			const { store, lifecycle } = await loadPianolaModules();
			const all = store.readDecisions();
			if (limit === undefined || limit < 0 || all.length <= limit) return all;
			const cut = all.length - limit;
			const now = Date.now();
			const open = all
				.slice(0, cut)
				.filter(
					(record) => lifecycle.isAwaitingHuman(record, now) || lifecycle.isParkedAsk(record)
				);
			return [...open, ...all.slice(cut)];
		}
	);
	const wrappedGetSuggestions = withIpcErrorLogging(
		handlerOpts('getSuggestions'),
		// Catch up after restart or before the incremental job finishes. The
		// shared store only persists changed review metadata, never live policy.
		async (): Promise<PianolaSuggestionsFile> => {
			const { store } = await loadPianolaModules();
			return store.writeSuggestions(store.readSuggestions());
		}
	);
	/** Shared by legacy approval and source-linked accept/edit/reject. No await
	 * occurs between fresh evidence validation and the durable writes. */
	const reviewSuggestion = (
		mods: PianolaHandlerModules,
		event: unknown,
		raw: unknown
	): {
		rules: PianolaRule[];
		suggestions: PianolaSuggestionsFile;
	} => {
		if (
			!isRecord(raw) ||
			typeof raw.candidateId !== 'string' ||
			typeof raw.evidenceFingerprint !== 'string' ||
			typeof raw.operation !== 'string' ||
			!['accept', 'edit', 'reject'].includes(raw.operation)
		)
			throw new Error('InvalidSuggestionReview');
		const loaded = mods.store.readRulesResult();
		if (loaded.malformed) throw new Error('MalformedRulesFile');
		const staged = mods.store.readSuggestions();
		const candidate = staged.candidates?.find((item) => item.id === raw.candidateId);
		const current = mods.synthesis
			.synthesizeSuggestions({
				pairs: mods.transcriptMining.settledDecisionPairs(mods.store.readDecisions()),
				existingRules: loaded.rules,
				learningScope: candidate?.rule.scope === 'group' ? 'group' : 'agent',
				minSamples: settingsStore.get('pianolaLearningMinSamples') as number | undefined,
			})
			.candidates.find((item) => item.id === raw.candidateId);
		if (
			!candidate ||
			!current ||
			candidate.evidenceFingerprint !== raw.evidenceFingerprint ||
			current.evidenceFingerprint !== raw.evidenceFingerprint ||
			staged.rejections?.some(
				(item) =>
					item.candidateId === candidate.id && item.evidenceFingerprint === raw.evidenceFingerprint
			)
		)
			throw new Error('StaleOrChangedSuggestion');

		// Only a transport-attributed owner review grants learned-rule consent.
		// The caller cannot supply its own human role or reviewer identity.
		const user = getActingUser();
		const bridge = isRecord(event) && event.type === 'bridge';
		const identity = mods.ownerIdentity.readPianolaOwnerIdentity(
			settingsStore.get('pianolaLearningIdentity')
		);
		const confirmed =
			(bridge &&
				user &&
				identity.ownerWebUserId !== undefined &&
				user.id === identity.ownerWebUserId) ||
			(isNativeOwnerTransport(event) && identity.desktopIsOwner);
		if (!confirmed) throw new Error('HumanSuggestionReviewRequired');
		const actorId = user?.id ?? 'desktop';
		const now = Date.now();
		if (raw.operation === 'reject') {
			if (raw.reason !== undefined && typeof raw.reason !== 'string')
				throw new Error('InvalidSuggestionRejection');
			const suggestions = mods.store.writeSuggestions({
				...staged,
				candidates: staged.candidates!.filter((item) => item.id !== candidate.id),
				rejections: [
					...(staged.rejections ?? []),
					{
						sourceKind: 'native-human-review',
						principal: 'owner',
						candidateId: candidate.id,
						evidenceFingerprint: candidate.evidenceFingerprint,
						candidate,
						rejectedAt: now,
						actorId,
						...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
					},
				],
			});
			return { rules: loaded.rules, suggestions };
		}

		let rule = candidate.rule;
		if (raw.operation === 'edit') {
			const edited = mods.storage.validatePianolaRule(raw.rule);
			if (!edited || edited.id !== candidate.id) throw new Error('InvalidSuggestionRule');
			// Answer, description and priority can be edited by Chris. Scope, the
			// exact condition and risk guard retain the evidenced authorization.
			const boundary = (value: PianolaRule): string =>
				canonicalJson([value.scope, value.scopeId ?? null, value.match, value.action]);
			if (boundary(edited) !== boundary(candidate.rule)) throw new Error('BroadenedSuggestionEdit');
			rule = {
				...candidate.rule,
				answer: edited.answer,
				description: edited.description,
				priority: edited.priority,
			};
		}
		const approvedRule = { ...rule, enabled: true, updatedAt: now };
		// Persist the human authorization before activating policy. A failure to
		// write rules leaves an approval receipt and the candidate available to retry;
		// a receipt alone never activates a rule, including after restart.
		const authorized = mods.store.writeSuggestions({
			...staged,
			approvals: [
				...(staged.approvals ?? []),
				{
					sourceKind: 'native-human-review',
					principal: 'owner',
					candidate,
					rule: approvedRule,
					approvedAt: now,
					actorId,
					edited: raw.operation === 'edit',
				},
			],
		});
		const rules = mods.store.writeRules([...loaded.rules, approvedRule]);
		let suggestions = authorized;
		try {
			suggestions = mods.store.writeSuggestions({
				...authorized,
				candidates: authorized.candidates!.filter((item) => item.id !== candidate.id),
			});
		} catch (error) {
			// Authorization and activation succeeded; report cleanup separately.
			void captureException(error, {
				operation: 'prune approved Pianola suggestion',
				ruleId: rule.id,
			});
		}
		return { rules, suggestions };
	};
	const wrappedReviewSuggestion = withIpcErrorLogging(
		handlerOpts('reviewSuggestion'),
		async (event: unknown, payload: unknown) => {
			const mods = await loadPianolaModules();
			return reviewSuggestion(mods, event, payload);
		}
	);
	const wrappedApplySuggestion = withIpcErrorLogging(
		handlerOpts('applySuggestion'),
		// Approving a suggestion only writes config: an approved rule is appended to
		// the rules file (still subject to decide() at runtime, so high-risk always
		// escalates), and an approved profile draft is persisted. Nothing here ever
		// auto-answers or bypasses the policy.
		async (raw: unknown, event: unknown): Promise<{ rules: PianolaRule[] }> => {
			const mods = await loadPianolaModules();
			if (!isRecord(raw)) throw new Error('InvalidSuggestionPayload');
			const loaded = mods.store.readRulesResult();
			if (loaded.malformed) throw new Error('MalformedRulesFile');
			let rules = loaded.rules;
			if (raw.rule !== undefined) {
				const rule = mods.storage.validatePianolaRule(raw.rule);
				if (!rule) throw new Error('InvalidSuggestionRule');
				const staged = mods.store.readSuggestions();
				const candidate: PianolaSuggestionCandidate | undefined = staged.candidates?.find(
					(item) => item.id === rule.id
				);
				const policy = (value: PianolaRule): string =>
					canonicalJson([
						value.scope,
						value.scopeId ?? null,
						value.match,
						value.action,
						value.answer ?? null,
					]);
				if (
					!candidate ||
					policy(rule) !== policy(candidate.rule) ||
					rule.createdAt !== candidate.rule.createdAt ||
					rule.updatedAt !== candidate.rule.updatedAt
				)
					throw new Error('StaleOrChangedSuggestion');
				rules = reviewSuggestion(mods, event, {
					operation: 'accept',
					candidateId: candidate.id,
					evidenceFingerprint: candidate.evidenceFingerprint,
				}).rules;
			}
			if (isRecord(raw.profile) && typeof raw.profile.text === 'string') {
				const projectPath =
					typeof raw.profile.projectPath === 'string' ? raw.profile.projectPath : undefined;
				mods.store.setProfile({ profile: raw.profile.text, updatedAt: Date.now() }, projectPath);
			}
			return { rules };
		}
	);

	const wrappedSupervisorList = withIpcErrorLogging(
		handlerOpts('supervisorList'),
		async (): Promise<PianolaSupervisorSnapshot> => {
			const mods = await loadPianolaModules();
			// The store reads an unparseable registry as an empty one. To the user that
			// would say nothing is watched, when nobody knows.
			const damaged = mods.files.pianolaFileDamage(mods.store.pianolaDir(), 'watching');
			if (damaged) throw new Error(`Invalid ${damaged.name} file: ${damaged.error}`);
			return snapshot(mods);
		}
	);
	const wrappedSupervisorAdd = withIpcErrorLogging(
		handlerOpts('supervisorAdd'),
		// Validate the untrusted target at this boundary; fill id/createdAt/enabled
		// when the caller omits them, then upsert and reconcile so the new child
		// spawns without waiting for the file-watch debounce.
		async (
			raw: unknown,
			ownerAuthorized: () => boolean = () => false,
			approvalValid?: (current: PianolaSupervisedTarget[]) => boolean,
			keepPolicy?: boolean
		): Promise<PianolaSupervisorSnapshot> => {
			const mods = await loadPianolaModules();
			const candidate: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
			// Handover receipts/fences are host results, never caller assertions.
			delete candidate.legacyMigration;
			delete candidate.migratedToScopeId;
			// Only the owner turns driving on. A dialog that did not say so does not count.
			if (!ownerAuthorized()) delete candidate.drive;
			if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
				candidate.id = generateUUID();
			}
			if (typeof candidate.createdAt !== 'number') candidate.createdAt = Date.now();
			if (candidate.enabled === undefined)
				candidate.enabled =
					mods.store.readSupervisorTargets().find((entry) => entry.id === candidate.id)?.enabled ??
					candidate.kind !== 'watch-scope';
			const target = mods.storage.validatePianolaSupervisedTarget(candidate);
			if (!target) throw new Error('InvalidSupervisedTarget');
			if (target.kind === 'watch-scope') {
				const migration = await mods.legacyMigration.configurePianolaScope(target, {
					ownerAuthorized,
					approvalValid,
					keepPolicy,
					takeOverQuestions: (agentId, tabId) => {
						const now = new Date().toISOString();
						for (const record of mods.store.readDecisions()) {
							const life = record.lifecycle;
							// A high-risk question stays the person's, and so does one that may be answered.
							if (
								record.agentId === agentId &&
								record.tabId === tabId &&
								life?.status === 'waiting_human' &&
								life.phase === 'none' &&
								life.delivery === 'not_sent' &&
								record.classification.risk !== 'high'
							)
								mods.store.appendDecision(
									mods.lifecycle.updatePianolaDecision(
										record,
										{
											status: 'done',
											nextActor: 'none',
											nextAction: 'Pianola took it from here',
										},
										now
									)
								);
						}
					},
					readRules: mods.store.readRulesResult,
					store: mods.store,
					featureEnabled: () => isPianolaEnabled(settingsStore),
					canFence: (id) => supervisor.canFenceLegacyWatch(id),
					snapshot: census,
				});
				if (migration.status !== 'NeedsConfiguration') {
					rememberApprovedRules(mods);
					supervisor.reconcile();
				}
				return { ...snapshot(mods), migration };
			}
			await mods.store.upsertSupervisorTargetAsync(target);
			supervisor.reconcile();
			return snapshot(mods);
		}
	);
	const wrappedSupervisorSetEnabled = withIpcErrorLogging(
		handlerOpts('supervisorSetEnabled'),
		async (id: unknown, enabled: unknown): Promise<PianolaSupervisorSnapshot> => {
			const mods = await loadPianolaModules();
			if (typeof id !== 'string' || id.length === 0) throw new Error('InvalidTargetId');
			if (typeof enabled !== 'boolean') throw new Error('InvalidEnabledFlag');
			await mods.store.updateSupervisorTargetsAsync((targets) => {
				if (!targets.some((target) => target.id === id))
					throw new Error('SupervisedTargetNotFound');
				return targets.map((target) => (target.id === id ? { ...target, enabled } : target));
			});
			supervisor.reconcile();
			return snapshot(mods);
		}
	);
	const wrappedSupervisorRemove = withIpcErrorLogging(
		handlerOpts('supervisorRemove'),
		async (id: unknown): Promise<PianolaSupervisorSnapshot> => {
			const mods = await loadPianolaModules();
			if (typeof id !== 'string' || id.length === 0) throw new Error('InvalidTargetId');
			await mods.store.removeSupervisorTargetAsync(id);
			supervisor.reconcile();
			return snapshot(mods);
		}
	);

	ipcMain.handle('pianola:get-rules', async (event): Promise<RulesLoadResult> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return wrappedGetRules(event);
	});

	ipcMain.handle('pianola:save-rules', async (event, rules: unknown): Promise<PianolaRule[]> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return wrappedSaveRules(event, rules);
	});

	ipcMain.handle(
		'pianola:get-decisions',
		async (event, limit?: number): Promise<PianolaDecisionRecord[]> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			return wrappedGetDecisions(event, limit);
		}
	);

	ipcMain.handle('pianola:get-suggestions', async (event): Promise<PianolaSuggestionsFile> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return wrappedGetSuggestions(event);
	});
	ipcMain.handle('pianola:confirm-desktop-owner', async (event) => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		if (!isNativeOwnerTransport(event)) throw new Error('HumanSuggestionReviewRequired');
		const { ownerIdentity } = await loadPianolaModules();
		const identity = ownerIdentity.readPianolaOwnerIdentity(
			settingsStore.get('pianolaLearningIdentity')
		);
		if (identity.desktopIsOwner) return;
		if (identity.state !== 'available') throw new Error('DesktopOwnerRestricted');
		if (!settingsStore.set) throw new Error('DesktopOwnerSetupUnavailable');
		settingsStore.set('pianolaLearningIdentity', { desktopIsOwner: true });
	});
	ipcMain.handle('pianola:get-web-owner', async (): Promise<string | null> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const { ownerIdentity } = await loadPianolaModules();
		return (
			ownerIdentity.readPianolaOwnerIdentity(settingsStore.get('pianolaLearningIdentity'))
				.ownerWebUserId ?? null
		);
	});
	// Only this window may name the account. A browser can never promote itself.
	ipcMain.handle('pianola:set-web-owner', async (event, userId: unknown): Promise<void> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const { ownerIdentity } = await loadPianolaModules();
		const identity = ownerIdentity.readPianolaOwnerIdentity(
			settingsStore.get('pianolaLearningIdentity')
		);
		if (!isNativeOwnerTransport(event) || !identity.desktopIsOwner || !settingsStore.set)
			throw new Error('Only the desktop app can choose the owner account');
		if (
			userId !== null &&
			!getWebUserStore()
				.listUsers()
				.some((user) => user.id === userId)
		)
			throw new Error('That web account no longer exists');
		settingsStore.set('pianolaLearningIdentity', {
			desktopIsOwner: true,
			...(typeof userId === 'string' ? { ownerWebUserId: userId } : {}),
		});
	});
	ipcMain.handle('pianola:review-suggestion', async (event, payload: unknown) => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return wrappedReviewSuggestion(event, event, payload);
	});

	// Only this explicit human UI action may create human provenance. The CLI
	// manager endpoint cannot choose its actor kind or impersonate a human.
	ipcMain.handle('pianola:resolve-decision', async (_event, payload: unknown) => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const server = deps.getWebServer?.();
		if (!server) throw new Error('Native decision transport unavailable');
		const { ownerIdentity } = await loadPianolaModules();
		const user = getActingUser();
		const bridge = (_event as unknown as { type?: string }).type === 'bridge';
		const identity = ownerIdentity.readPianolaOwnerIdentity(
			settingsStore.get('pianolaLearningIdentity')
		);
		const actorId = user?.id ?? (bridge ? 'web-owner' : 'desktop');
		// Web binding is explicit; desktop attribution requires a verified native sender.
		const confirmed =
			(bridge &&
				user &&
				identity.ownerWebUserId !== undefined &&
				user.id === identity.ownerWebUserId) ||
			(isNativeOwnerTransport(_event) && identity.desktopIsOwner);
		return server.resolvePianolaHumanDecision(payload, actorId, confirmed ? 'owner' : undefined);
	});

	/** Anybody may take the judge's permission away; only the owner may give it back. */
	ipcMain.handle(
		'pianola:set-judge-answers',
		async (event, allowed: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof allowed !== 'boolean') throw new Error('InvalidJudgeAnswers');
			const mods = await loadPianolaModules();
			if (allowed && !isOwnerCaller(event, mods))
				throw new Error('Only the owner can switch this on. Use the desktop app.');
			if (!settingsStore.set) throw new Error('Settings cannot be saved here.');
			settingsStore.set(PIANOLA_JUDGE_ANSWERS_SETTING, allowed);
			return forCaller(event, wrappedSupervisorList(event));
		}
	);

	ipcMain.handle('pianola:get-profiles', async (): Promise<PianolaProfiles> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return (await loadPianolaModules()).store.readProfiles();
	});

	ipcMain.handle('pianola:get-damaged-files', async (): Promise<PianolaDamagedFile[]> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const { files, store } = await loadPianolaModules();
		return files.damagedPianolaFiles(store.pianolaDir());
	});

	/** Rename a damaged file so Pianola can start a new one. The old one is kept beside it. */
	ipcMain.handle(
		'pianola:set-aside-file',
		async (event, id: unknown): Promise<{ backup: string }> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const mods = await loadPianolaModules();
			if (!isOwnerCaller(event, mods))
				throw new Error('Only the owner can do this. Use the desktop app.');
			if (!mods.files.isPianolaFileId(id)) throw new Error('InvalidPianolaFile');
			// The log is what proves an answer already went out. Without it nothing may
			// answer, so every watch is paused first; old questions are never picked up
			// on resume.
			if (id === 'decisions')
				await mods.store.updateSupervisorTargetsAsync((targets) =>
					targets.map((target) =>
						target.kind === 'watch' || target.kind === 'watch-scope'
							? { ...target, enabled: false }
							: target
					)
				);
			const backup = mods.files.setAsidePianolaFile(mods.store.pianolaDir(), id);
			supervisor.reconcile();
			return { backup };
		}
	);

	ipcMain.handle(
		'pianola:apply-suggestion',
		async (event, payload: unknown): Promise<{ rules: PianolaRule[] }> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			return wrappedApplySuggestion(event, payload, event);
		}
	);

	ipcMain.handle('pianola:supervisor-list', async (event): Promise<PianolaSupervisorSnapshot> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return forCaller(event, wrappedSupervisorList(event));
	});

	ipcMain.handle(
		'pianola:supervisor-add',
		async (event, target: unknown, options?: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const mods = await loadPianolaModules();
			// Ordinary delegation and exact standing reconciliation never open a dialog.
			const requested = isRecord(options) && options.requestOwnerApproval === true;
			if (!requested)
				return forCaller(
					event,
					wrappedSupervisorAdd(event, target, () => isOwnerCaller(event, mods))
				);
			const denied = (status: 'Denied' | 'Unknown', reason: string): PianolaSupervisorSnapshot => ({
				...snapshot(mods),
				migration: {
					status,
					scopeId: isRecord(target) && typeof target.id === 'string' ? target.id : '',
					watchIds: [],
					reason,
				},
			});
			if (!isActiveCli(event))
				return denied('Denied', 'Active authenticated CLI connection required');
			const candidate = mods.storage.validatePianolaSupervisedTarget({
				...(isRecord(target) ? target : {}),
				id: isRecord(target) && target.id ? target.id : generateUUID(),
				createdAt:
					isRecord(target) && target.createdAt !== undefined ? target.createdAt : Date.now(),
				enabled:
					isRecord(target) && target.enabled !== undefined
						? target.enabled
						: (mods.store
								.readSupervisorTargets()
								.find((entry) => isRecord(target) && entry.id === target.id)?.enabled ?? false),
			});
			if (
				!candidate ||
				candidate.kind !== 'watch-scope' ||
				!candidate.selection ||
				!candidate.managerAgentId
			)
				return denied('Denied', 'Invalid scope configuration');
			// Caller policy and migration claims are not part of the proposed operation.
			delete candidate.delegationPolicy;
			delete candidate.legacyMigration;
			delete candidate.migratedToScopeId;
			const previous = canonicalJson(mods.store.readSupervisorTargets());
			const enrollmentRevision =
				mods.store.readScopeCheckpoint(candidate.id)?.enrollmentRevision ?? null;
			const reviewedRules = mods.store.readRulesResult();
			const rules = canonicalJson(reviewedRules);
			const reconciled = await wrappedSupervisorAdd(event, candidate);
			if (reconciled.migration?.status !== 'NeedsConfiguration') return reconciled;
			try {
				const existing = mods.store
					.readSupervisorTargets()
					.find((entry) => entry.id === candidate.id);
				const describe = (scope: PianolaSupervisedTarget): string => {
					const selection = scope.selection;
					return [
						`Scope: ${scope.selection?.label ?? scope.id}`,
						`Manager: ${scope.managerAgentId ?? 'None'}`,
						...(selection?.mode === 'agents-and-groups'
							? [
									`Agents: ${selection.agentIds.join(', ') || 'None'}`,
									`Groups (including future members): ${selection.groupIds.join(', ') || 'None'}`,
									`Future local agents: ${selection.futureLocalAgents ? 'Included' : 'Not included'}`,
								]
							: selection?.mode === 'everything'
								? [
										'Agents: All of Maestro, including agents, chats, worktrees and groups created later',
										`Groups left out: ${selection.excludedGroupIds.join(', ') || 'None'}`,
									]
								: selection
									? [
											`Legacy scope: ${selection.mode}`,
											`Project roots: ${selection.projectRoots.join(', ') || 'None'}`,
										]
									: []),
						...(scope.drive ? [`Drives them: ${DRIVE_CONSENT}`] : []),
						`Excluded agents: ${selection?.excludedAgentIds.join(', ') || 'None'}`,
						`Supervision: ${scope.enabled ? 'Enabled' : 'Paused'}`,
					].join('\n');
				};
				const detail = [
					existing ? `Current configuration:\n${describe(existing)}` : 'New supervision scope',
					`Standing delegation will use the current Pianola rules (${reviewedRules.rules.length}):\n${JSON.stringify(reviewedRules.rules, null, 2)}`,
					`Proposed configuration:\n${describe(existing ? { ...candidate, enabled: existing.enabled } : candidate)}`,
				].join('\n\n');
				const answer = await askOwner(event, mods, {
					title: 'Approve Pianola scope configuration',
					message: 'Allow this exact supervision configuration?',
					detail,
					approve: 'Approve configuration',
				});
				if (!answer.approved) return denied(answer.status, answer.reason);
				const valid = (current: PianolaSupervisedTarget[]): boolean =>
					answer.stillValid() &&
					canonicalJson(current) === previous &&
					(mods.store.readScopeCheckpoint(candidate.id)?.enrollmentRevision ?? null) ===
						enrollmentRevision &&
					canonicalJson(mods.store.readRulesResult()) === rules;
				return await wrappedSupervisorAdd(event, candidate, () => true, valid);
			} catch (error) {
				void captureException(error, { operation: 'approve Pianola scope configuration' });
				return denied(
					'Unknown',
					'Native approval or configuration could not be confirmed; read back before retrying'
				);
			}
		}
	);

	/** The owner decides, in the app or in a dialog that a request from an agent opens there. */
	const requireOwner = async (
		event: unknown,
		mods: PianolaHandlerModules,
		question: { message: string; detail: string; approve: string }
	): Promise<void> => {
		if (isOwnerCaller(event, mods)) return;
		if (!isActiveCli(event)) throw new Error('Only the owner can do this. Use the desktop app.');
		const answer = await askOwner(event, mods, { title: 'Pianola', ...question });
		if (!answer.approved) throw new Error(`Not changed. ${answer.reason}`);
		if (!answer.stillValid()) throw new Error('Not changed. The approval came too late.');
	};

	/** What a request is about, named by the host. A caller's own name for it could mislead. */
	const readSubject = (
		raw: unknown
	): { subject: { agentId: string } | { groupId: string } | 'everything'; name: string } => {
		if (raw === 'everything') return { subject: raw, name: 'all of Maestro' };
		if (isRecord(raw) && typeof raw.agentId === 'string') {
			const agent = getLiveSessions().find((session) => session.id === raw.agentId);
			if (agent && agent.isPianola !== true)
				return { subject: { agentId: agent.id }, name: agent.name };
		}
		if (isRecord(raw) && typeof raw.groupId === 'string') {
			const group = getGroupsStore()
				.get('groups', [])
				.find((entry) => entry.id === raw.groupId);
			if (group) return { subject: { groupId: group.id }, name: `the group ${group.name}` };
		}
		throw new Error('That agent or group does not exist any more.');
	};

	/** Anybody may tell Pianola to only watch. Letting it drive takes the owner. */
	ipcMain.handle(
		'pianola:set-drive',
		async (event, drive: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof drive !== 'boolean') throw new Error('InvalidPianolaDrive');
			const mods = await loadPianolaModules();
			const lists = mods.store
				.readSupervisorTargets()
				.filter((target) => isPianolaWatchSelection(target.selection));
			if (lists.length === 0) throw new Error('Pianola is not watching anything yet.');
			if (drive) {
				await requireOwner(event, mods, {
					message: 'Let Pianola keep your agents moving?',
					detail: DRIVE_CONSENT,
					approve: 'Keep them moving',
				});
				for (const target of lists) {
					const { migration } = await wrappedSupervisorAdd(
						event,
						{ ...target, drive: true, onlyWatch: undefined },
						() => true
					);
					if (migration?.status === 'NeedsConfiguration')
						throw new Error(migration.reason ?? 'The change was not saved.');
				}
			} else {
				await mods.store.updateSupervisorTargetsAsync((current) =>
					current.map(({ drive: _was, ...target }) =>
						isPianolaWatchSelection(target.selection)
							? { ...target, onlyWatch: true as const }
							: target
					)
				);
				supervisor.reconcile();
			}
			return forCaller(event, wrappedSupervisorList(event));
		}
	);

	ipcMain.handle('pianola:get-instructions', async (): Promise<PianolaInstructions> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return readInstructions((await loadPianolaModules()).store.pianolaDir());
	});
	/**
	 * Instructions are the person's own words. The command line can hand some in, but an
	 * agent might be behind it, so the person sees the exact text before it counts.
	 */
	ipcMain.handle(
		'pianola:set-instructions',
		async (event, rawSubject: unknown, text: unknown): Promise<PianolaInstructions> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof text !== 'string' || text.length > MAX_INSTRUCTION_CHARS)
				throw new Error('InvalidPianolaInstructions');
			const mods = await loadPianolaModules();
			const { subject, name } = readSubject(rawSubject);
			await requireOwner(event, mods, {
				message: `Use these instructions for ${name}?`,
				detail: text.trim() || '(No instructions)',
				approve: 'Use them',
			});
			return writeInstructions(
				mods.store.pianolaDir(),
				subject === 'everything' ? 'everywhere' : subject,
				text
			);
		}
	);

	/** Read what the saved instructions allow, where nobody has yet. */
	ipcMain.handle('pianola:check-instructions', async (): Promise<PianolaInstructions> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		await loadPianolaModules();
		return readInstructionTexts();
	});

	/** Anybody may leave an agent or group out. Taking it back in takes the owner. */
	ipcMain.handle(
		'pianola:leave-out',
		async (event, rawSubject: unknown, out: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const mods = await loadPianolaModules();
			const { subject, name } = readSubject(rawSubject);
			if (subject === 'everything' || typeof out !== 'boolean')
				throw new Error('InvalidPianolaSelection');
			if (!out)
				await requireOwner(event, mods, {
					message: `Let Pianola watch ${name} again?`,
					detail: 'It sees what is said there, and keeps it going if it drives your agents.',
					approve: 'Watch',
				});
			const targets = mods.store.readSupervisorTargets();
			const lists = targets.filter((target) => isPianolaWatchSelection(target.selection));
			const everything = everythingTarget(targets);
			if (lists.length === 0) throw new Error('Pianola is not watching anything yet.');
			// An agent can be on several lists. It leaves all of them, and comes back to one that runs.
			const home = lists.find((list) => list.enabled && list.drive) ?? lists[0];
			for (const target of everything ? [everything] : out ? lists : [home]) {
				const selection = target.selection;
				if (!isPianolaWatchSelection(selection)) continue;
				const { migration } = await wrappedSupervisorAdd(
					event,
					{ ...target, selection: withLeftOut(selection, subject, out) },
					() => true,
					undefined,
					!isOwnerCaller(event, mods)
				);
				if (migration?.status === 'NeedsConfiguration')
					throw new Error(migration.reason ?? 'The change was not saved.');
			}
			return forCaller(event, wrappedSupervisorList(event));
		}
	);

	/**
	 * Keep one agent moving, as the switch in its settings and `keep-moving --agent` ask for.
	 * It joins the agents Pianola already keeps moving. After a start for this one agent, what
	 * was saved before is on hold, and one of those lists becomes the list of this agent alone.
	 */
	ipcMain.handle(
		'pianola:keep-agent',
		async (event, rawSubject: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const mods = await loadPianolaModules();
			const { subject, name } = readSubject(rawSubject);
			if (subject === 'everything' || 'groupId' in subject)
				throw new Error('InvalidPianolaSelection');
			await requireOwner(event, mods, {
				message: `Let Pianola keep ${name} moving?`,
				detail: DRIVE_CONSENT,
				approve: 'Keep it moving',
			});
			const sessions = getLiveSessions();
			const lists = watchLists(mods.store.readSupervisorTargets());
			const driving = lists.find((list) => list.enabled && list.drive);
			const place = sessions.find((session) => session.id === subject.agentId);
			const { selection } = driving ?? {};
			if (
				selection?.mode === 'everything' &&
				place?.groupId &&
				selection.excludedGroupIds.includes(place.groupId)
			)
				throw new Error(`The group of ${name} is left out of Pianola. Take the group back first.`);
			if (!driving && lists.length > 0 && !isWorkHeld())
				throw new Error(
					'Pianola is paused or only watches right now. Let it keep your agents moving on its page first.'
				);
			const save = async (target: Partial<PianolaSupervisedTarget>): Promise<string> => {
				const { migration } = await wrappedSupervisorAdd(event, target, () => true);
				if (!migration || !migration.scopeId || migration.status === 'NeedsConfiguration')
					throw new Error(migration?.reason ?? 'The change was not saved.');
				return migration.scopeId;
			};
			if (driving) {
				await save({ ...driving, selection: withLeftOut(driving.selection, subject, false) });
				endHold();
				return forCaller(event, wrappedSupervisorList(event));
			}
			const [held] = lists;
			const id = await save({
				...held,
				kind: 'watch-scope',
				enabled: true,
				drive: true,
				onlyWatch: undefined,
				managerAgentId: sessions.find((session) => session.isPianola === true)?.id,
				selection: selectionOfOne(subject.agentId, held?.selection, sessions),
			});
			// A list that was there before keeps its hold until it covers this agent alone.
			if (held) await wrappedSupervisorSetEnabled(event, id, true);
			endHold();
			return forCaller(event, wrappedSupervisorList(event));
		}
	);

	/**
	 * What the person would have said instead. It teaches the next decision like it;
	 * the chat itself gets their words as an ordinary message of theirs.
	 */
	ipcMain.handle(
		'pianola:change-decided',
		async (event, decisionId: unknown, answer: unknown): Promise<void> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const mods = await loadPianolaModules();
			if (!isOwnerCaller(event, mods)) throw new Error('Only the owner can change an answer.');
			const record = mods.store.readDecisions().find((entry) => entry.id === decisionId);
			if (record?.drive?.outcome !== 'send' || typeof answer !== 'string' || !answer.trim())
				throw new Error('That answer cannot be changed any more.');
			await mods.store.appendDecisionAsync({
				...record,
				drive: { ...record.drive, changed: answer.trim().slice(0, MAX_INSTRUCTION_CHARS) },
			});
		}
	);

	/** Read which model currently reads finished turns. */
	ipcMain.handle('pianola:get-reader', async (): Promise<PianolaReaderState> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return driverReaderState(settingsStore.get(PIANOLA_READER_SETTING));
	});

	/** Probe the currently configured turn reader without touching any agent. */
	ipcMain.handle('pianola:test-reader', async (event): Promise<PianolaReaderTestResult> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const mods = await loadPianolaModules();
		if (!isOwnerCaller(event, mods) && !isActiveCli(event)) {
			throw new Error('Only the owner or the local CLI can test the turn reader.');
		}
		return testDriverReader();
	});

	/** Sweep pre-existing idle waiting chats across active driving scopes right now. */
	ipcMain.handle('pianola:sweep-waiting', async (event): Promise<PianolaSweepResult> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const mods = await loadPianolaModules();
		if (!isOwnerCaller(event, mods) && !isActiveCli(event)) {
			throw new Error('Only the owner or the local CLI can sweep waiting chats.');
		}
		const nativeCallbacks = deps.getWebServer?.()?.getPianolaDriverCallbacks();
		if (!nativeCallbacks) {
			return {
				queued: 0,
				skipped: 0,
				tabs: [],
				reason: 'Maestro session bridge is not ready yet.',
			};
		}
		return sweepWaitingChats(nativeCallbacks);
	});

	/** Inspect open PRs and CI status across driven local agents, optionally dispatching CI fixes. */
	ipcMain.handle(
		'pianola:pr-status',
		async (event, rawOptions?: unknown): Promise<PianolaPrWatchResult> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const mods = await loadPianolaModules();
			if (!isOwnerCaller(event, mods) && !isActiveCli(event)) {
				throw new Error('Only the owner or the local CLI can inspect driven PR status.');
			}
			const nativeCallbacks = deps.getWebServer?.()?.getPianolaDriverCallbacks();
			if (!nativeCallbacks) return { prs: [], dispatchedFixes: [] };
			const dispatchFixes = isRecord(rawOptions) && rawOptions.fix === true;
			return stewardDrivenPullRequests(nativeCallbacks, { dispatchFixes });
		}
	);

	/**
	 * Merge the exact reviewed commit SHA of an eligible AgentRun locally into its
	 * base branch. Refuses if checks/findings are not green, if the branch moved past
	 * `reviewedCommit`, or if the checkout is dirty. Never pushes; always requires
	 * explicit owner approval when invoked via CLI.
	 */
	ipcMain.handle(
		'pianola:merge-reviewed',
		async (event, rawRunId: unknown): Promise<MergeReviewedResult> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof rawRunId !== 'string' || !rawRunId.trim()) {
				throw new Error('InvalidRunId');
			}
			const mods = await loadPianolaModules();
			const runId = rawRunId.trim();
			const run = mods.agentRunStore.getAgentRun(runId);
			const check = validateReviewedMergeEligibility(run);
			if (!check.eligible || !run || !check.repoDir) {
				return {
					ok: false,
					status: 'failed',
					error: check.error ?? 'Run is not eligible to merge.',
				};
			}
			await requireOwner(event, mods, {
				message: `Merge reviewed branch "${check.branch}" into "${check.baseBranch}"?`,
				detail: `Exact reviewed commit: ${check.reviewedCommit}\nRepository: ${check.repoDir}\nLocal merge only (nothing is pushed).`,
				approve: 'Merge reviewed commit',
			});

			const repoLockTarget = await resolveMergeRepoLockKey(check.repoDir, check.baseBranch!);
			const runLockKey = `run:${runId}`;
			const repoLockKey = `repo:${repoLockTarget}`;
			if (activeReviewedMergeLocks.has(runLockKey) || activeReviewedMergeLocks.has(repoLockKey)) {
				return {
					ok: false,
					status: 'failed',
					error: 'A reviewed merge is already in progress for this run or repository.',
				};
			}
			activeReviewedMergeLocks.add(runLockKey);
			activeReviewedMergeLocks.add(repoLockKey);
			try {
				// Re-read the run after owner confirmation so late findings, check
				// regressions, or parameter swaps cannot bypass the approved commit/repo.
				const currentRun = mods.agentRunStore.getAgentRun(runId);
				const recheck = validateReviewedMergeEligibility(currentRun);
				if (!recheck.eligible || !currentRun) {
					return {
						ok: false,
						status: 'failed',
						error: recheck.error ?? 'Run is no longer eligible to merge.',
					};
				}
				if (
					recheck.reviewedCommit !== check.reviewedCommit ||
					recheck.branch !== check.branch ||
					recheck.baseBranch !== check.baseBranch ||
					recheck.repoDir !== check.repoDir
				) {
					return {
						ok: false,
						status: 'failed',
						error: 'Run metadata changed during owner approval; re-request merge.',
					};
				}
				const result = await mergeReviewedRun(currentRun);
				const now = Date.now();
				const mergeRecord = {
					status: result.status,
					...(result.mergeCommit ? { commit: result.mergeCommit } : {}),
					...(result.error ? { error: result.error } : {}),
					metadata: {
						reviewedCommit: recheck.reviewedCommit,
						branch: recheck.branch,
						baseBranch: recheck.baseBranch,
						mergedAt: now,
					},
				};
				try {
					const saved =
						mods.agentRunStore.updateAgentRun(runId, (latest) => ({
							...latest,
							updatedAt: now,
							...(result.ok ? { status: 'merged' as const } : {}),
							merge: mergeRecord,
						})) ??
						mods.agentRunStore.upsertAgentRun({
							...currentRun,
							updatedAt: now,
							...(result.ok ? { status: 'merged' as const } : {}),
							merge: mergeRecord,
						});
					broadcastRunUpdated(saved);
					return result;
				} catch (saveError) {
					captureException(saveError);
					const saveMessage = saveError instanceof Error ? saveError.message : String(saveError);
					const recordingWarning = `Merge outcome could not be persisted to the AgentRun store: ${saveMessage}`;
					return {
						...result,
						recordingWarning,
					};
				}
			} finally {
				activeReviewedMergeLocks.delete(runLockKey);
				activeReviewedMergeLocks.delete(repoLockKey);
			}
		}
	);

	/** Which model gets to read chats is the owner's to say. */
	ipcMain.handle(
		'pianola:set-reader',
		async (event, setting: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (!settingsStore.set) throw new Error('Only the owner can choose the model.');
			if (
				isRecord(setting) &&
				setting.mode === 'local' &&
				hasInvalidLocalEndpoint(setting.endpoint)
			) {
				throw new Error(
					'A local model endpoint must be an http:// or https:// loopback URL (127.0.0.1, localhost, or [::1]).'
				);
			}
			const next = readReaderSetting(setting);
			const mods = await loadPianolaModules();
			const describeChoice = (): string => {
				if (next.mode === 'tiered')
					return "fast-first tiered models of Pianola's provider (escalating to strong when risky)";
				if (next.mode === 'strong') return "the strongest model of Pianola's provider";
				if (next.mode === 'small') return "the small model of Pianola's provider";
				if (next.mode === 'custom')
					return next.model
						? `${next.provider} (${next.model})`
						: `${next.provider} (default model)`;
				return next.endpoint
					? `local model ${next.model} at ${next.endpoint}`
					: `local model ${next.model} on Ollama`;
			};
			await requireOwner(event, mods, {
				message: `Use ${describeChoice()} to read finished turns for Pianola?`,
				detail:
					'This model reads finished turns of watched agents and decides whether to reply, mark them done, or ask you.',
				approve: 'Use this model',
			});
			settingsStore.set(PIANOLA_READER_SETTING, next);
			clearDriverReaderProblem();
			return forCaller(event, wrappedSupervisorList(event));
		}
	);

	ipcMain.handle('pianola:get-attention', async (): Promise<PianolaAttention> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return readAttention((await loadPianolaModules()).store.pianolaDir());
	});
	ipcMain.handle(
		'pianola:note-attention',
		async (_event, raw: unknown): Promise<PianolaAttention> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			const change = readPianolaAttentionChange(raw);
			if (!change) throw new Error('InvalidPianolaAttention');
			return changeAttention((await loadPianolaModules()).store.pianolaDir(), change);
		}
	);

	/** The page's own briefing, for the chat and the command line. Derived once, in the window. */
	ipcMain.handle('pianola:get-briefing', async (): Promise<PianolaBriefingReport> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const report = await createRendererBridge(
			() => deps.getAppWindows?.().find((win) => !win.isDestroyed()) ?? null
		).request<PianolaBriefingReport | null>('pianola briefing', 'remote:pianolaBriefing', {
			fallback: null,
			timeoutMs: 10_000,
		});
		if (!report) throw new Error('The Maestro window did not answer. Try again.');
		return report;
	});

	ipcMain.handle(
		'pianola:supervisor-set-enabled',
		async (event, id: unknown, enabled: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			return forCaller(event, wrappedSupervisorSetEnabled(event, id, enabled));
		}
	);

	ipcMain.handle(
		'pianola:supervisor-remove',
		async (event, id: unknown): Promise<PianolaSupervisorSnapshot> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			return forCaller(event, wrappedSupervisorRemove(event, id));
		}
	);
	ipcMain.handle('pianola:supervise-program', async (_event, programId: unknown): Promise<void> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const { store } = await loadPianolaModules();
		if (
			typeof programId !== 'string' ||
			!store.readPrograms().some((program) => program.id === programId)
		)
			throw new Error('InvalidProgramId');
		await store.updateSupervisorTargetsAsync((current) => {
			const existing = current.find(
				(target) => target.kind === 'program' && target.programId === programId
			);
			const target: PianolaSupervisedTarget = {
				id: existing?.id ?? generateUUID(),
				createdAt: existing?.createdAt ?? Date.now(),
				kind: 'program',
				programId,
				enabled: true,
				intervalSeconds: existing?.intervalSeconds ?? 120,
			};
			return existing
				? current.map((entry) => (entry.id === existing.id ? target : entry))
				: [...current, target];
		});
		supervisor.reconcile();
	});
	ipcMain.handle(
		'pianola:set-program-status',
		async (_event, programId: unknown, status: unknown): Promise<void> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof programId !== 'string' || (status !== 'active' && status !== 'paused'))
				throw new Error('InvalidProgramStatus');
			const { store } = await loadPianolaModules();
			await store.updateProgramsAsync((programs) => {
				if (!programs.some((program) => program.id === programId))
					throw new Error('InvalidProgramId');
				return programs.map((program) =>
					program.id === programId && program.status !== status
						? { ...program, status, updatedAt: Date.now() }
						: program
				);
			});
			supervisor.reconcile();
		}
	);
	ipcMain.handle('pianola:get-programs', async (): Promise<PianolaProgram[]> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		return (await loadPianolaModules()).store.readPrograms();
	});
	ipcMain.handle(
		'pianola:get-asks',
		async (_event, status?: PianolaAskStatus): Promise<PianolaAsk[]> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (status !== undefined && !['open', 'resolved', 'dismissed'].includes(status))
				throw new Error('InvalidAskStatus');
			return (await loadPianolaModules()).store
				.readAsks()
				.filter((ask) => ask.status === (status ?? 'open'));
		}
	);
	ipcMain.handle(
		'pianola:resolve-ask',
		async (
			_event,
			id: unknown,
			option: unknown,
			note?: unknown,
			seenUpdatedAt?: unknown
		): Promise<PianolaAsk> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (
				typeof id !== 'string' ||
				typeof option !== 'string' ||
				!option.trim() ||
				(note !== undefined && note !== null && typeof note !== 'string') ||
				(seenUpdatedAt !== undefined && seenUpdatedAt !== null && typeof seenUpdatedAt !== 'string')
			)
				throw new Error('InvalidAskResolution');
			const { store } = await loadPianolaModules();
			let updated: PianolaAsk | undefined;
			await store.updateAsksAsync((asks) => {
				const ask = asks.find((a) => a.id === id && a.status === 'open');
				if (!ask) throw new Error('OpenAskNotFound');
				// An open ask is rewritten in place when its agent asks again.
				if (typeof seenUpdatedAt === 'string' && ask.updatedAt !== seenUpdatedAt)
					throw new Error('The question changed. Read it again, then decide.');
				const now = new Date().toISOString();
				const resolved: PianolaAsk = {
					...ask,
					status: 'resolved',
					updatedAt: now,
					resolution: { option, ...(typeof note === 'string' ? { note } : {}), resolvedAt: now },
				};
				updated = resolved;
				return asks.map((a) => (a.id === id ? resolved : a));
			});
			if (!updated) throw new Error('OpenAskNotFound');
			return updated;
		}
	);
	ipcMain.handle('pianola:dismiss-ask', async (_event, id: unknown): Promise<PianolaAsk> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		if (typeof id !== 'string') throw new Error('InvalidAskId');
		const { store } = await loadPianolaModules();
		let updated: PianolaAsk | undefined;
		await store.updateAsksAsync((asks) => {
			const ask = asks.find((a) => a.id === id && a.status === 'open');
			if (!ask) throw new Error('OpenAskNotFound');
			const dismissed: PianolaAsk = {
				...ask,
				status: 'dismissed',
				updatedAt: new Date().toISOString(),
			};
			updated = dismissed;
			return asks.map((a) => (a.id === id ? dismissed : a));
		});
		if (!updated) throw new Error('OpenAskNotFound');
		return updated;
	});
	ipcMain.handle(
		'pianola:revise-plan-task',
		async (_event, planId: unknown, taskId: unknown, prompt?: unknown): Promise<PianolaPlan> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (
				typeof planId !== 'string' ||
				!planId ||
				typeof taskId !== 'string' ||
				!taskId ||
				(prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim()))
			)
				throw new Error('InvalidPlanTaskRevision');
			const { store, tasks, programs } = await loadPianolaModules();
			let revised: PianolaPlan | undefined;
			await store.withPlanLock(
				planId,
				async () => {
					await store.updatePlansAsync((plans) => {
						const plan = plans.find((entry) => entry.id === planId);
						if (!plan) throw new Error(`No Pianola plan with id "${planId}".`);
						const task = plan.tasks.find((entry) => entry.id === taskId);
						if (!task) throw new Error(`No task with id "${taskId}" in plan "${planId}".`);
						revised = tasks.revisePlanTask(
							plan,
							taskId,
							(prompt as string | undefined) ?? task.prompt,
							generateUUID()
						);
						programs.assertOneActivePlanPerProgram(revised, plans);
						return plans.map((entry) => (entry.id === planId ? revised! : entry));
					});
				},
				{ waitForTurn: true }
			);
			supervisor.reconcile();
			return revised!;
		}
	);
	/**
	 * The person accepts a task that waits for review, as it is. Named checks are
	 * evidence no click can replace, so a task held for them is refused here.
	 */
	ipcMain.handle(
		'pianola:approve-plan-task',
		async (_event, planId: unknown, taskId: unknown): Promise<PianolaPlan> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof planId !== 'string' || !planId || typeof taskId !== 'string' || !taskId)
				throw new Error('InvalidPlanTaskApproval');
			const { store, tasks } = await loadPianolaModules();
			let approved: PianolaPlan | undefined;
			await store.withPlanLock(
				planId,
				async () => {
					await store.updatePlansAsync((plans) => {
						const plan = plans.find((entry) => entry.id === planId);
						const task = plan?.tasks.find((entry) => entry.id === taskId);
						if (!plan || !task) throw new Error('This task no longer exists.');
						if (task.status !== 'needs_review')
							throw new Error('This task is not waiting for a review any more.');
						if (task.holdReason === 'acceptance')
							throw new Error('This task still has to pass its checks.');
						approved = tasks.syncPlanCompletedAt(
							tasks.markTaskStatus(plan, taskId, 'done', {
								error: undefined,
								holdReason: undefined,
							})
						);
						return plans.map((entry) => (entry.id === planId ? approved! : entry));
					});
				},
				{ waitForTurn: true }
			);
			supervisor.reconcile();
			return approved!;
		}
	);
	ipcMain.handle(
		'pianola:skip-plan-task',
		async (_event, planId: unknown, taskId: unknown): Promise<PianolaPlan> => {
			if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
			if (typeof planId !== 'string' || !planId || typeof taskId !== 'string' || !taskId)
				throw new Error('InvalidPlanTaskSkip');
			const { store, tasks } = await loadPianolaModules();
			let skipped: PianolaPlan | undefined;
			await store.withPlanLock(
				planId,
				async () => {
					await store.updatePlansAsync((plans) => {
						const plan = plans.find((entry) => entry.id === planId);
						if (!plan) throw new Error(`No Pianola plan with id "${planId}".`);
						const task = plan.tasks.find((entry) => entry.id === taskId);
						if (!task) throw new Error(`No task with id "${taskId}" in plan "${planId}".`);
						if (task.status !== 'failed') throw new Error('Only failed tasks can be skipped.');
						skipped = tasks.syncPlanCompletedAt(
							tasks.propagateBlocked(tasks.markTaskStatus(plan, taskId, 'skipped'))
						);
						return plans.map((entry) => (entry.id === planId ? skipped! : entry));
					});
				},
				{ waitForTurn: true }
			);
			supervisor.reconcile();
			return skipped!;
		}
	);
	ipcMain.handle('pianola:get-brief', async (): Promise<PianolaBrief> => {
		if (!isPianolaEnabled(settingsStore)) throw new Error('PianolaDisabled');
		const { store, programs, agentRunStore, agentRunShared } = await loadPianolaModules();
		const plans = store.readPlans();
		const runs = programs.briefRunsForPlans(
			plans,
			agentRunStore.readAgentRuns(),
			agentRunShared.pianolaTaskAgentRunId
		);
		return programs.derivePianolaBrief(
			store.readPrograms(),
			plans,
			store.readAsks(),
			store.readDecisions(),
			runs,
			new Date().toISOString(),
			store.readSupervisorTargets(),
			store.readProgramLoopMemo()
		);
	});
}
