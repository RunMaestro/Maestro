/**
 * CuePolicyTierBadge + getPolicyTierMeta - single source of truth for Cue
 * policy tier labels, colors, border styles, and icons across CueSafetyTab,
 * CueEscalationDrawer, PolicyDiagnosticChip, and CuePolicyConsentModal.
 */

import { memo } from 'react';
import {
	AlertOctagon,
	ShieldAlert,
	ShieldOff,
	SlidersHorizontal,
	type LucideIcon,
} from 'lucide-react';
import type { Theme } from '../../../types';

export type CuePolicyTier = 0 | 1 | 2 | 3;

export interface PolicyTierMeta {
	label: string;
	color: string;
	bg: string;
	border: string;
	borderStyle: 'solid' | 'dashed';
	Icon: LucideIcon;
}

export function getPolicyTierMeta(
	tier: CuePolicyTier,
	theme: Theme,
	options?: { tier1Color?: 'warning' | 'accent' }
): PolicyTierMeta {
	if (tier === 0) {
		const color = theme.colors.error;
		return {
			label: 'HARD FLOOR',
			color,
			bg: `${color}15`,
			border: `${color}60`,
			borderStyle: 'solid',
			Icon: ShieldOff,
		};
	}
	if (tier === 3) {
		const color = theme.colors.error;
		return {
			label: 'CRITICAL',
			color,
			bg: `${color}15`,
			border: `${color}60`,
			borderStyle: 'solid',
			Icon: AlertOctagon,
		};
	}
	if (tier === 2) {
		const color = theme.colors.warning;
		return {
			label: 'HIGH RISK',
			color,
			bg: `${color}15`,
			border: `${color}60`,
			borderStyle: 'solid',
			Icon: ShieldAlert,
		};
	}
	const color = options?.tier1Color === 'accent' ? theme.colors.accent : theme.colors.warning;
	return {
		label: 'GUARDRAIL',
		color,
		bg: `${color}15`,
		border: `${color}60`,
		borderStyle: 'dashed',
		Icon: SlidersHorizontal,
	};
}

export interface CuePolicyTierBadgeProps {
	tier: CuePolicyTier;
	theme: Theme;
	/** Override the default tier label (e.g. "CRITICAL · TIER 3"). */
	label?: string;
	tier1Color?: 'warning' | 'accent';
	/** Draw a border around the badge pill. */
	bordered?: boolean;
	/** Show the tier's leading icon (defaults to true). */
	showIcon?: boolean;
	className?: string;
	testId?: string;
}

export const CuePolicyTierBadge = memo(function CuePolicyTierBadge({
	tier,
	theme,
	label,
	tier1Color,
	bordered = false,
	showIcon = true,
	className,
	testId,
}: CuePolicyTierBadgeProps) {
	const meta = getPolicyTierMeta(tier, theme, { tier1Color });
	const Icon = meta.Icon;

	return (
		<span
			className={
				className ??
				`inline-flex items-center gap-1 px-1.5 py-0.5 rounded ${
					bordered ? 'border font-semibold uppercase tracking-wide' : 'font-bold'
				} text-2xs`
			}
			style={{
				backgroundColor: bordered ? meta.bg : `${meta.color}18`,
				borderColor: bordered ? meta.border : undefined,
				color: meta.color,
			}}
			data-testid={testId}
		>
			{showIcon && <Icon className="w-3 h-3 shrink-0" aria-hidden="true" />}
			{label ?? meta.label}
		</span>
	);
});
