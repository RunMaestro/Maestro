/**
 * HighlightSnippet - Renders a search result snippet with its matched range
 * highlighted in a themed `<mark>` and optional leading/trailing ellipses.
 */

import { memo } from 'react';
import type { Theme } from '../../types';

export interface HighlightSnippetProps {
	snippet: string;
	range: readonly [number, number];
	truncatedStart?: boolean;
	truncatedEnd?: boolean;
	theme: Theme;
	className?: string;
}

export const HighlightSnippet = memo(function HighlightSnippet({
	snippet,
	range,
	truncatedStart = false,
	truncatedEnd = false,
	theme,
	className = 'text-xs leading-relaxed',
}: HighlightSnippetProps) {
	const [start, end] = range;
	return (
		<span className={className} style={{ color: theme.colors.textDim }}>
			{truncatedStart && '…'}
			{snippet.slice(0, start)}
			<mark
				className="rounded px-0.5"
				style={{ backgroundColor: theme.colors.accentDim, color: theme.colors.textMain }}
			>
				{snippet.slice(start, end)}
			</mark>
			{snippet.slice(end)}
			{truncatedEnd && '…'}
		</span>
	);
});
