import React from 'react';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { refractor } from 'refractor/all';
import { getSyntaxStyle } from '../../../utils/syntaxTheme';
import { registerDataviewPrismLanguages } from '../../../utils/dataviewSyntax';
import { SyntaxHighlightBoundary } from '../../SyntaxHighlightBoundary';
import { CodeCopyButton } from '../../CodeFence/CodeCopyButton';
import type { PrismHighlightedCodeProps } from './PrismCodeBlock';

// The full Prism build highlights through the shared `refractor/all` instance, so a fence tagged
// `dataview` or `dataviewjs` (a Dataview block shown as source) gets colored like any other language.
registerDataviewPrismLanguages(refractor);

export function PrismHighlightedCodeImpl({
	code,
	language,
	theme,
	codeBlockStyle,
	sourceLine,
}: PrismHighlightedCodeProps) {
	const baseStyle = getSyntaxStyle(theme.mode);
	const themedStyle = {
		...baseStyle,
		'pre[class*="language-"]': {
			...(baseStyle as any)['pre[class*="language-"]'],
			color: theme.colors.textMain,
			background: theme.colors.bgActivity,
		},
		'code[class*="language-"]': {
			...(baseStyle as any)['code[class*="language-"]'],
			color: theme.colors.textMain,
		},
	};
	return React.createElement(
		'div',
		{
			className: 'relative',
			style: { margin: codeBlockStyle?.margin ?? '0.5em 0' },
			...(sourceLine !== undefined ? { 'data-source-line': sourceLine } : null),
		},
		React.createElement(SyntaxHighlightBoundary, {
			code,
			theme,
			children: React.createElement(SyntaxHighlighter, {
				language,
				style: themedStyle,
				customStyle: {
					margin: 0,
					padding: codeBlockStyle?.padding ?? '1em',
					background: codeBlockStyle?.backgroundColor ?? theme.colors.bgActivity,
					fontSize: codeBlockStyle?.fontSize ?? '0.9em',
					borderRadius: codeBlockStyle?.borderRadius ?? '6px',
				},
				PreTag: 'div',
				translate: 'no',
				children: code,
			}),
		}),
		React.createElement(CodeCopyButton, { code, theme })
	);
}
