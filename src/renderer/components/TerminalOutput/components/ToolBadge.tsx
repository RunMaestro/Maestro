import React, { useCallback, useState } from 'react';
import { AlertCircle, Check, ChevronRight, Copy } from 'lucide-react';
import type { LogEntry, Theme } from '../../../types';
import {
	formatFullToolOutput,
	formatToolInputSections,
	formatToolPreviewLine,
	summarizeToolInput,
	summarizeToolOutput,
} from '../utils/toolSummaries';
import { AgentTaskListCard } from '../../AgentTaskListCard';
import { extractAgentTaskList } from '../../../utils/agentTaskList';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { safeClipboardWrite } from '../../../utils/clipboard';

const CopyTextButton = React.memo(({ text, theme }: { text: string; theme: Theme }) => {
	const [copied, setCopied] = useState(false);
	const handleCopy = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			void safeClipboardWrite(text).then((ok) => {
				if (!ok) return;
				setCopied(true);
				setTimeout(() => setCopied(false), 1200);
			});
		},
		[text]
	);

	return (
		<button
			type="button"
			onClick={handleCopy}
			className="flex items-center gap-1 px-1.5 py-0.5 rounded text-3xs transition-colors hover:bg-white/10"
			style={{ color: copied ? theme.colors.success : theme.colors.textDim }}
			title="Copy to clipboard"
			aria-label="Copy to clipboard"
		>
			{copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
			<span>{copied ? 'Copied' : 'Copy'}</span>
		</button>
	);
});

CopyTextButton.displayName = 'CopyTextButton';

/**
 * The compact tool-execution badge: name pill, status glyph, input summary and
 * (once finished) an output preview.
 *
 * In Studio mode each tool call is an interactive disclosure row: clicking it
 * opens a structured drawer with the full formatted input (command, code, path,
 * arguments) and the unwrapped tool output. In Classic mode it preserves the
 * existing inline badge layout.
 *
 * Extracted from LogItem so the same markup renders a top-level tool entry AND
 * the subagent tool entries nested under a Task badge - there is exactly one
 * tool renderer.
 */
