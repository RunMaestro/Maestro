import type { KeyboardEvent, RefObject } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import type { PluggableList } from 'unified';
import type { Theme } from '../../../../../types';
import { REMARK_GFM_PLUGINS } from '../../../../../utils/markdownConfig';
import { remarkAlert } from '../../../../Markdown/remarkAlert';
import { remarkMaestroMarkers } from '../../../../Markdown/remarkMaestroMarkers';
import type { MarkdownDataview } from '../../../../Markdown/useMarkdownDataview';
import { remarkStripHtmlComments } from '../../../../../../shared/remarkStripHtmlComments';
import { REHYPE_PLUGINS } from '../constants';

/**
 * GFM + GitHub `[!NOTE]`-style callouts, matching the chat and file-preview
 * stacks, plus Auto Run marker pills - this editor is where a playbook is
 * written, so a gate or halt has to be visible while it is being authored.
 *
 * `remarkStripHtmlComments` runs last: there is no rehype-raw here, so without
 * it react-markdown renders every other HTML comment as visible body text.
 */
const REMARK_PLUGINS: PluggableList = [
	...REMARK_GFM_PLUGINS,
	remarkAlert,
	remarkMaestroMarkers,
	remarkStripHtmlComments,
];

interface MarkdownPreviewProps {
	content: string;
	markdownComponents: Components;
	proseClassPrefix: string;
	proseStyles: string;
	/** Set when the document holds Dataview and an agent's vault to query (`useMarkdownDataview`). */
	dataview: MarkdownDataview | null;
	previewRef: RefObject<HTMLDivElement>;
	theme: Theme;
	onEditShortcut: () => void;
}

export function MarkdownPreview({
	content,
	markdownComponents,
	proseClassPrefix,
	proseStyles,
	dataview,
	previewRef,
	theme,
	onEditShortcut,
}: MarkdownPreviewProps): JSX.Element {
	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if ((event.metaKey || event.ctrlKey) && event.key === 'e') {
			event.preventDefault();
			event.stopPropagation();
			onEditShortcut();
		}
	};

	const DataviewProvider = dataview?.surface.DataviewDocumentProvider;
	const rendered = (
		<ReactMarkdown
			remarkPlugins={REMARK_PLUGINS}
			rehypePlugins={REHYPE_PLUGINS as PluggableList}
			components={markdownComponents}
		>
			{content || '*No content yet.*'}
		</ReactMarkdown>
	);

	return (
		<div
			ref={previewRef}
			className={`${proseClassPrefix} h-full overflow-y-auto border rounded p-4 outline-none`}
			tabIndex={0}
			onKeyDown={handleKeyDown}
			style={{
				borderColor: theme.colors.border,
				color: theme.colors.textMain,
				fontSize: '0.8125rem',
			}}
		>
			<style>{proseStyles}</style>
			<div className="prose prose-sm max-w-none">
				{dataview && DataviewProvider ? (
					<DataviewProvider value={dataview.scope}>{rendered}</DataviewProvider>
				) : (
					rendered
				)}
			</div>
		</div>
	);
}
