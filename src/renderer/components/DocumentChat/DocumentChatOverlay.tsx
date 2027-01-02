/**
 * Document chat anchored above the preview's bottom-left chat icon. Starts as a compact composer
 * and grows with the conversation, using Quick Chat's shared presentation.
 * Conversation state stays in the bound AI tab across closing the panel and restarting the app.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import type { Theme } from '../../types';
import { EscCloseButton } from '../ui/EscCloseButton';
import { HeaderActionButton } from '../ui/HeaderActionButton';
import { useDocumentChat } from '../../hooks/ui/useDocumentChat';
import { useFontScale } from '../../hooks/ui/useFontScale';
import { getBasename, formatRelativeTime } from '../../../shared/formatters';
import { DocumentChatComposer } from './DocumentChatComposer';
import { DocumentChatMessages } from './DocumentChatMessages';
import { QuickChatPicker } from '../../quickChat/QuickChatPicker';
import { ChatWorkingLine } from '../ui/ChatWorkingLine';
import { ResizeHandles } from '../ui/ResizeHandles';
import { useResizableModal } from '../../hooks/ui/useResizableModal';
import { useElementWidth, useElementHeight } from '../../hooks/ui/useElementWidth';

/** Distance of the round chat button from the preview's bottom and left edges. */
export const DOCUMENT_CHAT_BUTTON_INSET_PX = 16;
/** Rendered size of the round chat button: `p-2.5` around a `w-5` icon, plus a 1px border. */
export const DOCUMENT_CHAT_BUTTON_SIZE_PX = 42;
/**
 * Height the host preview reserves at its bottom while the chat button shows,
 * so the last row, footer, or status line of every renderer ends above the
 * button instead of under it: the inset, the button, and a 12px gap.
 */
export const DOCUMENT_CHAT_BUTTON_CLEARANCE_PX =
	DOCUMENT_CHAT_BUTTON_INSET_PX + DOCUMENT_CHAT_BUTTON_SIZE_PX + 12;

export interface DocumentChatOverlayProps {
	theme: Theme;
	/** Absolute path of the document, as the owning agent sees it. */
	path: string;
	/** Agent the chat belongs to. Defaults to the active one. */
	sessionId?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Ref for the toggle button - `useTocOverlay` needs it for click-outside. */
	buttonRef: React.RefObject<HTMLButtonElement>;
	/** Ref for the panel - `useTocOverlay` needs it for click-outside. */
	overlayRef: React.RefObject<HTMLDivElement>;
	/** Chord that toggles the panel, rendered as a hint on the button. */
	shortcutHint?: string;
}

