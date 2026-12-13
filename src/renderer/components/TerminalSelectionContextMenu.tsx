/**
 * TerminalSelectionContextMenu - Right-click menu for selected text.
 *
 * Shown when the user right-clicks while text is highlighted in the terminal
 * (and no URL link is being hovered - that case is handled by LinkContextMenu),
 * on a selection inside the AI transcript (TerminalOutput), where it also
 * offers "Quote in Message", and on a selection in the File Preview editor,
 * where it also offers "Comment on Lines" (a review comment). Each item renders
 * only when its handler is passed.
 */

import { useCallback } from 'react';
import { Copy, MessageSquarePlus, Quote, Send } from 'lucide-react';
import type { Theme } from '../types';
import { ContextMenu, ContextMenuItem } from './ui/ContextMenu';
import { contextMenuIconStyle } from './ui/ContextMenuHeader';

export interface TerminalSelectionContextMenuState {
	x: number;
	y: number;
	/** The selected text at the moment the menu was opened. */
	selection: string;
}

interface TerminalSelectionContextMenuProps {
	menu: TerminalSelectionContextMenuState;
	theme: Theme;
	onDismiss: () => void;
	/** Copy the selection to the system clipboard (typically via the app-level toast handler). */
	onCopy?: (text: string) => void;
	/** Send the selection to another agent via the Send-to-Agent modal. */
	onSendToAgent?: (text: string) => void;
	/** Append the selection to the composer as a Markdown quote. */
	onQuote?: (text: string) => void;
	/** Open a review comment box on the selected lines (File Preview editor). */
	onComment?: () => void;
	/** Label of the comment item, naming the lines (`Comment on Lines 12-14`). */
	commentLabel?: string;
}

export function TerminalSelectionContextMenu({
	menu,
	theme,
	onDismiss,
	onCopy,
	onSendToAgent,
	onQuote,
	onComment,
	commentLabel = 'Comment on Lines',
}: TerminalSelectionContextMenuProps) {
	const handleCopy = useCallback(() => {
		onCopy?.(menu.selection);
		onDismiss();
	}, [menu.selection, onCopy, onDismiss]);

	const handleSend = useCallback(() => {
		onSendToAgent?.(menu.selection);
		onDismiss();
	}, [menu.selection, onSendToAgent, onDismiss]);

	const handleQuote = useCallback(() => {
		onQuote?.(menu.selection);
		onDismiss();
	}, [menu.selection, onQuote, onDismiss]);

	const handleComment = useCallback(() => {
		onComment?.();
		onDismiss();
	}, [onComment, onDismiss]);

	// Icons in the accent, labels in the main text color: the shared
	// right-click menu look (see ContextMenuHeader).
	const iconStyle = contextMenuIconStyle(theme);

	return (
		<ContextMenu x={menu.x} y={menu.y} theme={theme} onDismiss={onDismiss} minWidth="12.5rem">
			{onComment && (
				<ContextMenuItem
					theme={theme}
					icon={<MessageSquarePlus className="w-3.5 h-3.5" style={iconStyle} />}
					label={commentLabel}
					onClick={handleComment}
					testId="selection-menu-comment"
				/>
			)}
			{onQuote && (
				<ContextMenuItem
					theme={theme}
					icon={<Quote className="w-3.5 h-3.5" style={iconStyle} />}
					label="Quote in Message"
					onClick={handleQuote}
				/>
			)}
			{onCopy && (
				<ContextMenuItem
					theme={theme}
					icon={<Copy className="w-3.5 h-3.5" style={iconStyle} />}
					label="Copy to Clipboard"
					onClick={handleCopy}
				/>
			)}
			{onSendToAgent && (
				<ContextMenuItem
					theme={theme}
					icon={<Send className="w-3.5 h-3.5" style={iconStyle} />}
					label="Send to Agent"
					onClick={handleSend}
				/>
			)}
		</ContextMenu>
	);
}
