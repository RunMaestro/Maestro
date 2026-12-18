/**
 * NodePolicyBadge - Compact top-right policy severity badge for Pipeline Graph
 * nodes (`TriggerNode`, `CommandNode`, `AgentNode`).
 *
 * Clean nodes stay visually quiet (returns null when `violations` is empty).
 * Colorblind-safe: always pairs distinct icon + short text label + theme border.
 */

import { memo } from 'react';
import { AlertOctagon, ShieldAlert, ShieldOff, SlidersHorizontal } from 'lucide-react';
import type { CuePolicyTier, CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { Theme } from '../../../types';

export interface NodePolicyBadgeProps {
	violations?: CuePolicyViolation[];
	theme?: Theme;
	onClick?: () => void;
}

/** Severity rank: Tier 0 (Hard Floor) > Tier 3 (Critical) > Tier 2 (Risk) > Tier 1 (Guardrail). */
function severityRank(tier: CuePolicyTier): number {
	if (tier === 0) return 4;
	if (tier === 3) return 3;
	if (tier === 2) return 2;
	return 1;
}

function highestSeverityTier(violations: CuePolicyViolation[]): CuePolicyTier {
	let best: CuePolicyTier = violations[0].tier;
	let bestRank = severityRank(best);
	for (let i = 1; i < violations.length; i++) {
		const rank = severityRank(violations[i].tier);
		if (rank > bestRank) {
			best = violations[i].tier;
			bestRank = rank;
		}
	}
	return best;
}

function NodePolicyBadgeInner({ violations, theme, onClick }: NodePolicyBadgeProps) {
	if (!violations || violations.length === 0 || !theme) return null;

	const tier = highestSeverityTier(violations);
	const count = violations.length;

	const meta =
		tier === 0
			? { label: 'Floor', color: theme.colors.error, Icon: ShieldOff }
			: tier === 3
				? { label: 'Critical', color: theme.colors.error, Icon: AlertOctagon }
				: tier === 2
					? { label: 'Risk', color: theme.colors.warning, Icon: ShieldAlert }
					: { label: 'Guardrail', color: theme.colors.warning, Icon: SlidersHorizontal };

	const Icon = meta.Icon;
	const tooltip = violations.map((v) => `[T${v.tier}] ${v.message}`).join('\n');

	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				onClick?.();
			}}
			title={tooltip}
			aria-label={`${meta.label}: ${count} policy ${count === 1 ? 'finding' : 'findings'}`}
			data-testid={`node-policy-badge-tier-${tier}`}
			style={{
				position: 'absolute',
				top: -10,
				right: 8,
				zIndex: 12,
				display: 'inline-flex',
				alignItems: 'center',
				gap: 3,
				padding: '1px 6px',
				borderRadius: 9999,
				fontSize: 9,
				fontWeight: 700,
				lineHeight: '14px',
				backgroundColor: theme.colors.bgMain,
				border: `1.5px solid ${meta.color}`,
				color: meta.color,
				cursor: onClick ? 'pointer' : 'default',
				whiteSpace: 'nowrap',
				fontVariantNumeric: 'tabular-nums',
			}}
		>
			<Icon size={10} aria-hidden="true" />
			<span>{count > 1 ? `${meta.label} ${count}` : meta.label}</span>
		</button>
	);
}

export const NodePolicyBadge = memo(NodePolicyBadgeInner);
