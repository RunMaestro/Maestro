/**
 * CodexResetCredits - the reset credits one Codex account holds, and the button
 * that spends one. Drawn by `ProviderResetCredits` / `ResetCreditsSection`.
 */

import { memo, useCallback, useEffect, useMemo } from 'react';

import type { Theme } from '../../../types';
import type { CodexResetCreditCounts } from '../../../../shared/codexResetCredits';
import {
	describeCreditSpend,
	describeCreditExpiry,
	spendableCredits,
} from '../../../../shared/codexResetCredits';
import { useCodexResetCreditsStore } from '../../../stores/codexResetCreditsStore';
import type { ResetCreditRow } from './ResetCreditsSection';
import {
	ProviderResetCredits,
	useResetCreditClock,
	useResetCreditRedemption,
} from './ProviderResetCredits';

interface CodexResetCreditsProps {
	/** Canonical CODEX_HOME this list belongs to. */
	codexHomeKey: string;
	/** Short display name for the account, used in confirmation copy. */
	accountLabel: string;
	/** Counts from the usage snapshot, available before the list is read. */
	snapshotCounts: CodexResetCreditCounts | undefined;
	theme: Theme;
	testIdPrefix: string;
}

export const CodexResetCredits = memo(function CodexResetCredits({
	codexHomeKey,
	accountLabel,
	snapshotCounts,
	theme,
	testIdPrefix,
}: CodexResetCreditsProps) {
	const entry = useCodexResetCreditsStore((s) => s.entries[codexHomeKey]);
	const loading = useCodexResetCreditsStore((s) => !!s.loading[codexHomeKey]);
	const redeeming = useCodexResetCreditsStore((s) => !!s.redeeming[codexHomeKey]);
	const load = useCodexResetCreditsStore((s) => s.load);
	const confirmRedeem = useResetCreditRedemption();

	const snapshotAvailable = snapshotCounts?.available ?? 0;
	const hasAnything = snapshotAvailable > 0 || (entry?.credits.length ?? 0) > 0;
	const now = useResetCreditClock(hasAnything);

	useEffect(() => {
		if (snapshotAvailable > 0 && !entry && !loading) {
			void load(codexHomeKey);
		}
	}, [snapshotAvailable, entry, loading, load, codexHomeKey]);

	const counts: CodexResetCreditCounts = entry?.counts ?? snapshotCounts ?? { available: 0 };
	const credits = useMemo(() => spendableCredits(entry?.credits ?? []), [entry?.credits]);
	const spend = useMemo(
		() => describeCreditSpend(counts, entry?.credits ?? []),
		[counts, entry?.credits]
	);

	const handleRedeem = useCallback(
		(creditId: string, title: string) => {
			confirmRedeem({
				confirmTitle: 'Redeem reset credit',
				confirmMessage:
					spend.verdict === 'wasteful'
						? `${spend.reason} Redeem "${title}" on ${accountLabel} anyway? This cannot be undone.`
						: `Redeem "${title}" on ${accountLabel}? This reopens the account's usage windows now and cannot be undone.`,
				redeem: () => useCodexResetCreditsStore.getState().redeem(codexHomeKey, creditId),
				successTitle: 'Usage limits reset',
				formatSuccessMessage: (result) =>
					`${accountLabel}: ${result.windowsReset} ${
						result.windowsReset === 1 ? 'window' : 'windows'
					} reopened.`,
				fallbackFailureMessage: 'Codex redeemed no usage windows.',
			});
		},
		[accountLabel, codexHomeKey, confirmRedeem, spend]
	);

	const rows: ResetCreditRow[] = credits.map((credit) => ({
		id: credit.id,
		title: credit.title ?? 'Usage reset',
		subtitle: `${describeCreditExpiry(credit, now)}${credit.grantedBy ? ` · from ${credit.grantedBy}` : ''}`,
		buttonTitle: spend.reason,
	}));

	return (
		<ProviderResetCredits
			hasAnything={hasAnything}
			available={counts.available}
			snapshotAvailable={snapshotAvailable}
			hasEntry={Boolean(entry)}
			countNote={
				counts.applicable !== undefined && counts.applicable < counts.available
					? ` · ${counts.applicable} would take effect now`
					: undefined
			}
			error={entry?.error}
			loading={loading}
			rows={rows}
			redeeming={redeeming}
			onRedeem={(row) => handleRedeem(row.id, row.title)}
			noUsableMessage="No redeemable resets on this account right now."
			theme={theme}
			testIdPrefix={testIdPrefix}
		/>
	);
});
