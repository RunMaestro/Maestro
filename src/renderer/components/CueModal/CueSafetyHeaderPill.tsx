/**
 * CueSafetyHeaderPill - Persistent safety posture pill mounted in CueModalHeader.
 *
 * Communicates three crisp states at a glance without modal clutter:
 * 1. Pending runtime escalations or SusFactor fail-open -> high-visibility error pill
 * 2. Active waivers/overrides -> amber warning pill with live shortest remaining TTL
 * 3. Safe defaults (0 overrides, 0 pending) -> calm preset pill
 */

import { memo, useMemo } from 'react';
import { AlertOctagon, AlertTriangle, Shield, ShieldAlert } from 'lucide-react';
import type {
	CuePendingEscalationSummary,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import { summarizeCueScreen, type CueScreenStatus } from '../../../shared/cue/screen-status';
import type { Theme } from '../../types';
import { formatRemainingTtl } from './policy/policyUiHelpers';

export interface CueSafetyHeaderPillProps {
	theme: Theme;
	presetLabel: string;
	waivers: CueWaiverRecord[];
	escalations: CuePendingEscalationSummary[];
	nowMs: number;
	/**
	 * Fail-open while SusFactor is in force (`isSusFactorFailOpen`) and not yet accepted: once
	 * the user accepts the risk, the pill goes.
	 */
	susFactorFailOpen?: boolean;
	/** The screen outside events go through now, for the preset pill's tooltip. */
	screenStatus?: CueScreenStatus | null;
	onOpenSafety: () => void;
	onOpenEscalations: () => void;
}

function CueSafetyHeaderPillInner({
	theme,
	presetLabel,
	waivers,
	escalations,
	nowMs,
	susFactorFailOpen = false,
	screenStatus,
	onOpenSafety,
	onOpenEscalations,
}: CueSafetyHeaderPillProps) {
	const pendingEscalations = useMemo(
		() => escalations.filter((e) => e.status === 'pending'),
		[escalations]
	);

	const activeWaivers = useMemo(
		() =>
			waivers.filter((w) => w.revokedAt === null && (w.expiresAt === null || w.expiresAt > nowMs)),
		[waivers, nowMs]
	);

	const shortestExpiry = useMemo(() => {
		let minExp: number | null = null;
		for (const waiver of activeWaivers) {
			if (waiver.expiresAt !== null && (minExp === null || waiver.expiresAt < minExp)) {
				minExp = waiver.expiresAt;
			}
		}
		return minExp;
	}, [activeWaivers]);

	const shortestTtlLabel = useMemo(
		() => (shortestExpiry !== null ? formatRemainingTtl(shortestExpiry, nowMs) : null),
		[shortestExpiry, nowMs]
	);

	return (
		<div className="flex items-center gap-1.5" data-testid="cue-safety-header-pills">
			{/* Preset / Active Overrides pill -> jumps to Safety tab */}
			{activeWaivers.length > 0 ? (
				<button
					type="button"
					onClick={onOpenSafety}
					className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors hover:opacity-90 cursor-pointer"
					style={{
						backgroundColor: `${theme.colors.warning}15`,
						borderColor: `${theme.colors.warning}60`,
						color: theme.colors.warning,
						fontVariantNumeric: 'tabular-nums',
					}}
					title={`${activeWaivers.length} active safety ${activeWaivers.length === 1 ? 'override' : 'overrides'} (${presetLabel} preset). Click to inspect or revoke.`}
					data-testid="cue-safety-overrides-pill"
				>
					<ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span>
						{activeWaivers.length} Active {activeWaivers.length === 1 ? 'Override' : 'Overrides'}
						{shortestTtlLabel ? ` · ${shortestTtlLabel}` : ''}
					</span>
				</button>
			) : (
				<button
					type="button"
					onClick={onOpenSafety}
					className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors hover:opacity-90 cursor-pointer"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					title={`Safety preset: ${presetLabel}. All boundaries at safe defaults.${screenStatus ? ` Outside events: ${summarizeCueScreen(screenStatus).value.toLowerCase()}.` : ''}`}
					data-testid="cue-safety-preset-pill"
				>
					<Shield className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span>{presetLabel}</span>
				</button>
			)}

			{/* Pending runtime escalations pill -> opens Escalation Drawer */}
			{pendingEscalations.length > 0 && (
				<button
					type="button"
					onClick={onOpenEscalations}
					className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold border transition-colors hover:opacity-90 cursor-pointer"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
						color: theme.colors.error,
						fontVariantNumeric: 'tabular-nums',
					}}
					title={`${pendingEscalations.length} pending Cue escalation${pendingEscalations.length === 1 ? '' : 's'} awaiting decision`}
					data-testid="cue-safety-pending-pill"
				>
					<AlertOctagon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span>{pendingEscalations.length} Pending</span>
				</button>
			)}

			{/* Loud SusFactor fail-open indicator when no pending escalation badge already dominates */}
			{susFactorFailOpen && pendingEscalations.length === 0 && (
				<button
					type="button"
					onClick={onOpenSafety}
					className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold border transition-colors hover:opacity-90 cursor-pointer"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
						color: theme.colors.error,
					}}
					title="SusFactor fail-open is active. Click to review in Safety."
					data-testid="cue-safety-failopen-pill"
				>
					<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span>SusFactor Fail-Open</span>
				</button>
			)}
		</div>
	);
}

export const CueSafetyHeaderPill = memo(CueSafetyHeaderPillInner);
