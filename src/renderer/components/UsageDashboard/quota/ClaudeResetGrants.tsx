/**
 * ClaudeResetGrants - the usage-limit resets one Claude account holds, and the
 * button that claims one. The Claude twin of `CodexResetCredits`, drawn by the
 * same `ResetCreditsSection`.
 *
 * Renders under the account's bars in the Anthropic Usage tab. The grant COUNT
 * rides the usage snapshot when it was read from the OAuth endpoint, so the
 * full list is fetched lazily, only for accounts that hold something. A
 * snapshot from the `/usage` probe carries no count (the screen never shows
 * grants), and this draws nothing for it.
 *
 * Every claim confirms: a grant is finite and the claim cannot be undone. The
 * per-grant verdict (`describeClaudeGrantSpend`) decides whether the button is
 * live, what its tooltip says, and whether the dialog warns that nothing would
 * change.
 */

import { memo, useCallback, useEffect, useMemo, useState } from 'react';

import type { Theme } from '../../../types';
import type {
	ClaudeResetGrant,
	ClaudeResetGrantCounts,
} from '../../../../shared/claudeResetGrants';
import {
	describeClaudeGrantSpend,
	listedClaudeResetGrants,
} from '../../../../shared/claudeResetGrants';
import { describeCreditExpiry } from '../../../../shared/codexResetCredits';
import { useClaudeResetGrantsStore } from '../../../stores/claudeResetGrantsStore';
import { useModalStore } from '../../../stores/modalStore';
import { notifyToast } from '../../../stores/notificationStore';
import { ResetCreditsSection, type ResetCreditRow } from './ResetCreditsSection';

interface ClaudeResetGrantsProps {
	/** Canonical CLAUDE_CONFIG_DIR this list belongs to. */
	configDirKey: string;
	/** Short display name for the account, used in confirmation copy. */
	accountLabel: string;
	/** Counts from the usage snapshot, available before the list is read. */
	snapshotCounts: ClaudeResetGrantCounts | undefined;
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
	theme,
	testIdPrefix,
}: ClaudeResetGrantsProps) {
	const entry = useClaudeResetGrantsStore((s) => s.entries[configDirKey]);
	const loading = useClaudeResetGrantsStore((s) => !!s.loading[configDirKey]);
	const redeeming = useClaudeResetGrantsStore((s) => !!s.redeeming[configDirKey]);
	const load = useClaudeResetGrantsStore((s) => s.load);
	const [now, setNow] = useState(() => Date.now());

	const snapshotAvailable = snapshotCounts?.available ?? 0;
	const grants = useMemo(() => listedClaudeResetGrants(entry?.detail), [entry?.detail]);
	const hasAnything = snapshotAvailable > 0 || grants.length > 0;

	useEffect(() => {
		if (snapshotAvailable > 0 && !entry && !loading) {
			void load(configDirKey);
		}
	}, [snapshotAvailable, entry, loading, load, configDirKey]);

	// Lapse dates render at day resolution; a per-minute tick only keeps a
	// dashboard left open past midnight from calling a lapsed grant live.
	useEffect(() => {
		if (!hasAnything) return;
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [hasAnything]);

	const handleRedeem = useCallback(
		(grant: ClaudeResetGrant) => {
			const spend = describeClaudeGrantSpend(grant, Date.now(), entry?.detail.cooldownUntil);
			if (!spend.canSpend) return;
			useModalStore.getState().openModal('confirm', {
				title: 'Use usage reset',
				message:
					spend.verdict === 'wasteful'
						? `${spend.reason} Use "${grant.label}" on ${accountLabel} anyway? This cannot be undone.`
						: `Use "${grant.label}" on ${accountLabel}? ${describeGrantScope(grant)} now and cannot be undone.`,
				destructive: true,
				onConfirm: () => {
					void useClaudeResetGrantsStore
						.getState()
						.redeem(configDirKey, grant.id)
						.then((result) => {
							if (!result.attempted) return;
							notifyToast(
								result.ok
									? {
											color: 'green',
											title: 'Usage limit reset',
											message: `${accountLabel}: ${result.message ?? 'Usage limit reset.'}`,
										}
									: {
											color: 'red',
											title: 'Reset failed',
											message: result.message ?? 'Claude applied no reset.',
											dismissible: true,
										}
							);
						});
				},
			});
		},
		[accountLabel, configDirKey, entry?.detail.cooldownUntil]
	);

	if (!hasAnything) return null;

	const available = entry ? grants.reduce((sum, g) => sum + g.resetsLeft, 0) : snapshotAvailable;
	const usableNow = entry
		? grants
				.filter((g) => describeClaudeGrantSpend(g, now, entry.detail.cooldownUntil).canSpend)
				.reduce((sum, g) => sum + g.resetsLeft, 0)
		: (snapshotCounts?.usableNow ?? available);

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
		<ResetCreditsSection
			available={available}
			countNote={usableNow < available ? ` · ${usableNow} usable now` : undefined}
			error={entry?.error}
			loading={loading && !entry}
			rows={rows}
			redeeming={redeeming}
			onRedeem={(row) => {
				const grant = byId.get(row.id);
				if (grant) handleRedeem(grant);
			}}
			emptyMessage={
				snapshotAvailable > 0 && !loading
					? entry
						? 'No usable resets on this account right now.'
						: `${snapshotAvailable} reset${snapshotAvailable === 1 ? '' : 's'} reported, details unavailable.`
					: undefined
			}
			theme={theme}
			testIdPrefix={testIdPrefix}
		/>
	);
});
