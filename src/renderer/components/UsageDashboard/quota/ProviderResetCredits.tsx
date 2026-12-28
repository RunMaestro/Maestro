/**
 * ProviderResetCredits + useResetCreditRedemption - shared scaffolding for
 * `ClaudeResetGrants` and `CodexResetCredits`:
 *   - 60-second clock tick so lapsed grants/credits stop claiming to be live
 *     when a dashboard stays open across midnight
 *   - Irreversible-claim confirmation dialog + async redeem + toast feedback
 *   - Empty-state fallback copy when snapshot counts report inventory but the
 *     detail list is empty or unavailable
 */

import { memo, useCallback, useEffect, useState } from 'react';
import type { Theme } from '../../../types';
import { useModalStore } from '../../../stores/modalStore';
import { notifyToast } from '../../../stores/notificationStore';
import { ResetCreditsSection, type ResetCreditRow } from './ResetCreditsSection';

export interface ResetRedeemResult {
	attempted: boolean;
	ok: boolean;
	message?: string;
}

export interface ResetRedeemConfirmOptions<TResult extends ResetRedeemResult> {
	confirmTitle: string;
	confirmMessage: string;
	redeem: () => Promise<TResult>;
	successTitle: string;
	formatSuccessMessage: (result: TResult) => string;
	fallbackFailureMessage: string;
}

/**
 * Re-derives `Date.now()` once per minute while `enabled` is true so expiry
 * labels rendered at day resolution update if left open past midnight.
 */
export function useResetCreditClock(enabled: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!enabled) return;
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [enabled]);
	return now;
}

/**
 * Returns a callback that opens a destructive confirmation modal, invokes the
 * provider's `redeem` action on confirm, and publishes a green/red toast.
 */
export function useResetCreditRedemption() {
	return useCallback(
		<TResult extends ResetRedeemResult>({
			confirmTitle,
			confirmMessage,
			redeem,
			successTitle,
			formatSuccessMessage,
			fallbackFailureMessage,
		}: ResetRedeemConfirmOptions<TResult>) => {
			useModalStore.getState().openModal('confirm', {
				title: confirmTitle,
				message: confirmMessage,
				destructive: true,
				onConfirm: () => {
					void redeem().then((result) => {
						if (!result.attempted) return;
						notifyToast(
							result.ok
								? {
										color: 'green',
										title: successTitle,
										message: formatSuccessMessage(result),
									}
								: {
										color: 'red',
										title: 'Reset failed',
										message: result.message ?? fallbackFailureMessage,
										dismissible: true,
									}
						);
					});
				},
			});
		},
		[]
	);
}

export interface ProviderResetCreditsProps {
	hasAnything: boolean;
	available: number;
	snapshotAvailable: number;
	hasEntry: boolean;
	countNote?: string;
	error?: string;
	loading: boolean;
	rows: ResetCreditRow[];
	redeeming: boolean;
	onRedeem: (row: ResetCreditRow) => void;
	/** Copy shown when `hasEntry` is true, `rows` is empty, and `snapshotAvailable > 0`. */
	noUsableMessage: string;
	theme: Theme;
	testIdPrefix: string;
}

export const ProviderResetCredits = memo(function ProviderResetCredits({
	hasAnything,
	available,
	snapshotAvailable,
	hasEntry,
	countNote,
	error,
	loading,
	rows,
	redeeming,
	onRedeem,
	noUsableMessage,
	theme,
	testIdPrefix,
}: ProviderResetCreditsProps) {
	if (!hasAnything) return null;

	const emptyMessage =
		snapshotAvailable > 0 && !loading
			? hasEntry
				? noUsableMessage
				: `${snapshotAvailable} reset${snapshotAvailable === 1 ? '' : 's'} reported, details unavailable.`
			: undefined;

	return (
		<ResetCreditsSection
			available={available}
			countNote={countNote}
			error={error}
			loading={loading && !hasEntry}
			rows={rows}
			redeeming={redeeming}
			onRedeem={onRedeem}
			emptyMessage={emptyMessage}
			theme={theme}
			testIdPrefix={testIdPrefix}
		/>
	);
});
