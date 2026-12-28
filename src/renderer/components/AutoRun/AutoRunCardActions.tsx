/**
 * AutoRunCardActions - the bottom row of the Right Bar's Auto Run card: Playbook
 * and the follow toggle on the left, Thoughts, History and Stop on the right.
 *
 * The row is always ONE line. As the card narrows it gives up words, not
 * controls, one step at a time (see `STEP`). Each step is measured, because the
 * font size and the run's own state (loop badge, follow toggle, Resume and
 * Abort) decide the fit as much as the panel width does.
 */

import { useRef, type ReactNode } from 'react';
import { BookOpen, Brain, Play, ScrollText, Square, XCircle } from 'lucide-react';
import type { BatchRunState, Theme } from '../../types';
import { useFittingStep } from '../../hooks/ui/useOptionalLabelFits';
import { STOP_BUTTON_TEXT_COLOR } from '../ui/StopTurnButton';
import { AutoFollowToggle } from './AutoRunRunProgress';

/** What the row has given up once it reaches each step. */
const STEP = {
	/** "View Thoughts" becomes "Thoughts". */
	shortLinks: 1,
	/** Playbook is its icon. */
	iconPlaybook: 2,
	/** Thoughts and History are icon buttons that match Playbook. */
	iconLinks: 3,
	/** "Follow active task" becomes "Follow", and the loop badge a bare count. */
	shortStatus: 4,
	/** Stop, Resume and Abort are their icons. */
	iconRunControls: 5,
} as const;

export interface AutoRunCardActionsProps {
	theme: Theme;
	batchState: BatchRunState;
	/** Thoughts and tool calls waiting to be read; above zero lights the link. */
	bufferedActivity: number;
	autoFollowEnabled: boolean;
	onAutoFollowChange: (enabled: boolean) => void;
	/** Set when this window cannot control the run; the reason, shown on hover. */
	lockedReason?: string;
	errorPaused: boolean;
	/** Each control is drawn only when its handler is given. */
	onOpenPlaybook?: () => void;
	onOpenThoughts?: () => void;
	onOpenHistory?: () => void;
	onResume?: () => void;
	onAbort?: () => void;
	onStop?: () => void;
}

