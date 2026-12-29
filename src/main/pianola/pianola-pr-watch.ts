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
import { instructionsFor } from '../../shared/pianola/turn/instructions';
import { parsePrPulseJson } from '../../shared/pianola/turn/workspace-pulse';
import {
	isPianolaWatchSelection,
	resolvePianolaScopeOwnership,
} from '../../shared/pianola/pianola-scope';
import { pianolaScopeSnapshotFromDesktop } from '../../shared/pianola/pianola-scope-cycle';
import { getSessionsStore, getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import type { MessageHandlerCallbacks } from '../web-server/handlers/messageHandlers/types';
import { readInstructions } from './pianola-instructions-store';
import * as store from './pianola-store-main';

const LOG_CONTEXT = '[PianolaPrWatch]';
const GH_TIMEOUT_MS = 3_500;
const AUTO_POLL_EVERY_MS = 2 * 60_000;
const MAX_TRACKED_KEYS = 200;

function addBounded(set: Set<string>, key: string): void {
	if (set.size >= MAX_TRACKED_KEYS && !set.has(key)) {
		const oldest = set.keys().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
	set.add(key);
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
	mergeStateStatus?: string;
	checksPassed: number;
	checksFailed: number;
	checksPending: number;
	failedChecks: string[];
	readyToMerge: boolean;
}

export interface PianolaPrWatchResult {
	prs: PianolaPrStatus[];
	dispatchedFixes: Array<{ agentId: string; tabId: string; prNumber: number; checks: string[] }>;
}

type PrCallbacks = Partial<
	Pick<MessageHandlerCallbacks, 'listDesktopSessions' | 'executeCommand' | 'notifyToast'>
>;

/** Tracks PRs already toasted as green-and-ready so we emit at most one crisp notice per PR. */
const notifiedReadyPrs = new Set<string>();
/** Tracks PR failure signatures already dispatched to an agent tab so we never spam loops. */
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

/** Whether owner instructions explicitly ask Pianola to fix failing CI/checks automatically. */
export function instructionsAuthorizeCiFix(text: string): boolean {
	return /\bfix\s+(?:any\s+)?fail(?:ing|ed)\s+(?:ci|checks?|tests?)\b|\buntil\s+(?:the\s+pr\s+is\s+green|all\s+checks?\s+pass|everything\s+passes)\b/i.test(
		text
	);
}

/** Inspect open pull requests on all active driving-scope local agents. */
export async function inspectDrivenPullRequests(native: PrCallbacks): Promise<PianolaPrStatus[]> {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) return [];
	const targets = store.readSupervisorTargets();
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
	if (drivingScopeIds.size === 0) return [];
	const watchTargets = targets.filter((target) => target.kind === 'watch');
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
					['pr', 'view', '--json', 'number,url,state,mergeStateStatus,statusCheckRollup'],
					candidate.cwd,
					{ timeout: GH_TIMEOUT_MS }
				);
				if (exitCode !== 0) return null;
				const parsed = parsePrPulseJson(stdout);
				if (!parsed || parsed.state !== 'OPEN') return null;
				const readyToMerge =
					parsed.checksFailed === 0 &&
					parsed.checksPending === 0 &&
					parsed.checksPassed > 0 &&
					parsed.mergeStateStatus !== 'DIRTY' &&
					parsed.mergeStateStatus !== 'CONFLICTING';
				return {
					agentId: candidate.agentId,
					agentName: candidate.agentName,
					...(candidate.tabId ? { tabId: candidate.tabId } : {}),
					cwd: candidate.cwd,
					branch: repo.branch,
					number: parsed.number,
					url: parsed.url,
					state: parsed.state,
					...(parsed.mergeStateStatus ? { mergeStateStatus: parsed.mergeStateStatus } : {}),
					checksPassed: parsed.checksPassed,
					checksFailed: parsed.checksFailed,
					checksPending: parsed.checksPending,
					failedChecks: parsed.failedChecks,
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

	// Re-verify Pianola and driving targets after async gh calls before any dispatch.
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'pianola')) {
		return { prs, dispatchedFixes };
	}
	const currentTargets = store.readSupervisorTargets();
	const stillDriving = currentTargets.some(
		(target) => isPianolaWatchSelection(target.selection) && target.enabled && target.drive === true
	);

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

	for (const pr of prs) {
		if (pr.readyToMerge) {
			const readyKey = `${pr.cwd}#${pr.number}`;
			if (!notifiedReadyPrs.has(readyKey)) {
				addBounded(notifiedReadyPrs, readyKey);
				void Promise.resolve(
					native.notifyToast?.({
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
				).catch(() => undefined);
			}
			continue;
		}

		if (
			!stillDriving ||
			!options?.dispatchFixes ||
			pr.checksFailed === 0 ||
			!pr.tabId ||
			!native.executeCommand
		) {
			continue;
		}
		if (options.onlyIfAuthorized) {
			const agentInstructions = instructionsFor(savedInstructions, pr.agentId, ownersById);
			if (!instructionsAuthorizeCiFix(agentInstructions)) continue;
		}
		const liveTab = snapshot.tabs.find(
			(tab) => tab.agentId === pr.agentId && tab.tabId === pr.tabId
		);
		if (!liveTab || liveTab.busy || liveTab.paused) continue;

		const failureSig = `${pr.cwd}#${pr.number}:${pr.failedChecks.join(',')}`;
		if (dispatchedFailureSigs.has(failureSig)) continue;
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
			} else {
				dispatchedFailureSigs.delete(failureSig);
			}
		} catch (error) {
			dispatchedFailureSigs.delete(failureSig);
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
