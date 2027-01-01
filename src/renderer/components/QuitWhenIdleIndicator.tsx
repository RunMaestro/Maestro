/**
 * QuitWhenIdleIndicator.tsx
 *
 * Small pill shown while "Quit when idle" or "Restart when idle" is armed.
 * Reassures the user what Maestro will do once allowed (including whether
 * Auto Runs will be saved and resumed), and gives them a Cancel button to
 * back out. Renders in normal flow at the top of the input area, above the
 * thinking pill, so the two stack without overlap. Renders nothing when
 * neither is armed.
 */

import { Hourglass, X } from 'lucide-react';
import type { Theme } from '../types';
import { useQuitWhenIdleStore } from '../stores/quitWhenIdleStore';
import { useRestartPendingStore } from '../stores/restartPendingStore';

interface QuitWhenIdleIndicatorProps {
	theme: Theme;
}

export function QuitWhenIdleIndicator({ theme }: QuitWhenIdleIndicatorProps): JSX.Element | null {
	const quitArmed = useQuitWhenIdleStore((s) => s.armed);
	const quitting = useQuitWhenIdleStore((s) => s.quitting);
	const queueHeld = useQuitWhenIdleStore((s) => s.queueHeld);
	const cancelQuit = useQuitWhenIdleStore((s) => s.cancel);
	const resumeAutoRuns = useQuitWhenIdleStore((s) => s.resumeAutoRuns);
	const restartMode = useRestartPendingStore((s) => s.mode);
	const restartDownloadKind = useRestartPendingStore((s) => s.downloadKind);
	const restartCommitted = useRestartPendingStore((s) => s.committed);
	const cancelRestart = useRestartPendingStore((s) => s.cancel);

	let label: string;
	let hint: string;
	let cancelTitle: string;
	let onCancel: () => void;
	let cancelDisabled = false;

	if (queueHeld) {
		// Shown in every window: each one holds the queues of its own agents.
		label = 'Quitting After Active Agents Finish';
		hint = `${label}. Queued messages wait and run on the next launch.`;
		cancelTitle = 'Cancel quit and run the queue';
		onCancel = cancelQuit;
		cancelDisabled = quitting;
	} else if (quitArmed) {
		// With "Resume Auto Runs" chosen, the quit waits only for the other work.
		label = resumeAutoRuns
			? 'Quitting When Interactive Work Finishes'
			: 'Quitting When All Operations Finish';
		hint = resumeAutoRuns
			? `${label}. Auto Runs are saved and resume on the next launch.`
			: `${label}, Auto Runs included.`;
		cancelTitle = 'Cancel quit';
		onCancel = cancelQuit;
	} else if (restartMode === 'update') {
		label =
			restartDownloadKind === 'rollback'
				? 'Restarting When All Operations Finish'
				: 'Restarting When Idle to Update';
		hint = label;
		cancelTitle = 'Cancel restart';
		onCancel = cancelRestart;
		cancelDisabled = restartCommitted;
	} else if (restartMode === 'relaunch') {
		label = 'Restarting Maestro When Idle';
		hint = label;
		cancelTitle = 'Cancel restart';
		onCancel = cancelRestart;
		cancelDisabled = restartCommitted;
	} else {
		return null;
	}

	return (
		// Centered container with negative top margin to offset parent padding
		// (matching ThinkingStatusPill). The extra bottom margin keeps a clean gap
		// even when the thinking pill renders directly below with its own -mt-2.
		<div className="relative flex justify-center pb-2 mb-2 -mt-2 min-w-0 px-2">
			{/* `max-w-full min-w-0` bounds the pill to the available width so the label
			    truncates on narrow viewports instead of pushing Cancel off-screen. */}
			<div
				className="flex items-center gap-2.5 pl-4 pr-2 py-1.5 rounded-full max-w-full min-w-0"
				style={{
					backgroundColor: theme.colors.warning + '20',
					border: `1px solid ${theme.colors.border}`,
				}}
			>
				<Hourglass
					className="w-3.5 h-3.5 shrink-0 animate-pulse"
					style={{ color: theme.colors.warning }}
				/>
				<span
					className="text-xs font-medium truncate min-w-0"
					style={{ color: theme.colors.textMain }}
					title={hint}
				>
					{label}
				</span>
				<button
					onClick={onCancel}
					disabled={cancelDisabled}
					className="flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium outline-none transition-colors hover:opacity-90 shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
					title={cancelTitle}
				>
					<X className="w-3 h-3" />
					Cancel
				</button>
			</div>
		</div>
	);
}