export const ToolBadge = React.memo(({ log, theme }: { log: LogEntry; theme: Theme }) => {
	const studio = useSettingsStore(selectStudioEnabled);
	const [expanded, setExpanded] = useState(false);

	// Extract tool input details for display
	const toolInput = log.metadata?.toolState?.input;
	const toolOutput = log.metadata?.toolState?.output;
	// Checklist-shaped payloads (Claude Code/OpenCode TodoWrite, Codex update_plan)
	// get the richer inline card instead of the generic key/value summary.
	const taskList = extractAgentTaskList(toolInput);
	const toolStatus = log.metadata?.toolState?.status;
	const isFailed = toolStatus === 'failed' || toolStatus === 'error';
	const isRunning = toolStatus === 'running';
	const isFinished = toolStatus === 'completed' || isFailed;

	if (studio) {
		const previewLine = !taskList ? formatToolPreviewLine(log.text, toolInput) : null;
		const inputSections = !taskList ? formatToolInputSections(toolInput) : [];
		const fullOutput = formatFullToolOutput(toolOutput);
		const hasDetails = !taskList && (inputSections.length > 0 || !!fullOutput || isRunning);
		const outputLineCount = fullOutput ? fullOutput.split('\n').length : 0;

		const statusGlyph = isRunning ? (
			<span
				className="animate-pulse shrink-0 text-2xs leading-none"
				style={{ color: theme.colors.warning }}
				aria-label="Running"
			>
				●
			</span>
		) : toolStatus === 'completed' ? (
			<Check
				className="w-3.5 h-3.5 shrink-0"
				style={{ color: theme.colors.success }}
				aria-label="Completed"
			/>
		) : isFailed ? (
			<AlertCircle
				className="w-3.5 h-3.5 shrink-0"
				style={{ color: theme.colors.error }}
				aria-label="Failed"
			/>
		) : null;

		return (
			<div
				className="w-full min-w-0"
				data-studio-tool-call
				data-expanded={expanded || undefined}
				data-tool-status={toolStatus}
			>
				{hasDetails ? (
					<button
						type="button"
						onClick={() => setExpanded((v) => !v)}
						aria-expanded={expanded}
						data-studio-tool-toggle
						className="group flex items-center gap-2 w-full min-w-0 py-1 px-1.5 -mx-1.5 rounded-md text-left transition-colors cursor-pointer"
					>
						<ChevronRight
							className="w-3.5 h-3.5 shrink-0 transition-transform"
							style={{
								color: theme.colors.textDim,
								transform: expanded ? 'rotate(90deg)' : undefined,
							}}
						/>
						<span className="shrink-0 text-xs font-medium capitalize" data-studio-tool-name>
							{log.text}
						</span>
						{previewLine && (
							<span
								className="flex-1 min-w-0 truncate text-xs font-mono"
								data-studio-tool-preview
								title={previewLine}
							>
								{previewLine}
							</span>
						)}
						{!previewLine && <span className="flex-1" />}
						{statusGlyph}
					</button>
				) : (
					<div className="flex items-center gap-2 w-full min-w-0 py-1">
						<span className="shrink-0 text-xs font-medium capitalize" data-studio-tool-name>
							{log.text}
						</span>
						{previewLine && (
							<span className="flex-1 min-w-0 truncate text-xs font-mono" data-studio-tool-preview>
								{previewLine}
							</span>
						)}
						{statusGlyph}
					</div>
				)}

				{taskList && <AgentTaskListCard theme={theme} taskList={taskList} />}

				{expanded && hasDetails && (
					<div
						className="mt-1 mb-1.5 rounded-lg border overflow-hidden"
						data-studio-tool-drawer
						style={{
							borderColor: isFailed ? `${theme.colors.error}45` : undefined,
						}}
					>
						{inputSections.map((section, idx) => (
							<div
								key={`${section.label}-${idx}`}
								className="border-b last:border-b-0"
								data-studio-tool-section="input"
							>
								<div
									className="flex items-center justify-between gap-2 px-3 py-1.5"
									data-studio-tool-section-header
								>
									<div className="flex items-center gap-2 min-w-0">
										<span className="text-3xs font-semibold uppercase tracking-wider shrink-0">
											{section.label}
										</span>
										{section.subtitle && (
											<span
												className="text-3xs font-mono truncate"
												style={{ color: theme.colors.textDim }}
												title={section.subtitle}
											>
												{section.subtitle}
											</span>
										)}
									</div>
									<CopyTextButton text={section.content} theme={theme} />
								</div>
								{section.isDiff ? (
									<pre
										className="py-1.5 m-0 text-xs font-mono max-h-64 overflow-auto scrollbar-thin whitespace-pre-wrap break-words"
										data-studio-tool-section-body
										data-studio-tool-diff
									>
										{section.content.split(/\r?\n/).map((line, lineIdx) => {
											const isMeta =
												line.startsWith('***') ||
												line.startsWith('+++') ||
												line.startsWith('---') ||
												line.startsWith('@@') ||
												/^\[[^\]\r\n]+#[0-9A-Fa-f]{2,}\]/.test(line) ||
												/^(?:PUT|REPLACE|DELETE|INSERT)\b/.test(line);
											const lineKind = isMeta
												? 'meta'
												: line.startsWith('+')
													? 'add'
													: line.startsWith('-')
														? 'remove'
														: 'context';
											return (
												<span key={lineIdx} className="block px-3" data-diff-line={lineKind}>
													{line || ' '}
												</span>
											);
										})}
									</pre>
								) : (
									<pre
										className={`px-3 py-2 m-0 text-xs max-h-60 overflow-auto scrollbar-thin whitespace-pre-wrap break-words ${
											section.isCode ? 'font-mono' : 'font-sans'
										}`}
										data-studio-tool-section-body
										data-diff-block={section.diffTone}
									>
										{section.content}
									</pre>
								)}
							</div>
						))}

						{fullOutput && (
							<div data-studio-tool-section={isFailed ? 'error' : 'output'}>
								<div
									className="flex items-center justify-between gap-2 px-3 py-1.5"
									data-studio-tool-section-header
								>
									<div className="flex items-center gap-2">
										<span
											className="text-3xs font-semibold uppercase tracking-wider"
											style={isFailed ? { color: theme.colors.error } : undefined}
										>
											{isFailed ? 'Error Output' : 'Output'}
										</span>
										<span className="text-3xs" style={{ color: theme.colors.textDim }}>
											{outputLineCount} {outputLineCount === 1 ? 'line' : 'lines'}
										</span>
									</div>
									<CopyTextButton text={fullOutput} theme={theme} />
								</div>
								<pre
									className="px-3 py-2 m-0 text-xs font-mono max-h-72 overflow-auto scrollbar-thin whitespace-pre-wrap break-words"
									data-studio-tool-section-body
									style={isFailed ? { borderLeft: `2px solid ${theme.colors.error}` } : undefined}
								>
									{fullOutput}
								</pre>
							</div>
						)}

						{!fullOutput && isRunning && (
							<div
								className="px-3 py-2 text-xs flex items-center gap-2"
								style={{ color: theme.colors.textDim }}
							>
								<span className="animate-pulse" style={{ color: theme.colors.warning }}>
									●
								</span>
								<span>Running tool...</span>
							</div>
						)}

						{!fullOutput && isFinished && inputSections.length > 0 && (
							<div
								className="px-3 py-1.5 text-3xs"
								data-studio-tool-section-header
								style={{ color: theme.colors.textDim }}
							>
								No output returned
							</div>
						)}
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
	// Show the tool result once it has finished. Without this the
	// compact tool log drops the output entirely (e.g. MCP calls
	// like squash_repos that take no args render as a bare name).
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
});

ToolBadge.displayName = 'ToolBadge';
