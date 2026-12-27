/**
 * Pianola's two always-visible signals outside its workspace: the pinned button
 * in its tab strip, and its Left Bar row. Both show how many things wait on the
 * user, and both say when Pianola is not doing its job, in the header's own words.
 */

import type { CSSProperties } from 'react';
import { AlertTriangle, LayoutDashboard, PauseCircle } from 'lucide-react';
import { getStatusForeground } from '../../../shared/colorContrast';
import type { Theme } from '../../types';
import { CountBadge } from '../ui/CountBadge';
import { needsMark, type SupervisorState } from './supervisorState';
import { usePianolaFeedPolling, usePianolaStatus } from './usePianolaFeed';
import './pianolaRow.css';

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

/** Shown only when Pianola is not simply watching. */
function StateMark({
	theme,
	state,
	color,
}: {
	theme: Theme;
	state: SupervisorState;
	color?: string;
}) {
	if (!needsMark(state)) return null;
	const Icon = state.kind === 'paused' ? PauseCircle : AlertTriangle;
	const own =
		state.kind === 'paused'
			? theme.colors.textMain
			: state.tone === 'bad'
				? theme.colors.error
				: theme.colors.warning;
	return (
		<span
			role="img"
			aria-label={state.headline}
			title={state.headline}
			data-pianola-state={state.kind}
			className="inline-flex shrink-0"
			style={{ color: color ?? own }}
		>
			<Icon className="w-3.5 h-3.5" aria-hidden="true" />
		</span>
	);
}

/**
 * The marks on Pianola's Left Bar row, and the one thing that matters now. Mounting
 * them keeps the feed fresh.
 */
export function PianolaNeedsBadge({ theme }: { theme: Theme }) {
	usePianolaFeedPolling('badge');
	const { count, state, headline } = usePianolaStatus();
	return (
		<>
			<StateMark theme={theme} state={state} />
			{count > 0 && <NeedsCount theme={theme} count={count} />}
			{headline && (
				<span
					data-pianola-line
					data-waits={count > 0 || undefined}
					title={headline}
					style={{ '--pianola-line': theme.colors.textMain } as CSSProperties}
				>
					{headline}
				</span>
			)}
		</>
	);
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
	const { count, state } = usePianolaStatus();
	const color = active ? theme.colors.accentForeground : theme.colors.textDim;
	return (
		<button
			type="button"
			data-testid="pianola-tab-dashboard"
			aria-pressed={active}
			onClick={onClick}
			title={`Pianola dashboard. ${state.headline}`}
			className="flex items-center gap-1.5 px-2.5 min-h-[44px] sm:min-h-[24px] py-1 rounded-md text-xs-plus shrink-0 transition-colors border"
			style={{
				color,
				backgroundColor: active ? theme.colors.accent : 'transparent',
				borderColor: active ? theme.colors.accent : 'transparent',
				fontWeight: active ? 600 : 500,
			}}
		>
			<LayoutDashboard className="w-3.5 h-3.5 shrink-0" />
			<span>Dashboard</span>
			<StateMark theme={theme} state={state} color={active ? color : undefined} />
			{count > 0 && !active && <NeedsCount theme={theme} count={count} />}
		</button>
	);
}
