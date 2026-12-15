/**
 * Pure TypeScript DTO types and `$CREW_CONFIG_DIR` path resolution for Crew telemetry fusion.
 *
 * 100% Electron-free and zero SQLite dependencies.
 * Crew Desktop's `ledger.db` SQLite reader is intentionally omitted from Maestro's CrewFlashMob
 * integration; these types remain so the unifier and analytics/export engines can accept
 * empty or in-memory snapshots cleanly without opening any Crew Desktop ledger database.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CREW_REGULATED_COMPLIANCE_POSTURES } from '../../shared/crew/constants';
import type { CrewAcceptanceAuthority } from '../../shared/crew/types';

/** Compliance postures that MUST be isolated behind the regulated enclave compartment wall. */
export const REGULATED_COMPLIANCE_POSTURES: ReadonlySet<string> =
	CREW_REGULATED_COMPLIANCE_POSTURES;

export type CrewLedgerStatus =
	| 'connected'
	| 'not-installed'
	| 'busy'
	| 'schema-newer'
	| 'unsafe-path'
	| 'error';

export interface CrewLedgerTeamRow {
	teamId: string;
	displayName: string;
	compliancePosture: string;
	enclaveId: string | null;
	isRegulated: boolean;
	memberPersonaIds: string[];
}

export interface CrewLedgerEffortRow {
	effortId: string;
	title: string;
	domain: string;
	status: string;
	northStar: string;
	/** Basename / label only (INV-13: zero workspace_root_canonical). */
	workspaceLabel: string;
	/** Explicit 16-char workspace hash when provided; empty string when unresolved. */
	workspaceHash: string;
	/** True when `workspaceHash` was explicitly resolved; false when unresolved. */
	workspaceHashResolved?: boolean;
	budgetCapUsd: number | null;
	spentUsd: number | null;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	cacheSavingsUsd: number | null;
	verifiedValueVv: number;
	activePersona: string | null;
	activeHarness: string | null;
	latestReleaseVersion: string | null;
	latestReleaseVerdict: string | null;
	teamId: string | null;
	enclaveId: string | null;
	createdAtMs: number;
	updatedAtMs: number;
}

export interface CrewLedgerRunRow {
	runId: string;
	effortId: string;
	personaId: string;
	harnessType: string;
	harnessSessionRef: string | null;
	sliceId: string | null;
	status: string;
	startedAtMs: number;
	endedAtMs: number | null;
	exitCode: number | null;
	workflowMode: 'standard' | 'fast';
}

export interface CrewLedgerPersonaStatRow {
	statId: number;
	idempotencyKey: string | null;
	effortId: string;
	runId: string | null;
	personaId: string;
	harnessType: string;
	milestoneId: string | null;
	currentFocus: string;
	sliceId: string | null;
	workflowMode: 'standard' | 'fast';
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	cacheSavingsUsd: number | null;
	durationMs: number;
	latencyP95Ms: number | null;
	rawVerifiedValueVv: number;
	/** INV-14 re-verified VV (strictly 0.0 on failed gate, retry churn, unaccepted, or fast mode). */
	effectiveVerifiedValueVv: number;
	acceptedBy: CrewAcceptanceAuthority | null;
	gatePassed: boolean;
	isRetryChurn: boolean;
	bloatCutUsd: number;
	slicesVerified: number;
	frictionRemoved: number;
	vectorsBlocked: number;
	openCriticalRisks: number;
	createdAtMs: number;
}

export interface CrewLedgerFastRunRow {
	fastRunId: string;
	effortId: string | null;
	runId: string | null;
	personaId: string | null;
	route: string;
	adoptionState: string | null;
	budgetSpentUsd: number | null;
	createdAtMs: number;
}

