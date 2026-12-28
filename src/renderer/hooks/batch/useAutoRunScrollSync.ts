import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { MarkdownEditorHandle } from '../../components/FilePreview/markdownEditor';
import { updateSessionWith } from '../../stores/sessionStore';

export interface UseAutoRunScrollSyncParams {
	/** The agent whose document is shown. The editor position is recorded on this agent. */
	sessionId: string;
	selectedFile: string | null;
	mode: 'edit' | 'preview';
	setMode: (mode: 'edit' | 'preview') => void;
	editorRef: RefObject<MarkdownEditorHandle | null>;
	previewRef: RefObject<HTMLDivElement | null>;
	localContent: string;
	searchOpen: boolean;
	searchQuery: string;
	initialCursorPosition: number;
	initialEditScrollPos: number;
	initialPreviewScrollPos: number;
	onStateChange?: (state: {
		mode: 'edit' | 'preview';
		cursorPosition: number;
		editScrollPos: number;
		previewScrollPos: number;
	}) => void;
}

export interface UseAutoRunScrollSyncReturn {
	switchMode: (newMode: 'edit' | 'preview') => void;
	toggleMode: () => void;
	handlePreviewScroll: () => void;
}

export function useAutoRunScrollSync({
	sessionId,
	selectedFile,
	mode,
	setMode,
	editorRef,
	previewRef,
	localContent,
	searchOpen,
	searchQuery,
	initialCursorPosition,
	initialEditScrollPos,
	initialPreviewScrollPos,
	onStateChange,
}: UseAutoRunScrollSyncParams): UseAutoRunScrollSyncReturn {
	const previewScrollPosRef = useRef(initialPreviewScrollPos);
	// Where the editor is, or was when it was last open. The preview replaces the
	// editor, so asking the editor itself there would answer 0.
	const editScrollPosRef = useRef(initialEditScrollPos);
	const cursorPosRef = useRef(initialCursorPosition);
	const previewScrollDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const readEditorPosition = useCallback(() => {
		if (!editorRef.current) return;
		cursorPosRef.current = editorRef.current.getCaret();
		editScrollPosRef.current = editorRef.current.getScrollTop();
	}, [editorRef]);

	// An update that takes the editor away has done so before any effect of this
	// hook runs, so read the position while that update is still rendering.
	const shownRef = useRef({ sessionId, selectedFile, mode });
	const shown = shownRef.current;
	if (shown.sessionId !== sessionId || shown.selectedFile !== selectedFile || shown.mode !== mode) {
		readEditorPosition();
		shownRef.current = { sessionId, selectedFile, mode };
	}

	// Record the editor position when this document leaves the screen (another
	// panel tab, another agent). It goes to the agent it was read from, never to
	// "the active agent": on an agent switch that is already the next one.
	const ownerRef = useRef(sessionId);
	useLayoutEffect(() => {
		if (ownerRef.current !== sessionId) {
			ownerRef.current = sessionId;
			cursorPosRef.current = initialCursorPosition;
			editScrollPosRef.current = initialEditScrollPos;
			previewScrollPosRef.current = initialPreviewScrollPos;
		}
		return () => {
			// A pending preview report would land on whichever agent is active by then
			if (previewScrollDebounceRef.current) clearTimeout(previewScrollDebounceRef.current);

			readEditorPosition();
			const autoRunCursorPosition = cursorPosRef.current;
			const autoRunEditScrollPos = editScrollPosRef.current;
			// The next document of the same agent starts from its top
			cursorPosRef.current = 0;
			editScrollPosRef.current = 0;

			updateSessionWith(sessionId, (session) =>
				// The record may already name the next document, which this is not a position in
				(session.autoRunSelectedFile ?? null) !== selectedFile ||
				((session.autoRunCursorPosition ?? 0) === autoRunCursorPosition &&
					(session.autoRunEditScrollPos ?? 0) === autoRunEditScrollPos)
					? session
					: { ...session, autoRunCursorPosition, autoRunEditScrollPos }
			);
		};
	}, [sessionId, selectedFile]);

	// Switch mode with scroll position synchronization
	const switchMode = useCallback(
		(newMode: 'edit' | 'preview') => {
			if (newMode === mode) return;

			// Calculate scroll percentage from current mode to apply to new mode
			let scrollPercent = 0;
			if (mode === 'edit' && editorRef.current) {
				scrollPercent = editorRef.current.getScrollPercent();
			} else if (mode === 'preview' && previewRef.current) {
				const { scrollTop, scrollHeight, clientHeight } = previewRef.current;
				const maxScroll = scrollHeight - clientHeight;
				scrollPercent = maxScroll > 0 ? scrollTop / maxScroll : 0;
			}

			setMode(newMode);

			// Apply scroll percentage to the new mode after it renders,
			// then notify parent with synchronized scroll values
			requestAnimationFrame(() => {
				if (newMode === 'preview' && previewRef.current) {
					const { scrollHeight, clientHeight } = previewRef.current;
					const maxScroll = scrollHeight - clientHeight;
					const newScrollTop = Math.round(scrollPercent * maxScroll);
					previewRef.current.scrollTop = newScrollTop;
					previewScrollPosRef.current = newScrollTop;
				} else if (newMode === 'edit' && editorRef.current) {
					editorRef.current.setSelection(cursorPosRef.current, cursorPosRef.current);
					editorRef.current.setScrollPercent(scrollPercent);
					editScrollPosRef.current = editorRef.current.getScrollTop();
				}

				if (onStateChange) {
					onStateChange({
						mode: newMode,
						cursorPosition: cursorPosRef.current,
						editScrollPos: editScrollPosRef.current,
						previewScrollPos: previewRef.current?.scrollTop || 0,
					});
				}
			});
		},
		[mode, onStateChange]
	);

	// Toggle between edit and preview modes
	const toggleMode = useCallback(() => {
		switchMode(mode === 'edit' ? 'preview' : 'edit');
	}, [mode, switchMode]);

	// Debounced preview scroll handler to avoid triggering re-renders on every scroll event
	// We only save scroll position to ref immediately (for local use), but delay parent notification
	const handlePreviewScroll = useCallback(() => {
		if (previewRef.current) {
			// Save to ref immediately for local persistence
			previewScrollPosRef.current = previewRef.current.scrollTop;

			// Debounce the parent state update to avoid cascading re-renders
			if (previewScrollDebounceRef.current) {
				clearTimeout(previewScrollDebounceRef.current);
			}
			previewScrollDebounceRef.current = setTimeout(() => {
				if (onStateChange && previewRef.current) {
					onStateChange({
						mode,
						cursorPosition: cursorPosRef.current,
						editScrollPos: editScrollPosRef.current,
						previewScrollPos: previewRef.current.scrollTop,
					});
				}
			}, 500); // Only notify parent after 500ms of no scrolling
		}
	}, [mode, onStateChange]);

	// Restore cursor and scroll positions when the panel opens or changes agent
	useEffect(() => {
		// CodeMirror measures its content after mount, so a scrollTop written in
		// the same frame lands on an unmeasured (height 0) scroller and is lost.
		// One frame later the doc has height and the offset sticks.
		const frame = requestAnimationFrame(() => {
			if (editorRef.current) {
				editorRef.current.setSelection(cursorPosRef.current, cursorPosRef.current);
				editorRef.current.setScrollTop(editScrollPosRef.current);
			}
			if (previewRef.current) {
				previewRef.current.scrollTop = previewScrollPosRef.current;
			}
		});
		return () => cancelAnimationFrame(frame);
	}, [sessionId]);

	// Restore scroll position after content changes cause ReactMarkdown to rebuild DOM
	// useLayoutEffect runs synchronously after DOM mutations but before paint
	// Only track content changes in preview mode to avoid unnecessary work during editing
	const previewContentRef = useRef(localContent);
	useLayoutEffect(() => {
		// Skip if not in preview mode - no DOM to restore scroll on
		if (mode !== 'preview') {
			previewContentRef.current = localContent;
			return;
		}

		// Only restore scroll if content actually changed while in preview
		if (
			previewContentRef.current !== localContent &&
			previewRef.current &&
			previewScrollPosRef.current > 0
		) {
			// Use requestAnimationFrame to ensure DOM is fully updated
			requestAnimationFrame(() => {
				if (previewRef.current) {
					previewRef.current.scrollTop = previewScrollPosRef.current;
				}
			});
		}
		previewContentRef.current = localContent;
	}, [localContent, mode, searchOpen, searchQuery]);

	return {
		switchMode,
		toggleMode,
		handlePreviewScroll,
	};
}
