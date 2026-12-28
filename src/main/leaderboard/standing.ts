/**
 * Where the registered conductor stands on the leaderboard. One read for About
 * Maestro's standing strip (`leaderboard:getStanding`) and
 * `maestro-cli leaderboard-standing` (`get_leaderboard_standing`).
 *
 * Two requests: `sync` for the user's own total and ranks, then the slice of the
 * public list around that rank. An unregistered install makes neither. The
 * movement since the last visit comes from the ranks this install has seen.
 */

import { logger } from '../utils/logger';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { createTtlPromiseCache } from '../utils/ttl-promise-cache';
import type { LeaderboardEntry, LeaderboardSyncResponse } from '../../shared/ipcContractTypes';
import {
	leaderboardStandingWindow,
	locateLeaderboardStanding,
	readLeaderboardCredentials,
	readLeaderboardRank,
	type LeaderboardCredentials,
	type LeaderboardStandingFailure,
	type LeaderboardStandingResponse,
} from '../../shared/leaderboardStanding';
import { captureException } from '../utils/sentry';
import { recordStandingVisit } from './standing-visits';
import { LEADERBOARD_API_BASE, syncLeaderboardStats } from './sync';

/** A rank moves when anyone near it finishes a run, so the answer is kept only briefly. */
const STANDING_TTL_MS = 5 * 60_000;

interface StandingRead {
	response: LeaderboardStandingResponse;
	/** False when the list around the user could not be read: such an answer is not kept. */
	complete: boolean;
}

const standingCache = createTtlPromiseCache<StandingRead>(STANDING_TTL_MS, (read) => read.complete);

export interface LeaderboardStandingRequest {
	/** The stored `leaderboardRegistration` setting, as it is. */
	registration: unknown;
	userAgent: string;
}

function failure(reason: LeaderboardStandingFailure, error: string): StandingRead {
	return { response: { success: false, reason, error }, complete: false };
}

function syncFailureReason(
	errorCode: LeaderboardSyncResponse['errorCode']
): LeaderboardStandingFailure {
	if (errorCode === 'INVALID_TOKEN') return 'invalid-token';
	if (errorCode === 'EMAIL_NOT_CONFIRMED') return 'email-not-confirmed';
	return 'unavailable';
}

/** The public list around `rank`, or null when it cannot be read. */
async function fetchStandingWindow(
	rank: number,
	userAgent: string
): Promise<{ entries: LeaderboardEntry[]; total: number } | null> {
	const { offset, limit } = leaderboardStandingWindow(rank);
	try {
		const response = await fetchWithTimeout(
			`${LEADERBOARD_API_BASE}/leaderboard?limit=${limit}&offset=${offset}`,
			{ headers: { 'User-Agent': userAgent } }
		);
		if (!response.ok) {
			logger.warn('Leaderboard standing: list read failed', 'Leaderboard', {
				status: response.status,
			});
			return null;
		}
		const body = (await response.json()) as { entries?: LeaderboardEntry[]; total?: number };
		return {
			entries: Array.isArray(body.entries) ? body.entries : [],
			total: typeof body.total === 'number' ? body.total : 0,
		};
	} catch (error) {
		// Offline, a timeout, or a body that is not JSON: the rank still stands alone.
		logger.warn('Leaderboard standing: list read failed', 'Leaderboard', {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

async function loadStanding(
	credentials: LeaderboardCredentials,
	userAgent: string
): Promise<StandingRead> {
	const sync = await syncLeaderboardStats(credentials, userAgent);
	if (!sync.success) {
		return failure(
			syncFailureReason(sync.errorCode),
			sync.error || 'The leaderboard did not answer'
		);
	}
	if (!sync.found || !sync.data) {
		return failure('not-found', sync.message || 'No leaderboard entry yet');
	}
	const { displayName, cumulativeTimeMs, ranking } = sync.data;
	const own = readLeaderboardRank(ranking?.cumulative);
	if (!own) return failure('unavailable', 'The leaderboard did not report a rank');
	const self = { displayName, cumulativeTimeMs, ...own };
	const list = await fetchStandingWindow(own.rank, userAgent);
	return {
		response: {
			success: true,
			standing: {
				...locateLeaderboardStanding(self, list?.entries ?? [], list?.total ?? 0),
				longestRun: readLeaderboardRank(ranking?.longestRun),
				movement: null,
			},
		},
		complete: list !== null,
	};
}

/**
 * The movement since the last visit, recorded as this read. Only for a rank
 * taken from the public list: the rank `sync` reports alone can be off by the
 * banned entries above the user, which would read as a move.
 */
async function withMovement(
	read: StandingRead,
	email: string
): Promise<LeaderboardStandingResponse> {
	if (!read.complete || !read.response.success) return read.response;
	const { standing } = read.response;
	try {
		const movement = await recordStandingVisit(email, standing.rank);
		return { success: true, standing: { ...standing, movement } };
	} catch (error) {
		// The file could not be written (a full disk, a read-only data directory):
		// the standing itself is still good.
		void captureException(error, { operation: 'leaderboard:recordStandingVisit' });
		return read.response;
	}
}

/**
 * The registered conductor's standing. Never rejects, and makes no request for
 * an install that has not finished registering.
 */
export async function readLeaderboardStanding({
	registration,
	userAgent,
}: LeaderboardStandingRequest): Promise<LeaderboardStandingResponse> {
	const credentials = readLeaderboardCredentials(registration);
	if (!credentials) {
		return {
			success: false,
			reason: 'not-registered',
			error: 'This install is not registered on the leaderboard',
		};
	}
	// Keyed by the token too: a new registration must not read the old one's answer.
	const key = `${credentials.email}\n${credentials.authToken}`;
	const read = await standingCache.get(key, () => loadStanding(credentials, userAgent));
	return withMovement(read, credentials.email);
}

/** Forget the kept answer (tests). */
export function clearLeaderboardStandingCache(): void {
	standingCache.clear();
}
