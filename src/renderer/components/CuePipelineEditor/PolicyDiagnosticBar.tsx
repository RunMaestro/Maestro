/**
 * PolicyDiagnosticBar - 3-tier policy diagnostic summary bar for PipelineToolbar.
 *
 * Powered by `cuePolicy:evaluateConfig`:
 * - Completely hidden when 0 findings and no error (zero chrome clutter).
 * - Shows Tier 0 (Floor), Tier 2/3 (Risk / Critical), and Tier 1 (Guardrail) counts.
 * - Expandable rows capped at `max-h-48 overflow-y-auto` so the canvas is never crushed.
 * - Provides node-jump buttons, 1-click safe fixes, and fail-closed error retry.
 */

import { memo, useMemo, useState } from 'react';
import {
	AlertOctagon,
	ChevronDown,
	ChevronRight,
	RefreshCw,
	ShieldAlert,
	ShieldOff,
	SlidersHorizontal,
	Wrench,
} from 'lucide-react';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { Theme } from '../../types';

export interface PolicyDiagnosticBarProps {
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

function PolicyDiagnosticBarInner({
	theme,
	violations,
	checking = false,
	error = null,
	onRetry,
	onSelectNode,
	onApplySafeFix,
	canApplySafeFix,
	onReviewElevated,
}: PolicyDiagnosticBarProps) {
	const [expanded, setExpanded] = useState(false);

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
				className="px-4 py-2 text-xs flex items-center justify-between gap-2 border-b shrink-0"
				style={{
					backgroundColor: `${theme.colors.error}15`,
					borderColor: `${theme.colors.error}60`,
					color: theme.colors.error,
				}}
				data-testid="policy-diagnostic-bar-error"
			>
				<div className="flex items-center gap-2 min-w-0">
					<ShieldOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span className="truncate">Could not verify safety rules: {error}</span>
				</div>
				{onRetry && (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium shrink-0 cursor-pointer"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
					>
						<RefreshCw className="w-3 h-3" />
						Retry
					</button>
				)}
			</div>
		);
	}

	if (violations.length === 0) {
		if (!checking) return null;
		return (
			<div
				className="px-4 py-1 text-2xs border-b shrink-0"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
				data-testid="policy-diagnostic-bar-checking"
			>
				Checking safety policies...
			</div>
		);
	}

	const hasBlocking = counts.floors > 0 || counts.criticals > 0;
	const barAccent = hasBlocking ? theme.colors.error : theme.colors.warning;
	const elevatedCount = counts.risks + counts.criticals;

	return (
		<div
			className="border-b shrink-0 text-xs"
			style={{
				backgroundColor: `${barAccent}10`,
				borderColor: `${barAccent}50`,
			}}
			data-testid="policy-diagnostic-bar"
		>
			<div className="px-4 py-1.5 flex flex-wrap items-center justify-between gap-2">
				<button
					type="button"
					onClick={() => setExpanded((v) => !v)}
					aria-expanded={expanded}
					className="flex flex-wrap items-center gap-3 text-left cursor-pointer"
				>
					{expanded ? (
						<ChevronDown className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
					) : (
						<ChevronRight className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
					)}

					{counts.floors > 0 && (
						<span
							className="inline-flex items-center gap-1 font-semibold tabular-nums"
							style={{ color: theme.colors.error }}
						>
							<ShieldOff className="w-3 h-3" aria-hidden="true" />
							{counts.floors} {counts.floors === 1 ? 'Floor' : 'Floors'}
						</span>
					)}
					{counts.criticals > 0 && (
						<span
							className="inline-flex items-center gap-1 font-semibold tabular-nums"
							style={{ color: theme.colors.error }}
						>
							<AlertOctagon className="w-3 h-3" aria-hidden="true" />
							{counts.criticals} Critical
						</span>
					)}
					{counts.risks > 0 && (
						<span
							className="inline-flex items-center gap-1 font-semibold tabular-nums"
							style={{ color: theme.colors.warning }}
						>
							<ShieldAlert className="w-3 h-3" aria-hidden="true" />
							{counts.risks} {counts.risks === 1 ? 'Risk' : 'Risks'}
						</span>
					)}
					{counts.guardrails > 0 && (
						<span
							className="inline-flex items-center gap-1 font-medium tabular-nums"
							style={{ color: theme.colors.warning }}
						>
							<SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
							{counts.guardrails} {counts.guardrails === 1 ? 'Guardrail' : 'Guardrails'}
						</span>
					)}
					{checking && (
						<span className="text-2xs" style={{ color: theme.colors.textDim }}>
							Checking...
						</span>
					)}
				</button>

				<div className="flex items-center gap-2">
					{elevatedCount > 0 && onReviewElevated && (
						<button
							type="button"
							onClick={onReviewElevated}
							className="px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: `${barAccent}60`,
								color: barAccent,
							}}
							data-testid="policy-bar-review-all"
						>
							Review All ({elevatedCount})
						</button>
					)}
					<button
						type="button"
						onClick={() => setExpanded((v) => !v)}
						className="text-2xs font-medium underline cursor-pointer"
						style={{ color: theme.colors.textDim }}
					>
						{expanded ? 'Hide details' : 'Details'}
					</button>
				</div>
			</div>

			{expanded && (
				<div
					className="px-4 pb-2.5 pt-1 space-y-1.5 max-h-48 overflow-y-auto border-t"
					style={{ borderColor: `${barAccent}30` }}
					data-testid="policy-diagnostic-bar-list"
				>
					{violations.map((v, idx) => {
						const color = v.tier === 0 || v.tier === 3 ? theme.colors.error : theme.colors.warning;
						const badge =
							v.tier === 0
								? 'HARD FLOOR'
								: v.tier === 3
									? 'CRITICAL'
									: v.tier === 2
										? 'HIGH RISK'
										: 'GUARDRAIL';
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
										<span
											className="px-1.5 py-0.5 rounded text-2xs font-bold"
											style={{ backgroundColor: `${color}18`, color }}
										>
											{badge}
										</span>
										<span className="font-mono text-2xs" style={{ color: theme.colors.textDim }}>
											{v.policyId}
										</span>
									</div>
									<div style={{ color: theme.colors.textMain }}>{v.message}</div>
								</div>

								<div className="flex items-center gap-1.5 shrink-0">
									{v.nodeKey && onSelectNode && (
										<button
											type="button"
											onClick={() => onSelectNode(v)}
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
			)}
		</div>
	);
}

export const PolicyDiagnosticBar = memo(PolicyDiagnosticBarInner);
