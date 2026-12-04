/**
 * CuePolicyFloorNotice - Shared Tier 0 Hard Floor inline notice card.
 *
 * Tier 0 policies are immutable and never open an override modal.
 * Always displays three scannable parts using `CuePolicyViolation`:
 * 1. What failed (`violation.message`)
 * 2. Why it cannot be overridden / remediation (`violation.remediation.summary`)
 * 3. Optional 1-click safe alternative button (`violation.safeFix`)
 */

import { memo } from 'react';
import { ShieldOff, Wrench } from 'lucide-react';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { Theme } from '../../../types';

export interface CuePolicyFloorNoticeProps {
	theme: Theme;
	violation: CuePolicyViolation;
	/** Called when the user clicks the 1-click safe fix button. */
	onApplySafeFix?: (violation: CuePolicyViolation) => void;
	/** Optional compact layout for narrow inline panels. */
	compact?: boolean;
	testId?: string;
}

function CuePolicyFloorNoticeInner({
	theme,
	violation,
	onApplySafeFix,
	compact = false,
	testId = 'cue-policy-floor-notice',
}: CuePolicyFloorNoticeProps) {
	return (
		<div
			role="alert"
			data-testid={testId}
			className={`rounded-md border ${compact ? 'px-2.5 py-2 space-y-1.5' : 'px-3 py-2.5 space-y-2'} text-xs`}
			style={{
				backgroundColor: `${theme.colors.error}15`,
				borderColor: `${theme.colors.error}60`,
			}}
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<ShieldOff
					className="w-3.5 h-3.5 shrink-0"
					style={{ color: theme.colors.error }}
					aria-hidden="true"
				/>
				<span
					className="px-1.5 py-0.5 rounded text-2xs font-bold uppercase tracking-wide"
					style={{
						backgroundColor: `${theme.colors.error}20`,
						color: theme.colors.error,
					}}
				>
					HARD FLOOR
				</span>
				<span
					className="font-mono text-2xs px-1.5 py-0.5 rounded"
					style={{
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textDim,
					}}
				>
					{violation.policyId}
				</span>
				<span className="text-2xs" style={{ color: theme.colors.textDim }}>
					Cannot be overridden
				</span>
			</div>

			<div className="font-medium leading-snug" style={{ color: theme.colors.textMain }}>
				{violation.message}
			</div>

			{violation.remediation.summary && (
				<div className="leading-snug" style={{ color: theme.colors.textDim }}>
					{violation.remediation.summary}
				</div>
			)}

			{violation.safeFix && onApplySafeFix && (
				<div className="pt-0.5">
					<button
						type="button"
						onClick={() => onApplySafeFix(violation)}
						className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium transition-colors hover:opacity-90 cursor-pointer"
						style={{
							backgroundColor: `${theme.colors.success}15`,
							borderColor: `${theme.colors.success}50`,
							color: theme.colors.success,
						}}
						data-testid="cue-policy-floor-safe-fix"
					>
						<Wrench className="w-3 h-3" aria-hidden="true" />
						{violation.safeFix.label}
					</button>
				</div>
			)}
		</div>
	);
}

export const CuePolicyFloorNotice = memo(CuePolicyFloorNoticeInner);
