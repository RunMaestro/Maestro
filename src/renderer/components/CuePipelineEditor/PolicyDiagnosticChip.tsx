/**
 * PolicyDiagnosticChip - the Pipeline Graph's safety-check summary, as one chip
 * in the toolbar instead of a full-width banner.
 *
 * Powered by `cuePolicy:evaluateConfig`:
 * - Renders nothing when there are 0 findings and no error (zero chrome).
 * - The chip shows Tier 0 (Floor), Tier 2/3 (Risk / Critical), and Tier 1
 *   (Guardrail) counts. Clicking it opens a popover over the canvas with one row
 *   per finding, so the canvas never moves.
 * - The popover carries the node-jump buttons, 1-click safe fixes, and
 *   `Review All` for the findings that need consent before a save.
 * - A failed check is fail-closed (Save is disabled), so it shows as a red chip
 *   with the error and a Retry.
 */

import { memo, useCallback, useMemo, useRef, useState } from 'react';
import {
	AlertOctagon,
	ChevronDown,
	RefreshCw,
	ShieldAlert,
	ShieldOff,
	SlidersHorizontal,
	Wrench,
} from 'lucide-react';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useClickOutside } from '../../hooks/ui/useClickOutside';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { CuePolicyTierBadge } from '../CueModal/shared';

export interface PolicyDiagnosticChipProps {
	theme: Theme;
	violations: CuePolicyViolation[];
	checking?: boolean;
	error?: string | null;
	onRetry?: () => void;
	/** Jump to the node THIS violation points at (several can share a `nodeKey`). */
	onSelectNode?: (violation: CuePolicyViolation) => void;
	onApplySafeFix?: (violation: CuePolicyViolation) => void;
	canApplySafeFix?: (violation: CuePolicyViolation) => boolean;
	onReviewElevated?: () => void;
}

/** Owns Escape while the popover is open, so the key closes it and not the Cue modal. */
function PopoverEscapeLayer({ onEscape }: { onEscape: () => void }) {
	useModalLayer(MODAL_PRIORITIES.CUE_POLICY_DIAGNOSTICS, undefined, onEscape, {
		focusTrap: 'none',
		blocksLowerLayers: false,
		capturesFocus: false,
	});
	return null;
}

