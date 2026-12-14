/**
 * Pinned control for Pianola's tab bar. Pianola uses the standard multi-type
 * TabBar (chat / file / terminal / browser tabs, same "+" menu as every other
 * agent); this button is slotted into its sticky-left group so it stays visible
 * while tabs overflow:
 *
 * - PianolaDashboardTab: switches to the pinned manager Dashboard view.
 */

import React from 'react';
import { LayoutDashboard } from 'lucide-react';
import type { Theme } from '../../types';

export function PianolaDashboardTab({
	theme,
	active,
	needsInputCount,
	onClick,
}: {
	theme: Theme;
	active: boolean;
	/** Agents awaiting input, badged on the Dashboard button (0 = no badge). */
	needsInputCount: number;
	onClick: () => void;
}): React.ReactElement {
	return (
		<button
			type="button"
			data-testid="pianola-tab-dashboard"
			aria-pressed={active}
			onClick={onClick}
			title="Pianola Dashboard"
			className="flex items-center gap-1.5 px-2.5 min-h-[36px] sm:min-h-[24px] py-1 rounded-md text-xs sm:text-xs-plus shrink-0 transition-colors border"
			style={{
				color: active ? theme.colors.accentForeground : theme.colors.textDim,
				backgroundColor: active ? theme.colors.accent : 'transparent',
				borderColor: active ? theme.colors.accent : 'transparent',
				fontWeight: active ? 600 : 500,
			}}
		>
			<LayoutDashboard className="w-3.5 h-3.5 shrink-0" />
			<span>Dashboard</span>
			{needsInputCount > 0 && (
				<span
					className="ml-0.5 px-1.5 py-0.5 rounded-full text-2xs font-bold leading-none"
					style={{ backgroundColor: theme.colors.warning, color: theme.colors.accentForeground }}
				>
					{needsInputCount}
				</span>
			)}
		</button>
	);
}
