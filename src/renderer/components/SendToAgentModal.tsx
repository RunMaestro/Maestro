/**
 * SendToAgentModal - Modal for sending session context to another Maestro session
 *
 * Allows users to transfer context from the current session/tab into a new tab of
 * any Maestro session, including the source agent itself. The context can be groomed to remove agent-specific artifacts
 * before transfer.
 *
 * Features:
 * - Session selection list with availability status (idle, busy)
 * - Fuzzy search for session names
 * - Real-time token estimation
 * - Option for AI-powered context grooming
 * - Busy targets queue the context; with Forced Parallel Execution on, a
 *   "Force Send to Agent" action spawns it alongside the running turn
 * - Keyboard navigation with arrow keys, Enter, Escape
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { ArrowRight, Circle, Hammer } from 'lucide-react';
import { Modal } from './ui/Modal';
import { FilterInput } from './ui/FilterInput';
import { Spinner } from './ui/Spinner';
import { MiniBadge } from './ui/MiniBadge';
import { ContextTransferFooter } from './shared/ContextTransferFooter';
import type { Theme, Session, ToolType } from '../types';
import type { MergeResult } from '../types/contextMerge';
import { fuzzyMatchWithScore } from '../utils/search';
import { useListNavigation } from '../hooks/keyboard/useListNavigation';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { estimateTokensFromLogs } from '../../shared/formatters';
import { getAgentIcon } from '../constants/agentIcons';
import { ScreenReaderAnnouncement, useAnnouncement } from './Wizard/ScreenReaderAnnouncement';
import { getTabDisplayName } from '../utils/tabHelpers';
import { logger } from '../utils/logger';
import { ShortcutHint } from './ui/ShortcutHint';
import { useSettingsStore } from '../stores/settingsStore';
import { eventMatchesShortcutKeys } from '../utils/shortcutMatch';
import { isImeComposing } from '../utils/ime';

/**
 * Session availability status for display in the selection list
 */
export type SessionStatus = 'idle' | 'busy';

/**
 * Session option for display in the selection list
 */
export interface SessionOption {
	id: string;
	name: string;
	toolType: ToolType;
	status: SessionStatus;
	projectRoot: string;
	/** The agent the context comes from; sending to it opens a new tab there */
	isSource: boolean;
}

/**
 * Send options that can be configured by the user
 */
export interface SendToAgentOptions {
	/** Use AI to groom/deduplicate context before sending */
	groomContext: boolean;
	/** Target session ID to send context to */
	targetSessionId: string;
	/** Whether to create a new session (default: true) */
	createNewSession?: boolean;
	/**
	 * Spawn now even though the target agent is busy (Forced Parallel Execution).
	 * Without it, a busy target queues the context behind its current turn.
	 */
	forceSend?: boolean;
}

export interface SendToAgentModalProps {
	theme: Theme;
	isOpen: boolean;
	/** The session containing the source context */
	sourceSession: Session;
	/** The specific tab ID within the source session */
	sourceTabId: string;
	/** All sessions available as targets (the source session included) */
	allSessions: Session[];
	/** Callback when modal is closed */
	onClose: () => void;
	/** Callback when send is initiated */
	onSend: (targetSessionId: string, options: SendToAgentOptions) => Promise<MergeResult>;
}

/**
 * Get status label for a session
 */
function getStatusLabel(status: SessionStatus): string {
	switch (status) {
		case 'idle':
			return 'Idle';
		case 'busy':
			return 'Busy';
		default:
			return '';
	}
}

/**
 * Get status color for a session
 */
function getStatusColor(status: SessionStatus, theme: Theme): string {
	switch (status) {
		case 'idle':
			return theme.colors.success;
		case 'busy':
			return theme.colors.warning;
		default:
			return theme.colors.textDim;
	}
}

/**
 * Get display name for a session
 */
function getSessionDisplayName(session: Session): string {
	return session.name || session.projectRoot.split('/').pop() || 'Unnamed Session';
}

const estimateTokens = estimateTokensFromLogs;

/**
 * SendToAgentModal Component
 */
