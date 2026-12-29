import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { LogEntry, Theme } from '../../../types';
import { summarizeToolInput, summarizeToolOutput } from '../utils/toolSummaries';
import { AgentTaskListCard } from '../../AgentTaskListCard';
import { extractAgentTaskList } from '../../../utils/agentTaskList';

/**
 * Compact, collapsible 1-line tool-execution status row.
 *
 * Shows a quiet muted status indicator, tool name, and 1-line summary (preferring
 * human-readable `description` / `toolSummary`, or the first line of the input)
 * so live working state streams cleanly without dumping multi-line scripts or raw
 * command output into the transcript. Clicking the row expands the full input
 * detail and output preview on demand.
 */
export const ToolBadge = React.memo(({ log, theme }: { log: LogEntry; theme: Theme }) => {
	const [expanded, setExpanded] = useState(false);

	// Extract tool input details for display
	const toolInput = log.metadata?.toolState?.input;
	// Checklist-shaped payloads (Claude Code/OpenCode TodoWrite, Codex update_plan)
	// get the richer inline card instead of the generic key/value summary.
	const taskList = extractAgentTaskList(toolInput);
	const toolSummary =
		!taskList && toolInput !== undefined && toolInput !== null
			? summarizeToolInput(toolInput)
			: null;
	// Show the tool result inside the expandable drawer once finished.
	const toolStatus = log.metadata?.toolState?.status;
	const outputSummary =
		toolStatus === 'completed' || toolStatus === 'failed' || toolStatus === 'error'
			? summarizeToolOutput(log.metadata?.toolState?.output)
			: null;

	const firstDetailLine = toolSummary?.detail
		? (toolSummary.detail
				.split('\n')
				.map((line) => line.trim())
				.find(Boolean) ?? '')
		: '';
	const isMultiLineDetail = Boolean(toolSummary?.detail && toolSummary.detail.includes('\n'));
	const inlineSummary = toolSummary?.description || firstDetailLine;
	const hasExpandableDetails = Boolean(
		!taskList &&
		(outputSummary ||
			(toolSummary?.detail &&
				(Boolean(toolSummary.description) || isMultiLineDetail || toolSummary.detail.length > 90)))
	);

	const headerContent = (
		<>
			{toolStatus === 'running' && (
				<span className="animate-pulse shrink-0" style={{ color: theme.colors.warning }}>
					●
				</span>
			)}
			{toolStatus === 'completed' && (
				<span className="shrink-0 opacity-75" style={{ color: theme.colors.success }}>
					✓
				</span>
			)}
			{(toolStatus === 'failed' || toolStatus === 'error') && (
				<span className="shrink-0" style={{ color: theme.colors.error }}>
					!
				</span>
			)}
			<span className="shrink-0 font-medium" style={{ color: theme.colors.textDim }}>
				{log.text}
			</span>
			{inlineSummary && (
				<span className="truncate opacity-65" style={{ color: theme.colors.textDim }}>
					{inlineSummary}
				</span>
			)}
			{hasExpandableDetails &&
				(expanded ? (
					<ChevronDown
						className="w-3.5 h-3.5 shrink-0 opacity-50"
						style={{ color: theme.colors.textDim }}
					/>
				) : (
					<ChevronRight
						className="w-3.5 h-3.5 shrink-0 opacity-50"
						style={{ color: theme.colors.textDim }}
					/>
				))}
		</>
	);

	return (
		<div className="min-w-0">
			{hasExpandableDetails ? (
				<button
					type="button"
					onClick={() => setExpanded((prev) => !prev)}
					aria-expanded={expanded}
					className="flex items-center gap-2 max-w-full text-left text-xs py-0.5 rounded hover:opacity-100 opacity-85 transition-opacity"
				>
					{headerContent}
				</button>
			) : (
				<div className="flex items-center gap-2 max-w-full text-xs py-0.5 opacity-85">
					{headerContent}
				</div>
			)}
			{taskList && <AgentTaskListCard theme={theme} taskList={taskList} />}
			{expanded && (
				<div
					className="mt-1.5 ml-3 pl-3 py-2 pr-2 rounded-md border text-xs font-mono space-y-2 max-h-64 overflow-y-auto scrollbar-thin"
					style={{
						backgroundColor: `color-mix(in srgb, ${theme.colors.bgSidebar} 75%, transparent)`,
						borderColor: theme.colors.border,
					}}
				>
					{toolSummary?.detail && (
						<div
							className="opacity-80 break-words whitespace-pre-wrap"
							style={{ color: theme.colors.textMain }}
						>
							{toolSummary.detail}
						</div>
					)}
					{outputSummary && (
						<div
							className="opacity-65 break-words whitespace-pre-wrap pt-1.5 border-t"
							style={{
								color: theme.colors.textMain,
								borderColor: theme.colors.border,
							}}
						>
							{outputSummary}
						</div>
					)}
				</div>
			)}
		</div>
	);
});

ToolBadge.displayName = 'ToolBadge';
