import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowStageEdit,
} from '../../../shared/group-chat-workflow-types';
import { isRunDismissed } from '../../../shared/maestro-lib/groupchat/workflow/state';
import type { Theme } from '../../types';
import { selectWorkflowRun, useGroupChatStore } from '../../stores/groupChatStore';
import { notifyToast } from '../../stores/notificationStore';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { Markdown } from '../Markdown';
import { GhostIconButton } from '../ui/GhostIconButton';
import { WorkflowStageList, workflowStageStatusColor } from './WorkflowStageList';

interface WorkflowStageStripProps {
	theme: Theme;
	groupChatId: string;
	/** Names of the chat's participants, the agents a stage can be given to. */
	participants: readonly string[];
}

type PendingAction = 'start' | 'discard' | 'cancel' | 'dismiss' | null;
type StripAction = Exclude<PendingAction, null>;

/** The workflow action each Stage Strip control sends (Discard ends a waiting plan, as Cancel does). */
const STRIP_ACTIONS: Record<StripAction, GroupChatWorkflowAction> = {
	start: 'approve',
	discard: 'cancel',
	cancel: 'cancel',
	dismiss: 'dismiss',
};

const STRIP_ACTION_REFUSED: Record<StripAction, string> = {
	start: 'Could not start the workflow',
	discard: 'Could not cancel the workflow',
	cancel: 'Could not cancel the workflow',
	dismiss: 'Could not dismiss the workflow result',
};

/**
 * Compact, chat-native status and controls for the active workflow run. Its title opens the
 * stage list above it, to read every stage and change the ones that have not started.
 */
