import React, { useEffect, useState } from 'react';
import type Convert from 'ansi-to-html';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';
import type { AgentTask } from '../../../utils/agentTaskList';
import { formatWorkingElapsed, type ActiveTurnWorkingState } from '../utils/workingState';
import { ToolBadge } from './ToolBadge';

interface WorkingStatePanelProps {
	workingState: ActiveTurnWorkingState;
	theme: Theme;
	/** Whether to allow expanding the underlying tool-activity drawer (respects `showToolCalls`). */
	showToolCalls?: boolean;
	ansiConverter?: Convert;
	onFileClick?: (path: string) => void;
	sshRemoteId?: string;
}

/**
 * 2x2 four-dot pulse matrix matching the active-step spinner in the live checklist card.
 */
function FourDotSpinner({ color }: { color: string }) {
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 14 14"
			fill="none"
			aria-hidden="true"
			className="shrink-0"
		>
			<circle
				cx="4.5"
				cy="4.5"
				r="1.5"
				fill={color}
				className="maestro-four-dot"
				style={{ animationDelay: '0ms' }}
			/>
			<circle
				cx="9.5"
				cy="4.5"
				r="1.5"
				fill={color}
				className="maestro-four-dot"
				style={{ animationDelay: '280ms' }}
			/>
			<circle
				cx="9.5"
				cy="9.5"
				r="1.5"
				fill={color}
				className="maestro-four-dot"
				style={{ animationDelay: '560ms' }}
			/>
			<circle
				cx="4.5"
				cy="9.5"
				r="1.5"
				fill={color}
				className="maestro-four-dot"
				style={{ animationDelay: '840ms' }}
			/>
		</svg>
	);
}

function StepStatusIcon({ status, theme }: { status: AgentTask['status']; theme: Theme }) {
	if (status === 'in_progress') {
		return <FourDotSpinner color={theme.colors.textMain} />;
	}
	if (status === 'completed') {
		return (
			<svg
				width="14"
				height="14"
				viewBox="0 0 14 14"
				fill="none"
				aria-hidden="true"
				className="shrink-0"
			>
				<circle
					cx="7"
					cy="7"
					r="5.5"
					stroke={theme.colors.success}
					strokeWidth="1.35"
					strokeOpacity="0.8"
				/>
				<path
					d="M4.5 7.2L6.2 8.9L9.6 5.4"
					stroke={theme.colors.success}
					strokeWidth="1.35"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			</svg>
		);
	}
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 14 14"
			fill="none"
			aria-hidden="true"
			className="shrink-0"
		>
			<circle
				cx="7"
				cy="7"
				r="5.5"
				stroke={theme.colors.textDim}
				strokeWidth="1.3"
				strokeOpacity="0.65"
			/>
		</svg>
	);
}

/**
 * Inline live working-state UI rendered directly in the chat stream while the
 * agent is actively processing a turn:
 *   1. A rounded dark checklist card when the agent emits steps (`update_steps`,
 *      `TodoWrite`, `update_plan`), showing active / pending / completed items.
 *   2. A quiet shimmering status line with a live ticking elapsed timer and a
 *      clickable disclosure chevron to inspect the underlying tool activity.
 */