function PolicyDiagnosticChipInner({
	theme,
	violations,
	checking = false,
	error = null,
	onRetry,
	onSelectNode,
	onApplySafeFix,
	canApplySafeFix,
	onReviewElevated,
}: PolicyDiagnosticChipProps) {
	const [open, setOpen] = useState(false);
	const chipRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => setOpen(false), []);
	useClickOutside<HTMLElement>([popoverRef, chipRef], close, open);

	const counts = useMemo(() => {
		let floors = 0;
		let criticals = 0;
		let risks = 0;
		let guardrails = 0;
		for (const v of violations) {
			if (v.tier === 0) floors += 1;
			else if (v.tier === 3) criticals += 1;
			else if (v.tier === 2) risks += 1;
			else guardrails += 1;
		}
		return { floors, criticals, risks, guardrails };
	}, [violations]);

	if (error) {
		return (
			<div
				role="alert"
				className="flex items-center gap-1.5 px-2 py-1 rounded text-xs border min-w-0"
				style={{
					backgroundColor: `${theme.colors.error}15`,
					borderColor: `${theme.colors.error}60`,
					color: theme.colors.error,
				}}
				title={error}
				data-testid="policy-diagnostic-chip-error"
			>
				<ShieldOff size={12} className="shrink-0" aria-hidden="true" />
				<span className="truncate max-w-[260px]">Could not verify safety rules: {error}</span>
				{onRetry && (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-medium shrink-0 cursor-pointer"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
					>
						<RefreshCw size={11} />
						Retry
					</button>
				)}
			</div>
		);
	}

	if (violations.length === 0) return null;

	const hasBlocking = counts.floors > 0 || counts.criticals > 0;
	const accent = hasBlocking ? theme.colors.error : theme.colors.warning;
	const elevatedCount = counts.risks + counts.criticals;

	return (
		<div className="relative" style={{ zIndex: 20 }}>
			<button
				ref={chipRef}
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				aria-haspopup="dialog"
				className="flex items-center gap-2 px-2 py-1 rounded text-xs font-medium cursor-pointer"
				style={{
					backgroundColor: open ? `${accent}20` : 'transparent',
					border: `1px solid ${accent}70`,
					color: accent,
					transition: 'all 0.15s',
				}}
				title="Safety check for this pipeline configuration. Click for details."
				data-testid="policy-diagnostic-chip"
			>
				{counts.floors > 0 && (
					<span className="inline-flex items-center gap-1 tabular-nums">
						<ShieldOff size={12} aria-hidden="true" />
						{counts.floors} {counts.floors === 1 ? 'Floor' : 'Floors'}
					</span>
				)}
				{counts.criticals > 0 && (
					<span className="inline-flex items-center gap-1 tabular-nums">
						<AlertOctagon size={12} aria-hidden="true" />
						{counts.criticals} Critical
					</span>
				)}
				{counts.risks > 0 && (
					<span className="inline-flex items-center gap-1 tabular-nums">
						<ShieldAlert size={12} aria-hidden="true" />
						{counts.risks} {counts.risks === 1 ? 'Risk' : 'Risks'}
					</span>
				)}
				{counts.guardrails > 0 && (
					<span
						className="inline-flex items-center gap-1 tabular-nums"
						style={{ color: hasBlocking || counts.risks > 0 ? theme.colors.textDim : accent }}
					>
						<SlidersHorizontal size={12} aria-hidden="true" />
						{counts.guardrails} {counts.guardrails === 1 ? 'Guardrail' : 'Guardrails'}
					</span>
				)}
				{checking && (
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						Checking...
					</span>
				)}
				<ChevronDown
					size={12}
					aria-hidden="true"
					style={{
						color: theme.colors.textDim,
						transform: open ? 'rotate(180deg)' : undefined,
						transition: 'transform 0.15s',
					}}
				/>
			</button>

			{open && (
				<>
					<PopoverEscapeLayer onEscape={close} />
					<div
						ref={popoverRef}
						role="dialog"
						aria-label="Safety check findings"
						className="absolute top-full left-0 mt-1 rounded-md flex flex-col overflow-hidden text-xs"
						style={{ ...elevatedSurfaceStyle(theme), width: 560, maxWidth: '70vw' }}
						data-testid="policy-diagnostic-popover"
					>
						<div
							className="px-3 py-2 flex items-center justify-between gap-3 border-b"
							style={{ borderColor: theme.colors.border }}
						>
							<div className="min-w-0">
								<div className="font-semibold" style={{ color: theme.colors.textMain }}>
									Safety check
								</div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									{counts.floors > 0
										? 'A hard floor blocks saving until it is fixed.'
										: elevatedCount > 0
											? 'Risks need your consent before this configuration saves.'
											: 'Guardrails are advisory. Nothing here blocks a save.'}
								</div>
							</div>
							{elevatedCount > 0 && onReviewElevated && (
								<button
									type="button"
									onClick={() => {
										close();
										onReviewElevated();
									}}
									className="px-2 py-1 rounded border text-2xs font-medium shrink-0 cursor-pointer"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: `${accent}60`,
										color: accent,
									}}
									data-testid="policy-bar-review-all"
								>
									Review All ({elevatedCount})
								</button>
							)}
						</div>

						<div
							className="p-2 space-y-1.5 max-h-72 overflow-y-auto select-text"
							data-testid="policy-diagnostic-list"
						>
							{violations.map((v, idx) => {
								return (
									<div
										key={`${v.policyId}:${v.nodeKey ?? idx}:${v.message}`}
										className="rounded px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 border"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
										}}
									>
										<div className="min-w-0 flex-1 space-y-0.5">
											<div className="flex flex-wrap items-center gap-1.5">
												<CuePolicyTierBadge tier={v.tier} theme={theme} showIcon={false} />
												<span
													className="font-mono text-2xs"
													style={{ color: theme.colors.textDim }}
												>
													{v.policyId}
												</span>
											</div>
											<div style={{ color: theme.colors.textMain }}>{v.message}</div>
										</div>

										<div className="flex items-center gap-1.5 shrink-0 select-none">
											{v.nodeKey && onSelectNode && (
												<button
													type="button"
													onClick={() => {
														close();
														onSelectNode(v);
													}}
													className="px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
													style={{
														backgroundColor: theme.colors.bgActivity,
														borderColor: theme.colors.border,
														color: theme.colors.textMain,
													}}
												>
													Jump to Node
												</button>
											)}
											{v.safeFix && onApplySafeFix && (!canApplySafeFix || canApplySafeFix(v)) && (
												<button
													type="button"
													onClick={() => onApplySafeFix(v)}
													className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
													style={{
														backgroundColor: `${theme.colors.success}15`,
														borderColor: `${theme.colors.success}50`,
														color: theme.colors.success,
													}}
												>
													<Wrench className="w-3 h-3" />
													{v.safeFix.label}
												</button>
											)}
										</div>
									</div>
								);
							})}
						</div>
					</div>
				</>
			)}
		</div>
	);
}

export const PolicyDiagnosticChip = memo(PolicyDiagnosticChipInner);
