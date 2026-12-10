/**
 * CodeCopyButton - the clipboard button pinned to the top-right corner of a
 * code fence. Shared by every markdown preset (chat CodeFence, document
 * PrismCodeBlock, wizard bubbles, release notes) so each fence copies the same
 * way and looks the same. The parent must be `position: relative`.
 *
 * The button swaps to a checkmark after a copy, so every caller gets visible
 * feedback even when its `onCopy` only writes the clipboard or runs in a
 * window with no center flash (Quick Chat).
 *
 * CopyablePre wraps a plain `<pre>` (presets without a highlighter) with the
 * button, extracting the fence text from the rendered children.
 */

import React from 'react';
import { Check, Clipboard } from 'lucide-react';
import type { Theme } from '../../types';
import { copyTextWithFlash, extractInlineCodeText } from '../../utils/inlineCodeCopy';
import { useCopiedFeedback } from '../../hooks/ui/useCopiedFeedback';

/** A fence copy handler. Returning (or resolving to) `false` means the copy failed. */
export type CodeCopyHandler = (text: string) => unknown;

interface CodeCopyButtonProps {
	code: string;
	theme: Theme;
	/** Override the copy action. Defaults to clipboard write + center flash. */
	onCopy?: CodeCopyHandler;
}

export function CodeCopyButton({ code, theme, onCopy = copyTextWithFlash }: CodeCopyButtonProps) {
	const { copied, runCopy } = useCopiedFeedback();
	return (
		<button
			type="button"
			onClick={(e) => {
				// Fences can sit inside clickable containers (wizard bubbles, list rows).
				e.stopPropagation();
				void runCopy(() => onCopy(code));
			}}
			className="absolute top-2 right-2 p-1.5 rounded opacity-70 hover:opacity-100 transition-opacity z-10"
			style={{
				backgroundColor: theme.colors.bgActivity,
				color: copied ? theme.colors.success : theme.colors.textDim,
				border: `1px solid ${copied ? theme.colors.success : theme.colors.border}`,
			}}
			title={copied ? 'Copied' : 'Copy code'}
			aria-label={copied ? 'Copied' : 'Copy code'}
			data-testid="code-copy-button"
			data-copied={copied || undefined}
		>
			{copied ? <Check className="w-3.5 h-3.5" /> : <Clipboard className="w-3.5 h-3.5" />}
		</button>
	);
}

interface CopyablePreProps extends React.HTMLAttributes<HTMLPreElement> {
	theme: Theme;
}

export function CopyablePre({ theme, children, ...preProps }: CopyablePreProps) {
	const code = extractInlineCodeText(children).replace(/\n$/, '');
	return (
		<div className="relative">
			<pre {...preProps}>{children}</pre>
			<CodeCopyButton code={code} theme={theme} />
		</div>
	);
}
