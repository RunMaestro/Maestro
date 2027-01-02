/**
 * Leaderboard IPC Handlers
 *
 * Handles all leaderboard-related IPC operations:
 * - Getting installation ID
 * - Submitting leaderboard entries
 * - Polling auth status after email confirmation
 * - Resending confirmation emails
 * - Fetching leaderboard data
 * - Syncing stats from server
 * - Reading the user's standing (rank and neighbors)
 */

import { ipcMain, App } from 'electron';
import Store from 'electron-store';
import { logger } from '../../utils/logger';
import { fetchWithBodyTimeout, fetchWithTimeout } from '../../utils/fetchWithTimeout';
import { createTtlPromiseCache, type TtlPromiseCache } from '../../utils/ttl-promise-cache';
import {
	LEADERBOARD_API_BASE,
	M4ESTR0_API_BASE,
	leaderboardUserAgent,
	syncLeaderboardStats,
} from '../../leaderboard/sync';
import { readLeaderboardStanding } from '../../leaderboard/standing';
import type { MaestroSettings } from './persistence';
import type {
	AuthStatusResponse,
	LeaderboardEntry,
	LeaderboardGetResponse,
	LeaderboardSubmitData,
	LeaderboardSubmitResponse,
	LeaderboardSyncResponse,
	LongestRunEntry,
	LongestRunsGetResponse,
	ResendConfirmationResponse,
} from '../../../shared/ipcContractTypes';
import type { LeaderboardStandingResponse } from '../../../shared/leaderboardStanding';
import {
	getAgentActivityWeeks,
	getDelegationByDay,
	getDelegationTotals,
} from '../../stats/usage-dashboard-reads';
import { getStatsDB } from '../../stats/singleton';
import { readTokenHourPeaks } from '../../stats/token-hour-peaks';
import { readTranscriptTokenTotals } from '../../stats/transcript-token-totals';
import {
	delegationDayPeaks,
	leaderboardDelegationFields,
	type DelegationDayPeaks,
	type LeaderboardDelegationFields,
} from '../../../shared/delegation';
import {
	LEADERBOARD_ACTIVITY_WEEKS,
	leaderboardActivityWeeks,
	leaderboardPeaks,
	leaderboardTokenUsage,
	type LeaderboardActivityFields,
	type LeaderboardPeaks,
} from '../../../shared/leaderboardActivity';
import type { UsagePeaks } from '../../../shared/usagePeaks';
import type { AgentActivityWeek } from '../../../shared/agentActivityWeeks';

export type {
	AuthStatusResponse,
	LeaderboardEntry,
	LeaderboardGetResponse,
	LeaderboardSubmitData,
	LeaderboardSubmitResponse,
	LeaderboardSyncResponse,
	LongestRunEntry,
	LongestRunsGetResponse,
	ResendConfirmationResponse,
};

// ==========================================================================
// Types
// ==========================================================================

/**
 * Dependencies required for leaderboard handler registration
 */
export interface LeaderboardHandlerDependencies {
	app: App;
	settingsStore: Store<MaestroSettings>;
}

/** How long one read of the weekly activity figures serves every submission. */
const ACTIVITY_WEEKS_TTL_MS = 60 * 60 * 1000;

// ==========================================================================
// Helper Functions
// ==========================================================================

/**
 * This install's lifetime delegation split for a submission, or an empty
 * object when it is unavailable.
 *
 * Read here rather than in each renderer builder so every path that POSTs a
 * submission (Auto Run, Cue, registration, manual sync, outbox retry) carries
 * it from one implementation, the same way `installId` is added. The Cue half
 * comes from the persisted `autoRunStats.cueTimeMs` through
 * `withLifetimeCueTime`, which is what the Overview card's Delegation Score
 * reads, so the two numbers agree for a one-install user.
 *
 * A stats read failure (DB not ready, corrupt, closed) must never fail a
 * submission: it is logged and the fields are omitted.
 */
