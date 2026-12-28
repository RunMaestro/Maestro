/**
 * ShikiCodeBlock - the chat surface's block-code renderer. react-markdown v10
 * emits block code as `<pre><code>...</code></pre>`; this extracts the inner
 * code element and renders it through CodeFence (Shiki highlighting + copy
 * button + language picker). Falls back to a plain `<pre>` when the structure
 * is unexpected. With an `onRun`, shell fences also get a Run button, and
 * `languageRenderers` takes over the languages it names (Dataview).
 */

import React from 'react';
import type { ExtraProps } from 'react-markdown';
import type { CodeFenceCommandRequest } from '../../../services/codeFenceCommand';
import type { Theme } from '../../../types';
import { CodeFence } from '../../CodeFence/CodeFence';
import { isOpenFence } from '../remarkOpenDataviewFence';
import type { ChatLanguageRenderers } from './DataviewChatBlocks';
import { MermaidCodeBlock } from './MermaidCodeBlock';

export function createShikiCodeBlock(
	theme: Theme,
	onCopy: (text: string) => void,
	onRun?: (command: string, mode: CodeFenceCommandRequest['mode']) => void,
	languageRenderers: ChatLanguageRenderers = {}
) {
	return function ShikiCodeBlock({ children }: JSX.IntrinsicElements['pre'] & ExtraProps) {
		const codeElement = React.Children.toArray(children).find(
			(child) =>
				React.isValidElement(child) &&
				(child.type === 'code' || (child as React.ReactElement).props?.node?.tagName === 'code')
		) as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;

		if (codeElement?.props) {
			const { className, children: codeChildren } = codeElement.props;
			const match = (className || '').match(/language-([\w+\-#]+)/);
			const language = match ? match[1] : '';
			const codeContent = String(codeChildren).replace(/\n$/, '');

			// Mermaid fences render as live diagrams (with a Diagram/Source toggle)
			// rather than highlighted source. CodeFence has no custom-language path.
			if (language === 'mermaid') {
				return <MermaidCodeBlock code={codeContent} theme={theme} onCopy={onCopy} />;
			}

			const fence = (
				<CodeFence
					language={language}
					code={codeContent}
					theme={theme}
					onCopy={onCopy}
					onRun={onRun}
				/>
			);
			// Own keys only: a `constructor` fence must not reach Object.prototype.
			if (
				Object.prototype.hasOwnProperty.call(languageRenderers, language) &&
				!isOpenFence(codeElement.props)
			) {
				const LanguageRenderer = languageRenderers[language];
				return (
					<LanguageRenderer code={codeContent} theme={theme} onCopy={onCopy} fallback={fence} />
				);
			}
			return fence;
		}

		// Fallback: render as-is
		return <pre>{children}</pre>;
	};
}
