/**
 * PrismCodeBlock - the document surface's block-code renderer. Uses
 * react-syntax-highlighter (Prism) wrapped in SyntaxHighlightBoundary, with
 * optional per-language custom renderers (e.g. mermaid) and caller style
 * overrides. Extracted verbatim from createMarkdownComponents so the chat and
 * document paths share a single set of leaf renderers. Every block carries
 * the shared CodeCopyButton.
 */

import React, { lazy, Suspense } from 'react';
import type { ExtraProps } from 'react-markdown';
import type { Theme } from '../../../types';
import { SyntaxHighlightBoundary } from '../../SyntaxHighlightBoundary';
import { CodeCopyButton } from '../../CodeFence/CodeCopyButton';
import { isOpenFence } from '../remarkOpenDataviewFence';

// Lazy-load react-syntax-highlighter + refractor/all (~600 KB) so initial app
// startup never parses Prism grammars unless a document code fence is rendered.
const LazyPrismHighlightedCode = lazy(() =>
	import('./PrismHighlightedCodeImpl').then((m) => ({ default: m.PrismHighlightedCodeImpl }))
);

export interface PrismCodeBlockOptions {
	theme: Theme;
	/** Custom code-block renderer for specific languages (e.g. mermaid). */
	customLanguageRenderers?: Record<string, React.ComponentType<{ code: string; theme: Theme }>>;
	/** Optional style overrides for the syntax-highlighted block. */
	codeBlockStyle?: {
		margin?: string;
		padding?: string;
		fontSize?: string;
		borderRadius?: string;
		backgroundColor?: string;
	};
}

export interface PrismHighlightedCodeProps {
	code: string;
	language: string;
	theme: Theme;
	codeBlockStyle?: PrismCodeBlockOptions['codeBlockStyle'];
	/**
	 * The fence's `data-source-line` (stamped on its `pre` by `rehypeSourceLine`),
	 * carried on the block's outer element so preview/edit line sync can anchor
	 * on code blocks too.
	 */
	sourceLine?: string | number;
}

/**
 * The standard highlighted block (Prism, theme colors, copy button). Exported so
 * a custom language renderer that declines to render (Dataview outside its
 * surfaces) can show the fence exactly as an ordinary code block.
 */
export function PrismHighlightedCode(props: PrismHighlightedCodeProps) {
	const { code, theme, codeBlockStyle, sourceLine } = props;
	const fallback = React.createElement(
		'div',
		{
			className: 'relative',
			style: { margin: codeBlockStyle?.margin ?? '0.5em 0' },
			...(sourceLine !== undefined ? { 'data-source-line': sourceLine } : null),
		},
		React.createElement(
			'pre',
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
				},
			},
			React.createElement('code', null, code)
		),
		React.createElement(CodeCopyButton, { code, theme })
	);

	// Keep SyntaxHighlightBoundary OUTSIDE Suspense so chunk load failures fall
	// back to plain code instead of crashing the app to the root ErrorBoundary.
	return React.createElement(SyntaxHighlightBoundary, {
		code,
		theme,
		children: React.createElement(
			Suspense,
			{ fallback },
			React.createElement(LazyPrismHighlightedCode, props)
		),
	});
}

export function createPrismCodeBlock(options: PrismCodeBlockOptions) {
	const { theme, customLanguageRenderers = {}, codeBlockStyle } = options;

	return function PrismCodeBlock({
		children,
		'data-source-line': sourceLine,
	}: JSX.IntrinsicElements['pre'] & ExtraProps & { 'data-source-line'?: string | number }) {
		const codeElement = React.Children.toArray(children).find(
			(child: any) => child?.type === 'code' || child?.props?.node?.tagName === 'code'
		) as React.ReactElement<any> | undefined;

		if (codeElement?.props) {
			const { className, children: codeChildren } = codeElement.props;
			// `\w+` (narrower than ShikiCodeBlock's `[\w+\-#]+`) is intentional: Prism's
			// registered grammars are all word-chars (cpp, csharp, objectivec), so a
			// `c++` fence matches `c` and still highlights, whereas capturing `c++`
			// would pass an unknown language and lose highlighting.
			const match = (className || '').match(/language-(\w+)/);
			const language = match ? match[1] : 'text';
			const codeContent = String(codeChildren).replace(/\n$/, '');

			// Check for custom language renderer (e.g., mermaid). Own keys only: a
			// `constructor` or `toString` fence must not reach Object.prototype.
			// A fence still being written stays code until it closes.
			if (
				Object.prototype.hasOwnProperty.call(customLanguageRenderers, language) &&
				!isOpenFence(codeElement.props)
			) {
				const CustomRenderer = customLanguageRenderers[language];
				const rendered = React.createElement(CustomRenderer, { code: codeContent, theme });
				// The custom element replaces the `pre`, so its line tag would be lost.
				// A plain block wrapper keeps it for line sync; the renderer's own
				// output never carries one (rows from other files would break the
				// ascending line walk).
				return sourceLine === undefined
					? rendered
					: React.createElement('div', { 'data-source-line': sourceLine }, rendered);
			}

			return React.createElement(PrismHighlightedCode, {
				code: codeContent,
				language,
				theme,
				codeBlockStyle,
				sourceLine,
			});
		}

		// Fallback: render as-is
		return React.createElement(
			'pre',
			{
				translate: 'no',
				...(sourceLine !== undefined ? { 'data-source-line': sourceLine } : null),
			},
			children
		);
	};
}
