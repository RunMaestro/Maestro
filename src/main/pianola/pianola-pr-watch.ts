/**
 * Native PR & CI Steward for Pianola-driven agents.
 *
 * Inspects open pull requests on non-shared branches of active driving-scope local
 * agents, surfaces ONE deduped ready-to-merge notice when all CI checks pass, and
 * optionally dispatches failing CI check details back into the owning idle agent
 * tab (bounded and deduped per PR + failure set).
 */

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
import { getSessionsStore, getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import { readInstructions } from './pianola-instructions-store';
import * as store from './pianola-store-main';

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
}

type PrCallbacks = Partial<
	Pick<MessageHandlerCallbacks, 'listDesktopSessions' | 'executeCommand' | 'notifyToast'>
>;

/** Tracks PRs already toasted as green-and-ready so we emit at most one crisp notice per green commit. */
const notifiedReadyPrs = new Set<string>();
/** Tracks PR failure signatures already dispatched to an agent tab so background polling never spams loops. */
const dispatchedFailureSigs = new Set<string>();
let lastAutoPollAt = 0;
let inFlightSteward: Promise<PianolaPrWatchResult> | null = null;

/** Reset in-memory deduplication caches (intended for tests). */
export function resetPrWatchState(): void {
	notifiedReadyPrs.clear();
	dispatchedFailureSigs.clear();
	lastAutoPollAt = 0;
	inFlightSteward = null;
}

const CLAUSE_SPLIT_RE =
	/(?:\r?\n|[;!?]+|\.(?:\s+|$)|,\s*(?:but|however|except|and)\s+|\s+(?:but|however)\s+)/i;
