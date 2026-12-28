import { useCallback, useEffect, useRef } from 'react';
import { isImeComposing } from '../../utils/ime';
import { useSettingsStore } from '../../stores/settingsStore';
import { useOmpWorkbenchStore, type ComposerVimModeState } from '../../stores/ompWorkbenchStore';

export interface VimEditInput {
	text: string;
	cursor: number;
	mode: ComposerVimModeState;
	pendingOp: '' | 'd' | 'c' | 'g';
	key: string;
	shiftKey?: boolean;
}

export interface VimEditResult {
	handled: boolean;
	text: string;
	cursor: number;
	mode: ComposerVimModeState;
	pendingOp: '' | 'd' | 'c' | 'g';
	pushUndo?: boolean;
	popUndo?: boolean;
}

function lineBounds(text: string, pos: number): { start: number; end: number } {
	const clamped = Math.max(0, Math.min(text.length, pos));
	const prevNl = text.lastIndexOf('\n', clamped - 1);
	const start = prevNl === -1 ? 0 : prevNl + 1;
	const nextNl = text.indexOf('\n', clamped);
	const end = nextNl === -1 ? text.length : nextNl;
	return { start, end };
}

function firstNonSpace(text: string, lineStart: number, lineEnd: number): number {
	let idx = lineStart;
	while (idx < lineEnd && (text[idx] === ' ' || text[idx] === '\t')) {
		idx += 1;
	}
	return idx;
}

function moveVertical(text: string, pos: number, delta: -1 | 1): number {
	const cur = lineBounds(text, pos);
	const col = pos - cur.start;
	if (delta === -1) {
		if (cur.start === 0) return pos;
		const prevEnd = cur.start - 1;
		const prev = lineBounds(text, prevEnd);
		return Math.min(prev.end, prev.start + col);
	}
	if (cur.end >= text.length) return pos;
	const nextStart = cur.end + 1;
	const next = lineBounds(text, nextStart);
	return Math.min(next.end, next.start + col);
}

function nextWordStart(text: string, pos: number): number {
	const len = text.length;
	let i = Math.max(0, Math.min(len, pos));
	if (i >= len) return len;
	const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);
	if (isWord(text[i])) {
		while (i < len && isWord(text[i])) i += 1;
	} else if (!/\s/.test(text[i])) {
		while (i < len && !isWord(text[i]) && !/\s/.test(text[i])) i += 1;
	}
	while (i < len && /\s/.test(text[i])) i += 1;
	return i;
}

function prevWordStart(text: string, pos: number): number {
	let i = Math.max(0, Math.min(text.length, pos)) - 1;
	if (i <= 0) return 0;
	const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);
	while (i > 0 && /\s/.test(text[i])) i -= 1;
	if (isWord(text[i])) {
		while (i > 0 && isWord(text[i - 1])) i -= 1;
	} else {
		while (i > 0 && !isWord(text[i - 1]) && !/\s/.test(text[i - 1])) i -= 1;
	}
	return Math.max(0, i);
}

function nextWordEnd(text: string, pos: number): number {
	const len = text.length;
	let i = Math.min(len - 1, Math.max(0, pos) + 1);
	if (i < 0) return 0;
	const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);
	while (i < len - 1 && /\s/.test(text[i])) i += 1;
	if (isWord(text[i])) {
		while (i < len - 1 && isWord(text[i + 1])) i += 1;
	} else {
		while (i < len - 1 && !isWord(text[i + 1]) && !/\s/.test(text[i + 1])) i += 1;
	}
	return Math.min(len, i);
}

/**
 * Pure Vim key transition engine for Maestro's composer textarea.
 * Keeps Enter, modifier chords, and autocomplete popovers unobstructed.
 */