export function SendToAgentModal({
	theme,
	isOpen,
	sourceSession,
	sourceTabId,
	allSessions,
	onClose,
	onSend,
}: SendToAgentModalProps) {
	// Search state
	const [searchQuery, setSearchQuery] = useState('');

	// Selected target session
	const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

	// Send options
	const [groomContext, setGroomContext] = useState(true);

	// Force Send to a busy agent is gated on the same setting as the queue's Force Send
	const forcedParallelEnabled = useSettingsStore((s) => s.forcedParallelExecution);
	const forceSendKeys = useSettingsStore((s) => s.shortcuts.forcedParallelSend?.keys);

	// Sending state
	const [isSending, setIsSending] = useState(false);

	// Screen reader announcements
	const { announce, announcementProps } = useAnnouncement();

	// Refs
	const inputRef = useRef<HTMLInputElement>(null);
	const selectedItemRef = useRef<HTMLButtonElement>(null);

	// Get source tab info
	const sourceTab = useMemo(() => {
		return sourceSession.aiTabs.find((t) => t.id === sourceTabId);
	}, [sourceSession, sourceTabId]);

	const sourceTokens = useMemo(() => {
		if (!sourceTab) return 0;
		return estimateTokens(sourceTab.logs);
	}, [sourceTab]);

	// Build list of sessions with status (excluding terminal-only sessions). The
	// source agent stays in the list: sending to it opens the context in a new tab
	// of the same agent, which is the only target an agent with no duplicate has.
	const sessionOptions = useMemo((): SessionOption[] => {
		return allSessions
			.filter((session) => session.toolType !== 'terminal')
			.map((session) => ({
				id: session.id,
				name: getSessionDisplayName(session),
				toolType: session.toolType,
				status: session.state === 'busy' ? 'busy' : 'idle',
				projectRoot: session.projectRoot,
				isSource: session.id === sourceSession.id,
			}));
	}, [allSessions, sourceSession.id]);

	// Filter sessions based on search query
	const filteredSessions = useMemo((): SessionOption[] => {
		if (!searchQuery.trim()) {
			return sessionOptions;
		}

		const query = searchQuery.trim();
		return sessionOptions
			.map((session) => {
				// Search by session name and project path
				const nameScore = fuzzyMatchWithScore(session.name, query).score;
				const pathScore = fuzzyMatchWithScore(session.projectRoot, query).score;
				const score = Math.max(nameScore, pathScore);
				return { session, score };
			})
			.filter((r) => r.score > 0)
			.sort((a, b) => b.score - a.score)
			.map((r) => r.session);
	}, [sessionOptions, searchQuery]);

	// Handle session selection
	const handleSelectSession = useCallback(
		(sessionId: string) => {
			if (sessionOptions.some((s) => s.id === sessionId)) {
				setSelectedSessionId(sessionId);
			}
		},
		[sessionOptions]
	);

	// List navigation hook
	const {
		selectedIndex,
		setSelectedIndex,
		handleKeyDown: listKeyDown,
	} = useListNavigation({
		listLength: filteredSessions.length,
		onSelect: (index) => {
			const session = filteredSessions[index];
			if (session) handleSelectSession(session.id);
		},
		enableNumberHotkeys: false,
	});

	const handleSearchQueryChange = useCallback(
		(value: string) => {
			setSearchQuery(value);
			setSelectedIndex(0);
		},
		[setSelectedIndex]
	);

	// Reset state when modal opens
	useEffect(() => {
		if (isOpen) {
			setSearchQuery('');
			setSelectedSessionId(null);
			setSelectedIndex(0);
			setIsSending(false);
		}
	}, [isOpen, setSelectedIndex]);

	// Scroll selected item into view
	useEffect(() => {
		selectedItemRef.current?.scrollIntoView({ block: 'nearest' });
	}, [selectedIndex]);

	// Announce search results to screen readers
	useEffect(() => {
		if (isOpen) {
			const availableCount = filteredSessions.length;
			if (searchQuery) {
				announce(
					`Found ${availableCount} session${availableCount !== 1 ? 's' : ''} matching "${searchQuery}"`
				);
			} else if (filteredSessions.length > 0) {
				announce(
					`${availableCount} session${availableCount !== 1 ? 's' : ''} available for transfer`
				);
			}
		}
	}, [filteredSessions, searchQuery, isOpen, announce]);

	// Announce session selection
	useEffect(() => {
		if (selectedSessionId) {
			const session = sessionOptions.find((s) => s.id === selectedSessionId);
			if (session) {
				announce(`Selected: ${session.name}`);
			}
		}
	}, [selectedSessionId, sessionOptions, announce]);

	// Announce sending status
	useEffect(() => {
		if (isSending) {
			announce('Sending context to session, please wait...', 'assertive');
		}
	}, [isSending, announce]);

	// Handle send action. `forceSend` spawns into a busy target instead of queueing.
	const sendTo = useCallback(
		async (targetSessionId: string, forceSend: boolean) => {
			setIsSending(true);
			try {
				await onSend(targetSessionId, {
					groomContext,
					targetSessionId,
					...(forceSend && { forceSend: true }),
				});
				onClose();
			} catch (error) {
				logger.error('Send to session failed:', undefined, error);
			} finally {
				setIsSending(false);
			}
		},
		[groomContext, onSend, onClose]
	);

	const handleSend = useCallback(() => {
		if (selectedSessionId) void sendTo(selectedSessionId, false);
	}, [selectedSessionId, sendTo]);

	const handleForceSend = useCallback(() => {
		if (selectedSessionId) void sendTo(selectedSessionId, true);
	}, [selectedSessionId, sendTo]);

	// Handle key down - list navigation + quick-select numbers + Enter/Force Send
	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			// Number keys for quick selection (1-9)
			if (e.key >= '1' && e.key <= '9') {
				const index = parseInt(e.key, 10) - 1;
				if (index < filteredSessions.length) {
					handleSelectSession(filteredSessions[index].id);
				}
				return;
			}

			// Space to select highlighted session
			if (e.key === ' ' && !e.shiftKey && filteredSessions[selectedIndex]) {
				e.preventDefault();
				handleSelectSession(filteredSessions[selectedIndex].id);
				return;
			}

			// Enter to confirm send
			if (e.key === 'Enter') {
				if (isImeComposing(e)) return;
				e.preventDefault();
				e.stopPropagation();
				// Forced Parallel Send chord: force-send to the chosen (or highlighted) busy agent
				if (forcedParallelEnabled && forceSendKeys && eventMatchesShortcutKeys(e, forceSendKeys)) {
					const target =
						sessionOptions.find((s) => s.id === selectedSessionId) ??
						filteredSessions[selectedIndex];
					if (target?.status === 'busy' && !isSending) void sendTo(target.id, true);
					return;
				}
				if (selectedSessionId) {
					handleSend();
				} else if (filteredSessions[selectedIndex]) {
					handleSelectSession(filteredSessions[selectedIndex].id);
				}
				return;
			}

			listKeyDown(e);
		},
		[
			filteredSessions,
			selectedIndex,
			selectedSessionId,
			handleSelectSession,
			handleSend,
			forcedParallelEnabled,
			forceSendKeys,
			sessionOptions,
			isSending,
			sendTo,
			listKeyDown,
		]
	);

	// Get selected session details
	const selectedSession = useMemo(() => {
		return sessionOptions.find((s) => s.id === selectedSessionId);
	}, [sessionOptions, selectedSessionId]);

	// Estimate groomed tokens (rough 25-30% reduction)
	const estimatedGroomedTokens = useMemo(() => {
		if (!groomContext) return sourceTokens;
		return Math.round(sourceTokens * 0.73);
	}, [sourceTokens, groomContext]);

	// Determine if send is possible
	const canSend = useMemo(() => {
		if (isSending) return false;
		if (!selectedSessionId) return false;
		return sessionOptions.some((s) => s.id === selectedSessionId);
	}, [selectedSessionId, sessionOptions, isSending]);

	const targetIsBusy = selectedSession?.status === 'busy';

	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			title="Send Context to Agent"
			headerIcon={
				<ArrowRight className="w-5 h-5" style={{ color: theme.colors.accent }} aria-hidden="true" />
			}
			priority={MODAL_PRIORITIES.SEND_TO_AGENT}
			onClose={onClose}
			resizeKey="send-to-agent"
			defaultSize={{ width: 640, height: 720 }}
			minSize={{ width: 480, height: 360 }}
			initialFocusRef={inputRef}
			ariaDescribedBy="send-to-agent-description"
			contentClassName="flex-1 overflow-hidden flex flex-col min-h-0 select-none"
		>
			<div className="flex-1 overflow-hidden flex flex-col min-h-0" onKeyDown={handleKeyDown}>
				{/* Screen reader announcements */}
				<ScreenReaderAnnouncement {...announcementProps} />

				{/* Description for screen readers */}
				<p id="send-to-agent-description" className="sr-only">
					Select a session to transfer your current context to. Use arrow keys to navigate and Enter
					or Space to select.
				</p>

				{/* Search Input */}
				<div className="p-4 pb-2">
					<FilterInput
						ref={inputRef}
						theme={theme}
						value={searchQuery}
						onChange={handleSearchQueryChange}
						placeholder="Search sessions..."
						ariaLabel="Search sessions"
						width="100%"
					/>
				</div>

				{/* Session List */}
				<div
					id="session-list"
					className="flex-1 overflow-y-auto px-4 pb-4"
					role="listbox"
					aria-label="Available sessions"
				>
					{filteredSessions.length === 0 ? (
						<div
							className="p-4 text-center text-sm"
							style={{ color: theme.colors.textDim }}
							role="status"
						>
							{searchQuery ? 'No matching sessions found' : 'No other sessions available'}
						</div>
					) : (
						<div className="space-y-1" role="presentation">
							{filteredSessions.map((session, index) => {
								const isHighlighted = index === selectedIndex;
								const isSelected = selectedSessionId === session.id;

								return (
									<button
										key={session.id}
										ref={isHighlighted ? selectedItemRef : undefined}
										onClick={() => handleSelectSession(session.id)}
										role="option"
										aria-selected={isSelected}
										aria-label={`${session.name}${session.isSource ? ', this agent, opens a new tab here' : ''}, ${getStatusLabel(session.status)}${index < 9 ? `, press ${index + 1} to select` : ''}`}
										className={`w-full p-3 rounded-lg border text-left transition-all duration-150 flex items-center gap-3 ${isSelected ? 'animate-highlight-pulse' : ''}`}
										style={
											{
												backgroundColor: isSelected
													? theme.colors.accent
													: isHighlighted
														? `${theme.colors.accent}20`
														: theme.colors.bgMain,
												borderColor: isSelected
													? theme.colors.accent
													: isHighlighted
														? theme.colors.accent
														: theme.colors.border,
											} as React.CSSProperties
										}
									>
										{/* Agent Icon */}
										<div className="text-xl shrink-0" aria-hidden="true">
											{getAgentIcon(session.toolType)}
										</div>

										{/* Session Info */}
										<div className="flex-1 min-w-0">
											{/* Session Name */}
											<div className="flex items-center gap-1.5 min-w-0">
												<div
													className="text-sm font-medium truncate"
													style={{
														color: isSelected
															? theme.colors.accentForeground
															: theme.colors.textMain,
													}}
												>
													{session.name}
												</div>
												{session.isSource && (
													<MiniBadge
														label="This agent"
														title="Opens the context in a new tab of this agent"
														theme={theme}
														color={isSelected ? theme.colors.accentForeground : undefined}
													/>
												)}
											</div>

											{/* Project Path */}
											<div
												className="text-xs truncate"
												style={{
													color: isSelected ? theme.colors.accentForeground : theme.colors.textDim,
													opacity: isSelected ? 0.8 : 1,
												}}
											>
												{session.projectRoot}
											</div>
										</div>

										{/* Status Badge */}
										<div
											className="text-xs flex items-center gap-1 shrink-0"
											style={{
												color: isSelected
													? theme.colors.accentForeground
													: getStatusColor(session.status, theme),
											}}
											aria-hidden="true"
										>
											{session.status === 'idle' && <Circle className="w-2 h-2 fill-current" />}
											{session.status === 'busy' && <Spinner size={12} />}
											{getStatusLabel(session.status)}
										</div>

										{/* Quick Select Number */}
										{index < 9 && (
											<div
												className="text-2xs opacity-50 shrink-0"
												style={{
													color: isSelected ? theme.colors.accentForeground : theme.colors.textDim,
												}}
												aria-hidden="true"
											>
												{index + 1}
											</div>
										)}
									</button>
								);
							})}
						</div>
					)}
				</div>

				<ContextTransferFooter
					theme={theme}
					regionLabel="Transfer preview and options"
					optionsLegend="Transfer options"
					sourceLabel={sourceTab ? getTabDisplayName(sourceTab) : 'Unknown'}
					sourceTokens={sourceTokens}
					targetPreview={
						<>
							{selectedSession && (
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>
										Target: {selectedSession.name}
									</span>
									<span
										className="flex items-center gap-1"
										style={{ color: theme.colors.textMain }}
									>
										<ArrowRight className="w-3 h-3" aria-hidden="true" />
										{getAgentIcon(selectedSession.toolType)}
									</span>
								</div>
							)}
							{targetIsBusy && (
								<div style={{ color: theme.colors.warning }}>
									{forcedParallelEnabled
										? 'Agent is busy. Queue to run after its current turn, or Force Send to run in parallel now.'
										: 'Agent is busy. The context runs when its current turn finishes. Turn on Forced Parallel Execution in Settings to send now.'}
								</div>
							)}
						</>
					}
					groomContext={groomContext}
					onGroomContextChange={setGroomContext}
					groomDescriptionId="groom-context-send-desc"
					showGroomedEstimate={groomContext}
					estimatedGroomedTokens={estimatedGroomedTokens}
					onCancel={onClose}
					extraActions={
						targetIsBusy && forcedParallelEnabled ? (
							<button
								type="button"
								onClick={handleForceSend}
								disabled={!canSend}
								title="Send now, running in parallel with the agent's current turn"
								className="px-4 py-2 rounded text-sm font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 hover:bg-white/5"
								style={{
									borderColor: theme.colors.warning,
									color: theme.colors.warning,
								}}
							>
								<Hammer className="w-4 h-4" aria-hidden="true" />
								Force Send to Agent
								{forceSendKeys && <ShortcutHint theme={theme} keys={forceSendKeys} />}
							</button>
						) : undefined
					}
					onConfirm={handleSend}
					confirmDisabled={!canSend}
					isSubmitting={isSending}
					confirmLabel={targetIsBusy ? 'Queue for Agent' : 'Send to Session'}
					submittingLabel="Sending..."
					confirmIcon={<ArrowRight className="w-4 h-4" aria-hidden="true" />}
				/>
			</div>
		</Modal>
	);
}

export default SendToAgentModal;
