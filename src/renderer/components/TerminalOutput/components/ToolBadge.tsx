import React, { useMemo, useState } from 'react';
import type Convert from 'ansi-to-html';
import { ChevronRight, X } from 'lucide-react';
import type { LogEntry, Theme } from '../../../types';
import { summarizeToolInput, summarizeToolOutput } from '../utils/toolSummaries';
import { describeToolRow, toolStepStatus } from '../utils/toolPresentation';
import { ToolDetailSurface } from './ToolDetailViews';
import { ElapsedTimeDisplay } from '../../ThinkingStatusPill';
import { AgentTaskListCard } from '../../AgentTaskListCard';
import { extractAgentTaskList } from '../../../utils/agentTaskList';
import { getBasename } from '../../../../shared/formatters';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';

/**
 * The compact tool-execution badge:
 *
 * In Studio mode, renders a human-readable work row ("Read package.json  L1-12",
 * "Edited calc.js  +4 -0", "Ran git status -sb") with hover-revealed chevron,
 * and purpose-built detail views (terminal, syntax-highlighted
 * file reader, unified diff, grouped search, result-first eval).
 *
 * In Classic mode, preserves the original inline badge layout.
 */
export const ToolBadge = React.memo(
	({
		log,
		theme,
		ansiConverter,
		onFileClick,
		sshRemoteId,
		awaitsApproval = false,
	}: {
		log: LogEntry;
		theme: Theme;
		ansiConverter?: Convert;
		onFileClick?: (path: string) => void;
		/** The remote the agent's files are on, when it works over SSH. */
		sshRemoteId?: string;
		/** Held until the person allows it: nothing has run yet. */
		awaitsApproval?: boolean;
	}) => {
		const studio = useSettingsStore(selectStudioEnabled);
		const phone = usePhoneLayout();
		const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

		const toolInput = log.metadata?.toolState?.input;
		const toolOutput = log.metadata?.toolState?.output;
		const taskList = extractAgentTaskList(toolInput);
		const toolStatus = studio ? toolStepStatus(log) : log.metadata?.toolState?.status;
		const wasStopped = studio && log.metadata?.toolState?.interrupted === true;
		const isFailed = !wasStopped && (toolStatus === 'failed' || toolStatus === 'error');
		const isRunning = toolStatus === 'running';
		const isFinished = toolStatus === 'completed' || isFailed;

		const row = useMemo(
			() =>
				studio && !taskList ? describeToolRow(log.text, toolInput, toolOutput, toolStatus) : null,
			[studio, taskList, log.text, toolInput, toolOutput, toolStatus]
		);

		if (studio) {
			const expanded = manualExpanded !== null ? manualExpanded : false;
			const hasDetails =
				!taskList && (toolInput !== undefined || toolOutput !== undefined || isRunning);

			if (taskList) {
				return (
					<div className="w-full min-w-0" data-studio-tool-call data-tool-status={toolStatus}>
						<AgentTaskListCard theme={theme} taskList={taskList} />
					</div>
				);
			}

			const desc = row!;
			// Beside what ran: why it failed, else what the agent said it is for.
			const note = isFailed ? desc.errorSummary : desc.purpose;
			// What waits for approval is shown whole: the first line cut short says too little.
			const heldCommand = (toolInput as { command?: unknown } | undefined)?.command;
			const target =
				awaitsApproval && typeof heldCommand === 'string' ? heldCommand.trim() : desc.target;
			// A phone has room for the file's name, not for its folder too.
			const shownTarget =
				phone && target && ['read', 'edit', 'write'].includes(desc.archetype)
					? getBasename(target)
					: target;
			return (
				<div
					className="w-full min-w-0"
					data-studio-tool-call
					data-tool-archetype={desc.archetype}
					data-expanded={expanded || undefined}
					data-tool-status={toolStatus}
					data-awaits-approval={awaitsApproval || undefined}
				>
					{hasDetails ? (
						<button
							type="button"
							onClick={() => setManualExpanded(!expanded)}
							aria-expanded={expanded}
							aria-label={desc.target ? `${desc.verb} ${desc.target}` : desc.verb}
							data-studio-tool-toggle
						>
							{isRunning && !awaitsApproval && <span data-studio-spinner aria-hidden="true" />}
							{isFailed && (
								<X size={14} strokeWidth={3} data-studio-failed-mark aria-hidden="true" />
							)}
							<span className="shrink-0 text-xs-plus" data-studio-tool-verb>
								{awaitsApproval
									? 'Waiting for approval'
									: wasStopped
										? 'Stopped'
										: desc.archetype !== 'bash'
											? desc.verb
											: isFailed
												? expanded
													? 'Command failed'
													: 'Failed'
												: expanded
													? isRunning
														? 'Running command'
														: 'Command output'
													: desc.verb}
							</span>
							{desc.target && !(expanded && desc.archetype === 'bash') && (
								<span
									className={`${!expanded && note ? 'shrink' : 'flex-1'} min-w-0 truncate text-xs font-mono`}
									data-studio-tool-preview
									title={target}
								>
									<bdi dir="ltr">{shownTarget}</bdi>
								</span>
							)}
							{!expanded && note && (
								<span
									className="flex-1 min-w-0 truncate text-xs"
									data-studio-tool-note
									title={note}
								>
									{note}
								</span>
							)}
							{(expanded ? desc.archetype === 'bash' || !desc.target : !desc.target && !note) && (
								<span className="flex-1" />
							)}
							{desc.diffCounts && (
								<span className="flex items-center gap-1 text-2xs font-mono tabular-nums shrink-0">
									{desc.diffCounts.added > 0 && (
										<span style={{ color: theme.colors.success }}>+{desc.diffCounts.added}</span>
									)}
									{desc.diffCounts.removed > 0 && (
										<span style={{ color: theme.colors.error }}>-{desc.diffCounts.removed}</span>
									)}
								</span>
							)}
							{desc.facts.length > 0 && (
								<span className="text-2xs tabular-nums shrink-0" data-studio-tool-facts>
									{desc.facts.join(', ')}
								</span>
							)}
							{isRunning && !awaitsApproval && (
								<ElapsedTimeDisplay startTime={log.timestamp} textColor="inherit" />
							)}
							<ChevronRight
								className="w-3.5 h-3.5 shrink-0 transition-all"
								data-studio-row-chevron
								style={{
									color: theme.colors.textDim,
									transform: expanded ? 'rotate(90deg)' : undefined,
								}}
							/>
						</button>
					) : (
						<div className="flex items-center gap-2 w-full min-w-0 py-1">
							<span className="shrink-0 text-xs-plus" data-studio-tool-verb>
								{desc.verb}
							</span>
							{desc.target && (
								<span
									className="flex-1 min-w-0 truncate text-xs font-mono"
									data-studio-tool-preview
								>
									{desc.target}
								</span>
							)}
						</div>
					)}

					{expanded && hasDetails && (
						<div className="mt-1 mb-2 pl-5" data-studio-tool-drawer>
							<ToolDetailSurface
								archetype={desc.archetype}
								toolName={log.text}
								input={toolInput}
								output={toolOutput}
								status={toolStatus}
								theme={theme}
								ansiConverter={ansiConverter}
								onFileClick={onFileClick}
								sshRemoteId={sshRemoteId}
							/>
						</div>
					)}
				</div>
			);
		}

		// Classic mode: preserve original inline badge layout
		const toolSummary =
			!taskList && toolInput !== undefined && toolInput !== null
				? summarizeToolInput(toolInput)
				: null;
		const outputSummary = isFinished ? summarizeToolOutput(toolOutput) : null;

		return (
			<>
				<div className="flex phone:flex-wrap items-start gap-2">
					<span
						className="px-1.5 py-0.5 rounded shrink-0 max-w-full truncate"
						data-log-tag
						style={{
							backgroundColor: `${theme.colors.accent}30`,
							color: theme.colors.accent,
						}}
					>
						{log.text}
					</span>
					{isRunning && (
						<span className="animate-pulse shrink-0 pt-0.5" style={{ color: theme.colors.warning }}>
							●
						</span>
					)}
					{toolStatus === 'completed' && (
						<span className="shrink-0 pt-0.5" style={{ color: theme.colors.success }}>
							✓
						</span>
					)}
					{isFailed && (
						<span className="shrink-0 pt-0.5" style={{ color: theme.colors.error }}>
							!
						</span>
					)}
					{toolSummary?.description && (
						<span className="opacity-50 break-words" style={{ color: theme.colors.textMain }}>
							{toolSummary.description}
						</span>
					)}
				</div>
				{taskList && <AgentTaskListCard theme={theme} taskList={taskList} />}
				{toolSummary?.detail && (
					<div
						className="mt-1 ml-1 pl-2 opacity-70 break-words whitespace-pre-wrap border-l"
						data-tool-detail="input"
						style={{
							color: theme.colors.textMain,
							borderColor: `${theme.colors.accent}40`,
						}}
					>
						{toolSummary.detail}
					</div>
				)}
				{outputSummary && (
					<div
						className="mt-1 ml-1 pl-2 opacity-60 break-words whitespace-pre-wrap border-l"
						data-tool-detail="output"
						style={{
							color: theme.colors.textMain,
							borderColor: `${theme.colors.success}40`,
						}}
					>
						{outputSummary}
					</div>
				)}
			</>
		);
	}
);

ToolBadge.displayName = 'ToolBadge';
