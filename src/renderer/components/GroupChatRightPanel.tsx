/**
 * GroupChatRightPanel.tsx
 *
 * Right panel component for group chats with tabbed interface.
 * Contains "Participants" and "History" tabs.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { PanelRightClose } from 'lucide-react';
import type { Theme, GroupChatParticipant, SessionState, Shortcut } from '../types';
import type { GroupChatHistoryEntry } from '../../shared/group-chat-types';
import { ParticipantCard } from './ParticipantCard';
import { GroupChatHistoryPanel } from './GroupChatHistoryPanel';
import { HoverTooltip } from './ui/HoverTooltip';
import { filterGroupChatHistory } from '../../shared/groupChatModeratorView';
import {
	buildParticipantColorMapWithPreferences,
	loadColorPreferences,
	saveColorPreferences,
	type ParticipantColorInfo,
} from '../utils/participantColors';
import { useResizablePanel } from '../hooks/ui/useResizablePanel';
import { useGroupChatStore } from '../stores/groupChatStore';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { logger } from '../utils/logger';
import { PanelResizeHandle } from './ui/PanelResizeHandle';

export type GroupChatRightTab = 'participants' | 'history';

interface GroupChatRightPanelProps {
	theme: Theme;
	groupChatId: string;
	participants: GroupChatParticipant[];
	/** Map of participant name to their working state */
	participantStates: Map<string, 'idle' | 'working'>;
	/** Map of participant sessionId to their project root path (for color preferences) */
	participantSessionPaths?: Map<string, string>;
	/** Map of session name to SSH remote name (for displaying SSH pill on participant cards) */
	sessionSshRemoteNames?: Map<string, string>;
	isOpen: boolean;
	onToggle: () => void;
	width: number;
	setWidthState: (width: number) => void;
	shortcuts: Record<string, Shortcut>;
	/** Moderator agent ID (e.g., 'claude-code') */
	moderatorAgentId: string;
	/** Moderator internal session ID (for routing) */
	moderatorSessionId: string;
	/** Moderator agent session ID (Claude Code session UUID for display) */
	moderatorAgentSessionId?: string;
	/** Moderator state for status indicator */
	moderatorState: SessionState;
	/** Moderator usage stats (context, cost, tokens) */
	moderatorUsage?: { contextUsage: number; totalCost: number; tokenCount: number } | null;
	/** Active tab state */
	activeTab: GroupChatRightTab;
	/** Callback when tab changes */
	onTabChange: (tab: GroupChatRightTab) => void;
	/** Callback to jump to a message by timestamp in the chat panel */
	onJumpToMessage?: (timestamp: number) => void;
	/** Callback when participant colors are computed (for sharing with other components) */
	onColorsComputed?: (colors: Record<string, string>) => void;
	/**
	 * True to show only the moderator's own history entries, matching the
	 * message list's moderator-only view. The Participants tab is unaffected -
	 * the roster is who is in the room, not who is talking.
	 */
	moderatorOnly?: boolean;
}

