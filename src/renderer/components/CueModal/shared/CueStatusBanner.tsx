/**
 * CueStatusBanner - unified tinted status / alert / warning / info banner
 * shared across CueModal and CuePipelineEditor.
 */

import { memo, type CSSProperties, type ReactNode } from 'react';
import type { Theme } from '../../../types';

export type CueStatusBannerTone = 'error' | 'warning' | 'success' | 'accent';

export interface CueStatusBannerProps {
	theme: Theme;
	tone: CueStatusBannerTone;
	/** Dashed border style (e.g. Tier 1 guardrail advisories). */
	dashed?: boolean;
	/** Leading icon element. */
	icon?: ReactNode;
	/** Main banner message/body. */
	children: ReactNode;
	/** Right-side action button(s). */
	action?: ReactNode;
	role?: 'alert' | 'status';
	/** Visual density: 'compact' (inline forms/cards) | 'default' (tabs/modals). */
	density?: 'compact' | 'default';
	/** Override text color (defaults to the tone accent color). */
	textColor?: string;
	className?: string;
	style?: CSSProperties;
	testId?: string;
}

const TONE_BG_ALPHA: Record<CueStatusBannerTone, string> = {
	error: '15',
	warning: '15',
	success: '15',
	accent: '12',
};

const TONE_BORDER_ALPHA: Record<CueStatusBannerTone, string> = {
	error: '60',
	warning: '60',
	success: '50',
	accent: '45',
};

export const CueStatusBanner = memo(function CueStatusBanner({
	theme,
	tone,
	dashed = false,
	icon,
	children,
	action,
	role,
	density = 'default',
	textColor,
	className,
	style,
	testId,
}: CueStatusBannerProps) {
	const accent = theme.colors[tone];
	const baseClass =
		density === 'compact'
			? 'rounded-md border px-2 py-1.5 text-[11px] flex items-center justify-between gap-2'
			: 'rounded-md border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2';

	return (
		<div
			role={role}
			className={className ? `${baseClass} ${className}` : baseClass}
			style={{
				backgroundColor: `${accent}${TONE_BG_ALPHA[tone]}`,
				borderColor: `${accent}${TONE_BORDER_ALPHA[tone]}`,
				borderStyle: dashed ? 'dashed' : 'solid',
				color: textColor ?? accent,
				...style,
			}}
			data-testid={testId}
		>
			<div className="flex items-start gap-2 min-w-0 flex-1">
				{icon && <span className="shrink-0 mt-0.5">{icon}</span>}
				<div className="min-w-0 flex-1">{children}</div>
			</div>
			{action && <div className="shrink-0 flex items-center gap-1.5">{action}</div>}
		</div>
	);
});