export function applyComposerVimKey(input: VimEditInput): VimEditResult {
	const { text, cursor, mode, pendingOp, key } = input;
	const passthrough: VimEditResult = {
		handled: false,
		text,
		cursor,
		mode,
		pendingOp: '',
	};

	if (mode === 'insert') {
		if (key === 'Escape') {
			const bounds = lineBounds(text, cursor);
			const nextCursor = cursor > bounds.start ? cursor - 1 : cursor;
			return {
				handled: true,
				text,
				cursor: nextCursor,
				mode: 'normal',
				pendingOp: '',
			};
		}
		return passthrough;
	}

	// Normal mode: allow Enter, Escape, Tab, and non-character navigation keys to pass through
	if (key === 'Enter' || key === 'Tab' || key === 'Backspace') {
		return passthrough;
	}
	if (key === 'Escape') {
		if (pendingOp) {
			return { handled: true, text, cursor, mode: 'normal', pendingOp: '' };
		}
		return passthrough;
	}

	// Pending two-key sequences: gg, dd, cc
	if (pendingOp === 'g') {
		if (key === 'g') {
			return { handled: true, text, cursor: 0, mode: 'normal', pendingOp: '' };
		}
		return { handled: true, text, cursor, mode: 'normal', pendingOp: '' };
	}

	if (pendingOp === 'd') {
		if (key === 'd') {
			const { start, end } = lineBounds(text, cursor);
			let nextText: string;
			let nextCursor: number;
			if (end < text.length) {
				nextText = text.slice(0, start) + text.slice(end + 1);
				nextCursor = Math.min(start, nextText.length);
			} else if (start > 0) {
				nextText = text.slice(0, start - 1);
				nextCursor = lineBounds(nextText, nextText.length).start;
			} else {
				nextText = '';
				nextCursor = 0;
			}
			return {
				handled: true,
				text: nextText,
				cursor: nextCursor,
				mode: 'normal',
				pendingOp: '',
				pushUndo: true,
			};
		}
		return { handled: true, text, cursor, mode: 'normal', pendingOp: '' };
	}

	if (pendingOp === 'c') {
		if (key === 'c') {
			const { start, end } = lineBounds(text, cursor);
			const nextText = text.slice(0, start) + text.slice(end);
			return {
				handled: true,
				text: nextText,
				cursor: start,
				mode: 'insert',
				pendingOp: '',
				pushUndo: true,
			};
		}
		return { handled: true, text, cursor, mode: 'normal', pendingOp: '' };
	}

	const bounds = lineBounds(text, cursor);

	switch (key) {
		case 'i':
			return { handled: true, text, cursor, mode: 'insert', pendingOp: '' };
		case 'a':
			return {
				handled: true,
				text,
				cursor: Math.min(bounds.end, cursor + 1),
				mode: 'insert',
				pendingOp: '',
			};
		case 'I':
			return {
				handled: true,
				text,
				cursor: firstNonSpace(text, bounds.start, bounds.end),
				mode: 'insert',
				pendingOp: '',
			};
		case 'A':
			return { handled: true, text, cursor: bounds.end, mode: 'insert', pendingOp: '' };
		case 'o': {
			const nextText = text.slice(0, bounds.end) + '\n' + text.slice(bounds.end);
			return {
				handled: true,
				text: nextText,
				cursor: bounds.end + 1,
				mode: 'insert',
				pendingOp: '',
				pushUndo: true,
			};
		}
		case 'O': {
			const nextText = text.slice(0, bounds.start) + '\n' + text.slice(bounds.start);
			return {
				handled: true,
				text: nextText,
				cursor: bounds.start,
				mode: 'insert',
				pendingOp: '',
				pushUndo: true,
			};
		}
		case 'h':
			return {
				handled: true,
				text,
				cursor: Math.max(bounds.start, cursor - 1),
				mode: 'normal',
				pendingOp: '',
			};
		case 'l':
			return {
				handled: true,
				text,
				cursor: Math.min(bounds.end, cursor + 1),
				mode: 'normal',
				pendingOp: '',
			};
		case 'j':
			return {
				handled: true,
				text,
				cursor: moveVertical(text, cursor, 1),
				mode: 'normal',
				pendingOp: '',
			};
		case 'k':
			return {
				handled: true,
				text,
				cursor: moveVertical(text, cursor, -1),
				mode: 'normal',
				pendingOp: '',
			};
		case '0':
			return { handled: true, text, cursor: bounds.start, mode: 'normal', pendingOp: '' };
		case '^':
			return {
				handled: true,
				text,
				cursor: firstNonSpace(text, bounds.start, bounds.end),
				mode: 'normal',
				pendingOp: '',
			};
		case '$':
			return {
				handled: true,
				text,
				cursor: bounds.end > bounds.start ? bounds.end - 1 : bounds.end,
				mode: 'normal',
				pendingOp: '',
			};
		case 'w':
			return {
				handled: true,
				text,
				cursor: nextWordStart(text, cursor),
				mode: 'normal',
				pendingOp: '',
			};
		case 'b':
			return {
				handled: true,
				text,
				cursor: prevWordStart(text, cursor),
				mode: 'normal',
				pendingOp: '',
			};
		case 'e':
			return {
				handled: true,
				text,
				cursor: nextWordEnd(text, cursor),
				mode: 'normal',
				pendingOp: '',
			};
		case 'G':
			return { handled: true, text, cursor: text.length, mode: 'normal', pendingOp: '' };
		case 'g':
			return { handled: true, text, cursor, mode: 'normal', pendingOp: 'g' };
		case 'd':
			return { handled: true, text, cursor, mode: 'normal', pendingOp: 'd' };
		case 'c':
			return { handled: true, text, cursor, mode: 'normal', pendingOp: 'c' };
		case 'x': {
			if (cursor >= bounds.end) {
				return { handled: true, text, cursor, mode: 'normal', pendingOp: '' };
			}
			const nextText = text.slice(0, cursor) + text.slice(cursor + 1);
			return {
				handled: true,
				text: nextText,
				cursor: Math.min(cursor, nextText.length),
				mode: 'normal',
				pendingOp: '',
				pushUndo: true,
			};
		}
		case 'D': {
			const nextText = text.slice(0, cursor) + text.slice(bounds.end);
			return {
				handled: true,
				text: nextText,
				cursor: Math.max(bounds.start, cursor - 1),
				mode: 'normal',
				pendingOp: '',
				pushUndo: true,
			};
		}
		case 'C': {
			const nextText = text.slice(0, cursor) + text.slice(bounds.end);
			return {
				handled: true,
				text: nextText,
				cursor,
				mode: 'insert',
				pendingOp: '',
				pushUndo: true,
			};
		}
		case 'u':
			return {
				handled: true,
				text,
				cursor,
				mode: 'normal',
				pendingOp: '',
				popUndo: true,
			};
		default:
			// Swallow bare printable characters in NORMAL mode so accidental keys do not insert text.
			if (key.length === 1) {
				return { handled: true, text, cursor, mode: 'normal', pendingOp: '' };
			}
			return passthrough;
	}
}

