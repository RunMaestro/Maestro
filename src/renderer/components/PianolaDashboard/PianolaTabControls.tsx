/**
 * Pianola's two always-visible signals outside its workspace: the pinned button
 * in its tab strip, and its Left Bar row. Both show how many things wait on the
 * user, and both say when Pianola is not doing its job, in the header's own words.
 */

import { useState, type CSSProperties, type MouseEvent } from 'react';
import { AlertTriangle, LayoutDashboard, PauseCircle } from 'lucide-react';
import { getStatusForeground } from '../../../shared/colorContrast';
import { notifyToast } from '../../stores/notificationStore';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { captureException } from '../../utils/sentry';
import { CountBadge } from '../ui/CountBadge';
import { describeFailure } from './failure';
import { needsMark, type SupervisorState } from './supervisorState';
import {
	publishWatching,
	usePianolaFeedPolling,
	usePianolaFeedStore,
	usePianolaStatus,
} from './usePianolaFeed';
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
 * The marks on Pianola's Left Bar row, a 1-click Autopilot switch, and the one thing
 * that matters now. Mounting them keeps the feed fresh.
 */
export function PianolaNeedsBadge({ theme }: { theme: Theme }) {
	usePianolaFeedPolling('badge');
	const { count, state, headline, driving, overview } = usePianolaStatus();
	const watching = usePianolaFeedStore((store) => store.watching);
	const [toggling, setToggling] = useState(false);

	const canToggle = !!watching?.canConfigure && overview.lists.length > 0;
	const paused = state.kind === 'paused';
	const pillLabel = paused ? 'Paused' : driving ? 'Autopilot' : 'Watch';

	const handleToggle = async (event: MouseEvent<HTMLButtonElement>): Promise<void> => {
		event.stopPropagation();
		event.preventDefault();
		if (toggling || !canToggle) return;
		setToggling(true);
		try {
			if (paused) {
				const pausedLists = overview.lists.filter((list) => !list.target.enabled);
				const snaps = await Promise.all(
					pausedLists.map((list) =>
						window.maestro.pianola.supervisor.setEnabled(list.target.id, true)
					)
				);
				const latest = snaps.at(-1);
				if (latest) publishWatching(latest);
			} else {
				const snap = await window.maestro.pianola.setDrive(!driving);
				publishWatching(snap);
			}
		} catch (err) {
			const failure = err instanceof Error ? err : new Error(String(err));
			const message = ipcErrorMessage(failure);
			const action = paused
				? 'resume watching'
				: driving
					? 'switch to only watching'
					: 'turn Autopilot on';
			publishWatching({ error: message });
			notifyToast({
				color: 'red',
				title: 'Pianola watch action failed',
				message: describeFailure(`Could not ${action}`, message).message,
			});
			if (!message.includes('PianolaDisabled')) {
				captureException(failure, { tags: { feature: 'pianola' }, extra: { action } });
			}
		} finally {
			setToggling(false);
		}
	};

	return (
		<>
			<StateMark theme={theme} state={state} />
			{canToggle && (
				<button
					type="button"
					data-testid="pianola-autopilot-toggle"
					data-pianola-autopilot={driving && !paused ? 'on' : 'off'}
					aria-pressed={driving && !paused}
					disabled={toggling}
					title={
						paused
							? 'Resume Pianola watching'
							: driving
								? 'Autopilot is on. Click to switch to watch only.'
								: 'Watching only. Click to turn Autopilot on.'
					}
					onClick={(event) => void handleToggle(event)}
					className="pnl-row-pill shrink-0"
					style={
						driving && !paused
							? {
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
									borderColor: theme.colors.accent,
								}
							: {
									backgroundColor: 'transparent',
									color: theme.colors.textDim,
									borderColor: theme.colors.border,
								}
					}
				>
					{toggling ? '...' : pillLabel}
				</button>
			)}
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
