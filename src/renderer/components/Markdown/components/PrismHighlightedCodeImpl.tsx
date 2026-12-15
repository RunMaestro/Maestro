import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
	highlightCodeToTokenLines,
	readCachedTokenLines,
	shikiTokenStyle,
	type ShikiTokenLines,
} from '../../../utils/shiki/tokenize';
import { SyntaxHighlightBoundary } from '../../SyntaxHighlightBoundary';
import { CodeCopyButton } from '../../CodeFence/CodeCopyButton';
import type { PrismHighlightedCodeProps } from './PrismCodeBlock';

/**
 * Bubbling DOM event dispatched after Shiki commits syntax-highlighted tokens
 * (or swaps the committed token tree on code/language/theme changes). Allows
 * ancestor search hooks (e.g. `useFilePreviewSearch`) to rebuild invalidated
 * text Ranges without polling or mutating React-owned DOM.
 */
export const SHIKI_HIGHLIGHTED_EVENT = 'maestro:shiki-highlighted';

interface HighlightState {
	code: string;
	language: string;
	themeMode: PrismHighlightedCodeProps['theme']['mode'];
	lines: ShikiTokenLines;
}

function renderTokenLines(lines: ShikiTokenLines): React.ReactNode[] {
	const out: React.ReactNode[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		for (let j = 0; j < line.length; j++) {
			const tok = line[j];
			const style = shikiTokenStyle(tok);
			out.push(
				style ? React.createElement('span', { key: `${i}-${j}`, style }, tok.content) : tok.content
			);
		}
		if (i < lines.length - 1) {
			out.push('\n');
		}
	}
	return out;
}

/**
 * Document-surface syntax highlighter backed by the shared `shiki/core`
 * JS-engine singleton (including custom `dataview` and `dataviewjs` grammars).
 * Replaces `react-syntax-highlighter` + `refractor/all` while preserving exact
 * theme colors, copy button, and `data-source-line` metadata.
 */
export function PrismHighlightedCodeImpl({
	code,
	language,
	theme,
	codeBlockStyle,
	sourceLine,
}: PrismHighlightedCodeProps) {
	const [highlighted, setHighlighted] = useState<HighlightState | null>(() => {
		const cached = readCachedTokenLines(theme.mode, language, code);
		return cached ? { code, language, themeMode: theme.mode, lines: cached } : null;
	});

	useEffect(() => {
		const cached = readCachedTokenLines(theme.mode, language, code);
		if (cached) {
			setHighlighted({ code, language, themeMode: theme.mode, lines: cached });
			return;
		}
		let cancelled = false;
		void highlightCodeToTokenLines(code, language, theme.mode, 'PrismHighlightedCodeImpl').then(
			(lines) => {
				if (cancelled) return;
				if (lines) {
					setHighlighted({ code, language, themeMode: theme.mode, lines });
				} else {
					setHighlighted(null);
				}
			}
		);
		return () => {
			cancelled = true;
		};
	}, [code, language, theme.mode]);

	const containerRef = useRef<HTMLDivElement>(null);
	const prevCommitRef = useRef<{
		activeTokens: ShikiTokenLines | null;
		code: string;
		language: string;
		themeMode: PrismHighlightedCodeProps['theme']['mode'];
	} | null>(null);

	const activeTokens =
		highlighted &&
		highlighted.code === code &&
		highlighted.language === language &&
		highlighted.themeMode === theme.mode
			? highlighted.lines
			: null;

	useLayoutEffect(() => {
		const prev = prevCommitRef.current;
		const changedAfterMount =
			prev !== null &&
			(prev.activeTokens !== activeTokens ||
				prev.code !== code ||
				prev.language !== language ||
				prev.themeMode !== theme.mode);
		prevCommitRef.current = { activeTokens, code, language, themeMode: theme.mode };
		if (activeTokens !== null || changedAfterMount) {
			containerRef.current?.dispatchEvent(
				new CustomEvent(SHIKI_HIGHLIGHTED_EVENT, { bubbles: true })
			);
		}
	}, [activeTokens, code, language, theme.mode]);

	return React.createElement(
		'div',
		{
			ref: containerRef,
			className: 'relative',
			style: { margin: codeBlockStyle?.margin ?? '0.5em 0' },
			...(sourceLine !== undefined ? { 'data-source-line': sourceLine } : null),
		},
		React.createElement(SyntaxHighlightBoundary, {
			code,
			theme,
			children: React.createElement(
				'div',
				{
					translate: 'no',
					style: {
						margin: 0,
						padding: codeBlockStyle?.padding ?? '1em',
						background: codeBlockStyle?.backgroundColor ?? theme.colors.bgActivity,
						color: theme.colors.textMain,
						fontFamily: 'var(--maestro-font-mono, ui-monospace, SFMono-Regular, monospace)',
						fontSize: codeBlockStyle?.fontSize ?? '0.9em',
						lineHeight: 1.5,
						borderRadius: codeBlockStyle?.borderRadius ?? '6px',
						overflowX: 'auto',
						whiteSpace: 'pre',
					},
				},
				React.createElement(
					'code',
					{ className: language ? `language-${language}` : undefined },
					activeTokens ? renderTokenLines(activeTokens) : code
				)
			),
		}),
		React.createElement(CodeCopyButton, { code, theme })
	);
}
