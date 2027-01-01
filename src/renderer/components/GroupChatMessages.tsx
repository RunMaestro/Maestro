/**
 * GroupChatMessages.tsx
 *
 * Displays the message history for a Group Chat. Styled to match AI Terminal
 * chat layout with timestamps outside bubbles, consistent colors, and markdown support.
 */

import {
	useRef,
	useEffect,
	useCallback,
	useMemo,
	useState,
	forwardRef,
	useImperativeHandle,
	memo,
} from 'react';
import { Eye, FileText, Copy, ChevronDown, ChevronUp, Share2 } from 'lucide-react';
import type { GroupChatMessage, GroupChatParticipant, GroupChatState, Theme } from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { useSurfaceTypography } from '../hooks/ui/useSurfaceTypography';
import { stripMarkdown } from '../utils/textProcessing';
import { displayImageSrc } from '../utils/sessionImageSrc';
import { generateParticipantColor, buildParticipantColorMap } from '../utils/participantColors';
import { generateTerminalProseStyles } from '../utils/markdownConfig';
import { shortcutSuffix } from './ui/ShortcutHint';
import { safeClipboardWrite } from '../utils/clipboard';
import { formatTimestamp } from '../../shared/formatters';
import { isDirectModeratorMessage } from '../../shared/groupChatModeratorView';
import { MODERATOR_LIVE_OUTPUT_NAME } from '../../shared/group-chat-types';
import { useGroupChatStore } from '../stores/groupChatStore';
import { parsePeekOutput, formatInlinePreviewLines } from '../utils/peekOutputParser';
import { useMessageGistStore } from '../stores/messageGistStore';
import { useSettingsStore } from '../stores/settingsStore';
import { isTextInputTarget } from '../utils/messageScrollNavigation';
import { DataviewSourceProvider } from './Markdown/components/DataviewSourceContext';
import { JumpToMessageTopButton } from './JumpToMessageTopButton';
import { SteeredMessageHeader, SteerTurnConnector } from './SteeredMessageHeader';
import { steerJoinsRunningRound } from '../../shared/groupChatSteering';
import { useVirtualizer } from '@tanstack/react-virtual';

interface GroupChatMessagesProps {
	theme: Theme;
	messages: GroupChatMessage[];
	participants: GroupChatParticipant[];
	state: GroupChatState;
	/**
	 * Stable identifier for the active group chat. The component instance is
	 * reused (props swap, no remount) when the active chat changes, so this is
	 * used to reset the one-time initial scroll-to-bottom per conversation.
	 */
	chatId?: string;
	markdownEditMode?: boolean;
	onToggleMarkdownEditMode?: () => void;
	maxOutputLines?: number;
	/** True to show only the user <-> moderator conversation, hiding agent traffic */
	moderatorOnly?: boolean;
	/** Pre-computed participant colors (if provided, overrides internal color generation) */
	participantColors?: Record<string, string>;
	/** Lightbox handler for viewing images full-size */
	onOpenLightbox?: (image: string, contextImages?: string[], source?: 'staged' | 'history') => void;
	/** Whether gh CLI is available for gist publishing */
	ghCliAvailable?: boolean;
	/** Callback to publish a message as a GitHub Gist */
	onPublishGist?: (text: string, messageId?: string) => void;
	/**
	 * When Find is open, raise virtualizer overscan so off-screen messages stay
	 * in the DOM long enough for match counting/highlight to see them.
	 */
	searchActive?: boolean;
	/** Optional external ref to the scroll container (used by group Find). */
	scrollContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
}

/** Handle exposed via ref for scrolling to messages */
export interface GroupChatMessagesHandle {
	scrollToMessage: (timestamp: number) => void;
	/** Focus the transcript so it takes the arrow-key scrolling. */
	focus: () => void;
}

