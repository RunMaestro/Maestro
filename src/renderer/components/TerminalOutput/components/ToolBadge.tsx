import React, { useMemo, useState } from 'react';
import type Convert from 'ansi-to-html';
import {
	AlertCircle,
	ChevronRight,
	FileCode2,
	FileDiff,
	FilePlus2,
	ListChecks,
	Search,
	Terminal,
	Wrench,
} from 'lucide-react';
import type { LogEntry, Theme } from '../../../types';
import { summarizeToolInput, summarizeToolOutput } from '../utils/toolSummaries';
import { describeToolRow, type ToolArchetype } from '../utils/toolPresentation';
import { ToolDetailSurface } from './ToolDetailViews';
import { AgentTaskListCard } from '../../AgentTaskListCard';
import { extractAgentTaskList } from '../../../utils/agentTaskList';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';

function ToolArchetypeIcon({
	archetype,
	isFailed,
	theme,
}: {
	archetype: ToolArchetype;
	isFailed: boolean;
	theme: Theme;
}) {
	if (isFailed) {
		return <AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.error }} />;
	}
	const style = { color: theme.colors.textDim };
	switch (archetype) {
		case 'read':
			return <FileCode2 className="w-3.5 h-3.5 shrink-0" style={style} />;
		case 'edit':
			return <FileDiff className="w-3.5 h-3.5 shrink-0" style={style} />;
		case 'write':
			return <FilePlus2 className="w-3.5 h-3.5 shrink-0" style={style} />;
		case 'bash':
		case 'eval':
			return <Terminal className="w-3.5 h-3.5 shrink-0" style={style} />;
		case 'search':
			return <Search className="w-3.5 h-3.5 shrink-0" style={style} />;
		case 'todo':
			return <ListChecks className="w-3.5 h-3.5 shrink-0" style={style} />;
		default:
			return <Wrench className="w-3.5 h-3.5 shrink-0" style={style} />;
	}
}

/**
 * The compact tool-execution badge:
 *
 * In Studio mode, renders a human-readable work row ("Read package.json  L1-12",
 * "Edited calc.js  +4 -0", "Ran git status -sb") with hover-revealed chevron,
 * quiet tool icon, and purpose-built detail views (terminal, syntax-highlighted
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
		const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

		const toolInput = log.metadata?.toolState?.input;
		const toolOutput = log.metadata?.toolState?.output;
		const taskList = extractAgentTaskList(toolInput);
		const toolStatus = log.metadata?.toolState?.status;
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
							className="group/row flex items-center gap-2 w-full min-w-0 py-1 px-1.5 -mx-1.5 rounded-md text-left transition-colors cursor-pointer"
						>
							<ToolArchetypeIcon archetype={desc.archetype} isFailed={isFailed} theme={theme} />
							<span
								className={`shrink-0 text-xs-plus font-medium ${isRunning && !awaitsApproval ? 'studio-shimmer' : ''}`}
								data-studio-tool-verb
								style={isFailed ? { color: theme.colors.error } : undefined}
							>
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
									<bdi dir="ltr">{target}</bdi>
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
								<span
									className="text-2xs tabular-nums shrink-0"
									data-studio-tool-facts
									style={isFailed ? { color: theme.colors.error } : undefined}
								>
									{desc.facts.join(' · ')}
								</span>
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
							<ToolArchetypeIcon archetype={desc.archetype} isFailed={isFailed} theme={theme} />
							<span
								className={`shrink-0 text-xs-plus font-medium ${isRunning ? 'studio-shimmer' : ''}`}
								data-studio-tool-verb
								style={isFailed ? { color: theme.colors.error } : undefined}
							>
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
				<div className="flex items-start gap-2">
					<span
						className="px-1.5 py-0.5 rounded shrink-0"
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
