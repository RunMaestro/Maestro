import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { getSyntaxStyle } from '../../utils/syntaxTheme';
import type { Theme } from '../../types';
import { sourceLineProps } from './previewLineSpan';

export interface CodeSyntaxPreviewProps {
	content: string;
	language: string;
	themeMode: Theme['mode'];
	fontSizePx: number;
}

/**
 * Lazy-loaded Prism syntax highlighter for FilePreview code files.
 * Kept out of FilePreview's static import graph so opening Markdown, JSONL,
 * CSV, images, or binary files never parses Refractor's language grammars.
 */
export function CodeSyntaxPreview({
	content,
	language,
	themeMode,
	fontSizePx,
}: CodeSyntaxPreviewProps) {
	return (
		<SyntaxHighlighter
			language={language}
			style={getSyntaxStyle(themeMode)}
			customStyle={{
				margin: 0,
				padding: '24px',
				background: 'transparent',
				fontSize: `${fontSizePx}px`,
			}}
			showLineNumbers
			// One tagged span per source line, so a right-click maps to
			// its line ("Comment on line", see previewLineSpan).
			wrapLines
			lineProps={sourceLineProps}
			PreTag="div"
		>
			{content}
		</SyntaxHighlighter>
	);
}
