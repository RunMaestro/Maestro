/**
 * claudeResetGrantsStore - the renderer's view of each Claude account's reset
 * grants, and the one path that spends one. The Claude twin of
 * `codexResetCreditsStore`, holding the same three rules:
 *
 *  1. **One claim at a time, per account.** `redeeming` is keyed by config dir
 *     and is checked and set in the same synchronous tick before any await, so
 *     a double-click or a second window cannot land two claims.
 *
 *  2. **The idempotency key belongs to the SPEND.** Minted once per committed
 *     claim, so a retry of that claim cannot cost a second reset.
 *
 *  3. **A successful claim invalidates the usage bars.** Main re-samples before
 *     answering; this re-reads both stores afterwards, then keeps re-sampling
 *     on a short backoff until the bars drop (`createPostResetResampler`).
 */

import { create } from 'zustand';

import {
	nextClaudeGrantToSpend,
	type ClaudeResetGrantConsumeResult,
	type ClaudeResetGrantsDetail,
} from '../../shared/claudeResetGrants';
import { useClaudeUsageStore } from './claudeUsageStore';
import { createPostResetResampler, peakOfPercents } from './postResetResample';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';

const LOG_CONTEXT = '[ClaudeResetGrants]';

const postReset = createPostResetResampler({
	peakPercent: (configDirKey) => {
		const snapshot = useClaudeUsageStore.getState().snapshots[configDirKey];
		return peakOfPercents([
			snapshot?.session?.percent,
			snapshot?.weekAllModels.percent,
			snapshot?.weekSonnetOnly.percent,
		]);
	},
	sample: () => useClaudeUsageStore.getState().sample(),
	logContext: LOG_CONTEXT,
});

/** What we know about one account's grants, plus how that read went. */
export interface ClaudeResetGrantsEntry {
	detail: ClaudeResetGrantsDetail;
	/** Ready-to-render explanation when the last read failed. */
	error?: string;
	/** Epoch ms of the last successful read. */
	fetchedAt?: number;
	/** `snapshot.sampledAt` stamp this entry was loaded for (string equality, clock-independent). */
	loadedForSampleAt?: string;
	/** Consecutive failed reads for `loadedForSampleAt` (resets on success or new sample). */
	consecutiveFailures?: number;
}

interface ClaudeResetGrantsState {
	/** Keyed by canonical CLAUDE_CONFIG_DIR. */
	entries: Record<string, ClaudeResetGrantsEntry>;
	loading: Record<string, boolean>;
	/** Accounts with a claim in flight. Also the double-spend guard. */
	redeeming: Record<string, boolean>;

	/** READ one account's grants into the store. Resolves even on failure. */
	load: (configDirKey: string, sampleAt?: string) => Promise<void>;
	/**
	 * WRITE: claim a grant for one account. Omit `grantId` to spend the grant
	 * the server names next (or the soonest to lapse). Never throws.
	 */
	redeem: (
		configDirKey: string,
		grantId?: string
	) => Promise<ClaudeResetGrantConsumeResult & { attempted: boolean }>;
	__resetForTests: () => void;
}

const EMPTY_DETAIL: ClaudeResetGrantsDetail = { eligible: false, atLimit: false, grants: [] };

const initial = {
	entries: {} as Record<string, ClaudeResetGrantsEntry>,
	loading: {} as Record<string, boolean>,
	redeeming: {} as Record<string, boolean>,
};

function buildFailureEntry(
	prev: ClaudeResetGrantsEntry | undefined,
	sampleAt: string | undefined,
	error?: string
): ClaudeResetGrantsEntry {
	const isNewSample = sampleAt !== undefined && sampleAt !== prev?.loadedForSampleAt;
	return {
		// Keep what we last knew: a transient failure must not make an
		// account look like it owns nothing.
		detail: prev?.detail ?? EMPTY_DETAIL,
		error: error ?? 'Could not reach Claude to read reset grants.',
		fetchedAt: prev?.fetchedAt,
		loadedForSampleAt: sampleAt ?? prev?.loadedForSampleAt,
		consecutiveFailures: isNewSample ? 1 : (prev?.consecutiveFailures ?? 0) + 1,
	};
}

export const useClaudeResetGrantsStore = create<ClaudeResetGrantsState>((set, get) => ({
	...initial,

	load: async (configDirKey, sampleAt) => {
		if (get().loading[configDirKey]) return;
		set((s) => ({ loading: { ...s.loading, [configDirKey]: true } }));
		try {
			const result = await window.maestro.agents.getClaudeResetGrants(configDirKey);
			set((s) => {
				const prev = s.entries[configDirKey];
				return {
					entries: {
						...s.entries,
						[configDirKey]:
							result.ok && result.detail
								? {
										detail: result.detail,
										fetchedAt: Date.now(),
										loadedForSampleAt: sampleAt ?? prev?.loadedForSampleAt,
										consecutiveFailures: 0,
									}
								: buildFailureEntry(prev, sampleAt, result.error),
					},
				};
			});
		} catch (error) {
			logger.warn('Failed to read Claude reset grants', LOG_CONTEXT, { configDirKey, error });
			set((s) => ({
				entries: {
					...s.entries,
					[configDirKey]: buildFailureEntry(s.entries[configDirKey], sampleAt),
				},
			}));
		} finally {
			set((s) => ({ loading: { ...s.loading, [configDirKey]: false } }));
		}
	},

	redeem: async (configDirKey, grantId) => {
		if (get().redeeming[configDirKey]) {
			return {
				ok: false,
				result: 'error',
				cleared: [],
				attempted: false,
				message: 'A reset is already running.',
			};
		}
		const target = grantId ?? nextClaudeGrantToSpend(get().entries[configDirKey]?.detail)?.id;
		if (!target) {
			return {
				ok: false,
				result: 'unavailable',
				cleared: [],
				attempted: false,
				message: 'No usable reset on this account right now.',
			};
		}

		set((s) => ({ redeeming: { ...s.redeeming, [configDirKey]: true } }));
		const peakBefore = postReset.peakPercent(configDirKey);
		const idempotencyKey = generateId();
		try {
			const result = await window.maestro.agents.consumeClaudeResetGrant(
				configDirKey,
				target,
				idempotencyKey
			);
			// Re-read both sides regardless of outcome: a refused claim often means
			// the grant is gone, and leaving it on screen invites a dead click.
			await Promise.all([get().load(configDirKey), useClaudeUsageStore.getState().refresh()]).catch(
				() => {
					/* Cosmetic - never turn a good claim into a reported error. */
				}
			);
			if (result.ok) postReset.schedule(configDirKey, peakBefore);
			return { ...result, attempted: true };
		} catch (error) {
			logger.error('Claude reset grant claim threw', LOG_CONTEXT, error);
			return {
				ok: false,
				result: 'error',
				cleared: [],
				attempted: true,
				message: 'The reset request failed. It may or may not have been spent.',
			};
		} finally {
			set((s) => ({ redeeming: { ...s.redeeming, [configDirKey]: false } }));
		}
	},

	__resetForTests: () => {
		postReset.cancelAll();
		set({ ...initial });
	},
}));