/** Kept strictly as Team/Fleet rollups (never folded into single-persona totalAuditedVv). */
export interface CrewLedgerTeamContributionRow {
	contribId: string;
	fromTeamSlug: string;
	toProjectSlug: string;
	toEffortId: string | null;
	canonOrDeliverable: string;
	kind: string;
	vvContributed: number;
	estHoursSaved: number;
	estBudgetSavedUsd: number;
	tokensUsed: number;
	status: string;
	createdAtMs: number;
}

export interface CrewLedgerCanonDecisionRow {
	canonId: string;
	title: string;
	ownerSlug: string;
	summary: string;
	status: string;
	updatedAtMs: number;
}

export interface CrewLedgerReleaseRow {
	releaseId: string;
	effortId: string;
	versionLabel: string;
	targetSurface: string;
	verdict: string;
	vibesSealVerified: boolean;
	vvShipped: number;
	notes: string;
	createdAtMs: number;
}

export interface CrewLedgerHarnessSessionCacheRow {
	sessionKey: string;
	harnessType: string;
	workspaceLabel: string;
	workspaceHash?: string | null;
	effortId?: string | null;
	attributedPersonas: string[];
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	updatedAtMs: number;
}

export interface CrewLedgerSnapshot {
	ledgerStatus: CrewLedgerStatus;
	userVersion: number | null;
	errorDetail?: string;
	/** Active enclave filter (`null` = commercial compartment only). */
	activeEnclaveId: string | null;
	/** Count of regulated efforts withheld by the enclave compartment wall (zero titles/snippets leaked). */
	regulatedEffortsWithheldCount: number;
	/** Opaque 16-char hashes of withheld regulated workspaces (internal compartment guard; zero labels/titles). */
	withheldRegulatedWorkspaceHashes?: string[];
	teams: CrewLedgerTeamRow[];
	efforts: CrewLedgerEffortRow[];
	runs: CrewLedgerRunRow[];
	personaRunStats: CrewLedgerPersonaStatRow[];
	fastRuns: CrewLedgerFastRunRow[];
	teamContributions: CrewLedgerTeamContributionRow[];
	canonDecisions: CrewLedgerCanonDecisionRow[];
	effortReleases: CrewLedgerReleaseRow[];
	harnessSessionsCache: CrewLedgerHarnessSessionCacheRow[];
	queriedAtMs: number;
}

/**
 * Create an empty in-memory `CrewLedgerSnapshot` (used when CrewFlashMob runs standalone
 * without any Crew Desktop `ledger.db` reader).
 */
export function createEmptyCrewLedgerSnapshot(
	activeEnclaveId: string | null = null,
	queriedAtMs: number = Date.now()
): CrewLedgerSnapshot {
	return {
		ledgerStatus: 'not-installed',
		userVersion: null,
		activeEnclaveId,
		regulatedEffortsWithheldCount: 0,
		teams: [],
		efforts: [],
		runs: [],
		personaRunStats: [],
		fastRuns: [],
		teamContributions: [],
		canonDecisions: [],
		effortReleases: [],
		harnessSessionsCache: [],
		queriedAtMs,
	};
}

/**
 * Resolve `$CREW_CONFIG_DIR` cleanly without Electron.
 * Order: explicit override -> `process.env.CREW_CONFIG_DIR` -> `~/.config/crew`
 * (with `%APPDATA%\crew` fallback on Windows if present).
 */
export function resolveCrewConfigDir(configDirOverride?: string | null): string {
	const override = configDirOverride?.trim();
	if (override) return path.resolve(override);

	const envDir = process.env.CREW_CONFIG_DIR?.trim();
	if (envDir) return path.resolve(envDir);

	const posixDefault = path.join(os.homedir(), '.config', 'crew');
	if (process.platform === 'win32' && !fs.existsSync(posixDefault)) {
		const appData = process.env.APPDATA?.trim();
		if (appData) {
			const winCandidate = path.join(appData, 'crew');
			if (fs.existsSync(winCandidate)) {
				return path.resolve(winCandidate);
			}
		}
	}
	return path.resolve(posixDefault);
}
