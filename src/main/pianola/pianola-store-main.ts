/**
 * Pianola main-process storage.
 *
 * Thin wrapper over the shared `createPianolaFsStore` factory: the desktop store
 * reads/writes the Maestro user-data dir with tab-indented JSON. All read /
 * validate / atomic-write / compaction logic is shared with the CLI store so the
 * two can never drift; only the data dir and JSON formatting differ here.
 * Locked writes use the async store APIs so contention with CLI writers yields
 * to the Electron event loop instead of blocking desktop IPC.
 */

import { app } from 'electron';
import { captureException } from '../utils/sentry';
import { settledDecisionPairs } from '../../shared/pianola/transcript-mining';
import type { PianolaDecisionRecord } from '../../shared/pianola/storage';
import * as path from 'path';
import type {
	RulesLoadResult,
	PianolaPlan,
	PianolaSupervisedTarget,
} from '../../shared/pianola/storage';
import { createPianolaFsStore } from '../../shared/pianola/fs-store';
import { canonicalJson } from '../../shared/canonicalJson';

export type { RulesLoadResult, PianolaPlan, PianolaSupervisedTarget };

/** Resolve the Maestro data dir, matching the CLI's getConfigDir semantics. */
export function pianolaDir(): string {
	if (process.env.MAESTRO_USER_DATA) return path.resolve(process.env.MAESTRO_USER_DATA);
	return app.getPath('userData');
}

const store = createPianolaFsStore({
	resolveDir: pianolaDir,
	indent: '\t',
	trailingNewline: false,
	decisionLockMode: 'try',
});

export const readRulesResult = store.readRulesResult;
export const readRules = store.readRules;
export const writeRules = store.writeRules;
const humanDecisionListeners = new Set<() => void>();

/** Native settled-decision event. The durable log remains the restart/replay authority. */
export function onHumanDecisionSettled(listener: () => void): () => void {
	humanDecisionListeners.add(listener);
	return () => {
		humanDecisionListeners.delete(listener);
	};
}

/**
 * Prepare a notification for a newly settled human evidence pair. The returned closure fires
 * listeners only if equivalent evidence was not already stored; callers invoke it after
 * persistence.
 */
function decisionSettledNotification(record: PianolaDecisionRecord): () => void {
	const candidate = settledDecisionPairs([record])[0];
	const alreadySettled =
		candidate &&
		settledDecisionPairs(store.readDecisions(), { snapshots: true }).some(
			(pair) =>
				((pair.evidence!.agentId === candidate.evidence!.agentId &&
					pair.evidence!.tabId === candidate.evidence!.tabId &&
					pair.evidence!.questionMessageId === candidate.evidence!.questionMessageId) ||
					(pair.evidence!.actorId === candidate.evidence!.actorId &&
						pair.evidence!.answerMessageId === candidate.evidence!.answerMessageId)) &&
				canonicalJson([pair.evidence, pair.classification]) ===
					canonicalJson([candidate.evidence, candidate.classification])
		);
	return () => {
		if (candidate && !alreadySettled) {
			for (const listener of humanDecisionListeners) listener();
		}
	};
}

/** Final synchronous admission: contention refuses before any send. */
export function appendDecision(record: PianolaDecisionRecord): void {
	const notify = decisionSettledNotification(record);
	store.appendDecision(record);
	notify();
}

/** Receipt/resolution persistence yields while another process owns the log. */
export async function appendDecisionAsync(record: PianolaDecisionRecord): Promise<void> {
	const notify = decisionSettledNotification(record);
	await store.appendDecisionAsync(record);
	notify();
}
export const readDecisions = store.readDecisions;
export const readPlans = store.readPlans;
export const writePlans = store.writePlans;
export const getPlan = store.getPlan;
export const upsertPlan = store.upsertPlan;
export const writePlansAsync = store.writePlansAsync;
export const updatePlansAsync = store.updatePlansAsync;
export const upsertPlanAsync = store.upsertPlanAsync;
export const withPlanLock = store.withPlanLock;
export const readPrograms = store.readPrograms;
export const writePrograms = store.writePrograms;
export const upsertProgram = store.upsertProgram;
export const writeProgramsAsync = store.writeProgramsAsync;
export const updateProgramsAsync = store.updateProgramsAsync;
export const upsertProgramAsync = store.upsertProgramAsync;
export const withProgramLoopLock = store.withProgramLoopLock;
export const readAsks = store.readAsks;
export const writeAsksAsync = store.writeAsksAsync;
export const updateAsksAsync = store.updateAsksAsync;
export const readProgramLoopMemo = store.readProgramLoopMemo;
export const writeProgramLoopMemoAsync = store.writeProgramLoopMemoAsync;
export const updateProgramLoopMemoAsync = store.updateProgramLoopMemoAsync;
export const readSuggestions = store.readSuggestions;
export const writeSuggestions = store.writeSuggestions;
export const readProfiles = store.readProfiles;
export const writeProfiles = store.writeProfiles;
export const getProfile = store.getProfile;
export const setProfile = store.setProfile;
export const supervisorFilePath = store.supervisorFilePath;
export const readSupervisorTargets = store.readSupervisorTargets;
export const readSupervisorTarget = store.readSupervisorTarget;
export const writeSupervisorTargets = store.writeSupervisorTargets;
export const updateSupervisorTargets = store.updateSupervisorTargets;
export const upsertSupervisorTarget = store.upsertSupervisorTarget;
export const removeSupervisorTarget = store.removeSupervisorTarget;

export const readScopeCheckpoint = store.readScopeCheckpoint;
export const writeScopeCheckpoint = store.writeScopeCheckpoint;
export const withScopeCheckpointLockAsync = store.withScopeCheckpointLockAsync;
export const writeSupervisorTargetsAsync = store.writeSupervisorTargetsAsync;
export const updateSupervisorTargetsAsync = store.updateSupervisorTargetsAsync;
export const upsertSupervisorTargetAsync = store.upsertSupervisorTargetAsync;
export const removeSupervisorTargetAsync = store.removeSupervisorTargetAsync;

export const readDispatchAdmission = store.readDispatchAdmission;
// Coalesce housekeeping outside the synchronous final admission boundary. No poller.
let artifactCleanupScheduled = false;
let artifactCleanupRequested = false;
export function compactDispatchArtifacts(): Promise<void> {
	return store.compactDispatchArtifacts();
}
/**
 * Coalesce artifact cleanup outside synchronous journal commits. Repeat when requested
 * during a pass and report cleanup errors before releasing the scheduled flag.
 */
function scheduleArtifactCleanup(): void {
	artifactCleanupRequested = true;
	if (artifactCleanupScheduled) return;
	artifactCleanupScheduled = true;
	setImmediate(() => {
		void (async () => {
			try {
				do {
					artifactCleanupRequested = false;
					await compactDispatchArtifacts();
				} while (artifactCleanupRequested);
			} catch (error) {
				void captureException(error, { operation: 'pianola:compactDispatchArtifacts' });
			} finally {
				artifactCleanupScheduled = false;
			}
		})();
	});
}
export function writeDispatchAdmission(
	admission: Parameters<typeof store.writeDispatchAdmission>[0]
): void {
	try {
		store.writeDispatchAdmission(admission);
	} finally {
		scheduleArtifactCleanup();
	}
}
export function confirmDispatchCallback(dispatchId: string, callbackId: string): void {
	store.confirmDispatchCallback(dispatchId, callbackId);
	scheduleArtifactCleanup();
}