export const WorkingStatePanel = React.memo(
	({
		workingState,
		theme,
		showToolCalls = true,
		ansiConverter,
		onFileClick,
		sshRemoteId,
	}: WorkingStatePanelProps) => {
		const [expanded, setExpanded] = useState(false);
		const [now, setNow] = useState(() => Date.now());

		useEffect(() => {
			setNow(Date.now());
			const interval = setInterval(() => {
				setNow(Date.now());
			}, 1000);
			return () => clearInterval(interval);
		}, [workingState.startTime]);

		const elapsedText = formatWorkingElapsed(Math.max(0, now - workingState.startTime));
		const hasActivity = workingState.activityLogs.length > 0;

		const shimmerDim = `color-mix(in srgb, ${theme.colors.textDim} 72%, transparent)`;
		const shimmerBright = theme.colors.textMain;

		return (
			<div data-testid="working-state-panel" className="px-4 sm:px-8 py-2 select-none">
				<style>{`
				@keyframes maestro-working-shimmer {
					0% { background-position: 120% 0; }
					100% { background-position: -120% 0; }
				}
				@keyframes maestro-four-dot-pulse {
					0%, 100% { opacity: 0.25; }
					35% { opacity: 0.95; }
				}
				.maestro-four-dot {
					animation: maestro-four-dot-pulse 1.12s ease-in-out infinite;
				}
				.maestro-working-shimmer-text {
					background-image: linear-gradient(
						90deg,
						${shimmerDim} 0%,
						${shimmerDim} 32%,
						${shimmerBright} 50%,
						${shimmerDim} 68%,
						${shimmerDim} 100%
					);
					background-size: 240% 100%;
					background-clip: text;
					-webkit-background-clip: text;
					color: transparent;
					-webkit-text-fill-color: transparent;
					animation: maestro-working-shimmer 2.4s ease-in-out infinite;
				}
				@media (prefers-reduced-motion: reduce) {
					.maestro-four-dot {
						animation: none;
						opacity: 0.85;
					}
					.maestro-working-shimmer-text {
						animation: none;
						background-image: none;
						color: ${theme.colors.textDim};
						-webkit-text-fill-color: ${theme.colors.textDim};
					}
				}
			`}</style>

				{/* Live Steps Card (shown when the agent reports checklist steps) */}
				{workingState.taskList && workingState.taskList.tasks.length > 0 && (
					<div
						data-testid="working-state-steps-card"
						aria-live="polite"
						className="rounded-xl border px-4 py-3 mb-2.5"
						style={{
							backgroundColor: `color-mix(in srgb, ${theme.colors.bgSidebar} 55%, ${theme.colors.bgMain})`,
							borderColor: `color-mix(in srgb, ${theme.colors.border} 90%, transparent)`,
						}}
					>
						<ul className="space-y-2.5">
							{workingState.taskList.tasks.map((task, idx) => {
								const isCompleted = task.status === 'completed';
								const isInProgress = task.status === 'in_progress';
								const statusLabel = isCompleted
									? 'Completed'
									: isInProgress
										? 'In progress'
										: 'Pending';
								return (
									<li
										key={`${idx}-${task.content}`}
										className="flex items-center gap-3 text-sm leading-snug"
										style={{
											color: isCompleted ? theme.colors.textDim : theme.colors.textMain,
											opacity: isCompleted ? 0.65 : isInProgress ? 1 : 0.9,
										}}
									>
										<StepStatusIcon status={task.status} theme={theme} />
										<span className="sr-only">{statusLabel}: </span>
										<span className="min-w-0 break-words">{task.content}</span>
									</li>
								);
							})}
						</ul>
					</div>
				)}

				{/* Shimmering Focus Status Line + Elapsed Timer + Expandable Chevron */}
				{showToolCalls ? (
					<button
						type="button"
						data-testid="working-state-status-toggle"
						onClick={() => setExpanded((prev) => !prev)}
						aria-expanded={expanded}
						className="group flex items-center gap-2.5 max-w-full text-left text-sm py-1 rounded transition-opacity hover:opacity-100"
					>
						<span
							data-testid="working-state-focus-label"
							aria-live="polite"
							className="maestro-working-shimmer-text truncate font-normal"
						>
							{workingState.focusLabel}
						</span>
						<span
							data-testid="working-state-elapsed"
							className="shrink-0 text-xs tabular-nums"
							style={{ color: theme.colors.textDim, opacity: 0.72 }}
						>
							{elapsedText}
						</span>
						{expanded ? (
							<ChevronDown
								className="w-3.5 h-3.5 shrink-0 transition-opacity opacity-55 group-hover:opacity-90"
								style={{ color: theme.colors.textDim }}
							/>
						) : (
							<ChevronRight
								className="w-3.5 h-3.5 shrink-0 transition-opacity opacity-55 group-hover:opacity-90"
								style={{ color: theme.colors.textDim }}
							/>
						)}
					</button>
				) : (
					<div
						data-testid="working-state-status-line"
						className="flex items-center gap-2.5 max-w-full text-left text-sm py-1"
					>
						<span
							data-testid="working-state-focus-label"
							aria-live="polite"
							className="maestro-working-shimmer-text truncate font-normal"
						>
							{workingState.focusLabel}
						</span>
						<span
							data-testid="working-state-elapsed"
							className="shrink-0 text-xs tabular-nums"
							style={{ color: theme.colors.textDim, opacity: 0.72 }}
						>
							{elapsedText}
						</span>
					</div>
				)}

				{/* Expandable activity drawer for inspecting underlying tool calls on demand */}
				{showToolCalls && expanded && (
					<div
						data-testid="working-state-activity-drawer"
						className="mt-1.5 ml-1 pl-3 border-l space-y-1 select-text"
						style={{ borderColor: `color-mix(in srgb, ${theme.colors.border} 80%, transparent)` }}
					>
						{hasActivity ? (
							workingState.activityLogs.map((log) => (
								<ToolBadge
									key={log.id}
									log={log}
									theme={theme}
									ansiConverter={ansiConverter}
									onFileClick={onFileClick}
									sshRemoteId={sshRemoteId}
								/>
							))
						) : (
							<div className="text-xs py-0.5 opacity-60" style={{ color: theme.colors.textDim }}>
								Waiting for tool activity...
							</div>
						)}
					</div>
				)}
			</div>
		);
	}
);

WorkingStatePanel.displayName = 'WorkingStatePanel';
