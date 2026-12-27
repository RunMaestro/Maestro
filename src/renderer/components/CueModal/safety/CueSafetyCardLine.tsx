/**
 * CueSafetyCardLine - one labeled line on a "Needs a decision" card.
 */

import type { ReactNode } from 'react';
import type { Theme } from '../../../types';

export function CueSafetyCardLine({
	theme,
	label,
	children,
}: {
	theme: Theme;
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="flex gap-2 text-xs">
			<span className="shrink-0 w-24 font-medium" style={{ color: theme.colors.textDim }}>
				{label}
			</span>
			<div className="min-w-0 flex-1" style={{ color: theme.colors.textMain }}>
				{children}
			</div>
		</div>
	);
}