export function GroupChatRightPanel({
	theme,
	groupChatId,
	participants,
	participantStates,
	participantSessionPaths,
	sessionSshRemoteNames,
	isOpen,
	onToggle,
	width,
	setWidthState,
	shortcuts,
	moderatorAgentId,
	moderatorSessionId,
	moderatorAgentSessionId,
	moderatorState,
	moderatorUsage,
	activeTab,
	onTabChange,
	onJumpToMessage,
	onColorsComputed,
	moderatorOnly = false,
}: GroupChatRightPanelProps): JSX.Element | null {
	const participantLiveOutput = useGroupChatStore((s) => s.participantLiveOutput);

	// Color preferences state
	const [colorPreferences, setColorPreferences] = useState<Record<string, number>>({});
	const { panelRef, isResizing, onResizeStart, transitionClass } = useResizablePanel({
		width,
		minWidth: 200,
		maxWidth: 600,
		setWidth: setWidthState,
		side: 'right',
	});

	// Load color preferences on mount
	useEffect(() => {
		loadColorPreferences().then(setColorPreferences);
	}, []);

	// Build participant info for color generation
	const participantInfo: ParticipantColorInfo[] = useMemo(
		() => [
			{ name: 'Moderator' }, // Moderator doesn't have a persistent color preference
			...participants.map((p) => ({
				name: p.name,
				sessionPath: participantSessionPaths?.get(p.sessionId),
			})),
		],
		[participants, participantSessionPaths]
	);

	// Generate consistent colors for all participants with preference support
	const colorResult = useMemo(() => {
		return buildParticipantColorMapWithPreferences(participantInfo, theme, colorPreferences);
	}, [participantInfo, theme, colorPreferences]);

	const participantColors = colorResult.colors;

	// Save any new preferences in a separate effect to avoid infinite loops
	// Use a ref to track which preferences we've already saved
	const savedPreferencesRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		const { newPreferences } = colorResult;
		// Filter out preferences we've already saved this session
		const unsavedPreferences = Object.entries(newPreferences).filter(
			([key]) => !savedPreferencesRef.current.has(key)
		);

		if (unsavedPreferences.length > 0) {
			const prefsToSave = Object.fromEntries(unsavedPreferences);
			// Mark these as saved
			unsavedPreferences.forEach(([key]) => savedPreferencesRef.current.add(key));
			// Update state and persist
			setColorPreferences((prev) => ({ ...prev, ...prefsToSave }));
			saveColorPreferences({ ...colorPreferences, ...prefsToSave });
		}
	}, [colorResult]);

	// Notify parent when colors are computed (use ref to prevent infinite loops)
	const prevColorsRef = useRef<string>('');
	useEffect(() => {
		if (onColorsComputed && Object.keys(participantColors).length > 0) {
			const colorsJson = JSON.stringify(participantColors);
			if (colorsJson !== prevColorsRef.current) {
				prevColorsRef.current = colorsJson;
				onColorsComputed(participantColors);
			}
		}
	}, [participantColors, onColorsComputed]);

	// Create a synthetic moderator participant for display
	// The moderator works in batch mode (spawns per-message), so the agentSessionId
	// is set after the first message is processed and Claude Code reports its session UUID
	const moderatorParticipant: GroupChatParticipant = useMemo(
		() => ({
			name: 'Moderator',
			agentId: moderatorAgentId,
			sessionId: moderatorSessionId,
			// Use the real Claude Code agent session ID for display (set after first message)
			agentSessionId: moderatorAgentSessionId,
			addedAt: Date.now(),
			contextUsage: moderatorUsage?.contextUsage,
			tokenCount: moderatorUsage?.tokenCount,
			totalCost: moderatorUsage?.totalCost,
		}),
		[moderatorAgentId, moderatorSessionId, moderatorAgentSessionId, moderatorUsage]
	);

	// Sort participants alphabetically by name and enrich with SSH remote names from sessions
	const sortedParticipants = useMemo(() => {
		return [...participants]
			.map((p) => ({
				...p,
				// If participant doesn't have sshRemoteName stored, look it up from sessions by name
				sshRemoteName: p.sshRemoteName || sessionSshRemoteNames?.get(p.name),
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}, [participants, sessionSshRemoteNames]);

	// Handle context reset for a participant
	const handleContextReset = useCallback(
		async (participantName: string) => {
			try {
				await window.maestro.groupChat.resetParticipantContext(groupChatId, participantName);
			} catch (error) {
				logger.error(`Failed to reset context for ${participantName}:`, undefined, error);
			}
		},
		[groupChatId]
	);

	// Handle removing a participant from the group chat
	const handleRemoveParticipant = useCallback(
		async (participantName: string): Promise<boolean> => {
			const updatedChat = await window.maestro.groupChat.removeParticipant(
				groupChatId,
				participantName
			);
			if (!updatedChat) {
				throw new Error(`Group chat not found: ${groupChatId}`);
			}

			const store = useGroupChatStore.getState();
			store.setGroupChats((prev) =>
				prev.map((chat) => {
					if (chat.id !== groupChatId) return chat;
					// Merge only the removed participant out of the current store
					// state. A concurrent participantsChanged event (for example a
					// participant added while this removal IPC was in flight) may
					// have already written a newer participant list; replacing the
					// whole chat with the older removal snapshot would drop that
					// addition until the chat is reloaded.
					return {
						...chat,
						participants: chat.participants.filter(
							(participant) => participant.name !== participantName
						),
					};
				})
			);

			const removed = !updatedChat.participants.some(
				(participant) => participant.name === participantName
			);
			if (removed) {
				// Proactively clear the removed participant's transient state. The
				// participantsChanged event also clears it, but if this optimistic
				// local update lands first the event sees the participant already
				// gone, computes no removedNames, and skips cleanup, leaving a
				// removed working participant stuck marked busy in the sidebar.
				store.setAllGroupChatParticipantStates((prev) => {
					const chatStates = prev.get(groupChatId);
					if (!chatStates) return prev;
					const nextChatStates = new Map(chatStates);
					nextChatStates.delete(participantName);
					const next = new Map(prev);
					next.set(groupChatId, nextChatStates);
					return next;
				});
				if (groupChatId === store.activeGroupChatId) {
					store.setParticipantStates((prev) => {
						const next = new Map(prev);
						next.delete(participantName);
						return next;
					});
				}
				store.clearParticipantLiveOutput(`${groupChatId}:${participantName}`);
			}
			return removed;
		},
		[groupChatId]
	);

	// History entries state
	const [historyEntries, setHistoryEntries] = useState<GroupChatHistoryEntry[]>([]);
	const [isLoadingHistory, setIsLoadingHistory] = useState(true);

	// Load history entries when panel opens or group chat changes
	useEffect(() => {
		if (!isOpen || !groupChatId) return;

		// Safety check in case preload hasn't been updated yet
		if (typeof window.maestro.groupChat.getHistory !== 'function') {
			logger.warn('groupChat.getHistory not available - restart dev server to update preload');
			setHistoryEntries([]);
			setIsLoadingHistory(false);
			return;
		}

		const loadHistory = async () => {
			setIsLoadingHistory(true);
			try {
				const entries = await window.maestro.groupChat.getHistory(groupChatId);
				setHistoryEntries(entries);
			} catch (error) {
				logger.error('Failed to load group chat history:', undefined, error);
				setHistoryEntries([]);
			} finally {
				setIsLoadingHistory(false);
			}
		};

		loadHistory();
	}, [isOpen, groupChatId]);

	// Listen for new history entries
	useEffect(() => {
		if (!groupChatId) return;

		// Safety check in case preload hasn't been updated yet
		if (typeof window.maestro.groupChat.onHistoryEntry !== 'function') {
			logger.warn('groupChat.onHistoryEntry not available - restart dev server to update preload');
			return;
		}

		const unsubscribe = window.maestro.groupChat.onHistoryEntry((chatId, entry) => {
			if (chatId === groupChatId) {
				setHistoryEntries((prev) => [entry, ...prev]);
			}
		});

		return unsubscribe;
	}, [groupChatId]);

	// Filtered for display only: `historyEntries` keeps the full activity log, so
	// flipping back to the team view restores it without re-reading the file.
	const visibleHistoryEntries = useMemo(
		() => filterGroupChatHistory(historyEntries, moderatorOnly),
		[historyEntries, moderatorOnly]
	);

	// A phone has no room for a fixed-px side panel: at 390px the panel and the
	// chat are flex siblings, so the row overflows the viewport, the tab header
	// is pushed off-screen (History becomes unreachable) and the chat behind it
	// is crushed to about one character per line. On a phone the panel takes the
	// whole screen instead. Taking it out of flow (`fixed`) is the half that
	// stops the bleed-through: as a flex sibling it squeezed the chat to a
	// sliver that still painted one glyph per line down the edge.
	const isPhone = usePhoneLayout();

	if (!isOpen) return null;

	return (
		<div
			ref={panelRef}
			className={
				isPhone
					? 'fixed inset-0 z-30 w-full max-w-full flex flex-col'
					: `relative border-l flex flex-col ${transitionClass}`
			}
			style={{
				...(isPhone ? {} : { width: `${width}px` }),
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
		>
			{/* Resize Handle. Pointless on a phone, where the panel is full-screen,
			    and it would sit under the user's thumb on the chat's left edge. */}
			{!isPhone && (
				<PanelResizeHandle
					theme={theme}
					edge="left"
					isResizing={isResizing}
					onResizeStart={onResizeStart}
					label="Resize the Group Chat panel"
				/>
			)}

			{/* Tab Header - matches RightPanel styling */}
			<div className="flex border-b h-16 shrink-0" style={{ borderColor: theme.colors.border }}>
				{(['participants', 'history'] as const).map((tab) => (
					<button
						key={tab}
						onClick={() => onTabChange(tab)}
						className="flex-1 text-xs font-bold border-b-2 transition-colors"
						style={{
							borderColor: activeTab === tab ? theme.colors.accent : 'transparent',
							color: activeTab === tab ? theme.colors.textMain : theme.colors.textDim,
						}}
						title={tab === 'participants' ? 'View participants' : 'View task history'}
					>
						{tab.charAt(0).toUpperCase() + tab.slice(1)}
					</button>
				))}

				<HoverTooltip
					theme={theme}
					label="Collapse Panel"
					shortcut={shortcuts.toggleRightPanel.keys}
					triggerClassName="flex shrink-0"
					closeOnClick
				>
					<button
						onClick={onToggle}
						className="flex items-center justify-center p-2 rounded hover:bg-white/5 transition-colors w-12 shrink-0"
						aria-label="Collapse Panel"
					>
						<PanelRightClose className="w-4 h-4 opacity-50" />
					</button>
				</HoverTooltip>
			</div>

			{/* Tab Content */}
			{activeTab === 'participants' ? (
				<div className="flex-1 overflow-y-auto p-3 space-y-3">
					{/* Moderator card always at top */}
					<ParticipantCard
						key="moderator"
						theme={theme}
						participant={moderatorParticipant}
						state={moderatorState}
						color={participantColors['Moderator']}
					/>

					{/* Separator between moderator and participants */}
					{sortedParticipants.length > 0 && (
						<div className="border-t my-2" style={{ borderColor: theme.colors.border }} />
					)}

					{/* Participants sorted alphabetically */}
					{sortedParticipants.length === 0 ? (
						<div className="text-sm text-center py-4" style={{ color: theme.colors.textDim }}>
							No participants yet.
							<br />
							Ask the moderator to add agents.
						</div>
					) : (
						sortedParticipants.map((participant) => {
							// Convert 'working' state to 'busy' for SessionState compatibility
							const workState = participantStates.get(participant.name);
							const sessionState = workState === 'working' ? 'busy' : 'idle';
							return (
								<ParticipantCard
									key={participant.sessionId}
									theme={theme}
									participant={participant}
									state={sessionState}
									color={participantColors[participant.name]}
									groupChatId={groupChatId}
									onContextReset={handleContextReset}
									onRemove={handleRemoveParticipant}
									liveOutput={participantLiveOutput.get(`${groupChatId}:${participant.name}`)}
								/>
							);
						})
					)}
				</div>
			) : (
				<GroupChatHistoryPanel
					theme={theme}
					groupChatId={groupChatId}
					entries={visibleHistoryEntries}
					isLoading={isLoadingHistory}
					participantColors={participantColors}
					onJumpToMessage={onJumpToMessage}
				/>
			)}
		</div>
	);
}