interface UseComposerVimModeOptions {
	inputRef: React.RefObject<HTMLTextAreaElement | null>;
	inputValue: string;
	setInputValue: (value: string) => void;
	isPopoverOpen: boolean;
	fallbackOnKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}

/**
 * Wraps the composer's `onKeyDown` handler with optional Vim NORMAL/INSERT mode
 * when `encoreFeatures.ompWorkbench && ompWorkbenchSettings.composerVimMode` is on.
 */
export function useComposerVimMode({
	inputRef,
	inputValue,
	setInputValue,
	isPopoverOpen,
	fallbackOnKeyDown,
}: UseComposerVimModeOptions) {
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const vimEnabled = useSettingsStore((s) => s.ompWorkbenchSettings.composerVimMode === true);
	const active = ompWorkbenchEnabled && vimEnabled;

	const vimState = useOmpWorkbenchStore((s) => s.composerVimState);
	const setVimState = useOmpWorkbenchStore((s) => s.setComposerVimState);
	const pendingOpRef = useRef<'' | 'd' | 'c' | 'g'>('');
	const undoStackRef = useRef<Array<{ text: string; cursor: number }>>([]);

	useEffect(() => {
		if (!active && vimState !== 'insert') {
			setVimState('insert');
			pendingOpRef.current = '';
		}
	}, [active, vimState, setVimState]);

	return useCallback(
		(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
			if (isImeComposing(e) || !active || isPopoverOpen || e.ctrlKey || e.metaKey || e.altKey) {
				fallbackOnKeyDown(e);
				return;
			}
			const textarea = inputRef.current;
			const cursor = textarea?.selectionStart ?? inputValue.length;
			const result = applyComposerVimKey({
				text: inputValue,
				cursor,
				mode: vimState,
				pendingOp: pendingOpRef.current,
				key: e.key,
				shiftKey: e.shiftKey,
			});

			if (!result.handled) {
				fallbackOnKeyDown(e);
				return;
			}

			e.preventDefault();
			e.stopPropagation();
			pendingOpRef.current = result.pendingOp;

			if (result.popUndo) {
				const prev = undoStackRef.current.pop();
				if (prev) {
					setInputValue(prev.text);
					requestAnimationFrame(() => {
						inputRef.current?.setSelectionRange(prev.cursor, prev.cursor);
					});
				}
				return;
			}

			if (result.pushUndo) {
				undoStackRef.current.push({ text: inputValue, cursor });
				if (undoStackRef.current.length > 50) {
					undoStackRef.current.shift();
				}
			}

			if (result.mode !== vimState) {
				setVimState(result.mode);
			}

			if (result.text !== inputValue) {
				setInputValue(result.text);
			}
			requestAnimationFrame(() => {
				inputRef.current?.setSelectionRange(result.cursor, result.cursor);
			});
		},
		[
			active,
			isPopoverOpen,
			inputRef,
			inputValue,
			setInputValue,
			vimState,
			setVimState,
			fallbackOnKeyDown,
		]
	);
}