export function AutoRunCardActions({
	theme,
	batchState,
	bufferedActivity,
	autoFollowEnabled,
	onAutoFollowChange,
	lockedReason,
	errorPaused,
	onOpenPlaybook,
	onOpenThoughts,
	onOpenHistory,
	onResume,
	onAbort,
	onStop,
}: AutoRunCardActionsProps) {
	const { goalMode, loopEnabled, isStopping } = batchState;
	const loop = batchState.loopIteration + 1;
	const maxLoops = batchState.maxLoops ?? '∞';

	const rowRef = useRef<HTMLDivElement>(null);
	const step = useFittingStep(rowRef, {
		steps: STEP.iconRunControls,
		// Everything that adds, removes or resizes a control.
		contentKey: [
			!!onOpenPlaybook,
			!!onOpenThoughts,
			!!onOpenHistory,
			!!goalMode,
			loopEnabled && `${loop}/${maxLoops}`,
			errorPaused,
			isStopping,
			!!onResume,
			!!onAbort,
			!!onStop,
		].join(),
	});

	/** An accent box: an icon, and its label while there is room for it. */
	const chip = (
		icon: ReactNode,
		label: string,
		showLabel: boolean,
		title: string,
		onClick: () => void
	) => (
		<button
			type="button"
			onClick={onClick}
			className={`shrink-0 flex items-center gap-1 ${showLabel ? 'px-2' : 'px-1.5'} h-5 rounded text-2xs font-medium whitespace-nowrap transition-colors hover:opacity-80`}
			style={{
				color: theme.colors.accent,
				border: `1px solid ${theme.colors.accent}40`,
				backgroundColor: `${theme.colors.accent}15`,
			}}
			title={title}
			aria-label={showLabel ? undefined : label}
		>
			{icon}
			{showLabel && label}
		</button>
	);

	/** A text link, until the row is too narrow for the word: then a chip. */
	const link = (
		icon: ReactNode,
		word: string,
		color: string,
		title: string,
		onClick: () => void
	) =>
		step >= STEP.iconLinks ? (
			chip(icon, `View ${word}`, false, title, onClick)
		) : (
			<button
				type="button"
				onClick={onClick}
				className="shrink-0 flex items-center gap-1 text-2xs whitespace-nowrap underline bg-transparent border-none p-0 cursor-pointer hover:opacity-80"
				style={{ color }}
				title={title}
			>
				{icon}
				{step >= STEP.shortLinks ? word : `View ${word}`}
			</button>
		);

	/** A filled button that changes the run. */
	const runControl = (
		icon: ReactNode,
		label: string,
		background: string,
		color: string,
		title: string,
		onClick: () => void
	) => {
		const showLabel = step < STEP.iconRunControls;
		return (
			<button
				type="button"
				onClick={onClick}
				disabled={!!lockedReason}
				className={`shrink-0 flex items-center gap-1 ${showLabel ? 'px-2' : 'px-1.5'} h-5 rounded text-2xs font-medium whitespace-nowrap transition-colors ${lockedReason ? 'cursor-not-allowed opacity-60' : 'hover:opacity-80'}`}
				style={{ backgroundColor: background, color }}
				title={lockedReason ?? title}
				aria-label={showLabel ? undefined : label}
			>
				{icon}
				{showLabel && label}
			</button>
		);
	};

	const plural = bufferedActivity === 1 ? '' : 's';

	return (
		// The `p-1 -m-1` pair keeps focus rings inside the box that clips.
		<div className="mt-1.5">
			<div ref={rowRef} className="flex items-center gap-2 p-1 -m-1 overflow-hidden">
				{onOpenPlaybook &&
					chip(
						<BookOpen className="w-3 h-3 shrink-0" />,
						'Playbook',
						step < STEP.iconPlaybook,
						goalMode
							? "Playbook: open this run's goal, exit criteria, and progress"
							: "Playbook: open this run's documents, progress, and active task",
						onOpenPlaybook
					)}
				{/* A goal run iterates one goal, so it has no active task to follow. */}
				{!goalMode && (
					<AutoFollowToggle
						theme={theme}
						checked={autoFollowEnabled}
						onChange={onAutoFollowChange}
						short={step >= STEP.shortStatus}
					/>
				)}
				{/* `ml-auto`, not `justify-end`: overflow to the left is not measurable. */}
				<div className="ml-auto shrink-0 flex items-center gap-2">
					{loopEnabled && (
						<span
							className="shrink-0 text-2xs px-1.5 py-0.5 rounded whitespace-nowrap"
							style={{
								backgroundColor: `${theme.colors.accent}20`,
								color: theme.colors.accent,
							}}
							title={`Loop ${loop} of ${maxLoops}`}
						>
							{step >= STEP.shortStatus ? `${loop}/${maxLoops}` : `Loop ${loop} of ${maxLoops}`}
						</span>
					)}
					{onOpenThoughts &&
						link(
							<Brain className="w-3 h-3 shrink-0" />,
							'Thoughts',
							bufferedActivity > 0 ? theme.colors.accent : theme.colors.textDim,
							bufferedActivity > 0
								? `View Thoughts: ${bufferedActivity} buffered thought${plural} and tool call${plural}`
								: "View Thoughts: peer into the agent's reasoning and tool calls",
							onOpenThoughts
						)}
					{onOpenHistory &&
						link(
							<ScrollText className="w-3 h-3 shrink-0" />,
							'History',
							theme.colors.textDim,
							"View History: open this agent's History tab",
							onOpenHistory
						)}
					{errorPaused ? (
						<>
							{onResume &&
								runControl(
									<Play className="w-3 h-3 shrink-0" />,
									'Resume',
									theme.colors.accent,
									theme.colors.accentForeground,
									'Resume Auto Run after re-authenticating',
									onResume
								)}
							{onAbort &&
								runControl(
									<XCircle className="w-3 h-3 shrink-0" />,
									'Abort',
									theme.colors.error,
									STOP_BUTTON_TEXT_COLOR,
									'Stop Auto Run completely',
									onAbort
								)}
						</>
					) : (
						!isStopping &&
						onStop &&
						runControl(
							<Square className="w-3 h-3 shrink-0" />,
							'Stop',
							theme.colors.error,
							STOP_BUTTON_TEXT_COLOR,
							'Stop auto-run after the current task finishes',
							onStop
						)
					)}
				</div>
			</div>
		</div>
	);
}
