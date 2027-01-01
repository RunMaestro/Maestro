import React, { lazy, Suspense, useRef, useCallback, useLayoutEffect, useState, memo } from 'react';
import {
	ChevronDown,
	ChevronUp,
	Trash2,
	Copy,
	Check,
	Eye,
	FileText,
	RotateCcw,
	AlertCircle,
	Save,
	Share2,
	Hammer,
	GitFork,
	Pin,
	ShipWheel,
} from 'lucide-react';
import type { LogItemProps } from '../types';
import type { LogEntry } from '../../../types';
import {
	processLogTextHelper,
	filterTextByLinesHelper,
	getCachedAnsiHtml,
} from '../../../utils/textProcessing';
import { JumpToMessageTopButton } from '../../JumpToMessageTopButton';
import { shortcutSuffix } from '../../ui/ShortcutHint';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { agentErrorCause } from '../../../utils/agentErrorReport';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import { LogFilterControls } from '../../LogFilterControls';
import { linkifyNode } from '../../../utils/linkify';
import { formatDurationWords, formatTurnDuration } from '../../../../shared/duration';
import { sessionImageThumbnailSrc } from '../../../../shared/sessionImageRefs';
import { withoutFailureScreen } from '../../../../shared/failureScreen';
import { getStatusForeground } from '../../../../shared/colorContrast';
import { displayImageSrc } from '../../../utils/sessionImageSrc';
import { RetryStatusCard } from '../../RetryStatusCard';
import { SnoozeReturnCard } from '../../SnoozeReturnCard';
import { AgentDelegationCard } from '../../AgentDelegationCard';
import { DelegationSummaryCard } from '../../DelegationSummaryCard';
import { DispatchCallbackCard } from '../../DispatchCallbackCard';
import { parseDispatchCallbackPrompt } from '../../../../shared/dispatchCallbackCard';
import { ContextCompactionCard } from '../../ContextCompactionCard';
import { DeclinedStepCard } from '../../DeclinedStepCard';
import { RefusalSideStepCard, refusalSideStepColor } from '../../RefusalSideStepCard';
import { ContextTranslationCard } from '../../ContextTranslationCard';
import { ShellCommandCard } from '../../ShellCommandCard';
import { getTokenSourcePill } from '../../../../shared/claudeTokenModeLabel';
import { stripBlankLineEdges } from '../../../../shared/stringUtils';
import { turnPillStyles, TurnSettingPills } from '../../ui/TurnSettingPills';
import { elementOverlapsAny } from '../../../utils/rectOverlap';
import { isWebKitEngine } from '../../../utils/platformUtils';
import { CrossAgentResponseHeader } from '../../CrossAgentResponseHeader';
import { SteeredMessageHeader, SteerTurnConnector } from '../../SteeredMessageHeader';
import { BubbleHeaderBar } from '../../ui/BubbleHeaderBar';
import { AUTO_DRIVE_LABEL } from '../../../../shared/autoDrive';
import { findHeldQuestion } from '../../../../shared/autorunMarkers';
import { MarkerPill } from '../../Markdown/components/MarkerPill';
import { isAnswerEntry, steerJoinsRunningTurn } from '../../../utils/logEntries';
import { isHiddenProgressEntry } from '../utils/collapseAiResponseLogs';
import { SessionRecoveryCardConnector } from './SessionRecoveryCardConnector';
import { StudioThinkingFold } from './StudioThinkingFold';
import { ToolBadge } from './ToolBadge';
import { codexDirectivesLiveForSource } from '../../../services/codexFollowup';
import { OriginHostPill } from '../../ui/OriginHostPill';

/**
 * `content-visibility: auto` for a transcript row, or nothing on WebKit.
 *
 * A row above the viewport that grows from its estimate to its real height pushes
 * everything under it down. Chromium corrects `scrollTop` for that. WebKit does
 * not, so every scroll-up on an iPhone or in Safari threw the reader further back
 * in the history, and a jump to the bottom landed short of it. Test the engine,
 * not `CSS.supports('overflow-anchor', 'auto')`: Safari 27 answers true and still
 * jumps.
 */
export const offscreenRowStyle = (estimatedHeight: number): React.CSSProperties | undefined =>
	isWebKitEngine()
		? undefined
		: { contentVisibility: 'auto', containIntrinsicSize: `auto ${estimatedHeight}px` };
const OFFSCREEN_ROW_120 = offscreenRowStyle(120);
const OFFSCREEN_ROW_80 = offscreenRowStyle(80);
const OFFSCREEN_ROW_36 = offscreenRowStyle(36);

/**
 * The empty box that keeps a row's place until it is drawn (useDeferredRestoreRows).
 * It must measure what the drawn row measures off screen, so it has the same
 * estimate, padding and styling hooks: a different height moves the reader.
 */
export const DeferredLogRow = memo(function DeferredLogRow({
	log,
	index,
}: {
	log: LogEntry;
	index: number;
}): React.ReactElement {
	// The same order LogItem picks its card in.
	const isPill =
		!log.shellCommand &&
		!log.snoozeReturn &&
		(!!log.delegation ||
			!!log.contextCompaction ||
			(log.source === 'user' && parseDispatchCallbackPrompt(log.text ?? '') !== null));
	const isCard = isPill || !!log.shellCommand || !!log.snoozeReturn || !!log.retryOutageId;
	const estimate = isPill ? 36 : log.snoozeReturn && !log.shellCommand ? 80 : 120;
	return (
		<div
			className={`px-3 sm:px-6 ${isPill ? 'py-1.5' : 'py-2'}`}
			data-log-index={index}
			data-log-id={log.id}
			data-log-role={isCard ? undefined : log.source === 'user' ? 'user' : 'agent'}
			data-log-source={isCard ? undefined : log.source}
			data-deferred-row
			aria-hidden="true"
			style={{ contain: 'size', containIntrinsicSize: `auto ${estimate}px` }}
		/>
	);
});

/** Only a chat that Pianola writes in ever needs it. */
const PianolaMark = lazy(() =>
	import('../../PianolaDashboard/PianolaMark').then((m) => ({ default: m.PianolaMark }))
);

/**
 * Shallow content comparison for the nested subagent tool entries. Identity is
 * useless here (the grouping helper allocates a fresh array per render), and a
 * child's `toolState.status` flipping running -> completed must re-render the
 * parent entry that hosts it.
 */
const sameSubagentLogs = (prev?: LogEntry[], next?: LogEntry[]): boolean => {
	if (prev === next) return true;
	if (!prev || !next) return false;
	if (prev.length !== next.length) return false;
	return prev.every(
		(log, i) =>
			log.id === next[i].id &&
			log.text === next[i].text &&
			log.metadata?.toolState?.status === next[i].metadata?.toolState?.status
	);
};

/**
 * The clock in a transcript row's left gutter: the time for today, or the date
 * over the time for any other day.
 */
function LogTimestamp({ timestamp }: { timestamp: number }): React.ReactElement {
	const logDate = new Date(timestamp);
	const time = logDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	if (logDate.toDateString() === new Date().toDateString()) {
		return <>{time}</>;
	}
	const year = logDate.getFullYear();
	const month = String(logDate.getMonth() + 1).padStart(2, '0');
	const day = String(logDate.getDate()).padStart(2, '0');
	return (
		<>
			<div>
				{year}-{month}-{day}
			</div>
			<div>{time}</div>
		</>
	);
}

/**
 * Shared row shell for non-bubble transcript cards (shell commands, snooze
 * returns, delegations, dispatch callbacks, context compactions, side-stepped refusals, retry status)
 * so every card aligns with the message gutter and carries the same
 * `data-log-*` attributes and content-visibility hint. `reversed` mirrors the
 * row, gutter on the right, the way a reversed message bubble does.
 */
function LogCardRow({
	rowRef,
	index,
	logId,
	compact = false,
	reversed = false,
	contentVisibility,
	timestamp,
	timestampTestId,
	fontFamily,
	textDim,
	children,
}: {
	rowRef: React.Ref<HTMLDivElement>;
	index: number;
	logId: string;
	compact?: boolean;
	reversed?: boolean;
	contentVisibility?: React.CSSProperties;
	timestamp?: number;
	timestampTestId?: string;
	fontFamily?: string;
	textDim?: string;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<div
			ref={rowRef}
			className={`flex gap-4 px-3 sm:px-6 ${reversed ? 'sm:flex-row-reverse' : ''} ${compact ? 'py-1.5' : 'py-2'}`}
			data-log-index={index}
			data-log-id={logId}
			style={contentVisibility}
		>
			{timestamp !== undefined ? (
				<div
					className={`hidden sm:block w-20 shrink-0 text-2xs sm:pt-1 ${reversed ? 'text-right' : 'text-left'}`}
					style={{ fontFamily, color: textDim, opacity: 0.6 }}
					data-testid={timestampTestId}
				>
					<LogTimestamp timestamp={timestamp} />
				</div>
			) : (
				<div className="hidden sm:block w-20 shrink-0" />
			)}
			<div className="flex-1 min-w-0">{children}</div>
		</div>
	);
}

