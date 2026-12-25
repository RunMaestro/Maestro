/**
 * Shared IPC contract types duplicated across main handlers, preload bridges,
 * and renderer consumers.
 */

import type { AutoRunKind } from './stats-types';
import type { AgentRunStatus } from './agent-run';
import type { CampaignStatus } from './campaign';
import type { SessionSshRemoteConfig } from './processConfigTypes';
import type { LeaderboardActivityFields } from './leaderboardActivity';

// ============================================================================
// Side Question (`/btw`)
// ============================================================================

/** Request payload for `sideQuestion:ask`. Mirrors the agent config a chat spawn uses. */
export interface SideQuestionRequest {
	question: string;
	/** The Maestro agent asking, for the hosted-launch check (`checkHostedAgentLaunch`). */
	ownerAgentId?: string;
	/** Provider that owns the tab. */
	agentType: string;
	/** The agent's working directory (where the tab's session lives). */
	cwd: string;
	/**
	 * The tab's provider session. Absent for a tab that has not had a turn yet:
	 * the question is then answered with no conversation to read.
	 */
	agentSessionId?: string;
	sessionSshRemoteConfig?: SessionSshRemoteConfig;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/** The tab's current model and effort, resolved by the caller. */
	customModel?: string;
	customEffort?: string;
	/** The agent's Codex Cyber access program (Daybreak); unset is Off. */
	cyberAccessProgram?: string;
}

/** Response payload for `sideQuestion:ask`. */
export interface SideQuestionResult {
	success: boolean;
	answer?: string;
	error?: string;
}

// ============================================================================
// Leaderboard
// ============================================================================

/** Ranking info for a single leaderboard category. */
export interface LeaderboardRankingInfo {
	/** User's position (1 = first place) */
	rank: number;
	/** Total entries on leaderboard */
	total: number;
	/** Previous position (null if new entry) */
	previousRank: number | null;
	/** Whether they moved up */
	improved: boolean;
}

/** Data submitted when creating or updating a leaderboard entry. */
export interface LeaderboardSubmitData {
	email: string;
	displayName: string;
	githubUsername?: string;
	twitterHandle?: string;
	linkedinHandle?: string;
	discordUsername?: string;
	blueskyHandle?: string;
	badgeLevel: number;
	badgeName: string;
	/** Optional for profile-only submissions (multi-device safe). */
	cumulativeTimeMs?: number;
	totalRuns?: number;
	longestRunMs?: number;
	longestRunDate?: string;
	currentRunMs?: number;
	/** Which Auto Run engine produced `currentRunMs`. Optional; older clients omit it. */
	currentRunKind?: AutoRunKind;
	theme?: string;
	clientToken?: string;
	authToken?: string;
	// Keyboard mastery data (aligned with RunMaestro.ai server schema)
	keyboardMasteryLevel?: number;
	keyboardMasteryTitle?: string;
	keyboardCoveragePercent?: number;
	keyboardKeysUnlocked?: number;
	keyboardTotalKeys?: number;
	// Delta mode for multi-device aggregation
	deltaMs?: number;
	deltaRuns?: number;
	/**
	 * Identifies one delta across resends: the server adds a delta with a given
	 * id once, so a retry of a request that landed before it failed adds nothing.
	 * Kept with the delta in the outbox (`PendingLeaderboardDelta.id`).
	 */
	deltaId?: string;
	// Installation tracking for multi-device differentiation
	installationId?: string;
	clientTotalTimeMs?: number;
	/** What earned this time. Absent means 'auto-run'. */
	source?: 'auto-run' | 'cue';
	/**
	 * Lifetime time, THIS install only, that agents spent on prompts the user
	 * typed. Set by the handler, never by the caller (see
	 * `readLeaderboardDelegationFields`); sent together with `delegatedTimeMs`
	 * or not at all. The site sums a conductor's installs into a delegation
	 * ratio on their public page.
	 */
	interactiveTimeMs?: number;
	/** Lifetime Auto Run plus Cue time, THIS install only. Pairs with `interactiveTimeMs`. */
	delegatedTimeMs?: number;
	/**
	 * Conductor activity for internal ranking, THIS install only: lifetime
	 * tokens, the last weeks of busy time and concurrency, lifetime delegation
	 * counts, and all-time peaks. Set by the handler, never by the caller (see
	 * `readLeaderboardActivityFields`); each group is sent or omitted alone.
	 */
	tokenUsage?: LeaderboardActivityFields['tokenUsage'];
	activityWeeks?: LeaderboardActivityFields['activityWeeks'];
	delegationCounts?: LeaderboardActivityFields['delegationCounts'];
	peaks?: LeaderboardActivityFields['peaks'];
}