export function WorkflowStageStrip({
	theme,
	groupChatId,
	participants,
}: WorkflowStageStripProps): JSX.Element | null {
	const run = useGroupChatStore(selectWorkflowRun);
	const setWorkflowRun = useGroupChatStore((state) => state.setWorkflowRun);
	const userMessageCount = useGroupChatStore((state) =>
		state.groupChatMessages.reduce((count, message) => count + (message.from === 'user' ? 1 : 0), 0)
	);
	const [pendingAction, setPendingAction] = useState<PendingAction>(null);
	const [expanded, setExpanded] = useState(false);
	const terminalUserMessageCountRef = useRef<number | null>(null);

	const isTerminal = run?.status === 'complete' || run?.status === 'aborted';

	// A terminal summary remains visible long enough to be noticed, then gets out
	// of the conversation's way when the user starts the next exchange.
	useEffect(() => {
		if (!isTerminal) {
			terminalUserMessageCountRef.current = null;
			return;
		}

		if (terminalUserMessageCountRef.current === null) {
			terminalUserMessageCountRef.current = userMessageCount;
			return;
		}

		if (userMessageCount > terminalUserMessageCountRef.current) {
			setWorkflowRun(null);
			terminalUserMessageCountRef.current = null;
		}
	}, [isTerminal, setWorkflowRun, userMessageCount]);

	// A finished run the user dismissed stays hidden (the mark is saved on the run, so it
	// survives a reload); a new plan is a new run and shows again.
	if (!run || isRunDismissed(run)) return null;

	const { plan } = run;
	const stageCount = plan.stages.length;
	const stageLabel = `${stageCount} stage${stageCount === 1 ? '' : 's'}`;

	const runAction = async (action: StripAction): Promise<void> => {
		if (pendingAction) return;
		setPendingAction(action);
		try {
			const result = await window.maestro.groupChat.workflowAction(
				groupChatId,
				STRIP_ACTIONS[action]
			);
			// The run's change also arrives on `workflowRunChanged`; a refusal arrives only here.
			if (!result.ok) {
				notifyToast({
					color: 'yellow',
					title: STRIP_ACTION_REFUSED[action],
					message: result.error,
					flashWhenToastsOff: true,
				});
			}
		} catch (error) {
			notifyToast({
				color: 'red',
				title: 'Workflow action failed',
				message: ipcErrorMessage(error),
				flashWhenToastsOff: true,
			});
		} finally {
			setPendingAction(null);
		}
	};

	const editStage = async (edit: GroupChatWorkflowStageEdit): Promise<string | null> => {
		try {
			const result = await window.maestro.groupChat.workflowAction(groupChatId, 'edit-stage', edit);
			return result.ok ? null : result.error;
		} catch (error) {
			return ipcErrorMessage(error);
		}
	};

	const Chevron = expanded ? ChevronDown : ChevronUp;
	/** The part of the strip that opens the stage list: `children`, then a chevron. */
	const stagesToggle = (children: ReactNode, className = '') => (
		<button
			type="button"
			onClick={() => setExpanded((open) => !open)}
			aria-expanded={expanded}
			title={expanded ? 'Hide the stages' : 'Show the stages'}
			className={`flex min-w-0 items-center gap-3 whitespace-nowrap text-left ${className}`}
			data-testid="workflow-stages-toggle"
		>
			{children}
			<Chevron className="h-3.5 w-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
		</button>
	);

	// Hidden, not unmounted, while closed: a half-written stage edit outlives a fold. Keyed by
	// the run, so a new plan (or another chat) starts with a clean list.
	const withStageList = (bar: JSX.Element) => (
		<div className="select-none shrink-0" style={{ backgroundColor: theme.colors.bgSidebar }}>
			<div className={expanded ? undefined : 'hidden'}>
				<WorkflowStageList
					key={`${groupChatId}:${plan.runId}`}
					theme={theme}
					run={run}
					participants={participants}
					onEdit={editStage}
					onRefused={(error) =>
						notifyToast({
							color: 'yellow',
							title: 'Could not change the stage',
							message: error,
							flashWhenToastsOff: true,
						})
					}
				/>
			</div>
			{bar}
		</div>
	);

	const rootStyle = {
		backgroundColor: theme.colors.bgSidebar,
		borderColor: theme.colors.border,
		color: theme.colors.textMain,
	};

	const dismissButton = (
		<GhostIconButton
			onClick={() => void runAction('dismiss')}
			disabled={pendingAction !== null}
			ariaLabel="Dismiss workflow result"
			title="Dismiss"
			color={theme.colors.textDim}
			className="shrink-0"
			testId="workflow-strip-dismiss"
		>
			<X className="w-3.5 h-3.5" />
		</GhostIconButton>
	);

	if (run.status === 'complete') {
		return withStageList(
			<div
				className="select-none shrink-0 flex items-center gap-2 border-t px-4 py-2 text-xs"
				style={rootStyle}
				role="status"
				aria-live="polite"
				data-testid="workflow-stage-strip"
			>
				<div className="flex min-w-0 flex-1">
					{stagesToggle(
						<span className="min-w-0 truncate">
							<span className="font-medium" style={{ color: theme.colors.success }}>
								Workflow complete:
							</span>{' '}
							{plan.title} · {stageLabel} finished
						</span>
					)}
				</div>
				{dismissButton}
			</div>
		);
	}

	if (run.status === 'aborted') {
		const failedStage = plan.stages.find((stage) => run.stageStatuses[stage.id] === 'failed');
		// The reason is often the moderator's whole reply (tables, code), already shown in
		// full in the transcript above: render it as markdown in a short scrolling box.
		const reason = run.abortReason?.trim();
		return withStageList(
			<div
				className="select-none shrink-0 flex items-start gap-2 border-t px-4 py-2 text-xs"
				style={rootStyle}
				role="status"
				aria-live="polite"
				data-testid="workflow-stage-strip"
				data-status={failedStage ? 'failed' : 'aborted'}
			>
				<div className="min-w-0 flex-1">
					{stagesToggle(
						<span className="min-w-0 truncate font-medium" style={{ color: theme.colors.error }}>
							{failedStage ? `Workflow failed at ${failedStage.name}:` : 'Workflow aborted:'}
						</span>,
						'max-w-full'
					)}
					{reason ? (
						<div
							className="select-text mt-1 max-h-24 overflow-y-auto"
							data-testid="workflow-abort-reason"
						>
							<Markdown content={reason} theme={theme} preset="chat" className="text-xs" />
						</div>
					) : (
						<div className="truncate">{plan.title}</div>
					)}
				</div>
				{dismissButton}
			</div>
		);
	}

	if (run.status === 'awaiting-approval') {
		return withStageList(
			<div
				className="select-none shrink-0 flex items-center gap-3 border-t px-4 py-2"
				style={rootStyle}
				data-testid="workflow-stage-strip"
			>
				<div className="min-w-0 flex-1">
					{stagesToggle(
						<>
							<span className="truncate text-sm font-medium">{plan.title}</span>
							<span className="shrink-0 text-xs" style={{ color: theme.colors.textDim }}>
								{stageLabel}
							</span>
						</>,
						'max-w-full'
					)}
					<p className="truncate text-xs" style={{ color: theme.colors.textDim }}>
						Open the plan to review or edit its stages. You can also type go, or describe changes.
					</p>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<button
						type="button"
						onClick={() => void runAction('discard')}
						disabled={pendingAction !== null}
						className="rounded border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					>
						Discard
					</button>
					<button
						type="button"
						onClick={() => void runAction('start')}
						disabled={pendingAction !== null}
						className="rounded border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
						style={{
							backgroundColor: theme.colors.accent,
							borderColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
					>
						Start
					</button>
				</div>
			</div>
		);
	}

	const currentStage = plan.stages[run.currentStageIndex];
	const currentStageNumber = stageCount === 0 ? 0 : Math.min(run.currentStageIndex + 1, stageCount);

	return withStageList(
		<div
			className="select-none shrink-0 flex items-center gap-3 border-t px-4 py-2"
			style={rootStyle}
			role="status"
			aria-live="polite"
			data-testid="workflow-stage-strip"
		>
			<div className="flex min-w-0 flex-1">
				{stagesToggle(
					<>
						<span className="flex shrink-0 items-center gap-1" aria-label="Workflow stage progress">
							{plan.stages.map((stage, index) => {
								const status = run.stageStatuses[stage.id] ?? 'pending';
								return (
									<span
										key={stage.id}
										className="h-2 w-2 rounded-full"
										style={{
											backgroundColor: workflowStageStatusColor(theme, status),
											opacity: status === 'pending' || status === 'skipped' ? 0.55 : 1,
										}}
										aria-label={`Stage ${index + 1}, ${stage.name}: ${status}`}
										title={`${stage.name}: ${status}`}
										data-testid={`workflow-stage-pip-${stage.id}`}
										data-status={status}
									/>
								);
							})}
						</span>
						<span className="truncate text-sm font-medium">{currentStage?.name ?? plan.title}</span>
						<span className="shrink-0 text-xs" style={{ color: theme.colors.textDim }}>
							Stage {currentStageNumber} of {stageCount}
						</span>
					</>
				)}
			</div>
			<button
				type="button"
				onClick={() => void runAction('cancel')}
				disabled={pendingAction !== null}
				className="shrink-0 rounded border px-2.5 py-1 text-xs font-medium transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
				style={{ borderColor: `${theme.colors.error}60`, color: theme.colors.error }}
			>
				Cancel
			</button>
		</div>
	);
}