export const GroupChatMessages = memo(
	forwardRef<GroupChatMessagesHandle, GroupChatMessagesProps>(function GroupChatMessages(
		{
			theme,
			messages,
			participants,
			state,
			chatId,
			markdownEditMode,
			onToggleMarkdownEditMode,
			maxOutputLines = 30,
			moderatorOnly = false,
			participantColors: externalColors,
			onOpenLightbox,
			ghCliAvailable,
			onPublishGist,
			searchActive = false,
			scrollContainerRef: externalScrollRef,
		},
		ref
	) {
		// Group chat is an AI transcript, so it rides the AI Chat surface rather
		// than inheriting whatever the app shell happens to be set to.
		const { fontFamily: chatFontFamily, fontSize: chatFontSize } = useSurfaceTypography('chat');

		const containerRef = useRef<HTMLDivElement | null>(null);
		const setContainerRef = useCallback(
			(el: HTMLDivElement | null) => {
				containerRef.current = el;
				if (externalScrollRef) {
					externalScrollRef.current = el;
				}
			},
			[externalScrollRef]
		);
		const [expandedMessages, setExpandedMessages] = useState<Set<string>>(new Set());

		// The moderator-only view is a display filter, not a deletion: `messages`
		// still holds the whole transcript, so switching back restores it without a
		// reload. Each row carries its index in the FULL list so the collapse state
		// (keyed by that index) survives a flip between the two views - and so the
		// timestamp jump below can still find a row by its original position.
		//
		// The virtualizer is measured against THIS list, not `messages`: a virtual
		// index is a position in what is drawn, so counting hidden rows would leave
		// the window scrolling past rows that render nothing.
		const visibleMessages = useMemo(() => {
			const rows = messages.map((msg, index) => ({ msg, index }));
			return moderatorOnly ? rows.filter(({ msg }) => isDirectModeratorMessage(msg)) : rows;
		}, [messages, moderatorOnly]);
		const hiddenCount = messages.length - visibleMessages.length;

		const hasVirtualTypingIndicator = state !== 'idle' && visibleMessages.length > 0;
		const virtualItemCount = visibleMessages.length + (hasVirtualTypingIndicator ? 1 : 0);
		const estimateMessageHeight = useCallback(
			(index: number) => {
				if (index === visibleMessages.length) return 72;
				const message = visibleMessages[index]?.msg;
				if (!message) return 140;
				const lineCount = message.content.split('\n').length;
				const visibleLines =
					maxOutputLines === Infinity ? lineCount : Math.min(lineCount, maxOutputLines);
				const imageHeight = message.images?.length ? 96 : 0;
				return Math.max(112, Math.min(visibleLines, 24) * 22 + 88 + imageHeight);
			},
			[visibleMessages, maxOutputLines]
		);
		const virtualizer = useVirtualizer({
			count: virtualItemCount,
			getScrollElement: () => containerRef.current,
			estimateSize: estimateMessageHeight,
			getItemKey: (index) => {
				if (index === visibleMessages.length) return 'typing-indicator';
				const row = visibleMessages[index];
				// Keyed by the ORIGINAL index so a row keeps its identity (and its
				// measured height) when the filter flips and its visible position moves.
				return `${row?.msg.timestamp ?? 'message'}-${row?.index ?? index}`;
			},
			overscan: searchActive ? Math.max(visibleMessages.length, 50) : 5,
			initialRect: { width: 900, height: 700 },
		});
		const virtualMessages = virtualizer.getVirtualItems();

		// Expose scrollToMessage method via ref
		useImperativeHandle(
			ref,
			() => ({
				scrollToMessage: (timestamp: number) => {
					let targetIndex = -1;
					let closestDiff = Infinity;
					messages.forEach((message, index) => {
						const numericTimestamp = Number(message.timestamp);
						const messageTime = Number.isNaN(numericTimestamp)
							? new Date(message.timestamp).getTime()
							: numericTimestamp;
						const diff = Math.abs(messageTime - timestamp);
						if (diff < closestDiff) {
							closestDiff = diff;
							targetIndex = index;
						}
					});
					if (targetIndex < 0 || closestDiff >= 5000) return;
					// The virtualizer indexes what is DRAWN, so a jump has to be
					// expressed in visible-row space. A message hidden by the
					// moderator-only filter has no row to scroll to, so bail rather
					// than scrolling to an unrelated one.
					const visibleIndex = visibleMessages.findIndex((row) => row.index === targetIndex);
					if (visibleIndex < 0) return;
					virtualizer.scrollToIndex(visibleIndex, { align: 'center' });
					let remainingFrames = 12;
					const highlightWhenMounted = () => {
						const element = containerRef.current?.querySelector(
							`[data-message-index="${targetIndex}"]`
						) as HTMLElement | null;
						if (!element) {
							remainingFrames -= 1;
							if (remainingFrames > 0) requestAnimationFrame(highlightWhenMounted);
							return;
						}
						element.style.transition = 'background-color 0.3s ease';
						const originalBg = element.style.backgroundColor;
						element.style.backgroundColor = 'rgba(255, 255, 255, 0.1)';
						setTimeout(() => {
							element.style.backgroundColor = originalBg;
						}, 1000);
					};
					requestAnimationFrame(highlightWhenMounted);
				},
				focus: () => containerRef.current?.focus(),
			}),
			[messages, virtualizer]
		);

		const copyToClipboard = useCallback(async (text: string) => {
			await safeClipboardWrite(text);
		}, []);

		const publishedGists = useMessageGistStore((s) => s.published);
		const groupChatAutoScroll = useSettingsStore((s) => s.groupChatAutoScroll);
		const chatRawTextKeys = useSettingsStore((s) => s.shortcuts.toggleChatRawText?.keys);

		const toggleExpanded = useCallback((msgKey: string) => {
			setExpandedMessages((prev) => {
				const next = new Set(prev);
				if (next.has(msgKey)) {
					next.delete(msgKey);
				} else {
					next.add(msgKey);
				}
				return next;
			});
		}, []);

		// Memoized prose styles for markdown rendering - uses shared generator for consistency with TerminalOutput
		const proseStyles = useMemo(
			() => generateTerminalProseStyles(theme, '.group-chat-messages'),
			[theme]
		);

		// Mirror the auto-scroll setting into a ref so toggling it does not re-run
		// the scroll effect below; only message changes drive a scroll, so turning
		// the setting on or off never yanks the reader away from their position.
		const groupChatAutoScrollRef = useRef(groupChatAutoScroll);
		groupChatAutoScrollRef.current = groupChatAutoScroll;
		// Whether the one-time scroll-to-bottom for the loaded conversation ran.
		const hasAutoScrolledRef = useRef(false);
		// The component instance is reused when the active chat changes (props
		// swap without a remount), so reset the one-time initial-scroll flag when
		// the chat identity changes. Done during render (before the scroll effect
		// runs) so each newly opened chat still lands at its newest message even
		// when auto-scroll is disabled.
		const prevChatIdRef = useRef(chatId);
		if (prevChatIdRef.current !== chatId) {
			prevChatIdRef.current = chatId;
			hasAutoScrolledRef.current = false;
		}

		// Auto-scroll to the newest message. The first scroll for a loaded chat
		// (initial mount / first messages load) always lands at the bottom so an
		// existing conversation opens at its latest message; later new-message
		// scrolls are gated by the global setting.
		useEffect(() => {
			if (messages.length === 0) return;
			const isInitialScroll = !hasAutoScrolledRef.current;
			if (!isInitialScroll && !groupChatAutoScrollRef.current) return;
			hasAutoScrolledRef.current = true;
			if (containerRef.current) {
				containerRef.current.scrollTop = containerRef.current.scrollHeight;
				virtualizer.scrollToIndex(virtualItemCount - 1, { align: 'end' });
			}
		}, [visibleMessages, virtualizer, virtualItemCount]);

		const livePreviewRef = useRef<HTMLDivElement>(null);

		// Use external colors if provided, otherwise generate locally
		// Include 'Moderator' at index 0 to match the participant panel's color assignment
		const participantColors = useMemo(() => {
			if (externalColors) return externalColors;
			return buildParticipantColorMap(['Moderator', ...participants.map((p) => p.name)], theme);
		}, [participants, theme, externalColors]);

		const getParticipantColor = (name: string): string => {
			return participantColors[name] || generateParticipantColor(0, theme);
		};

		// Subscribe to live output Maps only while the room is active so idle chats never re-render.
		const participantLiveOutput = useGroupChatStore((s) =>
			state !== 'idle' && chatId ? s.participantLiveOutput : null
		);
		const liveParticipantStates = useGroupChatStore((s) =>
			state === 'agent-working' && !moderatorOnly ? s.participantStates : null
		);
		const liveOutputPreview = useMemo(() => {
			if (state === 'idle' || !chatId || !participantLiveOutput) return null;
			const formatLiveTail = (raw: string, maxChars: number, stripDirectives: boolean): string => {
				if (!raw) return '';
				let trimmed = raw;
				if (raw.length > 50000) {
					const tail = raw.slice(-50000);
					const nl = tail.indexOf('\n');
					trimmed = nl !== -1 ? tail.slice(nl + 1) : tail;
				}
				// Use user-facing text/result lines only (preserving the latest tail of long
				// assistant replies) so internal thinking blocks and literal Bash tool commands
				// stay strictly inside the explicit Peek panel.
				const parsed = formatInlinePreviewLines(
					parsePeekOutput(trimmed, { maxTextChars: 4000, truncateFrom: 'end' })
				);
				let cleaned = parsed;
				if (stripDirectives) {
					// Strip complete !autorun lines using horizontal whitespace (never consuming
					// newlines), and hide any incomplete trailing "!autorun" prefix while streaming.
					const lines = parsed.replace(/^.*!autorun(?:[ \t]|$).*$/gm, '').split('\n');
					while (lines.length > 0) {
						const lastTrimmed = lines[lines.length - 1].trim().toLowerCase();
						if (
							lastTrimmed.length > 0 &&
							lastTrimmed.startsWith('!') &&
							'!autorun'.startsWith(lastTrimmed)
						) {
							lines.pop();
						} else {
							break;
						}
					}
					cleaned = lines.join('\n').replace(/\n{3,}/g, '\n\n');
				}
				cleaned = cleaned.trim();
				if (!cleaned) return '';
				return cleaned.length > maxChars ? `...${cleaned.slice(-maxChars)}` : cleaned;
			};

			if (state === 'moderator-thinking') {
				const raw = participantLiveOutput.get(`${chatId}:${MODERATOR_LIVE_OUTPUT_NAME}`) ?? '';
				const tail = formatLiveTail(raw, 600, true);
				if (!tail) return null;
				return { label: 'Moderator is thinking...', entries: [{ name: 'Moderator', text: tail }] };
			}
			// Agent-working state: hide participant stream details in moderator-only view.
			if (moderatorOnly || !liveParticipantStates) return null;
			const workingNames: string[] = [];
			for (const [name, pState] of liveParticipantStates.entries()) {
				if (pState === 'working') workingNames.push(name);
			}
			const entries: Array<{ name: string; text: string }> = [];
			for (const name of workingNames) {
				const raw = participantLiveOutput.get(`${chatId}:${name}`) ?? '';
				const tail = formatLiveTail(raw, 320, false);
				if (!tail) continue;
				entries.push({ name, text: tail });
			}
			if (workingNames.length === 0 && entries.length === 0) return null;
			const label =
				workingNames.length > 0
					? `Working: ${workingNames.map((n) => `@${n}`).join(', ')}...`
					: 'Agent is working...';
			return { label, entries };
		}, [state, chatId, moderatorOnly, participantLiveOutput, liveParticipantStates]);

		// Keep the live preview box pinned to its newest lines, and keep the
		// transcript scrolled to the bottom as the typing bubble grows (respecting
		// the user's Auto-scroll preference).
		useEffect(() => {
			if (!liveOutputPreview) return;
			if (livePreviewRef.current) {
				livePreviewRef.current.scrollTop = livePreviewRef.current.scrollHeight;
			}
			if (groupChatAutoScrollRef.current && containerRef.current) {
				containerRef.current.scrollTop = containerRef.current.scrollHeight;
				if (virtualItemCount > 0) {
					virtualizer.scrollToIndex(virtualItemCount - 1, { align: 'end' });
				}
			}
		}, [liveOutputPreview, virtualizer, virtualItemCount]);

		const typingIndicatorContent = state !== 'idle' && (
			<>
				{/* Matches the timestamp gutter, which only exists from `sm` up. */}
				<div className="hidden sm:block w-20 shrink-0" />
				<div
					className="flex-1 min-w-0 p-4 rounded-xl border rounded-tl-none"
					style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
				>
					<div className="flex items-center gap-2">
						<div
							className="w-2 h-2 rounded-full animate-pulse shrink-0"
							style={{ backgroundColor: theme.colors.warning }}
						/>
						<span className="text-sm" style={{ color: theme.colors.textDim }}>
							{liveOutputPreview?.label ??
								(state === 'moderator-thinking'
									? 'Moderator is thinking...'
									: 'Agent is working...')}
						</span>
					</div>
					{liveOutputPreview && liveOutputPreview.entries.length > 0 && (
						<div
							ref={livePreviewRef}
							className="mt-2.5 pt-2 border-t space-y-1.5 max-h-36 overflow-y-auto scrollbar-thin"
							style={{ borderColor: theme.colors.border }}
						>
							{liveOutputPreview.entries.map((entry) => (
								<div key={entry.name} className="text-xs leading-relaxed">
									{state === 'agent-working' && (
										<span
											className="font-semibold mr-1.5"
											style={{ color: getParticipantColor(entry.name) }}
										>
											{entry.name}:
										</span>
									)}
									<span
										className="whitespace-pre-wrap break-words opacity-80"
										style={{ color: theme.colors.textMain }}
									>
										{entry.text}
									</span>
								</div>
							))}
						</div>
					)}
				</div>
			</>
		);

		return (
			<div
				ref={setContainerRef}
				tabIndex={0}
				role="region"
				aria-label="Group chat messages"
				className="group-chat-messages flex-1 overflow-y-auto scrollbar-thin py-2 outline-none"
				// A group chat IS an AI transcript, so it follows the AI Chat font
				// like the main panel and the tiled panes do. Set on the scroll
				// container and inherited by every message below, the same way
				// TerminalOutput carries it - the markdown, the tool cards, and the
				// code fences nested several components deep all pick it up without
				// being touched.
				style={{ fontFamily: chatFontFamily, fontSize: `${chatFontSize}px` }}
				onKeyDown={(e) => {
					if (
						(e.key !== 'ArrowUp' && e.key !== 'ArrowDown') ||
						e.metaKey ||
						e.ctrlKey ||
						e.altKey ||
						isTextInputTarget(e.target)
					) {
						return;
					}
					const container = containerRef.current;
					if (!container) return;
					// Shift+Arrow: jump message-by-message.
					if (e.shiftKey) {
						e.preventDefault();
						const visible = virtualizer.getVirtualItems();
						const viewportStart = container.scrollTop;
						const viewportEnd = viewportStart + container.clientHeight;
						const firstVisible = visible.find((item) => item.end > viewportStart) ?? visible[0];
						const lastVisible =
							[...visible].reverse().find((item) => item.start < viewportEnd) ??
							visible[visible.length - 1];
						const edgeIndex =
							e.key === 'ArrowUp'
								? Math.max(0, (firstVisible?.index ?? 0) - 1)
								: Math.min(virtualItemCount - 1, (lastVisible?.index ?? 0) + 1);
						virtualizer.scrollToIndex(edgeIndex, {
							align: e.key === 'ArrowUp' ? 'start' : 'end',
							behavior: 'smooth',
						});
						return;
					}
					// Plain Arrow: nudge scroll by ~100px.
					e.preventDefault();
					container.scrollBy({ top: e.key === 'ArrowUp' ? -100 : 100 });
				}}
			>
				{/* Prose styles for markdown rendering */}
				<style>{proseStyles}</style>
				{/* Says where the missing messages went, so a filtered room never reads as a lost one. */}
				{hiddenCount > 0 && visibleMessages.length > 0 && (
					<div
						className="px-6 py-1.5 text-2xs text-center"
						style={{ color: theme.colors.textDim, opacity: 0.7 }}
					>
						{hiddenCount} team message{hiddenCount !== 1 ? 's' : ''} hidden by Moderator Only
					</div>
				)}
				{visibleMessages.length === 0 && hiddenCount > 0 ? (
					<div className="flex items-center justify-center h-full px-6">
						<p className="text-sm text-center max-w-md" style={{ color: theme.colors.textDim }}>
							Moderator Only is on, and this room has nothing but agent traffic so far. Switch to
							Team Chat in the header to see all {hiddenCount} message{hiddenCount !== 1 ? 's' : ''}
							.
						</p>
					</div>
				) : messages.length === 0 ? (
					<div className="flex items-center justify-center h-full px-6">
						<div className="text-center max-w-md space-y-3">
							<p className="text-sm" style={{ color: theme.colors.textDim }}>
								Messages you send go directly to the{' '}
								<span style={{ color: theme.colors.warning }}>moderator</span>, who orchestrates the
								conversation and decides when to involve other agents.
							</p>
							<p className="text-sm" style={{ color: theme.colors.textDim }}>
								Use <span style={{ color: theme.colors.accent }}>@agent</span> to message a specific
								agent directly at any time.
							</p>
						</div>
					</div>
				) : (
					<div
						style={{
							height: `${virtualizer.getTotalSize()}px`,
							position: 'relative',
							width: '100%',
						}}
					>
						{virtualMessages.map((virtualMessage) => {
							// Position in the DRAWN list. `data-index` must carry this one -
							// it is how the virtualizer matches a measured element back to
							// its row - while the message's own identity below stays on its
							// index in the full transcript.
							const virtualIndex = virtualMessage.index;
							if (virtualIndex === visibleMessages.length) {
								return (
									<div
										key="typing-indicator"
										ref={virtualizer.measureElement}
										data-index={virtualIndex}
										data-typing-indicator
										className="flex gap-4 px-3 sm:px-6 py-2"
										style={{
											position: 'absolute',
											top: 0,
											left: 0,
											width: '100%',
											transform: `translateY(${virtualMessage.start}px)`,
										}}
									>
										{typingIndicatorContent}
									</div>
								);
							}
							const row = visibleMessages[virtualIndex];
							if (!row) return null;
							const { msg, index } = row;
							const isUser = msg.from === 'user';
							const isSystem = msg.from === 'system';
							// A message steered into a running round never started one: it hangs
							// off the message drawn above it, as in an agent's own chat.
							const isSteered = steerJoinsRunningRound(msg);
							const isStitchedSteer = isSteered && virtualIndex > 0;
							const msgKey = `${msg.timestamp}-${index}`;
							const isExpanded = expandedMessages.has(msgKey);

							// Calculate if content should be collapsed
							const lineCount = msg.content.split('\n').length;
							const shouldCollapse =
								!isUser && !isSystem && lineCount > maxOutputLines && maxOutputLines !== Infinity;
							const displayContent =
								shouldCollapse && !isExpanded
									? msg.content.split('\n').slice(0, maxOutputLines).join('\n')
									: msg.content;

							const sourceAgentId = participants.find((p) => p.name === msg.from)?.sourceSessionId;

							// Get sender color for non-user messages
							// Use 'Moderator' (capitalized) to match the color map key
							// System messages use error color
							const senderColor = isSystem
								? theme.colors.error
								: msg.from === 'moderator'
									? getParticipantColor('Moderator')
									: getParticipantColor(msg.from);

							return (
								<div
									key={msgKey}
									ref={virtualizer.measureElement}
									data-index={virtualIndex}
									data-message-index={index}
									data-message-timestamp={msg.timestamp}
									// Narrow screens (phones / web-desktop mobile): the fixed side
									// gutter for the timestamp costs ~96px of bubble width, so the
									// row stacks - timestamp above, bubble full-width. From `sm` up
									// it's the classic side-by-side layout with the w-20 timestamp
									// column. Same treatment as the AI Terminal's own rows in
									// TerminalOutput/components/LogItem.tsx.
									className={`flex flex-col gap-1 sm:gap-4 group ${isUser ? 'sm:flex-row-reverse' : 'sm:flex-row'} px-3 sm:px-6 py-2 ${isStitchedSteer ? 'sm:pt-0' : ''}`}
									style={{
										position: 'absolute',
										top: 0,
										left: 0,
										width: '100%',
										transform: `translateY(${virtualMessage.start}px)`,
									}}
								>
									{/* Timestamp - outside bubble, like AI Terminal */}
									<div
										className={`shrink-0 text-2xs sm:w-20 sm:pt-2 flex gap-1 sm:block ${isUser ? 'text-right justify-end' : 'text-left'}`}
										style={{ color: theme.colors.textDim, opacity: 0.6 }}
									>
										{formatTimestamp(msg.timestamp)}
									</div>

									{isStitchedSteer && (
										<SteerTurnConnector
											theme={theme}
											mirrored={isUser}
											continues={steerJoinsRunningRound(visibleMessages[virtualIndex + 1]?.msg)}
										/>
									)}

									{/* Message bubble */}
									<div
										className={`flex-1 min-w-0 p-4 pb-10 rounded-xl border ${isUser ? 'rounded-tr-none' : 'rounded-tl-none'} relative overflow-hidden`}
										style={{
											backgroundColor: isUser
												? `color-mix(in srgb, ${theme.colors.accent} 20%, ${theme.colors.bgSidebar})`
												: theme.colors.bgActivity,
											borderColor: isUser
												? theme.colors.accent + (isStitchedSteer ? 'AA' : '40')
												: theme.colors.border,
											// Spread, never `undefined`: React clears an undefined longhand, which
											// drops the left edge out of `borderColor` and paints it in text color.
											...(!isUser && { borderLeftWidth: '3px', borderLeftColor: senderColor }),
											color: theme.colors.textMain,
										}}
									>
										{isSteered && (
											<SteeredMessageHeader
												state={undefined}
												theme={theme}
												targets={msg.steeredTo}
											/>
										)}
										{/* Sender label for non-user messages */}
										{!isUser && (
											<div className="text-xs font-medium mb-2" style={{ color: senderColor }}>
												{msg.from === 'moderator'
													? 'Moderator'
													: msg.from === 'system'
														? 'System'
														: msg.from}
											</div>
										)}

										{/* Attached images */}
										{msg.images && msg.images.length > 0 && (
											<div
												className="flex gap-2 mb-2 overflow-x-auto scrollbar-thin"
												style={{ overscrollBehavior: 'contain' }}
											>
												{msg.images.map((img, imgIdx) => (
													<button
														key={`${msgKey}-img-${imgIdx}`}
														type="button"
														className="shrink-0 p-0 bg-transparent outline-none focus:ring-2 focus:ring-accent rounded"
														onClick={() => onOpenLightbox?.(img, msg.images, 'history')}
													>
														<img
															src={displayImageSrc(img)}
															alt={`Attached image ${imgIdx + 1}`}
															className="h-20 rounded border cursor-zoom-in block"
															style={{
																objectFit: 'contain',
																maxWidth: '200px',
																borderColor: theme.colors.border,
															}}
														/>
													</button>
												))}
											</div>
										)}

										{/* Message content. A participant's message may query its own agent's
										    vault; the user, the moderator, and the system have none. */}
										<DataviewSourceProvider agentId={sourceAgentId}>
											{shouldCollapse && !isExpanded ? (
												// Collapsed view
												<div>
													<div
														className="text-sm overflow-hidden"
														style={{ maxHeight: `${maxOutputLines * 1.5}em` }}
													>
														{!markdownEditMode ? (
															<MarkdownRenderer
																content={displayContent}
																theme={theme}
																onCopy={copyToClipboard}
																chatLineBreaks
																chatMath
															/>
														) : (
															<div className="whitespace-pre-wrap">
																{isUser ? displayContent : stripMarkdown(displayContent)}
															</div>
														)}
													</div>
													<button
														onClick={() => toggleExpanded(msgKey)}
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
												// Expanded view (was collapsed)
												<div>
													<div
														className="text-sm overflow-auto scrollbar-thin"
														style={{ maxHeight: '600px', overscrollBehavior: 'contain' }}
														onWheel={(e) => {
															const el = e.currentTarget;
															const { scrollTop, scrollHeight, clientHeight } = el;
															const atTop = scrollTop <= 0;
															const atBottom = scrollTop + clientHeight >= scrollHeight - 1;
															if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atBottom)) {
																e.stopPropagation();
															}
														}}
													>
														{!markdownEditMode ? (
															<MarkdownRenderer
																content={msg.content}
																theme={theme}
																onCopy={copyToClipboard}
																chatLineBreaks
																chatMath
															/>
														) : (
															<div className="whitespace-pre-wrap">
																{isUser ? msg.content : stripMarkdown(msg.content)}
															</div>
														)}
													</div>
													<button
														onClick={() => toggleExpanded(msgKey)}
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
											) : !markdownEditMode ? (
												// Normal non-collapsed markdown view (#622: user
												// messages get the same markdown treatment as
												// assistant messages by default - toggle exposes
												// the raw view consistently for both)
												<div className="text-sm">
													<MarkdownRenderer
														content={msg.content}
														theme={theme}
														onCopy={copyToClipboard}
														chatLineBreaks
														chatMath
													/>
												</div>
											) : (
												// Raw mode - user sees their literal input; for
												// assistant content we strip markdown so the raw
												// view is readable as plain text.
												<div className="text-sm whitespace-pre-wrap">
													{isUser ? msg.content : stripMarkdown(msg.content)}
												</div>
											)}
										</DataviewSourceProvider>

										{/* Jump to top of this message - bottom left corner */}
										<JumpToMessageTopButton
											scrollContainerRef={containerRef}
											messageAncestorSelector="[data-message-timestamp]"
											theme={theme}
										/>
										{/* Action buttons - bottom right corner. Available on
									    user messages too so the markdown/raw toggle and
									    copy behavior is consistent with assistant
									    messages (#622). */}
										<div
											className="absolute bottom-2 right-2 flex items-center gap-1"
											style={{ transition: 'opacity 0.15s ease-in-out' }}
										>
											{/* Markdown toggle button */}
											{onToggleMarkdownEditMode && (
												<button
													onClick={onToggleMarkdownEditMode}
													className="p-1.5 rounded opacity-0 group-hover:opacity-50 hover:!opacity-100"
													style={{
														color: markdownEditMode ? theme.colors.accent : theme.colors.textDim,
													}}
													title={
														markdownEditMode
															? `Show formatted in all chats${shortcutSuffix(chatRawTextKeys)}`
															: `Show plain text in all chats${shortcutSuffix(chatRawTextKeys)}`
													}
												>
													{markdownEditMode ? (
														<Eye className="w-4 h-4" />
													) : (
														<FileText className="w-4 h-4" />
													)}
												</button>
											)}
											{/* Copy to Clipboard Button */}
											<button
												onClick={() => copyToClipboard(msg.content)}
												className="p-1.5 rounded opacity-0 group-hover:opacity-50 hover:!opacity-100"
												style={{ color: theme.colors.textDim }}
												title="Copy to clipboard"
											>
												<Copy className="w-3.5 h-3.5" />
											</button>
											{/* Publish to GitHub Gist (non-user messages only;
										    users would publish their own input via the
										    feedback flow instead) */}
											{!isUser &&
												ghCliAvailable &&
												onPublishGist &&
												(() => {
													const publishedUrl = publishedGists[msgKey]?.gistUrl;
													return (
														<button
															onClick={() => onPublishGist(msg.content, msgKey)}
															className={`p-1.5 rounded hover:!opacity-100 ${
																publishedUrl ? 'opacity-100' : 'opacity-0 group-hover:opacity-50'
															}`}
															style={{
																color: publishedUrl ? theme.colors.accent : theme.colors.textDim,
															}}
															title={
																publishedUrl
																	? `Published as Gist: ${publishedUrl}`
																	: 'Publish as GitHub Gist'
															}
														>
															<Share2 className="w-3.5 h-3.5" />
														</button>
													);
												})()}
										</div>
									</div>
								</div>
							);
						})}
					</div>
				)}

				{/* Empty chats do not create a virtual list, so keep their indicator inline. */}
				{messages.length === 0 && state !== 'idle' && (
					<div className="flex gap-4 px-6 py-2">{typingIndicatorContent}</div>
				)}
			</div>
		);
	})
);