export const DocumentChatOverlay = React.memo(function DocumentChatOverlay({
	theme,
	path,
	sessionId,
	open,
	onOpenChange,
	buttonRef,
	overlayRef,
	shortcutHint,
}: DocumentChatOverlayProps) {
	const [historyOpen, setHistoryOpen] = useState(false);
	const previewRef = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		previewRef.current = overlayRef.current?.parentElement ?? null;
	}, [open, overlayRef]);
	const previewWidth = useElementWidth(previewRef, open);
	const previewHeight = useElementHeight(previewRef, open);
	const resize = useResizableModal({
		resizeKey: 'document-chat',
		defaultSize: { width: 576, height: 640 },
		minSize: { width: 320, height: 240 },
		maxSize: {
			width: previewWidth > 0 ? Math.max(1, previewWidth - 32) : undefined,
			height: previewHeight > 0 ? Math.max(1, previewHeight - 96) : undefined,
		},
		anchor: 'bottom-left',
		autoHeight: true,
		enabled: open,
		externalRef: overlayRef,
	});
	const chat = useDocumentChat({ path, sessionId, includeHistory: open && historyOpen });
	const fontScale = useFontScale('documentChat.fontScale');
	const documentName = getBasename(path) || path;
	const close = useCallback(() => onOpenChange(false), [onOpenChange]);
	useEffect(() => {
		if (!open) chat.stopVoice();
	}, [open, chat.stopVoice]);
	useEffect(() => chat.stopVoice, [chat.stopVoice]);

	const buttonTitle = shortcutHint
		? `Chat with this document (${shortcutHint})`
		: 'Chat with this document';

	return (
		<>
			<button
				ref={buttonRef}
				type="button"
				data-testid="document-chat-button"
				onClick={() => (open ? close() : onOpenChange(true))}
				aria-label={buttonTitle}
				aria-expanded={open}
				className="absolute p-2.5 rounded-full shadow-lg transition-all duration-200 hover:scale-105 z-10"
				style={{
					bottom: DOCUMENT_CHAT_BUTTON_INSET_PX,
					left: DOCUMENT_CHAT_BUTTON_INSET_PX,
					backgroundColor: open ? theme.colors.accent : theme.colors.bgSidebar,
					color: open ? theme.colors.accentForeground : theme.colors.textMain,
					border: `1px solid ${theme.colors.border}`,
				}}
				title={buttonTitle}
			>
				<MessageSquare className="w-5 h-5" />
				{/* A live conversation the panel is not showing is worth a mark: the
				    dot is the only way a closed panel can say a reply arrived. */}
				{!open && chat.messages.length > 0 && (
					<span
						data-testid="document-chat-activity-dot"
						className={`absolute top-1 right-1 w-2 h-2 rounded-full ${chat.busy ? 'animate-pulse' : ''}`}
						style={{ backgroundColor: chat.busy ? theme.colors.warning : theme.colors.accent }}
					/>
				)}
			</button>

			{open && (
				<div
					ref={overlayRef}
					data-testid="document-chat-panel"
					className="absolute bottom-16 left-4 z-20 min-h-0 rounded-[20px] shadow-2xl overflow-hidden flex flex-col select-none origin-bottom-left animate-in fade-in slide-in-from-bottom-2 duration-200"
					style={{
						...resize.style,
						maxWidth: 'min(90vw, calc(100% - 2rem))',
						maxHeight: 'min(90vh, calc(100% - 6rem))',
						backgroundColor: theme.colors.bgMain,
						border: `1px solid ${theme.colors.border}`,
					}}
					onWheel={(e) => e.stopPropagation()}
				>
					<div className="px-4 pt-3 pb-2 flex items-center gap-2 shrink-0">
						<span
							className="min-w-0 text-sm font-medium truncate"
							style={{ color: theme.colors.textDim }}
							title={path}
						>
							{documentName}
						</span>

						<div className="flex-1" />

						<HeaderActionButton
							theme={theme}
							variant="ghost"
							onClick={chat.popOut}
							disabled={!chat.tab}
						>
							Open in tab
						</HeaderActionButton>

						<EscCloseButton
							theme={theme}
							onClose={close}
							testId="document-chat-close"
							className="rounded-full"
							style={{
								backgroundColor: theme.colors.bgActivity,
								border: `1px solid ${theme.colors.border}`,
							}}
						/>
					</div>

					{historyOpen && (
						<div className="min-h-0 overflow-y-auto">
							<QuickChatPicker
								theme={theme}
								items={chat.history.map(({ tab, messages }) => {
									const first = messages.find((m) => m.kind === 'you');
									return {
										id: tab.id,
										name: first?.text ?? tab.name ?? documentName,
										detail: formatRelativeTime(tab.logs.at(-1)?.timestamp ?? tab.createdAt),
										extras: messages.map((m) => m.text),
									};
								})}
								currentId={chat.tab?.id ?? null}
								onPick={(tabId) => {
									chat.restore(tabId);
									setHistoryOpen(false);
								}}
								onClose={() => setHistoryOpen(false)}
								placeholder="Search document chats..."
								listLabel="Document chats"
								emptyText="No document chats yet"
								noMatchText={(query) => `No chat matches "${query}"`}
								testIdPrefix="document-chat-history"
							/>
						</div>
					)}
					{chat.voiceError && (
						<div role="alert" className="px-5 pb-2 text-sm" style={{ color: theme.colors.error }}>
							{chat.voiceError}
						</div>
					)}
					<DocumentChatMessages
						theme={theme}
						messages={chat.messages}
						fontScale={fontScale.fontScale}
						fillHeight={resize.canReset || resize.isResizing}
					/>
					<div
						role="status"
						data-testid="document-chat-status"
						className="mt-auto shrink-0 px-5 pb-2 text-xs flex flex-wrap items-center gap-x-2 gap-y-1"
						style={{
							color:
								chat.waitingFor || chat.pending > 0 ? theme.colors.warning : theme.colors.textDim,
						}}
					>
						{chat.waitingFor ? (
							<span>
								{chat.waitingFor === 'answer'
									? 'Waiting for your answer'
									: 'Waiting for permission'}
							</span>
						) : chat.busy ? (
							<ChatWorkingLine
								theme={theme}
								since={chat.tab?.thinkingStartTime ?? null}
								testId="document-chat-working"
							/>
						) : (
							<span>{chat.pending > 0 ? 'Queued · waiting for the agent' : 'Ready'}</span>
						)}
						{chat.pending > 0 && (chat.busy || chat.waitingFor) && (
							<span>
								· {chat.pending} {chat.pending === 1 ? 'message' : 'messages'} queued
							</span>
						)}
					</div>

					<div className="px-3 pb-3 shrink-0">
						<DocumentChatComposer
							theme={theme}
							fontScale={fontScale}
							draft={chat.draft}
							onDraftChange={chat.setDraft}
							onSend={chat.send}
							chat={chat}
							onHistory={() => setHistoryOpen((value) => !value)}
							holdThresholdMs={chat.holdThresholdMs}
							voiceEnabled={chat.voiceEnabled}
							voiceActive={chat.voiceActive}
							onStartVoice={chat.startVoice}
							onReleaseVoice={chat.releaseVoice}
							onStopVoice={chat.stopVoice}
						/>
					</div>
					<ResizeHandles
						onResizeStart={resize.onResizeStart}
						onResetSize={resize.onResetSize}
						canReset={resize.canReset}
						accentColor={theme.colors.accent}
						directions={['n', 'e', 'ne']}
						contained
						testIdPrefix="document-chat-resize"
					/>
				</div>
			)}
		</>
	);
});

export default DocumentChatOverlay;
