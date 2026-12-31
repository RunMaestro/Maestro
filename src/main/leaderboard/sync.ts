/**
 * The runmaestro.ai `sync` call: the server's record of a registered conductor
 * (totals, badge, and their rank). One implementation for the `leaderboard:sync`
 * IPC handler and the standing read.
 */

import { logger } from '../utils/logger';
import { fetchWithBodyTimeout } from '../utils/fetchWithTimeout';
import type { LeaderboardSyncResponse } from '../../shared/ipcContractTypes';

export const LEADERBOARD_API_BASE = 'https://runmaestro.ai/api';
export const M4ESTR0_API_BASE = 'https://runmaestro.ai/api/m4estr0';

/** The `User-Agent` every leaderboard request carries. */
export function leaderboardUserAgent(appVersion: string): string {
	return `Maestro/${appVersion}`;
}

/**
 * Read the user's record from the server. Never rejects: a refusal, a timeout
 * and a network failure each come back as `success: false`.
 */
export async function syncLeaderboardStats(
	data: { email: string; authToken: string },
	userAgent: string
): Promise<LeaderboardSyncResponse> {
	try {
		logger.info('Syncing leaderboard stats from server', 'Leaderboard', {
			email: data.email.substring(0, 3) + '***',
		});

		// The deadline covers the body: a push holds the leaderboard ledger of every
		// window until this settles.
		const { response, result } = await fetchWithBodyTimeout(
			`${M4ESTR0_API_BASE}/sync`,
			async (res) => ({
				response: res,
				result: (await res.json()) as {
					success: boolean;
					found?: boolean;
					message?: string;
					error?: string;
					errorCode?: string;
					data?: LeaderboardSyncResponse['data'];
				},
			}),
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'User-Agent': userAgent,
				},
				body: JSON.stringify({
					email: data.email,
					authToken: data.authToken,
				}),
			}
		);

		if (response.ok && result.success) {
			if (result.found && result.data) {
				logger.info('Leaderboard sync successful', 'Leaderboard', {
					badgeLevel: result.data.badgeLevel,
					cumulativeTimeMs: result.data.cumulativeTimeMs,
				});
				return {
					success: true,
					found: true,
					data: result.data,
				};
			} else {
				logger.info('Leaderboard sync: user not found', 'Leaderboard');
				return {
					success: true,
					found: false,
					message: result.message || 'No existing registration found',
				};
			}
		} else if (response.status === 401) {
			logger.warn('Leaderboard sync: invalid token', 'Leaderboard');
			return {
				success: false,
				found: false,
				error: result.error || 'Invalid authentication token',
				errorCode: 'INVALID_TOKEN',
			};
		} else if (response.status === 403) {
			logger.warn('Leaderboard sync: email not confirmed', 'Leaderboard');
			return {
				success: false,
				found: false,
				error: result.error || 'Email not yet confirmed',
				errorCode: 'EMAIL_NOT_CONFIRMED',
			};
		} else if (response.status === 400) {
			return {
				success: false,
				found: false,
				error: result.error || 'Missing required fields',
				errorCode: 'MISSING_FIELDS',
			};
		} else {
			return {
				success: false,
				found: false,
				error: result.error || `Server error: ${response.status}`,
			};
		}
	} catch (error) {
		// Handle timeout specifically
		if (error instanceof Error && error.name === 'AbortError') {
			logger.error('Leaderboard sync timed out', 'Leaderboard');
			return {
				success: false,
				found: false,
				error: 'Request timed out',
			};
		}
		logger.error('Error syncing from leaderboard server', 'Leaderboard', error);
		return {
			success: false,
			found: false,
			error: error instanceof Error ? error.message : 'Unknown error',
		};
	}
}