/** Response from leaderboard submission. */
export interface LeaderboardSubmitResponse {
	success: boolean;
	message: string;
	pendingEmailConfirmation?: boolean;
	requiresConfirmation?: boolean;
	confirmationUrl?: string;
	error?: string;
	authTokenRequired?: boolean;
	ranking?: {
		cumulative: LeaderboardRankingInfo;
		longestRun?: LeaderboardRankingInfo | null;
	};
	serverTotals?: {
		cumulativeTimeMs: number;
		totalRuns: number;
	};
}

/** Response from polling auth status. */
export interface AuthStatusResponse {
	status: 'pending' | 'confirmed' | 'expired' | 'error';
	authToken?: string;
	/** Subscriber email the server resolved the clientToken to. */
	email?: string;
	message?: string;
	error?: string;
}

/** Response from resending confirmation. */
export interface ResendConfirmationResponse {
	success: boolean;
	message?: string;
	error?: string;
}

/** Leaderboard entry for cumulative time rankings. */
export interface LeaderboardEntry {
	rank: number;
	displayName: string;
	githubUsername?: string;
	avatarUrl?: string;
	badgeLevel: number;
	badgeName: string;
	cumulativeTimeMs: number;
	totalRuns: number;
}

/** Leaderboard entry for longest run rankings. */
export interface LongestRunEntry {
	rank: number;
	displayName: string;
	githubUsername?: string;
	avatarUrl?: string;
	longestRunMs: number;
	runDate: string;
}

/** Response from fetching leaderboard. */
export interface LeaderboardGetResponse {
	success: boolean;
	entries?: LeaderboardEntry[];
	error?: string;
}

/** Response from fetching longest runs leaderboard. */
export interface LongestRunsGetResponse {
	success: boolean;
	entries?: LongestRunEntry[];
	error?: string;
}

/** Response from syncing stats. */
export interface LeaderboardSyncResponse {
	success: boolean;
	found: boolean;
	message?: string;
	error?: string;
	errorCode?: 'EMAIL_NOT_CONFIRMED' | 'INVALID_TOKEN' | 'MISSING_FIELDS';
	data?: {
		displayName: string;
		badgeLevel: number;
		badgeName: string;
		cumulativeTimeMs: number;
		totalRuns: number;
		longestRunMs: number | null;
		longestRunDate: string | null;
		keyboardLevel: number | null;
		coveragePercent: number | null;
		ranking: {
			cumulative: { rank: number; total: number };
			longestRun: { rank: number; total: number } | null;
		};
	};
}

// ============================================================================
// Coworking
// ============================================================================

/** Per-agent MCP install status for the Coworking Setup panel. */
export interface CoworkingInstallStatus {
	agentId: string;
	configPath: string;
	installed: boolean;
}

// ============================================================================
// Agent Runs & Campaigns
// ============================================================================

/** Filter options for listing agent runs across IPC and renderer services. */
export interface AgentRunListOptions {
	status?: AgentRunStatus;
	campaign?: string;
	limit?: number;
	offset?: number;
}

/** Filter options for listing campaigns across IPC and renderer services. */
export interface CampaignListOptions {
	status?: CampaignStatus;
	limit?: number;
}