function LogHoverActionButton({
	onClick,
	color,
	title,
	ariaLabel,
	alwaysVisible = false,
	ariaPressed,
	testId,
	children,
}: {
	onClick: () => void;
	color: string;
	title: string;
	ariaLabel?: string;
	alwaysVisible?: boolean;
	ariaPressed?: boolean;
	testId?: string;
	children: React.ReactNode;
}) {
	return (
		<button
			onClick={onClick}
			className={`p-1.5 rounded hover:!opacity-100 focus:!opacity-100 ${alwaysVisible ? 'opacity-100' : 'opacity-0 group-hover:opacity-50 group-focus-within:opacity-50'}`}
			style={{ color }}
			title={title}
			aria-label={ariaLabel ?? title}
			aria-pressed={ariaPressed}
			data-testid={testId}
		>
			{children}
		</button>
	);
}

type LogItemComponentProps = LogItemProps & {
	/** Lifted from TerminalOutput so mounted LogItems don't each subscribe to settingsStore. */
	chatRawTextKeys?: string[];
};

const LogItemInner = memo(
	({
		log,
		index,
		isTerminal,
		isAIMode,
		theme,
		fontFamily,
		maxOutputLines,
		lastUserCommand,
		isExpanded,
		onToggleExpanded,
		subagentLogs,
		localFilterQuery,
		filterMode,
		activeLocalFilter,
		onToggleLocalFilter,
		onSetLocalFilterQuery,
		onSetFilterMode,
		onClearLocalFilter,
		deleteConfirmLogId,
		onDeleteLog,
		onSetDeleteConfirmLogId,
		scrollContainerRef,
		setLightboxImage,
		copyToClipboard,
		ansiConverter,
		markdownEditMode,
		onToggleMarkdownEditMode,
		onReplayMessage,
		fileTree,
		cwd,
		projectRoot,
		onFileClick,
		sshRemoteId,
		onShowErrorDetails,
		onSaveToFile,
		ghCliAvailable,
		onPublishGist,
		publishedGistUrl,
		onForkConversation,
		isPinned = false,
		onTogglePin,
		onShowPins,
		bionifyReadingMode,
		bionifyIntensity,
		bionifyAlgorithm,
		userMessageAlignment,
		responseDurationMs,
		showTurnProvider,
		steerRunContinues,
		refusalSideStepRow,
		awaitsApproval,
		showSender,
		codexDirectives,
		codexFollowupTabId,
		isClaudeCode,
		isAdaptiveMode,
		showProviderModePill,
		chatRawTextKeys,
		isStreamingThinking,
		thinkingDurationMs,
		inlineThinking,
		sessionId,
		onSessionRecover,
		isRecoveringSession,
		sessionRecoveryError,
	}: LogItemComponentProps) => {
		// Ref for the log item container - used for scroll-into-view on expand
		const logItemRef = useRef<HTMLDivElement>(null);
		// Turn attribution pills in the footer. They yield to the hover-revealed
		// footer controls, but only when the two actually overlap: measured on
		// hover and written straight to the DOM so a hover never re-renders.
		// Hover-only action controls are deferred until first pointer enter / focus
		// so long transcripts do not keep ~35 hidden button/SVG DOM nodes per row.
		const [actionsMounted, setActionsMounted] = useState(false);
		const studio = useSettingsStore(selectStudioEnabled);
		const showHoverActions = actionsMounted || deleteConfirmLogId === log.id;
		const turnPillsRef = useRef<HTMLDivElement>(null);
		const measureTurnPillsCollision = useCallback(() => {
			const pills = turnPillsRef.current;
			const bubble = pills?.parentElement;
			if (!pills || !bubble) return;
			const controls = bubble.querySelectorAll(':scope > [data-message-footer-control]');
			pills.toggleAttribute('data-collides', elementOverlapsAny(pills, controls));
		}, []);
		useLayoutEffect(() => {
			if (showHoverActions) {
				measureTurnPillsCollision();
			}
		}, [showHoverActions, measureTurnPillsCollision]);
		const handleRowMouseEnter = useCallback(() => {
			setActionsMounted(true);
			measureTurnPillsCollision();
		}, [measureTurnPillsCollision]);
		const handleRowMouseLeave = useCallback(() => {
			if (deleteConfirmLogId === log.id) return;
			const row = logItemRef.current;
			if (row && document.activeElement && row.contains(document.activeElement)) return;
			setActionsMounted(false);
		}, [deleteConfirmLogId, log.id]);
		const handleRowFocusCapture = useCallback(() => {
			setActionsMounted(true);
		}, []);
		const handleRowBlurCapture = useCallback(
			(e: React.FocusEvent<HTMLDivElement>) => {
				if (deleteConfirmLogId === log.id) return;
				const nextTarget = e.relatedTarget as Node | null;
				if (nextTarget && logItemRef.current?.contains(nextTarget)) return;
				if (!logItemRef.current?.matches(':hover')) {
					setActionsMounted(false);
				}
			},
			[deleteConfirmLogId, log.id]
		);

		// Handle expand toggle with scroll adjustment
		const handleExpandToggle = useCallback(() => {
			const wasExpanded = isExpanded;
			onToggleExpanded(log.id);

			// After expanding, scroll to ensure the bottom of the item is visible
			if (!wasExpanded) {
				// Use setTimeout to wait for the DOM to update after expansion
				setTimeout(() => {
					const logItem = logItemRef.current;
					const container = scrollContainerRef.current;
					if (logItem && container) {
						const itemRect = logItem.getBoundingClientRect();
						const containerRect = container.getBoundingClientRect();

						// Check if the bottom of the item is below the visible area
						const itemBottom = itemRect.bottom;
						const containerBottom = containerRect.bottom;

						if (itemBottom > containerBottom) {
							// Scroll to show the bottom of the item with some padding
							const scrollAmount = itemBottom - containerBottom + 20; // 20px padding
							container.scrollBy({ top: scrollAmount, behavior: 'smooth' });
						}
					}
				}, 50); // Small delay to allow React to re-render
			}
		}, [isExpanded, log.id, onToggleExpanded, scrollContainerRef]);

		// Strip command echo from terminal output
		let textToProcess = log.text;
		if (isTerminal && log.source !== 'user' && lastUserCommand) {
			if (textToProcess.startsWith(lastUserCommand)) {
				textToProcess = textToProcess.slice(lastUserCommand.length);
				if (textToProcess.startsWith('\r\n')) {
					textToProcess = textToProcess.slice(2);
				} else if (textToProcess.startsWith('\n') || textToProcess.startsWith('\r')) {
					textToProcess = textToProcess.slice(1);
				}
			}
		}

		const processedText = processLogTextHelper(textToProcess, isTerminal && log.source !== 'user');

		// Skip rendering stderr entries that have no actual content
		if (log.source === 'stderr' && !processedText.trim()) {
			return null;
		}

		// Separate stdout and stderr for terminal output
		const separated =
			log.source === 'stderr'
				? { stdout: '', stderr: processedText }
				: { stdout: processedText, stderr: '' };

		// Apply local filter if active for this log entry
		const filteredStdout =
			localFilterQuery && log.source !== 'user'
				? filterTextByLinesHelper(
						separated.stdout,
						localFilterQuery,
						filterMode.mode,
						filterMode.regex
					)
				: separated.stdout;
		const filteredStderr =
			localFilterQuery && log.source !== 'user'
				? filterTextByLinesHelper(
						separated.stderr,
						localFilterQuery,
						filterMode.mode,
						filterMode.regex
					)
				: separated.stderr;

		// Check if filter returned no results
		const hasNoMatches =
			localFilterQuery && !filteredStdout.trim() && !filteredStderr.trim() && log.source !== 'user';

		// For stderr entries, use stderr content; for all others, use stdout content
		const contentToDisplay = log.source === 'stderr' ? filteredStderr : filteredStdout;

		// PERF: Convert ANSI codes to HTML using cache.
		// Search highlighting is now applied at the scroll-container level via CSS Custom
		// Highlight API in TerminalOutput, so per-log markers are no longer needed.
		const htmlContent =
			isTerminal && log.source !== 'user'
				? getCachedAnsiHtml(contentToDisplay, theme.id, ansiConverter)
				: contentToDisplay;

		const filteredText = contentToDisplay;

		// Count lines in the filtered text
		const lineCount = filteredText.split('\n').length;
		const shouldCollapse = lineCount > maxOutputLines && maxOutputLines !== Infinity;

		// Truncate text if collapsed
		const displayText =
			shouldCollapse && !isExpanded
				? filteredText.split('\n').slice(0, maxOutputLines).join('\n')
				: filteredText;

		// PERF: Sanitize with DOMPurify, using cache for ANSI conversion.
		// Search highlighting is handled at the scroll-container level.
		const displayHtmlContent =
			shouldCollapse && !isExpanded && isTerminal && log.source !== 'user'
				? getCachedAnsiHtml(displayText, theme.id, ansiConverter)
				: htmlContent;

		/*
		 * Codex followup chips are an ASSISTANT affordance.
		 *
		 * `codexDirectives` says the owning agent is Codex; this says which of
		 * this component's bodies the syntax is live in. Only text the agent
		 * itself produced qualifies - `stdout` / `ai`, the same pair
		 * `useAgentExitListener` treats as the assistant's own output. A directive
		 * in a USER message is text the user typed, so it stays the text they
		 * typed, and the same holds for the AI-command body (a generated shell
		 * command), an error body, a thinking block, and tool output: in all of
		 * those the string describes the format rather than offering an action.
		 */
		const codexDirectivesForBody =
			Boolean(codexDirectives) && codexDirectivesLiveForSource(log.source);
		// No tab means no conversation for a click to land in, so the directives
		// still render (as their label) but without a control on them.
		const codexFollowup =
			codexDirectivesForBody && codexFollowupTabId
				? { sessionId, tabId: codexFollowupTabId }
				: undefined;
		// A shell fence's Run button follows the same "agent's own output in a live
		// tab" rule, but for every provider: a command an agent offers is an offer
		// whoever the agent is. A fence in a user message stays copy-only.
		const commandRun =
			codexDirectivesLiveForSource(log.source) && codexFollowupTabId
				? { sessionId, tabId: codexFollowupTabId }
				: undefined;

		// A question only the user can answer. Its marker is a comment, which renders
		// as nothing, so the pill is how the user sees that Auto Drive left it alone.
		const heldQuestion = isAIMode && isAnswerEntry(log) ? findHeldQuestion(log.text) : null;

		const isUserMessage = log.source === 'user';
		// Which way a row on the agent's side runs. The delegation cards use this
		// directly: a dispatch callback is stored as a user message, but it is the
		// agent's own hand-off coming back.
		const isAgentSideReversed = userMessageAlignment === 'right';
		const isReversed = isUserMessage ? userMessageAlignment === 'left' : isAgentSideReversed;
		// A message steered into a turn that was already running wears a header
		// saying so. One the turn took (or may yet take) is also stitched to the
		// entry above it; one taken as a follow-up stands alone.
		const isSteered = isUserMessage && isAIMode && Boolean(log.steered);
		const isStitchedSteer = isSteered && steerJoinsRunningTurn(log);
		const isUnboxedAiReply =
			!studio &&
			isAIMode &&
			!isUserMessage &&
			!log.metadata?.crossAgent &&
			log.source !== 'stderr' &&
			log.source !== 'error';

		// An AI-command entry is a header pill plus an ordinary prompt body. The
		// body is authored markdown like any other chat message, so it goes through
		// the markdown stack too - raw source only in edit mode or a shell tab.
		const renderAiCommandBody = (text: string) =>
			isAIMode && !markdownEditMode ? (
				<MarkdownRenderer
					content={text}
					theme={theme}
					onCopy={copyToClipboard}
					enableBionifyReadingMode={bionifyReadingMode}
					bionifyIntensity={bionifyIntensity}
					bionifyAlgorithm={bionifyAlgorithm}
					fileTree={fileTree}
					cwd={cwd}
					projectRoot={projectRoot}
					onFileClick={onFileClick}
					sshRemoteId={sshRemoteId}
					chatLineBreaks
					chatMath
				/>
			) : (
				<div className="whitespace-pre-wrap text-sm break-words">{linkifyNode(text, theme)}</div>
			);

		// A slash command expands to a long authored prompt the user already knows,
		// so its body starts COLLAPSED to the first line and the header pill toggles
		// it. It rides the per-log `isExpanded` state rather than local state so the
		// choice survives the virtualized list remounting the row.
		const renderAiCommandCard = (aiCommand: NonNullable<LogEntry['aiCommand']>) => {
			const firstLine = filteredText.split('\n').find((line) => line.trim()) ?? '';
			const hasMore = filteredText.trim() !== firstLine.trim();
			return (
				<div className="space-y-3">
					<button
						type="button"
						onClick={handleExpandToggle}
						aria-expanded={isExpanded}
						className="card-button w-full flex items-center gap-2 px-3 py-2 rounded-lg border text-left hover:opacity-80 transition-opacity"
						style={{
							backgroundColor: theme.colors.accent + '15',
							borderColor: theme.colors.accent + '30',
						}}
					>
						<span className="font-mono font-bold text-sm" style={{ color: theme.colors.accent }}>
							{aiCommand.command}:
						</span>
						<span className="text-sm flex-1 min-w-0" style={{ color: theme.colors.textMain }}>
							{aiCommand.description}
						</span>
						{isExpanded ? (
							<ChevronUp className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
						) : (
							<ChevronDown
								className="w-3.5 h-3.5 shrink-0"
								style={{ color: theme.colors.textDim }}
							/>
						)}
					</button>
					{isExpanded ? (
						<div style={{ color: theme.colors.textMain }}>{renderAiCommandBody(filteredText)}</div>
					) : (
						<div
							className="text-sm truncate cursor-pointer"
							style={{ color: theme.colors.textDim }}
							onClick={handleExpandToggle}
							title="Show full prompt"
						>
							{firstLine}
							{hasMore && ' …'}
						</div>
					)}
				</div>
			);
		};

		// Command mode: a `!command` run renders as its own terminal-output card
		// (monospace, ANSI preserved) rather than a markdown chat bubble.
		if (log.shellCommand) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					contentVisibility={OFFSCREEN_ROW_120}
				>
					<ShellCommandCard
						log={log}
						theme={theme}
						fontFamily={fontFamily}
						ansiConverter={ansiConverter}
						showSender={showSender}
						onDelete={onDeleteLog}
						deleteConfirmLogId={deleteConfirmLogId}
						onSetDeleteConfirmLogId={onSetDeleteConfirmLogId}
					/>
				</LogCardRow>
			);
		}

		// A snoozed tab that came back marks the gap with its own card, carrying
		// the note the user left themselves. Same clean row as the other cards.
		if (log.snoozeReturn) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					contentVisibility={OFFSCREEN_ROW_80}
				>
					<SnoozeReturnCard log={log} theme={theme} />
				</LogCardRow>
			);
		}

		// This agent handed work or a question to another agent from its shell.
		// A compact pill in the same clean row, so the hand-off reads in place.
		if (log.delegation) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					compact
					reversed={isAgentSideReversed}
					contentVisibility={OFFSCREEN_ROW_36}
					timestamp={log.timestamp}
					timestampTestId="agent-delegation-timestamp"
					fontFamily={fontFamily}
					textDim={theme.colors.textDim}
				>
					<AgentDelegationCard log={log} theme={theme} />
				</LogCardRow>
			);
		}

		// Every hand-off above has reported back: what happened, in one card. It
		// speaks for the agent, so it sits on the agent's side of the chat.
		if (log.delegationSummary) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					reversed={isReversed}
					contentVisibility={OFFSCREEN_ROW_120}
					timestamp={log.timestamp}
					fontFamily={fontFamily}
					textDim={theme.colors.textDim}
				>
					<DelegationSummaryCard record={log.delegationSummary} theme={theme} />
				</LogCardRow>
			);
		}

		// A dispatch this agent sent has finished and woken it. The wake arrives
		// as the raw `[Maestro dispatch callback]` prompt (it must stay a real
		// turn the agent reads); here we parse that known text back into a clean
		// result card for the human. Non-default (`--callback-prompt`) bodies do
		// not parse and fall through to plain text.
		const dispatchCallback =
			log.source === 'user' ? parseDispatchCallbackPrompt(log.text ?? '') : null;
		if (dispatchCallback) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					compact
					reversed={isAgentSideReversed}
					contentVisibility={OFFSCREEN_ROW_36}
					timestamp={log.timestamp}
					fontFamily={fontFamily}
					textDim={theme.colors.textDim}
				>
					<DispatchCallbackCard parsed={dispatchCallback} theme={theme} />
				</LogCardRow>
			);
		}

		// A side-step pill whose question is in the transcript is that question's
		// header (see refusalSideStepRows), not a row of its own.
		if (refusalSideStepRow?.role === 'marker') return null;

		// Context changes share the compact hand-off row, outside response grouping.
		if (log.contextCompaction || log.contextTranslation || log.refusalSideStep) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					compact
					contentVisibility={OFFSCREEN_ROW_36}
				>
					{log.contextTranslation ? (
						<ContextTranslationCard
							translation={log.contextTranslation}
							text={log.text}
							theme={theme}
						/>
					) : log.refusalSideStep ? (
						<RefusalSideStepCard record={log.refusalSideStep} theme={theme} />
					) : (
						<ContextCompactionCard log={log} theme={theme} />
					)}
				</LogCardRow>
			);
		}

		// The offer under a reply that declined a step. `codexFollowupTabId` is the tab drawn here.
		if (log.declinedStep) {
			if (log.declinedStep.status === 'dismissed') return null;
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					compact
					contentVisibility={OFFSCREEN_ROW_36}
				>
					<DeclinedStepCard
						log={log}
						theme={theme}
						sessionId={sessionId}
						tabId={codexFollowupTabId}
					/>
				</LogCardRow>
			);
		}

		// Agent Resilience: an outage marker renders as a live status card in a
		// clean row (no error-tinted bubble chrome), left gutter kept for alignment.
		if (log.retryOutageId) {
			return (
				<LogCardRow
					rowRef={logItemRef}
					index={index}
					logId={log.id}
					contentVisibility={OFFSCREEN_ROW_120}
				>
					<RetryStatusCard
						outageId={log.retryOutageId}
						theme={theme}
						fallbackText={log.text}
						sessionId={sessionId}
					/>
				</LogCardRow>
			);
		}

		// Cross-agent (@@mention) reply provenance. When set, this AI entry was
		// produced by a DIFFERENT agent the user consulted; it gets a tinted
		// bubble + attribution pill (Phase 04). Themes may override the tint via
		// the crossAgentBubbleBg / crossAgentBubbleBorder tokens; otherwise we
		// derive a subtle accent wash with the same color-mix idiom the user
		// bubble uses below, so every theme reads correctly for free.
		const crossAgent = log.metadata?.crossAgent;
		const isCrossAgentStreaming = !!crossAgent?.streaming;
		// Phase 05: a failed consult surfaces inline as a red-tinted variant of the
		// cross-agent bubble (never throws). Otherwise the normal accent wash.
		const isCrossAgentError = !!crossAgent?.error;
		const crossAgentBubbleBg = isCrossAgentError
			? `color-mix(in srgb, ${theme.colors.error} 12%, ${theme.colors.bgActivity})`
			: (theme.colors.crossAgentBubbleBg ??
				`color-mix(in srgb, ${theme.colors.accent} 14%, ${theme.colors.bgActivity})`);
		const crossAgentBubbleBorder = isCrossAgentError
			? theme.colors.error + '66'
			: (theme.colors.crossAgentBubbleBorder ?? theme.colors.accent + '55');
		// A side-stepped refusal: the message asked again and the Refusal model's
		// answer share one hue, so the detour reads as a pair in the conversation.
		const sideStepColor = refusalSideStepRow ? refusalSideStepColor(theme) : undefined;
		const sideStepBubbleBg = sideStepColor
			? isUserMessage
				? `color-mix(in srgb, ${sideStepColor} 20%, ${theme.colors.bgSidebar})`
				: `color-mix(in srgb, ${sideStepColor} 10%, ${theme.colors.bgActivity})`
			: undefined;

		const jumpToTop = showHoverActions && (
			<JumpToMessageTopButton
				scrollContainerRef={scrollContainerRef}
				messageRef={logItemRef}
				evaluateOnMount
				theme={theme}
			/>
		);
		// What the turn ran under. Studio adds it to the row that says when and how long.
		const showsTurnPills =
			!crossAgent &&
			log.source !== 'user' &&
			Boolean(
				(isClaudeCode && showProviderModePill) ||
				showTurnProvider ||
				log.turnModel ||
				log.turnEffort ||
				log.turnRunOn ||
				log.turnAuto
			);
		const turnPills = showsTurnPills && (
			<>
				{isClaudeCode &&
					showProviderModePill &&
					(() => {
						const { label, title } = getTokenSourcePill({
							mode: log.renderStyle === 'text-stream' ? 'interactive' : 'api',
							adaptive: isAdaptiveMode,
						});
						return (
							<span
								className="text-2xs px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap"
								style={turnPillStyles(theme.colors).accent}
								title={title}
							>
								{label}
							</span>
						);
					})()}
				<TurnSettingPills
					theme={theme}
					provider={showTurnProvider ? log.turnProvider : undefined}
					model={log.turnModel}
					effort={log.turnEffort}
					runOn={log.turnRunOn}
					auto={log.turnAuto}
				/>
			</>
		);

		const isStudioOrdinaryReply =
			studio &&
			!isUserMessage &&
			isAIMode &&
			!crossAgent &&
			log.source !== 'tool' &&
			log.source !== 'thinking' &&
			log.source !== 'stderr' &&
			log.source !== 'error';

		return (
			<div
				ref={logItemRef}
				onMouseEnter={handleRowMouseEnter}
				onMouseLeave={handleRowMouseLeave}
				onFocusCapture={handleRowFocusCapture}
				onBlurCapture={handleRowBlurCapture}
				// Narrow screens (phones / web-desktop mobile): the fixed side gutter
				// for the timestamp costs ~96px of bubble width, so the row stacks -
				// timestamp above, bubble full-width. From `sm` up it's the classic
				// side-by-side layout with the w-20 timestamp column.
				// A stitched steer pulls itself up over the previous row's bottom padding
				// so its connector starts at the bubble above (see SteerTurnConnector).
				className={`flex flex-col gap-1 sm:gap-4 group ${isReversed ? 'sm:flex-row-reverse' : 'sm:flex-row'} px-3 sm:px-6 py-2 ${isStitchedSteer ? 'sm:-mt-2' : ''}`}
				data-log-index={index}
				// Jump anchor for cross-tab message search. For a collapsed response
				// group this is the FIRST entry's id (see buildRenderedIdMap).
				data-log-id={log.id}
				// Styling hooks only (studio.css): who spoke, the bubble, and the time gutter.
				data-log-role={isUserMessage ? 'user' : 'agent'}
				data-log-source={log.source}
				// Styling hook (studio.css): this row is half of a side-stepped refusal.
				data-refusal-side-step={refusalSideStepRow?.role}
				data-studio-reply={isStudioOrdinaryReply || undefined}
				data-studio-attributed={(isStudioOrdinaryReply && Boolean(turnPills)) || undefined}
				data-stitched-steer={isStitchedSteer || undefined}
				// PERF: the transcript is not virtualized, so every message stays in the
				// DOM. content-visibility:auto lets the browser skip style/layout/paint for
				// off-screen rows (the dominant scroll cost - a huge static layer tree the
				// compositor re-walked every frame). contain-intrinsic-size: 'auto <fallback>'
				// reserves height so the scrollbar stays stable; `auto` makes the browser
				// remember each row's real rendered size after it's been shown once. No DOM,
				// React, or behavior change - purely a rendering hint.
				style={OFFSCREEN_ROW_120}
			>
				<div
					className={`shrink-0 text-2xs sm:w-20 sm:pt-2 flex gap-1 sm:block ${isReversed ? 'text-right justify-end' : 'text-left'}`}
					data-log-gutter
					style={{ fontFamily, color: theme.colors.textDim, opacity: 0.6 }}
				>
					<LogTimestamp timestamp={log.timestamp} />
					{isPinned && (
						<button
							type="button"
							onClick={onShowPins}
							className="mt-0.5 sm:mt-1 inline-flex"
							style={{ color: theme.colors.accent }}
							title="Pinned - show pinned messages"
							aria-label="Show pinned messages"
							data-testid="log-pinned-marker"
						>
							<Pin className="w-3 h-3" fill="currentColor" />
						</button>
					)}
					{/*
						Turn time, under the clock. Only ever on an agent reply: a user
						message is instantaneous, so the same line under it would be
						meaningless. Minutes are the finest rung on purpose - see
						formatTurnDuration.
					*/}
					{responseDurationMs !== undefined && !isUserMessage && (
						<div
							className="mt-0.5 tabular-nums"
							style={{ opacity: 0.7 }}
							title={`Agent took ${formatDurationWords(responseDurationMs)} to answer`}
						>
							{formatTurnDuration(responseDurationMs)}
						</div>
					)}
					{studio && turnPills && <div data-studio-turn-pills>{turnPills}</div>}
				</div>
				{isStitchedSteer && (
					<SteerTurnConnector
						theme={theme}
						mirrored={isReversed}
						continues={Boolean(steerRunContinues)}
					/>
				)}
				<div
					className={
						isUnboxedAiReply
							? `flex-1 min-w-0 py-1 pb-8 relative overflow-hidden ${isCrossAgentStreaming ? 'animate-status-glow' : ''}`
							: `flex-1 min-w-0 p-4 pb-10 rounded-xl border ${isReversed ? 'rounded-tr-none' : 'rounded-tl-none'} relative overflow-hidden ${isCrossAgentStreaming ? 'animate-status-glow' : ''}`
					}
					data-log-bubble
					style={{
						backgroundColor: isUnboxedAiReply
							? 'transparent'
							: crossAgent
								? crossAgentBubbleBg
								: sideStepBubbleBg
									? sideStepBubbleBg
									: isUserMessage
										? isAIMode
											? `color-mix(in srgb, ${theme.colors.accent} 20%, ${theme.colors.bgSidebar})`
											: `color-mix(in srgb, ${theme.colors.accent} 15%, ${theme.colors.bgActivity})`
										: log.source === 'stderr' || log.source === 'error'
											? `color-mix(in srgb, ${theme.colors.error} 8%, ${theme.colors.bgActivity})`
											: isAIMode
												? theme.colors.bgActivity
												: 'transparent',
						borderColor: isUnboxedAiReply
							? 'transparent'
							: crossAgent
								? crossAgentBubbleBorder
								: sideStepColor
									? sideStepColor + '66'
									: isStitchedSteer
										? theme.colors.accent + 'AA'
										: isUserMessage && isAIMode
											? theme.colors.accent + '40'
											: log.source === 'stderr' || log.source === 'error'
												? theme.colors.error
												: theme.colors.border,
						// Studio draws its own bubbles; these let it keep the side-step pair's hue.
						...(sideStepColor
							? ({
									'--side-step-bg': sideStepBubbleBg,
									'--side-step-border': sideStepColor + '66',
								} as React.CSSProperties)
							: {}),
						// Drives the accent hue of the streaming pulse (.animate-status-glow).
						...(isCrossAgentStreaming
							? ({ '--status-glow-color': theme.colors.accent } as React.CSSProperties)
							: {}),
					}}
				>
					{/* Cross-agent attribution header - this AI reply was routed back from a
					    DIFFERENT agent the user consulted via @mention. Names the agent,
					    provider, and session id, and offers two ways to jump into that
					    agent to continue the dialogue. Streaming shows a spinner; a failed
					    consult tints it red. In a group fan-out it's what tells each
					    response apart. */}
					{crossAgent && <CrossAgentResponseHeader crossAgent={crossAgent} theme={theme} />}
					{showSender && isUserMessage && log.sentFrom && (
						<div className="flex mb-1.5">
							<OriginHostPill hostname={log.sentFrom} theme={theme} titlePrefix="Sent from" />
						</div>
					)}
					{log.byPianola && isUserMessage && (
						<Suspense fallback={null}>
							<PianolaMark decisionId={log.byPianola} theme={theme} />
						</Suspense>
					)}
					{isSteered && <SteeredMessageHeader state={log.steerState} theme={theme} />}
					{isUserMessage && isAIMode && log.autoDrive && (
						<BubbleHeaderBar
							theme={theme}
							icon={ShipWheel}
							label={AUTO_DRIVE_LABEL}
							title="Auto Drive sent this message for you, from this agent's Auto Drive instructions"
							tint={theme.colors.accent}
							data-testid="auto-drive-message-header"
						/>
					)}
					{refusalSideStepRow?.role === 'question' && (
						<div className="mb-2" data-testid="refusal-side-step-header">
							<RefusalSideStepCard record={refusalSideStepRow.record} theme={theme} />
						</div>
					)}
					{/* Local filter icon for system output only */}
					{log.source !== 'user' && isTerminal && (
						<div className="absolute top-2 right-2 flex items-center gap-2">
							<LogFilterControls
								logId={log.id}
								fontFamily={fontFamily}
								theme={theme}
								filterQuery={localFilterQuery}
								filterMode={filterMode}
								isActive={activeLocalFilter === log.id}
								onToggleFilter={onToggleLocalFilter}
								onSetFilterQuery={onSetLocalFilterQuery}
								onSetFilterMode={onSetFilterMode}
								onClearFilter={onClearLocalFilter}
							/>
						</div>
					)}
					{log.images && log.images.length > 0 && (
						<div
							className="flex gap-2 mb-2 overflow-x-auto scrollbar-thin"
							style={{ overscrollBehavior: 'contain' }}
						>
							{log.images.map((img, imgIdx) => (
								<button
									key={`${img}-${imgIdx}`}
									type="button"
									className="shrink-0 p-0 bg-transparent outline-none focus:ring-2 focus:ring-accent rounded"
									onClick={() => setLightboxImage(img, log.images, 'history')}
								>
									{/*
										The chip is 200x80 CSS px but the source is whatever was
										pasted - routinely a 4984x2578 Retina screenshot. Ask the
										protocol handler for a 2x-DPR rendition so Chromium decodes
										~400x160 instead of 12 megapixels, and let it skip the fetch
										entirely until the chip scrolls into view. The lightbox
										(onClick above) still opens the untouched original.

										Order matters: `displayImageSrc` runs FIRST because in
										web-desktop it rewrites the ref to the token-scoped HTTP
										route, and `sessionImageThumbnailSrc` no-ops on anything
										that is not a bare ref. So the desktop gets a thumbnail and
										a browser client keeps receiving originals; appending the
										query first would leave a `maestro-image://` URL that no
										browser can load.
									*/}
									<img
										src={sessionImageThumbnailSrc(displayImageSrc(img), 400, 160)}
										alt={`Terminal output image ${imgIdx + 1}`}
										className="h-20 rounded border cursor-zoom-in block"
										style={{ objectFit: 'contain', maxWidth: '200px' }}
										loading="lazy"
										decoding="async"
									/>
								</button>
							))}
						</div>
					)}
					{log.source === 'stderr' && (
						<div className="mb-2">
							<span
								className="px-2 py-1 rounded text-xs font-bold uppercase tracking-wide"
								style={{
									backgroundColor: theme.colors.error,
									color: getStatusForeground(theme.colors, 'error'),
								}}
							>
								STDERR
							</span>
						</div>
					)}
					{/* Special rendering for error log entries */}
					{log.source === 'error' && (
						<div className="flex flex-col gap-3">
							<div className="flex items-center gap-2">
								<AlertCircle className="w-5 h-5" style={{ color: theme.colors.error }} />
								<span className="text-sm font-medium" style={{ color: theme.colors.error }}>
									Error
								</span>
							</div>
							<div className="text-sm" style={{ color: theme.colors.textMain }}>
								<MarkdownRenderer
									content={
										studio && log.agentError
											? agentErrorCause(log.agentError)
											: withoutFailureScreen(log.text)
									}
									theme={theme}
									onCopy={copyToClipboard}
									fileTree={fileTree}
									cwd={cwd}
									projectRoot={projectRoot}
									onFileClick={onFileClick}
									sshRemoteId={sshRemoteId}
									chatLineBreaks
									chatMath
								/>
							</div>
							{!!(
								log.agentError?.parsedJson ||
								log.agentError?.failureScreen ||
								(studio && log.agentError?.raw?.exitCode !== undefined)
							) &&
								onShowErrorDetails && (
									<button
										onClick={() => onShowErrorDetails(log.agentError!)}
										className="self-start flex items-center gap-2 px-3 py-1.5 text-xs rounded border hover:opacity-80 transition-opacity"
										style={{
											backgroundColor: theme.colors.error + '15',
											borderColor: theme.colors.error + '40',
											color: theme.colors.error,
										}}
									>
										<Eye className="w-3 h-3" />
										View Details
									</button>
								)}
						</div>
					)}
					{/* Special rendering for thinking/streaming content (AI reasoning in real-time) */}
					{log.source === 'thinking' && (
						<StudioThinkingFold
							theme={theme}
							text={log.text}
							isStreaming={isStreamingThinking}
							durationMs={thinkingDurationMs}
							inline={inlineThinking}
						>
							{() => (
								<div
									className="px-4 py-2 text-sm font-mono border-l-2"
									data-log-activity
									style={{
										color: theme.colors.textMain,
										borderColor: theme.colors.accent,
									}}
								>
									<div className="flex items-center gap-2 mb-1">
										<span
											className="text-2xs px-1.5 py-0.5 rounded"
											data-log-tag
											style={{
												backgroundColor: `${theme.colors.accent}30`,
												color: theme.colors.accent,
											}}
										>
											thinking
										</span>
									</div>
									<div className="whitespace-pre-wrap text-sm break-words">
										{isAIMode && !markdownEditMode ? (
											<MarkdownRenderer
												content={log.text}
												theme={theme}
												onCopy={copyToClipboard}
												enableBionifyReadingMode={bionifyReadingMode}
												bionifyIntensity={bionifyIntensity}
												bionifyAlgorithm={bionifyAlgorithm}
												fileTree={fileTree}
												cwd={cwd}
												projectRoot={projectRoot}
												onFileClick={onFileClick}
												sshRemoteId={sshRemoteId}
												chatLineBreaks
												chatMath
											/>
										) : (
											log.text
										)}
									</div>
								</div>
							)}
						</StudioThinkingFold>
					)}
					{isHiddenProgressEntry(log) && (
						<div
							className="px-4 py-1.5 text-xs border-l-2"
							data-log-activity
							style={{
								color: theme.colors.textMain,
								borderColor: theme.colors.accent,
							}}
						>
							<div className="flex phone:flex-wrap items-start gap-2">
								<span
									className="px-1.5 py-0.5 rounded shrink-0 max-w-full truncate"
									data-log-tag
									style={{
										backgroundColor: `${theme.colors.accent}30`,
										color: theme.colors.accent,
									}}
								>
									{log.metadata?.hiddenProgress?.kind === 'tool'
										? log.metadata.hiddenProgress.toolName || 'working'
										: 'thinking'}
								</span>
								{log.metadata?.toolState?.status === 'completed' ? (
									<span className="shrink-0 pt-0.5" style={{ color: theme.colors.success }}>
										✓
									</span>
								) : log.metadata?.toolState?.status === 'failed' ||
								  log.metadata?.toolState?.status === 'error' ? (
									<span className="shrink-0 pt-0.5" style={{ color: theme.colors.error }}>
										!
									</span>
								) : (
									<span
										className="animate-pulse shrink-0 pt-0.5"
										style={{ color: theme.colors.warning }}
									>
										●
									</span>
								)}
								<span
									className="min-w-0 break-words whitespace-pre-wrap opacity-80"
									style={{ color: theme.colors.textMain }}
								>
									{log.text}
								</span>
							</div>
						</div>
					)}
					{/* Special rendering for tool execution events (shown alongside thinking) */}
					{log.source === 'tool' && (
						<div
							className="px-4 py-1.5 text-xs font-mono border-l-2"
							data-log-activity
							style={{
								color: theme.colors.textMain,
								borderColor: theme.colors.accent,
							}}
						>
							<ToolBadge
								log={log}
								theme={theme}
								ansiConverter={ansiConverter}
								onFileClick={onFileClick}
								sshRemoteId={sshRemoteId}
								awaitsApproval={awaitsApproval}
							/>
							{/* Subagent tool calls (claude-code Task): collapsed behind a
							    count, expanded in place under the parent badge. */}
							{subagentLogs && subagentLogs.length > 0 && (
								<div className="mt-1">
									<button
										type="button"
										onClick={() => onToggleExpanded(log.id)}
										className="flex items-center gap-1 opacity-60 hover:opacity-100 transition-opacity"
										style={{ color: theme.colors.textMain }}
										aria-expanded={isExpanded}
									>
										{isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
										<span>
											{subagentLogs.length} tool {subagentLogs.length === 1 ? 'call' : 'calls'}
										</span>
									</button>
									{isExpanded && (
										<div
											className="mt-1 ml-1 pl-3 flex flex-col gap-1.5 border-l"
											style={{ borderColor: `${theme.colors.accent}40` }}
										>
											{subagentLogs.map((child) => (
												<ToolBadge
													key={child.id}
													log={child}
													theme={theme}
													ansiConverter={ansiConverter}
													onFileClick={onFileClick}
													sshRemoteId={sshRemoteId}
												/>
											))}
										</div>
									)}
								</div>
							)}
						</div>
					)}
					{!isHiddenProgressEntry(log) &&
						log.source !== 'error' &&
						log.source !== 'thinking' &&
						log.source !== 'tool' &&
						(hasNoMatches ? (
							<div
								className="flex items-center justify-center py-8 text-sm"
								style={{ color: theme.colors.textDim }}
							>
								<span>No matches found for filter</span>
							</div>
						) : log.aiCommand ? (
							renderAiCommandCard(log.aiCommand)
						) : shouldCollapse && !isExpanded ? (
							<div>
								<div
									className={`${isTerminal && log.source !== 'user' ? 'whitespace-pre text-sm' : 'whitespace-pre-wrap text-sm break-words'}`}
									style={{
										maxHeight: `${maxOutputLines * 1.5}em`,
										overflow: 'hidden',
										color: theme.colors.textMain,
										fontFamily,
										overflowWrap: isTerminal && log.source !== 'user' ? undefined : 'break-word',
									}}
								>
									{isTerminal && log.source !== 'user' ? (
										// Content sanitized with DOMPurify above
										// Horizontal scroll for terminal output to preserve column alignment
										<div
											className="overflow-x-auto scrollbar-thin"
											dangerouslySetInnerHTML={{ __html: displayHtmlContent }}
										/>
									) : isAIMode && !markdownEditMode ? (
										// Collapsed markdown preview with rendered markdown
										<MarkdownRenderer
											content={displayText}
											theme={theme}
											onCopy={copyToClipboard}
											enableBionifyReadingMode={bionifyReadingMode}
											bionifyIntensity={bionifyIntensity}
											bionifyAlgorithm={bionifyAlgorithm}
											fileTree={fileTree}
											cwd={cwd}
											projectRoot={projectRoot}
											onFileClick={onFileClick}
											sshRemoteId={sshRemoteId}
											chatLineBreaks
											chatMath
											codexDirectives={codexDirectivesForBody}
											codexFollowup={codexFollowup}
											commandRun={commandRun}
										/>
									) : (
										displayText
									)}
								</div>
								<button
									onClick={handleExpandToggle}
									className="flex items-center gap-2 mt-2 text-xs px-3 py-1.5 rounded border hover:opacity-70 transition-opacity"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgActivity,
										color: theme.colors.accent,
									}}
								>
									<ChevronDown className="w-3 h-3" />
									Show all {lineCount} lines
								</button>
							</div>
						) : shouldCollapse && isExpanded ? (
							<div>
								<div
									className={`${isTerminal && log.source !== 'user' ? 'whitespace-pre text-sm scrollbar-thin' : 'whitespace-pre-wrap text-sm break-words'}`}
									style={{
										maxHeight: '600px',
										overflow: 'auto',
										overscrollBehavior: 'contain',
										color: theme.colors.textMain,
										fontFamily,
										overflowWrap: isTerminal && log.source !== 'user' ? undefined : 'break-word',
									}}
									onWheel={(e) => {
										// Prevent scroll from propagating to parent when this container can scroll
										const el = e.currentTarget;
										const { scrollTop, scrollHeight, clientHeight } = el;
										const atTop = scrollTop <= 0;
										const atBottom = scrollTop + clientHeight >= scrollHeight - 1;

										// Only stop propagation if we're not at the boundary we're scrolling towards
										if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atBottom)) {
											e.stopPropagation();
										}
									}}
								>
									{isTerminal && log.source !== 'user' ? (
										// Content sanitized with DOMPurify above
										// Horizontal scroll for terminal output to preserve column alignment
										<div dangerouslySetInnerHTML={{ __html: displayHtmlContent }} />
									) : log.source === 'user' && isTerminal ? (
										<div style={{ fontFamily }}>
											<span style={{ color: theme.colors.accent }}>$ </span>
											{filteredText}
										</div>
									) : isAIMode && !markdownEditMode ? (
										// Expanded markdown rendering
										<MarkdownRenderer
											content={filteredText}
											theme={theme}
											onCopy={copyToClipboard}
											enableBionifyReadingMode={bionifyReadingMode}
											bionifyIntensity={bionifyIntensity}
											bionifyAlgorithm={bionifyAlgorithm}
											fileTree={fileTree}
											cwd={cwd}
											projectRoot={projectRoot}
											onFileClick={onFileClick}
											sshRemoteId={sshRemoteId}
											chatLineBreaks
											chatMath
											codexDirectives={codexDirectivesForBody}
											codexFollowup={codexFollowup}
											commandRun={commandRun}
										/>
									) : (
										<div>{filteredText}</div>
									)}
								</div>
								<button
									onClick={handleExpandToggle}
									className="flex items-center gap-2 mt-2 text-xs px-3 py-1.5 rounded border hover:opacity-70 transition-opacity"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgActivity,
										color: theme.colors.accent,
									}}
								>
									<ChevronUp className="w-3 h-3" />
									Show less
								</button>
							</div>
						) : (
							<>
								{isTerminal && log.source !== 'user' ? (
									// Content sanitized with DOMPurify above
									<div
										className="whitespace-pre text-sm overflow-x-auto scrollbar-thin"
										style={{
											color: theme.colors.textMain,
											fontFamily,
											overscrollBehavior: 'contain',
										}}
										dangerouslySetInnerHTML={{ __html: displayHtmlContent }}
									/>
								) : log.source === 'user' && isTerminal ? (
									<div
										className="whitespace-pre-wrap text-sm break-words"
										style={{ color: theme.colors.textMain, fontFamily }}
									>
										<span style={{ color: theme.colors.accent }}>$ </span>
										{filteredText}
									</div>
								) : isAIMode && !markdownEditMode ? (
									// Rendered markdown for AI responses
									<MarkdownRenderer
										content={filteredText}
										theme={theme}
										onCopy={copyToClipboard}
										enableBionifyReadingMode={bionifyReadingMode}
										bionifyIntensity={bionifyIntensity}
										bionifyAlgorithm={bionifyAlgorithm}
										fileTree={fileTree}
										cwd={cwd}
										projectRoot={projectRoot}
										onFileClick={onFileClick}
										sshRemoteId={sshRemoteId}
										chatLineBreaks
										chatMath
										codexDirectives={codexDirectivesForBody}
										codexFollowup={codexFollowup}
										commandRun={commandRun}
									/>
								) : (
									// Raw markdown source mode (show original text with markdown syntax visible)
									<div
										className="whitespace-pre-wrap text-sm break-words"
										style={{ color: theme.colors.textMain }}
									>
										{filteredText}
									</div>
								)}
							</>
						))}
					{heldQuestion && (
						<div className="mt-2">
							<MarkerPill
								kind="hitl"
								status="live"
								scope="document"
								label="Only you can answer"
								detail={heldQuestion.reason}
								artifact={heldQuestion.artifact}
								theme={theme}
							/>
						</div>
					)}
					{/* Session-not-found recovery card. Rendered inline directly
					    under the system message that announced the dead session. The
					    card reads the tab from the store so we don't have to pass the
					    full Session through LogItem (would defeat memoization). */}
					{log.recoveryAction && (
						<SessionRecoveryCardConnector
							theme={theme}
							sessionId={sessionId}
							recoveryAction={log.recoveryAction}
							isRecovering={!!isRecoveringSession}
							recoveryError={sessionRecoveryError ?? null}
							onRecover={(opts) => onSessionRecover?.(opts)}
						/>
					)}
					{/* Cross-agent attribution now lives in the header at the TOP of the
					    bubble (CrossAgentResponseHeader); no bottom pill is rendered here. */}
					{/* Turn attribution pills, centered in the message footer. The mode pill
					    shows which CLI captured this Claude turn (TUI Wrapper = maestro-p,
					    claude -p = claude --print; a "Dynamic " prefix means the session
					    auto-switches between the two). The model and effort pills name the
					    configuration the turn was SENT with, so a conversation that changed
					    model or effort partway through still says who answered what.
					    Suppressed on cross-agent entries so the attribution pill above
					    replaces it. On hover the row fades out only when it overlaps the
					    hover-revealed footer controls (narrow bubbles): handleRowMouseEnter
					    measures and sets `data-collides`. On a wide bubble it stays put. */}
					{!studio && turnPills && (
						<div
							ref={turnPillsRef}
							className="absolute bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1 max-w-[60%] pointer-events-none select-none transition-opacity duration-150 group-hover:data-[collides]:opacity-0"
							data-testid="turn-attribution-pills"
						>
							{turnPills}
						</div>
					)}
					{/* Jump to top of this message - bottom left corner */}
					{!studio && jumpToTop}
					{/* Action buttons - bottom right corner */}
					<div
						className="absolute bottom-2 right-2 flex items-center gap-1"
						style={{ transition: 'opacity 0.15s ease-in-out' }}
						data-message-footer-control
					>
						{studio && jumpToTop}
						{/* Markdown toggle button - available on both user and assistant
						    messages in AI mode for consistent UX (#622). */}
						{showHoverActions && isAIMode && (
							<LogHoverActionButton
								onClick={onToggleMarkdownEditMode}
								color={markdownEditMode ? theme.colors.accent : theme.colors.textDim}
								title={
									markdownEditMode
										? `Show formatted in all chats${shortcutSuffix(chatRawTextKeys)}`
										: `Show plain text in all chats${shortcutSuffix(chatRawTextKeys)}`
								}
								ariaLabel={markdownEditMode ? 'Show formatted' : 'Show plain text'}
							>
								{markdownEditMode ? <Eye className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
							</LogHoverActionButton>
						)}
						{/* Replay button for user messages in AI mode */}
						{showHoverActions && isUserMessage && isAIMode && onReplayMessage && (
							<LogHoverActionButton
								onClick={() => onReplayMessage(log.text, log.images, log.typed)}
								color={theme.colors.textDim}
								title="Replay message"
							>
								<RotateCcw className="w-3.5 h-3.5" />
							</LogHoverActionButton>
						)}
						{/* Copy to Clipboard Button */}
						{showHoverActions && (
							<LogHoverActionButton
								onClick={() => copyToClipboard(stripBlankLineEdges(log.text))}
								color={theme.colors.textDim}
								title="Copy to clipboard"
							>
								<Copy className="w-3.5 h-3.5" />
							</LogHoverActionButton>
						)}
						{/* Save to File Button - only for AI responses */}
						{showHoverActions && log.source !== 'user' && isAIMode && onSaveToFile && (
							<LogHoverActionButton
								onClick={() => onSaveToFile(log.text)}
								color={theme.colors.textDim}
								title="Save to file"
							>
								<Save className="w-3.5 h-3.5" />
							</LogHoverActionButton>
						)}
						{/* Fork conversation - user messages and AI responses (source='stdout' in AI mode, or 'ai' if ever set) */}
						{showHoverActions &&
							(log.source === 'user' || log.source === 'ai' || log.source === 'stdout') &&
							isAIMode &&
							onForkConversation && (
								<LogHoverActionButton
									onClick={() => onForkConversation(log.id)}
									color={theme.colors.textDim}
									title="Fork conversation from here"
								>
									<GitFork className="w-3.5 h-3.5" />
								</LogHoverActionButton>
							)}
						{/* Pin / unpin - user messages and agent replies. Stays visible while
						    pinned, the way a published Gist's button does. */}
						{(showHoverActions || isPinned) &&
							(log.source === 'user' || log.source === 'stdout') &&
							isAIMode &&
							onTogglePin && (
								<LogHoverActionButton
									onClick={() => onTogglePin(log)}
									color={isPinned ? theme.colors.accent : theme.colors.textDim}
									alwaysVisible={isPinned}
									title={isPinned ? 'Unpin message' : 'Pin message'}
									ariaPressed={isPinned}
									testId="log-pin-toggle"
								>
									<Pin className="w-3.5 h-3.5" fill={isPinned ? 'currentColor' : 'none'} />
								</LogHoverActionButton>
							)}
						{/* Publish to GitHub Gist - only for AI responses when gh CLI available */}
						{(showHoverActions || publishedGistUrl) &&
							log.source !== 'user' &&
							isAIMode &&
							ghCliAvailable &&
							onPublishGist && (
								<LogHoverActionButton
									onClick={() => onPublishGist(log.text, log.id)}
									color={publishedGistUrl ? theme.colors.accent : theme.colors.textDim}
									alwaysVisible={Boolean(publishedGistUrl)}
									title={
										publishedGistUrl
											? `Published as Gist: ${publishedGistUrl}`
											: 'Publish as GitHub Gist'
									}
									ariaLabel={
										publishedGistUrl ? 'View published GitHub Gist' : 'Publish as GitHub Gist'
									}
								>
									<Share2 className="w-3.5 h-3.5" />
								</LogHoverActionButton>
							)}
						{/* Delete button for user messages (both AI and terminal modes) */}
						{showHoverActions &&
							log.source === 'user' &&
							onDeleteLog &&
							(deleteConfirmLogId === log.id ? (
								<div
									className="flex items-center gap-1 p-1 rounded border"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										borderColor: theme.colors.error,
									}}
								>
									<span className="text-xs px-1" style={{ color: theme.colors.error }}>
										Delete?
									</span>
									<button
										onClick={async () => {
											// Async: an AI message leaves only after its provider transcript edit.
											const nextIndex = await onDeleteLog(log.id);
											onSetDeleteConfirmLogId(null);
											if (nextIndex !== null && nextIndex >= 0) {
												setTimeout(() => {
													const container = scrollContainerRef.current;
													const targetItem = container?.querySelector(
														`[data-log-index="${nextIndex}"]`
													) as HTMLElement | null;
													if (targetItem && container) {
														container.scrollTop = targetItem.offsetTop;
													}
												}, 50);
											}
										}}
										className="px-2 py-0.5 rounded text-xs font-medium hover:opacity-80"
										style={{
											backgroundColor: theme.colors.error,
											color: getStatusForeground(theme.colors, 'error'),
										}}
									>
										Yes
									</button>
									<button
										onClick={() => onSetDeleteConfirmLogId(null)}
										className="px-2 py-0.5 rounded text-xs hover:opacity-80"
										style={{ color: theme.colors.textDim }}
									>
										No
									</button>
								</div>
							) : (
								<LogHoverActionButton
									onClick={() => onSetDeleteConfirmLogId(log.id)}
									color={theme.colors.textDim}
									title={isAIMode ? 'Delete message and response' : 'Delete command and output'}
								>
									<Trash2 className="w-3.5 h-3.5" />
								</LogHoverActionButton>
							))}
						{/* Read-only mode indicator for messages sent in read-only/plan mode */}
						{isUserMessage && isAIMode && log.readOnly && (
							<span title="Sent in read-only mode" className="flex items-center">
								<Eye
									className="w-3.5 h-3.5"
									style={{ color: theme.colors.warning, opacity: 0.7 }}
								/>
							</span>
						)}
						{/* Force parallel indicator for messages sent via Cmd+Shift+Enter */}
						{isUserMessage && isAIMode && log.forceParallel && (
							<span
								title="Sent via forced parallel execution (bypassed queue)"
								className="flex items-center"
							>
								<Hammer
									className="w-3.5 h-3.5"
									style={{ color: theme.colors.warning, opacity: 0.7 }}
								/>
							</span>
						)}
						{/* Delivery checkmark for user messages in AI mode - positioned at the end */}
						{isUserMessage && isAIMode && log.delivered && (
							<span title="Message delivered" className="flex items-center">
								<Check
									className="w-3.5 h-3.5"
									style={{ color: theme.colors.success, opacity: 0.6 }}
								/>
							</span>
						)}
					</div>
				</div>
			</div>
		);
	},
	(prevProps, nextProps) => {
		// Custom comparison - only re-render if these specific props change
		// IMPORTANT: Include ALL props that affect visual rendering
		return (
			prevProps.log.id === nextProps.log.id &&
			prevProps.log.text === nextProps.log.text &&
			prevProps.log.delivered === nextProps.log.delivered &&
			prevProps.log.readOnly === nextProps.log.readOnly &&
			prevProps.log.forceParallel === nextProps.log.forceParallel &&
			prevProps.log.autoDrive === nextProps.log.autoDrive &&
			prevProps.log.steered === nextProps.log.steered &&
			// A steer's verdict lands on the bubble long after its text, and a
			// neighbor's verdict changes whether this row's connector runs on.
			prevProps.log.steerState === nextProps.log.steerState &&
			prevProps.steerRunContinues === nextProps.steerRunContinues &&
			prevProps.refusalSideStepRow === nextProps.refusalSideStepRow &&
			prevProps.awaitsApproval === nextProps.awaitsApproval &&
			prevProps.showSender === nextProps.showSender &&
			prevProps.log.sentFrom === nextProps.log.sentFrom &&
			prevProps.log.byPianola === nextProps.log.byPianola &&
			prevProps.log.renderStyle === nextProps.log.renderStyle &&
			prevProps.log.turnProvider === nextProps.log.turnProvider &&
			prevProps.log.contextTranslation === nextProps.log.contextTranslation &&
			prevProps.log.turnModel === nextProps.log.turnModel &&
			prevProps.log.turnEffort === nextProps.log.turnEffort &&
			prevProps.log.turnRunOn === nextProps.log.turnRunOn &&
			prevProps.log.turnAuto === nextProps.log.turnAuto &&
			prevProps.log.metadata?.hiddenProgress === nextProps.log.metadata?.hiddenProgress &&
			prevProps.log.metadata?.toolState?.status === nextProps.log.metadata?.toolState?.status &&
			prevProps.log.metadata?.toolState?.input === nextProps.log.metadata?.toolState?.input &&
			prevProps.log.metadata?.toolState?.output === nextProps.log.metadata?.toolState?.output &&
			prevProps.isStreamingThinking === nextProps.isStreamingThinking &&
			prevProps.thinkingDurationMs === nextProps.thinkingDurationMs &&
			prevProps.inlineThinking === nextProps.inlineThinking &&
			// A command card's whole header is driven by these, and none of them
			// touch `text`. A command that prints NOTHING (`!true`, `!mkdir foo`)
			// changes only these fields when it exits, so without them the card is
			// frozen mid-run: still spinning, still offering Stop, and still hiding
			// the delete button, which is gated on the command having finished.
			prevProps.log.shellCommand?.status === nextProps.log.shellCommand?.status &&
			prevProps.log.shellCommand?.exitCode === nextProps.log.shellCommand?.exitCode &&
			prevProps.log.shellCommand?.durationMs === nextProps.log.shellCommand?.durationMs &&
			prevProps.log.shellCommand?.truncated === nextProps.log.shellCommand?.truncated &&
			// Nested subagent badges live inside this entry, so their status
			// transitions have to defeat the memo too. The grouping helper rebuilds
			// the array each render, so compare contents, not identity.
			sameSubagentLogs(prevProps.subagentLogs, nextProps.subagentLogs) &&
			// Cross-agent streaming flips true->false on the final chunk (which may
			// carry no new text), so the pill/glow needs this to settle.
			prevProps.log.metadata?.crossAgent?.streaming ===
				nextProps.log.metadata?.crossAgent?.streaming &&
			// A terminal error chunk may add `error` without changing text; the
			// red-tinted bubble variant depends on it.
			prevProps.log.metadata?.crossAgent?.error === nextProps.log.metadata?.crossAgent?.error &&
			// An ask pill settles without its text changing: spinner to verb, and the
			// consult tab id the jump arrow needs only arrives with the answer.
			prevProps.log.delegation?.status === nextProps.log.delegation?.status &&
			prevProps.log.delegation?.toTabId === nextProps.log.delegation?.toTabId &&
			// A compaction pill settles the same way: spinner to outcome, same text.
			prevProps.log.contextCompaction?.status === nextProps.log.contextCompaction?.status &&
			// So does a declined step: offered to sent or dismissed, same text.
			prevProps.log.declinedStep === nextProps.log.declinedStep &&
			prevProps.isExpanded === nextProps.isExpanded &&
			prevProps.localFilterQuery === nextProps.localFilterQuery &&
			prevProps.filterMode.mode === nextProps.filterMode.mode &&
			prevProps.filterMode.regex === nextProps.filterMode.regex &&
			prevProps.activeLocalFilter === nextProps.activeLocalFilter &&
			prevProps.deleteConfirmLogId === nextProps.deleteConfirmLogId &&
			prevProps.theme === nextProps.theme &&
			prevProps.maxOutputLines === nextProps.maxOutputLines &&
			prevProps.markdownEditMode === nextProps.markdownEditMode &&
			prevProps.bionifyReadingMode === nextProps.bionifyReadingMode &&
			prevProps.bionifyIntensity === nextProps.bionifyIntensity &&
			prevProps.bionifyAlgorithm === nextProps.bionifyAlgorithm &&
			prevProps.fontFamily === nextProps.fontFamily &&
			prevProps.userMessageAlignment === nextProps.userMessageAlignment &&
			prevProps.ghCliAvailable === nextProps.ghCliAvailable &&
			prevProps.onForkConversation === nextProps.onForkConversation &&
			prevProps.isPinned === nextProps.isPinned &&
			prevProps.onTogglePin === nextProps.onTogglePin &&
			prevProps.onShowPins === nextProps.onShowPins &&
			prevProps.publishedGistUrl === nextProps.publishedGistUrl &&
			// Captured attribution can arrive without changing the message text.
			prevProps.showTurnProvider === nextProps.showTurnProvider &&
			prevProps.isClaudeCode === nextProps.isClaudeCode &&
			prevProps.isAdaptiveMode === nextProps.isAdaptiveMode &&
			prevProps.responseDurationMs === nextProps.responseDurationMs &&
			prevProps.showProviderModePill === nextProps.showProviderModePill &&
			prevProps.chatRawTextKeys === nextProps.chatRawTextKeys
		);
	}
);

const LogItemWithStoreShortcut = memo(function LogItemWithStoreShortcut(props: LogItemProps) {
	const chatRawTextKeys = useSettingsStore((s) => s.shortcuts.toggleChatRawText?.keys);
	return <LogItemInner {...props} chatRawTextKeys={chatRawTextKeys} />;
});

export const LogItem = memo(function LogItem(props: LogItemComponentProps) {
	if (props.chatRawTextKeys !== undefined) {
		return <LogItemInner {...props} />;
	}
	return <LogItemWithStoreShortcut {...props} />;
});

LogItem.displayName = 'LogItem';
