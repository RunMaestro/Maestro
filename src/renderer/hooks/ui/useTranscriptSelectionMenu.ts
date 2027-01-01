/**
 * useTranscriptSelectionMenu - when a right-click in a chat transcript opens
 * the selection menu (Quote in Message / Copy).
 *
 * Shared by the AI transcript (TerminalOutput) and the group chat transcript
 * (GroupChatMessages) so both open it on the same clicks. Put
 * `handleContextMenu` on the transcript container and render
 * `<TerminalSelectionContextMenu>` while `selectionMenu` is set.
 */

import { useCallback, useState, type MouseEvent, type RefObject } from 'react';
import type { TerminalSelectionContextMenuState } from '../../components/TerminalSelectionContextMenu';
import { resolveImageFromEvent } from '../../components/ImageContextMenuHost';
import { isEditingTextTarget } from '../../utils/editableTarget';

export function useTranscriptSelectionMenu(containerRef: RefObject<HTMLElement | null>) {
	const [selectionMenu, setSelectionMenu] = useState<TerminalSelectionContextMenuState | null>(
		null
	);
	const closeSelectionMenu = useCallback(() => setSelectionMenu(null), []);

	const handleContextMenu = useCallback(
		(e: MouseEvent) => {
			// A link or image menu already claimed this right-click, or it landed in a
			// text field (the native cut/copy/paste + spellcheck menu owns those).
			if (e.defaultPrevented || isEditingTextTarget(e.target)) return;
			if (resolveImageFromEvent(e.nativeEvent)) return;
			const selection = window.getSelection();
			const text = selection?.toString() ?? '';
			if (!selection || selection.isCollapsed || !text.trim()) return;
			const container = containerRef.current;
			if (
				!container ||
				!selection.anchorNode ||
				!selection.focusNode ||
				!container.contains(selection.anchorNode) ||
				!container.contains(selection.focusNode)
			) {
				return;
			}
			// Only when the click lands on the highlighted text itself, so a stale
			// selection elsewhere in the transcript is not what gets quoted.
			const target = e.target as Node;
			let onSelection = false;
			for (let i = 0; i < selection.rangeCount && !onSelection; i++) {
				onSelection = selection.getRangeAt(i).intersectsNode(target);
			}
			if (!onSelection) return;
			e.preventDefault();
			setSelectionMenu({ x: e.clientX, y: e.clientY, selection: text });
		},
		[containerRef]
	);

	return { selectionMenu, closeSelectionMenu, handleContextMenu };
}
