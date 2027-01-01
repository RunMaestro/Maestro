import React from 'react';
import type { Theme } from '../../../types';
import { AgentTaskItems } from '../../AgentTaskItems';
import { ElapsedTimeDisplay } from '../../ThinkingStatusPill';
import type { ActiveTurnWorkingState } from '../utils/workingState';

interface WorkingStatePanelProps {
	workingState: ActiveTurnWorkingState;
	theme: Theme;
	/**
	 * Render the inline checklist card when the active turn has tasks.
	 * Pass `false` when the docked AgentTaskListBar is enabled above the composer
	 * so the same checklist is not displayed twice.
	 */
	showChecklist?: boolean;
	/**
	 * Render the shared elapsed-time counter next to the status phrase.
	 * Enabled in Studio (where WorkingStatePanel replaces StudioWorkingLine);
	 * omitted in the default layout where ThinkingStatusPill already renders the
	 * active turn timer.
	 */
	showElapsed?: boolean;
}

/**
 * Inline live working-state UI rendered at the bottom of the chat stream while
 * the agent is actively processing an AI turn:
 *   1. A rounded checklist card rendered with the shared `AgentTaskItems` list
 *      when the agent emits steps (`update_steps`, `TodoWrite`, `update_plan`).
 *   2. A quiet shimmering status line describing current focus, paired with the
 *      shared `ElapsedTimeDisplay` in Studio mode.
 */
export const WorkingStatePanel = React.memo(
	({ workingState, theme, showChecklist = true, showElapsed = false }: WorkingStatePanelProps) => {
		const shimmerDim = `color-mix(in srgb, ${theme.colors.textDim} 72%, transparent)`;
		const shimmerBright = theme.colors.textMain;

		return (
			<div data-testid="working-state-panel" className="px-4 sm:px-8 py-2 select-none">
				<style>{`
				@keyframes maestro-working-shimmer {
					0% { background-position: 120% 0; }
					100% { background-position: -120% 0; }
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
					.maestro-working-shimmer-text {
						animation: none;
						background-image: none;
						color: ${theme.colors.textDim};
						-webkit-text-fill-color: ${theme.colors.textDim};
					}
				}
			`}</style>

				{/* Live Steps Card (shared AgentTaskItems renderer) */}
				{showChecklist && workingState.taskList && workingState.taskList.tasks.length > 0 && (
					<div
						data-testid="working-state-steps-card"
						aria-live="polite"
						className="rounded-xl border px-4 py-3 mb-2.5 text-sm leading-snug"
						style={{
							backgroundColor: `color-mix(in srgb, ${theme.colors.bgSidebar} 55%, ${theme.colors.bgMain})`,
							borderColor: `color-mix(in srgb, ${theme.colors.border} 90%, transparent)`,
						}}
					>
						<AgentTaskItems
							theme={theme}
							tasks={workingState.taskList.tasks}
							className="space-y-2"
						/>
					</div>
				)}

				{/* Shimmering Focus Status Line + optional shared ElapsedTimeDisplay */}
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
					{showElapsed && (
						<span data-testid="working-state-elapsed" className="shrink-0 opacity-75">
							<ElapsedTimeDisplay
								startTime={workingState.startTime}
								textColor={theme.colors.textDim}
							/>
						</span>
					)}
				</div>
			</div>
		);
	}
);

WorkingStatePanel.displayName = 'WorkingStatePanel';