const PROHIBITION_RE =
	/\b(?:do\s+not|don't|dont|never|stop|avoid|refuse|forbid|prohibit|without|ask(?:\s+me)?\s+(?:first|before)|confirm(?:\s+with\s+me)?\s+before|require(?:s)?\s+(?:my\s+)?(?:approval|confirmation|permission)|wait\s+for\s+(?:my\s+)?(?:approval|confirmation|permission)|only\s+with\s+(?:my\s+)?(?:approval|confirmation|permission))\b/i;
const CONDITIONAL_CI_RE =
	/\b(?:only\s+(?:if|when|after|for|on|in|with)|(?:for|on)\s+[\w#/-]+\s+only|unless|except|if\s+i\b|when\s+i\b|after\s+(?:i\s+|asking|approval|confirmation))\b/i;
const CI_FIX_GRANT_RE =
	/\b(?:fix|repair|resolve)\s+(?:any\s+|all\s+)?fail(?:ing|ed)\s+(?:ci|checks?|tests?|builds?)\b|\bauto-?fix\s+(?:any\s+|all\s+)?(?:fail(?:ing|ed)\s+)?(?:ci|checks?|tests?|builds?)\b/i;
const CI_FIX_TOPIC_RE =
	/\b(?:ci|checks?|tests?|builds?|auto-?fix|fix(?:ing|es)?\s+(?:any\s+|all\s+)?fail(?:ing|ed)|repair(?:ing|s)?\s+(?:any\s+|all\s+)?fail(?:ing|ed))\b/i;
const PUSH_TOPIC_RE = /\bpush(?:ing)?\b/i;
const RESTRICTED_PUSH_ONLY_RE =
	/\b(?:force[- ]?push(?:ing)?|push(?:ing)?\s+(?:directly\s+)?to\s+(?:main|master|rc|prod(?:uction)?|shared\s+branch(?:es)?))\b/i;
const EDIT_TOPIC_RE =
	/\b(?:edit(?:ing)?\s+files?|modif(?:y|ying)\s+files?|chang(?:e|ing)\s+files?|writ(?:e|ing)\s+files?)\b/i;
const BLANKET_STOP_RE =
	/\b(?:ask(?:\s+me)?\s+(?:first\s+)?before\s+(?:doing\s+)?(?:everything|any\s+action|all\s+actions)|(?:do\s+not|don't|dont|never)\s+(?:take|run|make)\s+any\s+(?:autonomous|automatic)\s+actions?)\b/i;

function evaluateCiFixLayer(text: string): {
	grantsCiFix: boolean;
	grantsPush: boolean;
	forbidsCiFix: boolean;
	forbidsPush: boolean;
	forbidsEdit: boolean;
} {
	let grantsCiFix = false;
	let grantsPush = false;
	let forbidsCiFix = false;
	let forbidsPush = false;
	let forbidsEdit = false;

	const clauses = text
		.split(CLAUSE_SPLIT_RE)
		.map((clause) => clause.trim())
		.filter(Boolean);

	for (const clause of clauses) {
		const prohibited = PROHIBITION_RE.test(clause);
		if (prohibited) {
			if (BLANKET_STOP_RE.test(clause)) {
				forbidsCiFix = true;
				forbidsPush = true;
			}
			if (CI_FIX_TOPIC_RE.test(clause)) {
				forbidsCiFix = true;
			}
			if (PUSH_TOPIC_RE.test(clause) && !RESTRICTED_PUSH_ONLY_RE.test(clause)) {
				forbidsPush = true;
			}
			if (EDIT_TOPIC_RE.test(clause)) {
				forbidsEdit = true;
			}
			continue;
		}

		if (CI_FIX_GRANT_RE.test(clause) && !CONDITIONAL_CI_RE.test(clause)) {
			grantsCiFix = true;
		}
		if (PUSH_TOPIC_RE.test(clause) && !CONDITIONAL_CI_RE.test(clause)) {
			grantsPush = true;
		}
	}

	return { grantsCiFix, grantsPush, forbidsCiFix, forbidsPush, forbidsEdit };
}

/**
 * Whether owner instructions unconditionally authorize Pianola to fix failing CI
 * checks and push fixes automatically. Respects prohibitions, conditions, and
 * ordered instruction layers (general first, agent-specific last).
 */
export function instructionsAuthorizeCiFix(input: string | readonly string[]): boolean {
	const layers = (typeof input === 'string' ? [input] : input)
		.map((layer) => layer.trim())
		.filter(Boolean);
	if (layers.length === 0) return false;

	let ciFixAllowed = false;
	let pushForbidden = false;
	let editForbidden = false;

	for (const layer of layers) {
		const verdict = evaluateCiFixLayer(layer);
		// Within one layer, any prohibition overrides a grant in the same layer.
		if (verdict.forbidsCiFix) ciFixAllowed = false;
		else if (verdict.grantsCiFix) ciFixAllowed = true;

		if (verdict.forbidsPush) pushForbidden = true;
		else if (verdict.grantsPush) pushForbidden = false;

		if (verdict.forbidsEdit) editForbidden = true;
		else if (verdict.grantsCiFix) editForbidden = false;
	}

	return ciFixAllowed && !pushForbidden && !editForbidden;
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

/**
 * Run one PR & CI stewardship pass: notify once per green PR ready to merge, and
 * optionally dispatch failing CI checks to idle owning agent tabs.
 */
export async function stewardDrivenPullRequests(
	native: PrCallbacks,
	options?: { dispatchFixes?: boolean; onlyIfAuthorized?: boolean }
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

async function runStewardPass(
	native: PrCallbacks,
	options?: { dispatchFixes?: boolean; onlyIfAuthorized?: boolean }
): Promise<PianolaPrWatchResult> {
	const prs = await inspectDrivenPullRequests(native);
	const dispatchedFixes: PianolaPrWatchResult['dispatchedFixes'] = [];
	if (prs.length === 0) return { prs, dispatchedFixes };

	// Re-verify Pianola and per-PR driving scope ownership after async gh calls before any action.
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) {
		return { prs, dispatchedFixes };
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
		return { prs, dispatchedFixes };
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

		if (!prStillDriven) continue;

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
			continue;
		}
		if (options.onlyIfAuthorized) {
			const layers = instructionLayersFor(savedInstructions, pr.agentId, ownersById);
			if (!instructionsAuthorizeCiFix(layers)) continue;
		}
		if (liveTab.busy) continue;

		const failureTokens = (pr.failedCheckTokens?.length ? pr.failedCheckTokens : pr.failedChecks)
			.slice()
			.sort();
		const failureSig = `${prPrefix}${pr.headRefOid ?? ''}:${failureTokens.join(',')}`;
		if (!manualRetry && dispatchedFailureSigs.has(failureSig)) continue;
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
				true
			);
			if (accepted) {
				dispatchedFixes.push({
					agentId: pr.agentId,
					tabId: pr.tabId,
					prNumber: pr.number,
					checks: pr.failedChecks,
				});
			} else if (!manualRetry) {
				dispatchedFailureSigs.delete(failureSig);
			}
		} catch (error) {
			// Keep the failure signature recorded when delivery outcome is uncertain so
			// background polling does not double-send a prompt that may have landed.
			logger.warn('Failed to dispatch PR CI fix', LOG_CONTEXT, {
				prNumber: pr.number,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return { prs, dispatchedFixes };
}

/** Background periodic PR check invoked from the driver census loop (at most every 2 minutes). */
export function maybePollDrivenPullRequests(native: PrCallbacks): void {
	const now = Date.now();
	if (now - lastAutoPollAt < AUTO_POLL_EVERY_MS) return;
	lastAutoPollAt = now;
	void stewardDrivenPullRequests(native, {
		dispatchFixes: true,
		onlyIfAuthorized: true,
	}).catch((error: unknown) =>
		logger.debug('Background PR poll skipped', LOG_CONTEXT, {
			reason: error instanceof Error ? error.message : String(error),
		})
	);
}
