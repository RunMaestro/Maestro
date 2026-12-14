/**
 * ClaudeResetGrants - the usage-limit resets one Claude account holds, and the
 * button that claims one. The Claude twin of `CodexResetCredits`, drawn by the
 * same `ProviderResetCredits` / `ResetCreditsSection`.
 */

import { memo, useCallback, useEffect, useMemo } from 'react';

import type { Theme } from '../../../types';
import type {
	ClaudeResetGrant,
	ClaudeResetGrantCounts,
} from '../../../../shared/claudeResetGrants';
import {
	countClaudeResetGrants,
	describeClaudeGrantSpend,
	listedClaudeResetGrants,
} from '../../../../shared/claudeResetGrants';
import { describeCreditExpiry } from '../../../../shared/codexResetCredits';
import { useClaudeResetGrantsStore } from '../../../stores/claudeResetGrantsStore';
import type { ResetCreditRow } from './ResetCreditsSection';
import {
	ProviderResetCredits,
	useResetCreditClock,
	useResetCreditRedemption,
} from './ProviderResetCredits';

const MAX_FAILED_READ_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [2_000, 5_000] as const;

interface ClaudeResetGrantsProps {
	/** Canonical CLAUDE_CONFIG_DIR this list belongs to. */
	configDirKey: string;
	/** Short display name for the account, used in confirmation copy. */
	accountLabel: string;
	/** Counts from the usage snapshot, available before the list is read. */
	snapshotCounts: ClaudeResetGrantCounts | undefined;
	/** `snapshot.sampledAt` stamp used to reload details when a new sample lands. */
	snapshotSampledAt?: string;
	theme: Theme;
	testIdPrefix: string;
}

/** What a grant clears, in the user's words. */
function describeGrantScope(grant: ClaudeResetGrant): string {
	switch (grant.type) {
		case 'session':
			return 'Clears the session limit';
		case 'weekly':
			return 'Clears the weekly limit';
		case 'full':
			return 'Clears all limits';
		default:
			return 'Clears a usage limit';
	}
}

export const ClaudeResetGrants = memo(function ClaudeResetGrants({
	configDirKey,
	accountLabel,
	snapshotCounts,
	snapshotSampledAt,
	theme,
	testIdPrefix,
}: ClaudeResetGrantsProps) {
	const entry = useClaudeResetGrantsStore((s) => s.entries[configDirKey]);
	const loading = useClaudeResetGrantsStore((s) => !!s.loading[configDirKey]);
	const redeeming = useClaudeResetGrantsStore((s) => !!s.redeeming[configDirKey]);
	const load = useClaudeResetGrantsStore((s) => s.load);
	const confirmRedeem = useResetCreditRedemption();

	const snapshotAvailable = snapshotCounts?.available ?? 0;
	const grants = useMemo(() => listedClaudeResetGrants(entry?.detail), [entry?.detail]);
	const hasAnything = snapshotAvailable > 0 || grants.length > 0;
	const now = useResetCreditClock(hasAnything);

	useEffect(() => {
		if (loading) return;
		if (snapshotAvailable <= 0 && !entry) return;
		const isNewSample =
			snapshotSampledAt !== undefined && entry?.loadedForSampleAt !== snapshotSampledAt;
		if (!entry || isNewSample) {
			void load(configDirKey, snapshotSampledAt);
			return;
		}
		if (snapshotAvailable <= 0 && !entry.error) return;
		const failures = entry.consecutiveFailures ?? 0;
		if (entry.error && failures < MAX_FAILED_READ_ATTEMPTS) {
			const delayMs =
				RETRY_BACKOFF_MS[Math.min(failures - 1, RETRY_BACKOFF_MS.length - 1)] ?? 2_000;
			const timer = setTimeout(() => {
				void load(configDirKey, snapshotSampledAt);
			}, delayMs);
			return () => clearTimeout(timer);
		}
	}, [snapshotAvailable, snapshotSampledAt, entry, loading, load, configDirKey]);

	const handleRedeem = useCallback(
		(grant: ClaudeResetGrant) => {
			const spend = describeClaudeGrantSpend(grant, Date.now(), entry?.detail.cooldownUntil);
			if (!spend.canSpend) return;
			confirmRedeem({
				confirmTitle: 'Use usage reset',
				confirmMessage:
					spend.verdict === 'wasteful'
						? `${spend.reason} Use "${grant.label}" on ${accountLabel} anyway? This cannot be undone.`
						: `Use "${grant.label}" on ${accountLabel}? ${describeGrantScope(grant)} now and cannot be undone.`,
				redeem: () => useClaudeResetGrantsStore.getState().redeem(configDirKey, grant.id),
				successTitle: 'Usage limit reset',
				formatSuccessMessage: (result) =>
					`${accountLabel}: ${result.message ?? 'Usage limit reset.'}`,
				fallbackFailureMessage: 'Claude applied no reset.',
			});
		},
		[accountLabel, configDirKey, confirmRedeem, entry?.detail.cooldownUntil]
	);

	const counts = entry ? countClaudeResetGrants(entry.detail, now) : undefined;
	const available = counts ? counts.available : snapshotAvailable;
	const usableNow = counts ? counts.usableNow : (snapshotCounts?.usableNow ?? available);

	const rows: ResetCreditRow[] = grants.map((grant) => {
		const spend = describeClaudeGrantSpend(grant, now, entry?.detail.cooldownUntil);
		const left = grant.resetsLeft > 1 ? ` · ${grant.resetsLeft} left` : '';
		return {
			id: grant.id,
			title: grant.label,
			subtitle: `${describeGrantScope(grant)} · ${describeCreditExpiry({ expiresAt: grant.endsAt }, now)}${left}`,
			buttonTitle: spend.reason,
			disabled: !spend.canSpend,
		};
	});
	const byId = new Map(grants.map((g) => [g.id, g]));

	return (
		<ProviderResetCredits
			hasAnything={hasAnything}
			available={available}
			snapshotAvailable={snapshotAvailable}
			hasEntry={Boolean(entry)}
			countNote={usableNow < available ? ` · ${usableNow} usable now` : undefined}
			error={entry?.error}
			loading={loading}
			rows={rows}
			redeeming={redeeming}
			onRedeem={(row) => {
				const grant = byId.get(row.id);
				if (grant) handleRedeem(grant);
			}}
			noUsableMessage="No usable resets on this account right now."
			theme={theme}
			testIdPrefix={testIdPrefix}
		/>
	);
});
