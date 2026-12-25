/**
 * Pianola's two always-visible signals outside its workspace: the pinned button
 * in its tab strip, and the count on its Left Bar row. Both show how many things
 * wait on the user.
 */

import { LayoutDashboard } from 'lucide-react';
import { getStatusForeground } from '../../../shared/colorContrast';
import type { Theme } from '../../types';
import { CountBadge } from '../ui/CountBadge';
import { usePianolaFeedPolling, usePianolaNeedsCount } from './usePianolaFeed';

function NeedsCount({ theme, count }: { theme: Theme; count: number }) {
	return (
		<CountBadge
			theme={theme}
			count={count}
			label="open item"
			style={{
				backgroundColor: theme.colors.warning,
				borderColor: 'transparent',
				color: getStatusForeground(theme.colors, 'warning'),
				fontSize: 'max(0.6875rem, 11px)',
			}}
		/>
	);
}

/** The count on Pianola's Left Bar row. Mounting it keeps the feed fresh. */
export function PianolaNeedsBadge({ theme }: { theme: Theme }) {
	usePianolaFeedPolling('badge');
	const count = usePianolaNeedsCount();
	return count > 0 ? <NeedsCount theme={theme} count={count} /> : null;
}

/**
 * Switches Pianola's main panel to its workspace. Pianola uses the standard
 * multi-type TabBar; this button is slotted into its sticky-left group so it
 * stays visible while tabs overflow.
 */
export function PianolaDashboardTab({
	theme,
	active,
	onClick,
}: {
	theme: Theme;
	active: boolean;
	onClick: () => void;
}) {
	const count = usePianolaNeedsCount();
	return (
		<button
			type="button"
			data-testid="pianola-tab-dashboard"
			aria-pressed={active}
			onClick={onClick}
			title="Pianola dashboard"
			className="flex items-center gap-1.5 px-2.5 min-h-[44px] sm:min-h-[24px] py-1 rounded-md text-xs-plus shrink-0 transition-colors border"
			style={{
				color: active ? theme.colors.accentForeground : theme.colors.textDim,
				backgroundColor: active ? theme.colors.accent : 'transparent',
				borderColor: active ? theme.colors.accent : 'transparent',
				fontWeight: active ? 600 : 500,
			}}
		>
			<LayoutDashboard className="w-3.5 h-3.5 shrink-0" />
			<span>Dashboard</span>
			{count > 0 && <NeedsCount theme={theme} count={count} />}
		</button>
	);
}