export function readLeaderboardDelegationFields(
	settingsStore: Store<MaestroSettings>
): LeaderboardDelegationFields | Record<string, never> {
	try {
		const fields = leaderboardDelegationFields(
			getDelegationTotals('all'),
			settingsStore.get('autoRunStats')?.cueTimeMs
		);
		return fields ?? {};
	} catch (error) {
		logger.warn(
			'Leaderboard delegation totals unavailable; submitting without them',
			'Leaderboard',
			{
				error: error instanceof Error ? error.message : String(error),
			}
		);
		return {};
	}
}

/**
 * Run one read for a submission field group; a failure omits that group only.
 * Same contract as `readLeaderboardDelegationFields`: a stats problem is logged
 * and never fails the submission.
 */
async function readActivityGroup<T>(
	group: string,
	read: () => T | Promise<T>
): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		logger.warn(`Leaderboard ${group} unavailable; submitting without it`, 'Leaderboard', {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * This install's conductor activity for a submission: lifetime tokens per
 * provider, busy time and concurrency for the last
 * `LEADERBOARD_ACTIVITY_WEEKS` ISO weeks, and lifetime delegation counts
 * (the all-time peaks come from `readLeaderboardPeaks`).
 * Read here, beside `readLeaderboardDelegationFields`, so every path that
 * POSTs a submission carries the same figures. Each group is read on its own:
 * one that fails or holds nothing is omitted and the rest still go.
 *
 * The weeks come through `weeksCache`: reading them loads every Cue run of the
 * window (over 200k rows on a busy install), and a busy install submits every
 * couple of minutes. The site keeps the highest value it saw per
 * week and each read covers past weeks again, so a late figure corrects itself.
 */
async function readLeaderboardActivityFields(
	settingsStore: Store<MaestroSettings>,
	weeksCache: TtlPromiseCache<AgentActivityWeek[]>
): Promise<LeaderboardActivityFields> {
	const fields: LeaderboardActivityFields = {};
	const tokenUsage = await readActivityGroup('token usage', () => {
		// Before the first count there is no figure to stand behind, so none is sent.
		const transcripts = readTranscriptTokenTotals(settingsStore, Date.now());
		return (
			transcripts && leaderboardTokenUsage(getStatsDB().getTokenTotalsByAgentType(), transcripts)
		);
	});
	if (tokenUsage) fields.tokenUsage = tokenUsage;
	const activityWeeks = await readActivityGroup('activity weeks', () =>
		weeksCache.get('weeks', async () =>
			leaderboardActivityWeeks(await getAgentActivityWeeks(LEADERBOARD_ACTIVITY_WEEKS, Date.now()))
		)
	);
	if (activityWeeks && activityWeeks.length > 0) fields.activityWeeks = activityWeeks;
	const delegationCounts = await readActivityGroup('delegation counts', () =>
		getStatsDB().getActivityCounts()
	);
	if (delegationCounts) fields.delegationCounts = delegationCounts;
	return fields;
}

/** How long one read of the per-day delegation peaks serves every submission. */
const DAY_PEAKS_TTL_MS = 60 * 60 * 1000;

/**
 * This install's all-time peaks for a submission, or undefined when they are
 * unavailable or none was ever set.
 *
 * The per-day delegation peaks come through `dayPeaksCache`: reading them
 * aggregates the full stats and Cue history on the main thread (107 ms on a
 * busy install, which submits every couple of minutes). The site keeps the
 * highest value it saw, so a late peak corrects itself.
 */
async function readLeaderboardPeaks(
	settingsStore: Store<MaestroSettings>,
	dayPeaksCache: TtlPromiseCache<DelegationDayPeaks | undefined>
): Promise<LeaderboardPeaks | undefined> {
	const dayPeaks = await dayPeaksCache.get('all', async () =>
		readActivityGroup('delegation day peaks', () => delegationDayPeaks(getDelegationByDay('all')))
	);
	if (!dayPeaks) return undefined;
	const peaks = await readActivityGroup('peaks', () =>
		leaderboardPeaks(
			readTokenHourPeaks(settingsStore, Date.now()),
			dayPeaks,
			settingsStore.get('usageStats') as Partial<UsagePeaks> | undefined
		)
	);
	return peaks ?? undefined;
}

// ==========================================================================
// Handler Registration
// ==========================================================================

/**
 * Register all leaderboard-related IPC handlers
 */
export function registerLeaderboardHandlers(deps: LeaderboardHandlerDependencies): void {
	const { app, settingsStore } = deps;
	const activityWeeksCache = createTtlPromiseCache<AgentActivityWeek[]>(
		ACTIVITY_WEEKS_TTL_MS,
		(weeks) => weeks.length > 0
	);

	// A failed read, or a history with no delegation yet, is read again next time.
	const dayPeaksCache = createTtlPromiseCache<DelegationDayPeaks | undefined>(
		DAY_PEAKS_TTL_MS,
		(peaks) => !!peaks && peaks.maxDelegationsPerDay > 0
	);

	// Get the unique installation ID for this Maestro installation
	ipcMain.handle('leaderboard:getInstallationId', async () => {
		return settingsStore.get('installationId') || null;
	});

	// Submit leaderboard entry to runmaestro.ai
	ipcMain.handle(
		'leaderboard:submit',
		async (_event, data: LeaderboardSubmitData): Promise<LeaderboardSubmitResponse> => {
			let accepted = false;
			try {
				// Auto-inject installation ID if not provided
				const installationId =
					data.installationId || settingsStore.get('installationId') || undefined;

				logger.info('Submitting leaderboard entry', 'Leaderboard', {
					displayName: data.displayName,
					email: data.email.substring(0, 3) + '***',
					badgeLevel: data.badgeLevel,
					hasClientToken: !!data.clientToken,
					hasAuthToken: !!data.authToken,
					hasInstallationId: !!installationId,
					hasClientTotalTime: !!data.clientTotalTimeMs,
				});

				// Prepare submission data with server-expected field names
				// Server expects 'installId' not 'installationId'. The delegation
				// pair and the activity groups are cleared and then set from this
				// install's stats, so a caller value can never travel without its
				// partner (JSON drops the undefined keys).
				const submissionData = {
					...data,
					interactiveTimeMs: undefined,
					delegatedTimeMs: undefined,
					tokenUsage: undefined,
					activityWeeks: undefined,
					delegationCounts: undefined,
					peaks: await readLeaderboardPeaks(settingsStore, dayPeaksCache),
					...readLeaderboardDelegationFields(settingsStore),
					...(await readLeaderboardActivityFields(settingsStore, activityWeeksCache)),
					installId: installationId,
				};

				// The deadline covers the body: the renderer holds the leaderboard ledger
				// of every window until this settles.
				const { response, result } = await fetchWithBodyTimeout(
					`${M4ESTR0_API_BASE}/submit`,
					async (res) => {
						accepted = res.ok;
						const result = (await res.json()) as {
							success?: boolean;
							message?: string;
							pendingEmailConfirmation?: boolean;
							error?: string;
							ranking?: LeaderboardSubmitResponse['ranking'];
							serverTotals?: LeaderboardSubmitResponse['serverTotals'];
						};
						return { response: res, result };
					},
					{
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'User-Agent': `Maestro/${app.getVersion()}`,
						},
						body: JSON.stringify(submissionData),
					}
				);

				if (response.ok) {
					logger.info('Leaderboard submission successful', 'Leaderboard', {
						pendingEmailConfirmation: result.pendingEmailConfirmation,
						ranking: result.ranking,
						serverTotals: result.serverTotals,
					});
					return {
						success: true,
						message: result.message || 'Submission received',
						pendingEmailConfirmation: result.pendingEmailConfirmation,
						ranking: result.ranking,
						serverTotals: result.serverTotals,
					};
				} else if (response.status === 401) {
					// Auth token required or invalid
					// Missing OR rejected token: the server answers both with 401.
					logger.warn(
						'Leaderboard submission rejected: auth token missing or invalid',
						'Leaderboard',
						{
							error: result.error || result.message,
						}
					);
					return {
						success: false,
						message: result.message || 'Authentication required',
						error: result.error || 'Auth token required for confirmed email addresses',
						authTokenRequired: true,
					};
				} else {
					logger.warn('Leaderboard submission failed', 'Leaderboard', {
						status: response.status,
						error: result.error || result.message,
					});
					return {
						success: false,
						message: result.message || 'Submission failed',
						error: result.error || `Server error: ${response.status}`,
					};
				}
			} catch (error) {
				// The status arrived and only the body is missing. The server has added the
				// delta, and calling this a failure would queue it to be added again. A
				// registration needs the body, which says whether to confirm the email.
				if (accepted && data.deltaMs) {
					logger.warn('Leaderboard submission accepted, response unread', 'Leaderboard', error);
					return { success: true, message: 'Submission received' };
				}
				// Handle timeout specifically
				if (error instanceof Error && error.name === 'AbortError') {
					logger.error('Leaderboard submission timed out', 'Leaderboard');
					return {
						success: false,
						message: 'Request timed out',
						error: 'Request timed out. Please check your network connection and try again.',
					};
				}
				logger.error('Error submitting to leaderboard', 'Leaderboard', error);
				return {
					success: false,
					message: 'Failed to connect to leaderboard server',
					error: error instanceof Error ? error.message : 'Unknown error',
				};
			}
		}
	);

	// Poll for auth token after email confirmation
	ipcMain.handle(
		'leaderboard:pollAuthStatus',
		async (_event, clientToken: string): Promise<AuthStatusResponse> => {
			try {
				logger.debug('Polling leaderboard auth status', 'Leaderboard');

				const response = await fetchWithTimeout(
					`${M4ESTR0_API_BASE}/auth-status?clientToken=${encodeURIComponent(clientToken)}`,
					{
						headers: {
							'User-Agent': `Maestro/${app.getVersion()}`,
						},
					}
				);

				const result = (await response.json()) as {
					status: 'pending' | 'confirmed' | 'expired';
					authToken?: string;
					email?: string;
					message?: string;
				};

				if (response.ok) {
					if (result.status === 'confirmed' && result.authToken) {
						logger.info('Leaderboard auth token received', 'Leaderboard');
					}
					return {
						status: result.status,
						authToken: result.authToken,
						email: result.email,
						message: result.message,
					};
				} else {
					return {
						status: 'error',
						error: result.message || `Server error: ${response.status}`,
					};
				}
			} catch (error) {
				// Handle timeout specifically
				if (error instanceof Error && error.name === 'AbortError') {
					logger.error('Leaderboard auth poll timed out', 'Leaderboard');
					return {
						status: 'error',
						error: 'Request timed out',
					};
				}
				logger.error('Error polling leaderboard auth status', 'Leaderboard', error);
				return {
					status: 'error',
					error: error instanceof Error ? error.message : 'Unknown error',
				};
			}
		}
	);

	// Resend confirmation email (self-service auth token recovery)
	ipcMain.handle(
		'leaderboard:resendConfirmation',
		async (
			_event,
			data: { email: string; clientToken: string }
		): Promise<ResendConfirmationResponse> => {
			try {
				logger.info('Requesting leaderboard confirmation resend', 'Leaderboard', {
					email: data.email.substring(0, 3) + '***',
				});

				const response = await fetchWithTimeout(`${M4ESTR0_API_BASE}/resend-confirmation`, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'User-Agent': `Maestro/${app.getVersion()}`,
					},
					body: JSON.stringify({
						email: data.email,
						clientToken: data.clientToken,
					}),
				});

				const result = (await response.json()) as {
					success?: boolean;
					message?: string;
					error?: string;
				};

				if (response.ok && result.success) {
					logger.info('Leaderboard confirmation email resent', 'Leaderboard');
					return {
						success: true,
						message: result.message || 'Confirmation email sent. Please check your inbox.',
					};
				} else {
					return {
						success: false,
						error: result.error || result.message || `Server error: ${response.status}`,
					};
				}
			} catch (error) {
				// Handle timeout specifically
				if (error instanceof Error && error.name === 'AbortError') {
					logger.error('Leaderboard resend confirmation timed out', 'Leaderboard');
					return {
						success: false,
						error: 'Request timed out',
					};
				}
				logger.error('Error resending leaderboard confirmation', 'Leaderboard', error);
				return {
					success: false,
					error: error instanceof Error ? error.message : 'Unknown error',
				};
			}
		}
	);

	// Get leaderboard entries
	ipcMain.handle(
		'leaderboard:get',
		async (_event, options?: { limit?: number }): Promise<LeaderboardGetResponse> => {
			try {
				const limit = options?.limit || 50;
				const response = await fetchWithTimeout(
					`${LEADERBOARD_API_BASE}/leaderboard?limit=${limit}`,
					{
						headers: {
							'User-Agent': `Maestro/${app.getVersion()}`,
						},
					}
				);

				if (response.ok) {
					const data = (await response.json()) as { entries?: LeaderboardEntry[] };
					return {
						success: true,
						entries: data.entries,
					};
				} else {
					return {
						success: false,
						error: `Server error: ${response.status}`,
					};
				}
			} catch (error) {
				// Handle timeout specifically
				if (error instanceof Error && error.name === 'AbortError') {
					logger.error('Leaderboard fetch timed out', 'Leaderboard');
					return {
						success: false,
						error: 'Request timed out',
					};
				}
				logger.error('Error fetching leaderboard', 'Leaderboard', error);
				return {
					success: false,
					error: error instanceof Error ? error.message : 'Unknown error',
				};
			}
		}
	);

	// Get longest runs leaderboard
	ipcMain.handle(
		'leaderboard:getLongestRuns',
		async (_event, options?: { limit?: number }): Promise<LongestRunsGetResponse> => {
			try {
				const limit = options?.limit || 50;
				const response = await fetchWithTimeout(
					`${LEADERBOARD_API_BASE}/longest-runs?limit=${limit}`,
					{
						headers: {
							'User-Agent': `Maestro/${app.getVersion()}`,
						},
					}
				);

				if (response.ok) {
					const data = (await response.json()) as { entries?: LongestRunEntry[] };
					return {
						success: true,
						entries: data.entries,
					};
				} else {
					return {
						success: false,
						error: `Server error: ${response.status}`,
					};
				}
			} catch (error) {
				// Handle timeout specifically
				if (error instanceof Error && error.name === 'AbortError') {
					logger.error('Longest runs fetch timed out', 'Leaderboard');
					return {
						success: false,
						error: 'Request timed out',
					};
				}
				logger.error('Error fetching longest runs leaderboard', 'Leaderboard', error);
				return {
					success: false,
					error: error instanceof Error ? error.message : 'Unknown error',
				};
			}
		}
	);

	// Sync user stats from server (for new device installations)
	ipcMain.handle(
		'leaderboard:sync',
		(_event, data: { email: string; authToken: string }): Promise<LeaderboardSyncResponse> =>
			syncLeaderboardStats(data, leaderboardUserAgent(app.getVersion()))
	);

	// The registered conductor's rank, and who is directly ahead and behind
	ipcMain.handle(
		'leaderboard:getStanding',
		(): Promise<LeaderboardStandingResponse> =>
			readLeaderboardStanding({
				registration: settingsStore.get('leaderboardRegistration'),
				userAgent: leaderboardUserAgent(app.getVersion()),
			})
	);
}
