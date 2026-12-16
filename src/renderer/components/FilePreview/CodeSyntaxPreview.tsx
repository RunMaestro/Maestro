import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Theme } from '../../types';
import {
	highlightCodeToTokenLines,
	readCachedTokenLines,
	shikiTokenStyle,
	type ShikiTokenLines,
} from '../../utils/shiki/tokenize';
import { sourceLineProps } from './previewLineSpan';

export interface CodeSyntaxPreviewProps {
	content: string;
	language: string;
	themeMode: Theme['mode'];
	fontSizePx: number;
	/** Called after the rendered code DOM commits (mount, Shiki tokenization, or theme/code updates). */
	onContentRendered?: () => void;
}

interface HighlightState {
	content: string;
	language: string;
	themeMode: Theme['mode'];
	lines: ShikiTokenLines;
}

/**
 * Lazy-loaded Shiki syntax highlighter for FilePreview code files.
 * Shares the app's single `shiki/core` JS-engine highlighter singleton instead
 * of bundling `react-syntax-highlighter` / `refractor/all`, while preserving
 * line numbers (`.react-syntax-highlighter-line-number`) and per-line
 * `data-source-line` tags for right-click review comments and line jumps.
 */
export function CodeSyntaxPreview({
	content,
	language,
	themeMode,
	fontSizePx,
	onContentRendered,
}: CodeSyntaxPreviewProps) {
	const syncCachedLines = useMemo(
		() => readCachedTokenLines(themeMode, language, content),
		[themeMode, language, content]
	);
	const [highlighted, setHighlighted] = useState<HighlightState | null>(() =>
		syncCachedLines ? { content, language, themeMode, lines: syncCachedLines } : null
	);

	useEffect(() => {
		if (syncCachedLines) {
			return;
		}
		let cancelled = false;
		void highlightCodeToTokenLines(content, language, themeMode, 'CodeSyntaxPreview').then(
			(lines) => {
				if (cancelled) return;
				if (lines) {
					setHighlighted({ content, language, themeMode, lines });
				} else {
					setHighlighted(null);
				}
			}
		);
		return () => {
			cancelled = true;
		};
	}, [content, language, themeMode, syncCachedLines]);

	const activeTokenLines =
		syncCachedLines ??
		(highlighted &&
		highlighted.content === content &&
		highlighted.language === language &&
		highlighted.themeMode === themeMode
			? highlighted.lines
			: null);

	const onContentRenderedRef = useRef(onContentRendered);
	onContentRenderedRef.current = onContentRendered;

	useLayoutEffect(() => {
		onContentRenderedRef.current?.();
	}, [activeTokenLines, content, language, themeMode]);

	const plainLines = useMemo(
		() => (activeTokenLines ? null : content.split('\n')),
		[activeTokenLines, content]
	);

	const lineCount = activeTokenLines ? activeTokenLines.length : (plainLines?.length ?? 0);
	const gutterWidth = Math.max(2, String(lineCount).length);
	const gutterStyle = useMemo(
		() => ({
			display: 'inline-block' as const,
			minWidth: `${gutterWidth}ch`,
			paddingRight: '1em',
			textAlign: 'right' as const,
			userSelect: 'none' as const,
			opacity: 0.45,
		}),
		[gutterWidth]
	);

	// Group larger rich code files into 50-line containment blocks so offscreen
	// lines skip layout and paint without paying per-line content-visibility
	// intersection overhead on tiny snippets.
	const CODE_CHUNK_SIZE = 50;
	const renderLineBlock = (startIdx: number, endIdx: number, containBlock: boolean) => {
		const blockLineCount = endIdx - startIdx;
		const lines: ReactNode[] = [];
		if (activeTokenLines) {
			for (let idx = startIdx; idx < endIdx; idx++) {
				const lineTokens = activeTokenLines[idx];
				const lineNumber = idx + 1;
				lines.push(
					<span
						key={lineNumber}
						{...sourceLineProps(lineNumber)}
						style={{ display: 'block', whiteSpace: 'pre', minHeight: '1.5em' }}
					>
						<span className="react-syntax-highlighter-line-number linenumber" style={gutterStyle}>
							{lineNumber}
						</span>
						{lineTokens.map((tok, tIdx) => {
							const style = shikiTokenStyle(tok);
							return style ? (
								<span key={tIdx} style={style}>
									{tok.content}
								</span>
							) : (
								tok.content
							);
						})}
					</span>
				);
			}
		} else {
			const sourceLines = plainLines ?? [];
			for (let idx = startIdx; idx < endIdx; idx++) {
				const lineNumber = idx + 1;
				lines.push(
					<span
						key={lineNumber}
						{...sourceLineProps(lineNumber)}
						style={{ display: 'block', whiteSpace: 'pre', minHeight: '1.5em' }}
					>
						<span className="react-syntax-highlighter-line-number linenumber" style={gutterStyle}>
							{lineNumber}
						</span>
						{sourceLines[idx]}
					</span>
				);
			}
		}

		if (!containBlock) {
			return lines;
		}
		return (
			<span
				key={`chunk-${startIdx}`}
				style={{
					display: 'block',
					contentVisibility: 'auto',
					containIntrinsicSize: `auto ${blockLineCount * 1.5}em`,
				}}
			>
				{lines}
			</span>
		);
	};

	const useChunkContainment = lineCount > CODE_CHUNK_SIZE;
	const renderedChunks: ReactNode = useChunkContainment
		? Array.from({ length: Math.ceil(lineCount / CODE_CHUNK_SIZE) }, (_, chunkIdx) => {
				const startIdx = chunkIdx * CODE_CHUNK_SIZE;
				const endIdx = Math.min(lineCount, startIdx + CODE_CHUNK_SIZE);
				return renderLineBlock(startIdx, endIdx, true);
			})
		: renderLineBlock(0, lineCount, false);

	return (
		<div
			translate="no"
			style={{
				margin: 0,
				padding: '24px',
				background: 'transparent',
				fontSize: `${fontSizePx}px`,
				fontFamily: 'var(--maestro-font-mono, ui-monospace, SFMono-Regular, monospace)',
				lineHeight: 1.5,
				overflowX: 'auto',
			}}
		>
			<code className={language ? `language-${language}` : undefined}>{renderedChunks}</code>
		</div>
	);
}
