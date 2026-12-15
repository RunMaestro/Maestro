/**
 * Preload API for leaderboard
 *
 * Provides the window.maestro.leaderboard namespace for:
 * - Getting installation ID
 * - Submitting leaderboard entries
 * - Polling auth status after email confirmation
 * - Resending confirmation emails
 * - Fetching leaderboard data
 * - Syncing stats from server
 */

import { ipcRenderer } from 'electron';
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
} from '../../shared/ipcContractTypes';
import type { LeaderboardStandingResponse } from '../../shared/leaderboardStanding';

export type { LeaderboardStandingResponse };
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

/**
 * Creates the leaderboard API object for preload exposure
 */
export function createLeaderboardApi() {
	return {
		/**
		 * Get the unique installation ID for this Maestro installation
		 */
		getInstallationId: (): Promise<string | null> =>
			ipcRenderer.invoke('leaderboard:getInstallationId'),

		/**
		 * Submit leaderboard entry to runmaestro.ai
		 * @param data - Leaderboard submission data
		 */
		submit: (data: LeaderboardSubmitData): Promise<LeaderboardSubmitResponse> =>
			ipcRenderer.invoke('leaderboard:submit', data),

		/**
		 * Poll for auth token after email confirmation
		 * @param clientToken - Client token from initial submission
		 */
		pollAuthStatus: (clientToken: string): Promise<AuthStatusResponse> =>
			ipcRenderer.invoke('leaderboard:pollAuthStatus', clientToken),

		/**
		 * Resend confirmation email (self-service auth token recovery)
		 * @param data - Email and client token
		 */
		resendConfirmation: (data: {
			email: string;
			clientToken: string;
		}): Promise<ResendConfirmationResponse> =>
			ipcRenderer.invoke('leaderboard:resendConfirmation', data),

		/**
		 * Get leaderboard entries (cumulative time rankings)
		 * @param options - Optional limit (default: 50)
		 */
		get: (options?: { limit?: number }): Promise<LeaderboardGetResponse> =>
			ipcRenderer.invoke('leaderboard:get', options),

		/**
		 * Get longest runs leaderboard
		 * @param options - Optional limit (default: 50)
		 */
		getLongestRuns: (options?: { limit?: number }): Promise<LongestRunsGetResponse> =>
			ipcRenderer.invoke('leaderboard:getLongestRuns', options),

		/**
		 * Sync user stats from server (for new device installations)
		 * @param data - Email and auth token
		 */
		sync: (data: { email: string; authToken: string }): Promise<LeaderboardSyncResponse> =>
			ipcRenderer.invoke('leaderboard:sync', data),

		/**
		 * The registered conductor's rank, and the conductors directly ahead and
		 * behind. Makes no request for an install that has not finished registering.
		 */
		getStanding: (): Promise<LeaderboardStandingResponse> =>
			ipcRenderer.invoke('leaderboard:getStanding'),
	};
}

/**
 * TypeScript type for the leaderboard API
 */
export type LeaderboardApi = ReturnType<typeof createLeaderboardApi>;
