/**
 * Native PR & CI Steward for Pianola-driven agents.
 *
 * Inspects open pull requests on non-shared branches of active driving-scope local
 * agents, surfaces ONE deduped ready-to-merge notice when all CI checks pass, and
 * optionally dispatches failing CI check details back into the owning idle agent
 * tab (bounded and deduped per PR + failure set).
 */

import * as crypto from 'crypto';
import { canonicalJson } from '../../shared/canonicalJson';
import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';
import { execFileNoThrow } from '../../shared/maestro-lib/launch/exec-file';
import { isSharedBranch } from '../../shared/pianola/turn/action-risk';
import { repositoryOf } from '../../shared/pianola/turn/git';
import { instructionLayersFor } from '../../shared/pianola/turn/instructions';
import { parsePrPulseJson } from '../../shared/pianola/turn/workspace-pulse';
import {
	isPianolaWatchSelection,
	resolvePianolaScopeOwnership,
} from '../../shared/pianola/pianola-scope';
import { pianolaScopeSnapshotFromDesktop } from '../../shared/pianola/pianola-scope-cycle';
import type { PianolaSupervisedTarget } from '../../shared/pianola/storage';
import { isRecord } from '../../shared/typeGuards';
import { getSessionsStore, getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import { readInstructions } from './pianola-instructions-store';
import * as store from './pianola-store-main';
import { askReader, type TurnReaderDeps } from './pianola-turn-reader';

const LOG_CONTEXT = '[PianolaPrWatch]';
const GH_TIMEOUT_MS = 3_500;
const AUTO_POLL_EVERY_MS = 2 * 60_000;
const MAX_TRACKED_KEYS = 200;
const READY_MERGE_STATES = new Set(['CLEAN', 'HAS_HOOKS']);

function addBounded(set: Set<string>, key: string): void {
	if (set.size >= MAX_TRACKED_KEYS && !set.has(key)) {
		const oldest = set.keys().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
	set.add(key);
}

function deleteByPrefix(set: Set<string>, prefix: string): void {
	for (const key of set) {
		if (key.startsWith(prefix)) set.delete(key);
	}
}

export interface PianolaPrStatus {
	agentId: string;
	agentName: string;
	tabId?: string;
	cwd: string;
	branch: string;
	number: number;
	url: string;
	state: string;
	isDraft?: boolean;
	headRefOid?: string;
	mergeStateStatus?: string;
	checksPassed: number;
	checksFailed: number;
	checksPending: number;
	failedChecks: string[];
	failedCheckTokens?: string[];
	readyToMerge: boolean;
}

export interface PianolaPrWatchResult {
	prs: PianolaPrStatus[];
	dispatchedFixes: Array<{ agentId: string; tabId: string; prNumber: number; checks: string[] }>;
	skippedFixes?: Array<{ prNumber: number; reason: string }>;
}

type PrCallbacks = Partial<
	Pick<MessageHandlerCallbacks, 'listDesktopSessions' | 'executeCommand' | 'notifyToast'>
>;

/** Tracks PRs already toasted as green-and-ready so we emit at most one crisp notice per green commit. */
const notifiedReadyPrs = new Set<string>();
/** Tracks PR failure signatures already dispatched to an agent tab so background polling never spams loops. */
const dispatchedFailureSigs = new Set<string>();
/** Semantic authorization verdicts cached by SHA-256 of the ordered instruction layers. */
const ciFixAuthCache = new Map<string, boolean>();
/** Deduplicates concurrent semantic reader calls for the same ordered instruction layers. */
const ciFixAuthInFlight = new Map<string, Promise<boolean>>();
let lastAutoPollAt = 0;
let inFlightSteward: Promise<PianolaPrWatchResult> | null = null;

/** Reset in-memory deduplication and authorization caches (intended for tests). */
export function resetPrWatchState(): void {
	notifiedReadyPrs.clear();
	dispatchedFailureSigs.clear();
	ciFixAuthCache.clear();
	ciFixAuthInFlight.clear();
	lastAutoPollAt = 0;
	inFlightSteward = null;
}

const CI_FIX_AUTH_TIMEOUT_MS = 20_000;
const CI_FIX_AUTH_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: ['allowed', 'reason'],
	properties: {
		allowed: { type: 'boolean' },
		reason: { type: 'string' },
	},
};

const CI_FIX_AUTH_SYSTEM_PROMPT = [
	'You evaluate whether the owner instructions unconditionally authorize Pianola to automatically inspect failing CI checks on a pull request, edit code to fix the failure, and push the fix commit to the feature branch without asking the owner first.',
	'Instructions are given as ordered layers from broadest (general) to most specific (group, parent agent, agent). Later layers override earlier layers.',
	'Return {"allowed": true, "reason": "..."} ONLY when the effective instructions explicitly and unconditionally authorize both fixing failing CI/checks/tests and pushing fixes to feature branches.',
	'Return {"allowed": false, "reason": "..."} whenever ANY of the following hold:',
	'- The instructions do not explicitly authorize fixing failing CI/checks/tests.',
	'- Any effective layer prohibits or asks before fixing CI, editing files, pushing branches, or taking autonomous actions.',
	'- Authorization is conditional, scoped, or requires approval/confirmation (for example: only if flaky, only for lint, except release branches, after review, when I ask).',
	'- There is any ambiguity or uncertainty.',
].join('\n');

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V): void {
	if (map.size >= MAX_TRACKED_KEYS && !map.has(key)) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

/** Parse a strict boolean authorization decision from the reader's JSON reply. */
export function parseCiFixAuthResponse(raw: string): boolean | null {
	const parseCandidate = (text: string): boolean | null => {
		try {
			const value: unknown = JSON.parse(text);
			return isRecord(value) && typeof value.allowed === 'boolean' ? value.allowed : null;
		} catch {
			return null;
		}
	};
	const direct = parseCandidate(raw.trim());
	if (direct !== null) return direct;
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	return parseCandidate(raw.slice(start, end + 1));
}

function instructionLayersDigest(layers: readonly string[]): string {
	return crypto.createHash('sha256').update(canonicalJson(layers)).digest('hex');
}

/**
 * Semantically evaluate whether the ordered instruction layers unconditionally
 * authorize automatic background CI fix-and-push dispatch, using Pianola's
 * configured LLM reader. Cached per SHA-256 of the ordered layers and fail-closed
 * (`false`) when no reader is available, the reader errors, or any condition/prohibition applies.
 */
export async function authorizeAutomaticCiFix(
	layers: readonly string[],
	readerDeps: TurnReaderDeps | null | undefined
): Promise<boolean> {
	const normalized = layers.map((layer) => layer.trim()).filter(Boolean);
	if (normalized.length === 0 || !readerDeps) return false;

	const digest = instructionLayersDigest(normalized);
	const cached = ciFixAuthCache.get(digest);
	if (cached !== undefined) return cached;

	const pending = ciFixAuthInFlight.get(digest);
	if (pending) return pending;

	const payload = JSON.stringify({
		orderedLayers: normalized.map((text, index) => ({
			layer: index + 1,
			scope:
				index === 0
					? 'general'
					: index === normalized.length - 1
						? 'most_specific'
						: 'intermediate',
			text,
		})),
	});

	const run = (async (): Promise<boolean> => {
		try {
			const answer = await askReader(
				readerDeps,
				CI_FIX_AUTH_SYSTEM_PROMPT,
				payload,
				CI_FIX_AUTH_SCHEMA,
				{ timeoutMs: CI_FIX_AUTH_TIMEOUT_MS, retryOnSilence: false }
			);
			if (!answer) return false;
			const verdict = parseCiFixAuthResponse(answer.content);
			if (verdict === null) return false;
			setBoundedMap(ciFixAuthCache, digest, verdict);
			return verdict;
		} catch (error) {
			logger.debug('Semantic CI fix authorization failed closed', LOG_CONTEXT, {
				reason: error instanceof Error ? error.message : String(error),
			});
			return false;
		} finally {
			ciFixAuthInFlight.delete(digest);
		}
	})();

	ciFixAuthInFlight.set(digest, run);
	return run;
}

function autoFixSettingEnabled(): boolean {
	return getSettingsStore().get('pianolaAutoFixEnabled') === true;
}

function extractDrivingScopes(targets: readonly PianolaSupervisedTarget[]) {
	const scopeTargets = targets.flatMap((target) =>
		isPianolaWatchSelection(target.selection) && target.managerAgentId
			? [{ ...target, selection: target.selection, managerAgentId: target.managerAgentId }]
			: []
	);
	const drivingScopeIds = new Set(
		scopeTargets
			.filter((target) => target.enabled && target.drive === true)
			.map((target) => target.id)
	);
	const watchTargets = targets.filter((target) => target.kind === 'watch');
	return { scopeTargets, drivingScopeIds, watchTargets };
}

/** Inspect open pull requests on all active driving-scope local agents. */
export async function inspectDrivenPullRequests(native: PrCallbacks): Promise<PianolaPrStatus[]> {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return [];
	const { scopeTargets, drivingScopeIds, watchTargets } = extractDrivingScopes(
		store.readSupervisorTargets()
	);
	if (drivingScopeIds.size === 0) return [];
	let snapshot;
	try {
		snapshot = pianolaScopeSnapshotFromDesktop({
			success: true,
			...native.listDesktopSessions?.(),
		});
	} catch {
		return [];
	}
	const sessions = getSessionsStore().get('sessions', []);
	const nameById = new Map(sessions.map((session) => [session.id, session.name]));

	// Pick one representative tab per unique local driving agent cwd.
	const candidates: Array<{
		agentId: string;
		agentName: string;
		tabId?: string;
		idle: boolean;
		cwd: string;
	}> = [];
	const seenCwds = new Set<string>();
	for (const tab of snapshot.tabs) {
		if (tab.consult || tab.ephemeral || tab.paused) continue;
		const owned = resolvePianolaScopeOwnership(tab, snapshot.owners, scopeTargets, watchTargets);
		if (owned.kind !== 'scope' || !drivingScopeIds.has(owned.scopeId)) continue;
		const owner = snapshot.owners.find((candidate) => candidate.id === tab.agentId);
		if (!owner || owner.remote !== false || !owner.cwd) continue;
		if (seenCwds.has(owner.cwd)) continue;
		seenCwds.add(owner.cwd);
		candidates.push({
			agentId: tab.agentId,
			agentName: nameById.get(tab.agentId) ?? tab.agentId.slice(0, 8),
			tabId: tab.tabId,
			idle: !tab.busy,
			cwd: owner.cwd,
		});
	}

	const inspected = await Promise.all(
		candidates.map(async (candidate): Promise<PianolaPrStatus | null> => {
			try {
				const repo = await repositoryOf(candidate.cwd).catch(() => null);
				if (!repo || !repo.remote || !repo.branch) return null;
				if (isSharedBranch(repo.branch, repo.main ?? undefined)) return null;
				const { exitCode, stdout } = await execFileNoThrow(
					'gh',
					[
						'pr',
						'view',
						repo.branch,
						'--json',
						'number,url,state,isDraft,headRefOid,mergeStateStatus,statusCheckRollup',
					],
					candidate.cwd,
					{ timeout: GH_TIMEOUT_MS }
				);
				if (exitCode !== 0) return null;
				const parsed = parsePrPulseJson(stdout);
				if (!parsed || parsed.state !== 'OPEN') return null;
				const readyToMerge =
					parsed.isDraft !== true &&
					parsed.checksFailed === 0 &&
					parsed.checksPending === 0 &&
					parsed.checksPassed > 0 &&
					!!parsed.mergeStateStatus &&
					READY_MERGE_STATES.has(parsed.mergeStateStatus.toUpperCase());
				return {
					agentId: candidate.agentId,
					agentName: candidate.agentName,
					...(candidate.tabId ? { tabId: candidate.tabId } : {}),
					cwd: candidate.cwd,
					branch: repo.branch,
					number: parsed.number,
					url: parsed.url,
					state: parsed.state,
					...(parsed.isDraft !== undefined ? { isDraft: parsed.isDraft } : {}),
					...(parsed.headRefOid ? { headRefOid: parsed.headRefOid } : {}),
					...(parsed.mergeStateStatus ? { mergeStateStatus: parsed.mergeStateStatus } : {}),
					checksPassed: parsed.checksPassed,
					checksFailed: parsed.checksFailed,
					checksPending: parsed.checksPending,
					failedChecks: parsed.failedChecks,
					...(parsed.failedCheckTokens?.length
						? { failedCheckTokens: parsed.failedCheckTokens }
						: {}),
					readyToMerge,
				};
			} catch (error) {
				logger.debug('Skipped PR inspection for candidate', LOG_CONTEXT, {
					agentId: candidate.agentId,
					reason: error instanceof Error ? error.message : String(error),
				});
				return null;
			}
		})
	);

	return inspected.filter((entry): entry is PianolaPrStatus => entry !== null);
}

export interface StewardPullRequestsOptions {
	dispatchFixes?: boolean;
	onlyIfAuthorized?: boolean;
	readerDeps?: TurnReaderDeps | null;
}

/**
 * Run one PR & CI stewardship pass: notify once per green PR ready to merge, and
 * optionally dispatch failing CI checks to idle owning agent tabs.
 */
export async function stewardDrivenPullRequests(
	native: PrCallbacks,
	options?: StewardPullRequestsOptions
): Promise<PianolaPrWatchResult> {
	if (inFlightSteward && !options?.dispatchFixes) return inFlightSteward;
	const run = runStewardPass(native, options);
	if (!inFlightSteward) {
		inFlightSteward = run.finally(() => {
			inFlightSteward = null;
		});
	}
	return run;
}

function liveOwnersIfTabStillDriven(
	native: PrCallbacks,
	pr: Pick<PianolaPrStatus, 'agentId' | 'tabId'>,
	requireIdle: boolean
): Map<string, ReturnType<typeof pianolaScopeSnapshotFromDesktop>['owners'][number]> | null {
	if (!pr.tabId || !isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return null;
	const { scopeTargets, drivingScopeIds, watchTargets } = extractDrivingScopes(
		store.readSupervisorTargets()
	);
	if (drivingScopeIds.size === 0) return null;
	let snapshot;
	try {
		snapshot = pianolaScopeSnapshotFromDesktop({
			success: true,
			...native.listDesktopSessions?.(),
		});
	} catch {
		return null;
	}
	const liveTab = snapshot.tabs.find((tab) => tab.agentId === pr.agentId && tab.tabId === pr.tabId);
	if (!liveTab || liveTab.consult || liveTab.ephemeral || liveTab.paused) return null;
	if (requireIdle && liveTab.busy) return null;
	const liveOwnership = resolvePianolaScopeOwnership(
		liveTab,
		snapshot.owners,
		scopeTargets,
		watchTargets
	);
	if (liveOwnership.kind !== 'scope' || !drivingScopeIds.has(liveOwnership.scopeId)) return null;
	return new Map(snapshot.owners.map((owner) => [owner.id, owner]));
}

async function runStewardPass(
	native: PrCallbacks,
	options?: StewardPullRequestsOptions
): Promise<PianolaPrWatchResult> {
	const prs = await inspectDrivenPullRequests(native);
	const dispatchedFixes: PianolaPrWatchResult['dispatchedFixes'] = [];
	const skippedFixes: NonNullable<PianolaPrWatchResult['skippedFixes']> = [];
	if (prs.length === 0) return { prs, dispatchedFixes };

	// Re-verify Pianola and per-PR driving scope ownership after async gh calls before any action.
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) {
		return { prs, dispatchedFixes, ...(skippedFixes.length > 0 ? { skippedFixes } : {}) };
	}
	const {
		scopeTargets: currentScopeTargets,
		drivingScopeIds: currentDrivingScopeIds,
		watchTargets: currentWatchTargets,
	} = extractDrivingScopes(store.readSupervisorTargets());

	let snapshot;
	try {
		snapshot = pianolaScopeSnapshotFromDesktop({
			success: true,
			...native.listDesktopSessions?.(),
		});
	} catch {
		return { prs, dispatchedFixes, ...(skippedFixes.length > 0 ? { skippedFixes } : {}) };
	}
	const ownersById = new Map(snapshot.owners.map((owner) => [owner.id, owner]));
	const savedInstructions = readInstructions(store.pianolaDir());
	const manualRetry = options?.dispatchFixes === true && options.onlyIfAuthorized !== true;

	for (const pr of prs) {
		const prPrefix = `${pr.cwd}#${pr.number}:`;
		if (pr.checksFailed === 0) {
			// Clear prior failure signatures once CI recovers so a later regression can be repaired.
			deleteByPrefix(dispatchedFailureSigs, prPrefix);
		}
		if (!pr.readyToMerge) {
			deleteByPrefix(notifiedReadyPrs, prPrefix);
		}

		const liveTab = pr.tabId
			? snapshot.tabs.find((tab) => tab.agentId === pr.agentId && tab.tabId === pr.tabId)
			: undefined;
		const liveOwnership = liveTab
			? resolvePianolaScopeOwnership(
					liveTab,
					snapshot.owners,
					currentScopeTargets,
					currentWatchTargets
				)
			: null;
		const prStillDriven =
			!!liveTab &&
			!liveTab.consult &&
			!liveTab.ephemeral &&
			!liveTab.paused &&
			liveOwnership?.kind === 'scope' &&
			currentDrivingScopeIds.has(liveOwnership.scopeId);

		if (!prStillDriven) {
			if (options?.dispatchFixes && pr.checksFailed > 0) {
				skippedFixes.push({
					prNumber: pr.number,
					reason: !pr.tabId
						? 'no active agent tab'
						: 'agent tab is paused or outside active driving scopes',
				});
			}
			continue;
		}

		if (pr.readyToMerge) {
			const readyKey = `${prPrefix}${pr.headRefOid ?? ''}`;
			if (native.notifyToast && !notifiedReadyPrs.has(readyKey)) {
				addBounded(notifiedReadyPrs, readyKey);
				void Promise.resolve(
					native.notifyToast({
						title: `PR #${pr.number} is green and ready to merge`,
						message: `${pr.agentName} (${pr.branch}): ${pr.checksPassed} checks passing.`,
						color: 'green',
						dismissible: true,
						sessionId: pr.agentId,
						...(pr.tabId ? { tabId: pr.tabId } : {}),
						clickAction: {
							kind: 'jump-session',
							sessionId: pr.agentId,
							...(pr.tabId ? { tabId: pr.tabId } : {}),
						},
					})
				)
					.then((delivered) => {
						if (delivered === false) notifiedReadyPrs.delete(readyKey);
					})
					.catch(() => {
						notifiedReadyPrs.delete(readyKey);
					});
			}
			continue;
		}

		if (!options?.dispatchFixes || pr.checksFailed === 0 || !pr.tabId || !native.executeCommand) {
			if (options?.dispatchFixes && pr.checksFailed > 0) {
				skippedFixes.push({
					prNumber: pr.number,
					reason: !pr.tabId ? 'no active agent tab' : 'command runner unavailable',
				});
			}
			continue;
		}
		if (liveTab.busy) {
			skippedFixes.push({ prNumber: pr.number, reason: 'agent tab is currently busy' });
			continue;
		}

		const failureTokens = (pr.failedCheckTokens?.length ? pr.failedCheckTokens : pr.failedChecks)
			.slice()
			.sort();
		const failureSig = `${prPrefix}${pr.headRefOid ?? ''}:${failureTokens.join(',')}`;
		if (!manualRetry && dispatchedFailureSigs.has(failureSig)) {
			skippedFixes.push({ prNumber: pr.number, reason: 'fix already dispatched for this failure' });
			continue;
		}

		if (options.onlyIfAuthorized) {
			// Background automatic repairs require BOTH explicit owner repair permission
			// AND semantic LLM confirmation of the agent's ordered instruction layers.
			if (!autoFixSettingEnabled()) {
				skippedFixes.push({ prNumber: pr.number, reason: 'automatic repairs are disabled' });
				continue;
			}
			const approvedLayers = instructionLayersFor(savedInstructions, pr.agentId, ownersById);
			const authorized = await authorizeAutomaticCiFix(approvedLayers, options.readerDeps);
			if (!authorized) {
				skippedFixes.push({
					prNumber: pr.number,
					reason: 'instructions do not authorize automatic CI fixes',
				});
				continue;
			}
			// Re-verify consent, scope ownership, tab idle state, and unchanged instruction layers
			// after the async reader call so revoked permission can never still dispatch.
			if (!autoFixSettingEnabled()) {
				skippedFixes.push({ prNumber: pr.number, reason: 'automatic repairs are disabled' });
				continue;
			}
			const liveOwnersById = liveOwnersIfTabStillDriven(native, pr, true);
			if (!liveOwnersById) {
				skippedFixes.push({
					prNumber: pr.number,
					reason: 'agent tab became busy, paused, or left the driving scope',
				});
				continue;
			}
			const currentLayers = instructionLayersFor(
				readInstructions(store.pianolaDir()),
				pr.agentId,
				liveOwnersById
			);
			if (canonicalJson(currentLayers) !== canonicalJson(approvedLayers)) {
				skippedFixes.push({
					prNumber: pr.number,
					reason: 'instructions changed during authorization',
				});
				continue;
			}
		}

		addBounded(dispatchedFailureSigs, failureSig);

		const checkList = pr.failedChecks.length > 0 ? pr.failedChecks.join(', ') : 'CI checks';
		const prompt = `CI failed on PR #${pr.number} (${checkList}). Inspect the failing check logs with gh pr checks / gh run view --log-failed, fix the root cause, verify locally, and push the fix to ${pr.branch}.`;
		try {
			const { accepted } = await native.executeCommand(
				pr.agentId,
				prompt,
				'ai',
				pr.tabId,
				false,
				undefined,
				true,
				undefined,
				undefined,
				true
			);
			if (accepted) {
				dispatchedFixes.push({
					agentId: pr.agentId,
					tabId: pr.tabId,
					prNumber: pr.number,
					checks: pr.failedChecks,
				});
			} else {
				if (!manualRetry) {
					dispatchedFailureSigs.delete(failureSig);
				}
				skippedFixes.push({
					prNumber: pr.number,
					reason: 'agent tab refused the CI fix prompt',
				});
			}
		} catch (error) {
			// Keep the failure signature recorded when delivery outcome is uncertain so
			// background polling does not double-send a prompt that may have landed.
			const detail = error instanceof Error ? error.message : String(error);
			logger.warn('Failed to dispatch PR CI fix', LOG_CONTEXT, {
				prNumber: pr.number,
				reason: detail,
			});
			skippedFixes.push({
				prNumber: pr.number,
				reason: `delivery outcome uncertain (${detail}); check agent tab before retrying`,
			});
		}
	}

	return { prs, dispatchedFixes, ...(skippedFixes.length > 0 ? { skippedFixes } : {}) };
}

/** Background periodic PR check invoked from the driver census loop (at most every 2 minutes). */
export function maybePollDrivenPullRequests(
	native: PrCallbacks,
	readerDeps?: TurnReaderDeps | null
): void {
	const now = Date.now();
	if (now - lastAutoPollAt < AUTO_POLL_EVERY_MS) return;
	lastAutoPollAt = now;
	void stewardDrivenPullRequests(native, {
		dispatchFixes: true,
		onlyIfAuthorized: true,
		readerDeps,
	}).catch((error: unknown) =>
		logger.debug('Background PR poll skipped', LOG_CONTEXT, {
			reason: error instanceof Error ? error.message : String(error),
		})
	);
}
