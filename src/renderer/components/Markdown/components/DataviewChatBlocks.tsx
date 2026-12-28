/**
 * DataviewChatBlocks - `dataview`, `dataviewjs`, and Obsidian Tasks `tasks` fences in the chat preset.
 *
 * A note's result stands where its fence was, as in File Preview: the fence is one click away in the editor. (The
 * Document Graph shows notes through the chat preset.) A chat message has no editor, and the query itself is often
 * what the agent is showing, so its result sits in the Result/Source frame mermaid diagrams use.
 */

import type { ComponentType, ReactNode } from 'react';
import { Table2 } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CodeCopyHandler } from '../../CodeFence/CodeCopyButton';
import { useDataviewJsRunPolicy } from '../../../hooks/file/useDataviewJsRunPolicy';
import { useActiveDataviewDocument, type DataviewDocumentScope } from './DataviewDocumentContext';
import { DataviewBlock, TasksBlock } from './DataviewBlock';
import { DataviewJsBlock } from './DataviewJsBlock';
import { RenderedCodeBlock } from './RenderedCodeBlock';

export interface ChatLanguageRendererProps {
	code: string;
	theme: Theme;
	onCopy: CodeCopyHandler;
	/** The fence as ordinary chat code, for a renderer that does not apply here. */
	fallback: ReactNode;
}

/** Per-language fence renderers of the chat preset (`createShikiCodeBlock()`). */
export type ChatLanguageRenderers = Record<string, ComponentType<ChatLanguageRendererProps>>;

const RESULT_VIEW = { label: 'Result', title: 'Show query result', icon: Table2 };

function ResultFrame({
	code,
	theme,
	onCopy,
	doc,
	children,
}: Pick<ChatLanguageRendererProps, 'code' | 'theme' | 'onCopy'> & {
	doc: DataviewDocumentScope;
	children: ReactNode;
}) {
	if (doc.filePath !== null) return <>{children}</>;
	return (
		<RenderedCodeBlock
			code={code}
			theme={theme}
			onCopy={onCopy}
			className="dataview-code-block"
			rendered={RESULT_VIEW}
			sourceTitle="Show query source"
		>
			{/* The DataviewJS guest paints an opaque `bgMain`; the same color here leaves no box around it. */}
			<div
				className="px-3 py-1 overflow-x-auto scrollbar-thin"
				style={{ backgroundColor: theme.colors.bgMain }}
			>
				{children}
			</div>
		</RenderedCodeBlock>
	);
}

function ChatDataviewBlock({ code, theme, onCopy, fallback }: ChatLanguageRendererProps) {
	const doc = useActiveDataviewDocument();
	if (!doc) return <>{fallback}</>;
	return (
		<ResultFrame code={code} theme={theme} onCopy={onCopy} doc={doc}>
			<DataviewBlock code={code} theme={theme} />
		</ResultFrame>
	);
}

function ChatTasksBlock({ code, theme, onCopy, fallback }: ChatLanguageRendererProps) {
	const doc = useActiveDataviewDocument();
	if (!doc) return <>{fallback}</>;
	return (
		<ResultFrame code={code} theme={theme} onCopy={onCopy} doc={doc}>
			<TasksBlock code={code} theme={theme} />
		</ResultFrame>
	);
}

function ChatDataviewJsBlock(props: ChatLanguageRendererProps) {
	const doc = useActiveDataviewDocument();
	return doc ? <ChatDataviewJsResult {...props} doc={doc} /> : <>{props.fallback}</>;
}

function ChatDataviewJsResult({
	code,
	theme,
	onCopy,
	fallback,
	doc,
}: ChatLanguageRendererProps & { doc: DataviewDocumentScope }) {
	// With the DataviewJS setting off there is no result to frame.
	if (useDataviewJsRunPolicy(doc).policy === 'disabled') return <>{fallback}</>;
	return (
		<ResultFrame code={code} theme={theme} onCopy={onCopy} doc={doc}>
			<DataviewJsBlock code={code} theme={theme} />
		</ResultFrame>
	);
}

export const DATAVIEW_CHAT_LANGUAGE_RENDERERS: ChatLanguageRenderers = Object.freeze({
	dataview: ChatDataviewBlock,
	dataviewjs: ChatDataviewJsBlock,
	tasks: ChatTasksBlock,
});
