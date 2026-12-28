/**
 * RenderedCodeBlock - the chat surface's frame for a fence that renders as something other than code (a mermaid
 * diagram, a Dataview result): a Rendered/Source toggle, so the raw source is always one click away, and a copy
 * button for the source.
 */

import { useState, type ComponentType, type ReactNode, type RefObject } from 'react';
import { Check, Clipboard, Code2 } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CodeCopyHandler } from '../../CodeFence/CodeCopyButton';
import { useCopiedFeedback } from '../../../hooks/ui/useCopiedFeedback';

interface RenderedCodeBlockProps {
	code: string;
	theme: Theme;
	onCopy: CodeCopyHandler;
	className: string;
	/** The toggle button for the rendered view. */
	rendered: { label: string; title: string; icon: ComponentType<{ className?: string }> };
	/** Tooltip of the Source button. */
	sourceTitle: string;
	/** Extra header controls, shown with the rendered view only. */
	actions?: ReactNode;
	blockRef?: RefObject<HTMLDivElement>;
	/** The rendered view. Unmounted while the source shows. */
	children: ReactNode;
}

export function RenderedCodeBlock({
	code,
	theme,
	onCopy,
	className,
	rendered,
	sourceTitle,
	actions,
	blockRef,
	children,
}: RenderedCodeBlockProps) {
	const [view, setView] = useState<'rendered' | 'source'>('rendered');
	const { copied, runCopy } = useCopiedFeedback();
	const RenderedIcon = rendered.icon;

	const toggleBtnStyle = (active: boolean) => ({
		backgroundColor: active ? theme.colors.bgActivity : 'transparent',
		color: active ? theme.colors.textMain : theme.colors.textDim,
		border: `1px solid ${active ? theme.colors.border : 'transparent'}`,
	});

	return (
		<div
			ref={blockRef}
			className={className}
			style={{
				margin: '0.5em 0',
				borderRadius: '6px',
				background: theme.colors.bgSidebar,
				border: `1px solid ${theme.colors.border}`,
				overflow: 'hidden',
				fontSize: '0.9em',
			}}
		>
			<div
				className="flex items-center justify-between px-2 py-1.5"
				style={{ borderBottom: `1px solid ${theme.colors.border}` }}
			>
				<div className="flex items-center gap-1">
					<button
						onClick={() => setView('rendered')}
						className="flex items-center gap-1 px-2 py-0.5 rounded text-xs transition-colors"
						style={toggleBtnStyle(view === 'rendered')}
						title={rendered.title}
					>
						<RenderedIcon className="w-3 h-3" />
						{rendered.label}
					</button>
					<button
						onClick={() => setView('source')}
						className="flex items-center gap-1 px-2 py-0.5 rounded text-xs transition-colors"
						style={toggleBtnStyle(view === 'source')}
						title={sourceTitle}
					>
						<Code2 className="w-3 h-3" />
						Source
					</button>
				</div>
				<div className="flex items-center gap-1">
					{view === 'rendered' && actions}
					<button
						onClick={() => void runCopy(() => onCopy(code))}
						className="p-1 rounded opacity-70 hover:opacity-100 transition-opacity"
						style={{ color: copied ? theme.colors.success : theme.colors.textDim }}
						title={copied ? 'Copied' : 'Copy source'}
						aria-label={copied ? 'Copied' : 'Copy source'}
					>
						{copied ? <Check className="w-3.5 h-3.5" /> : <Clipboard className="w-3.5 h-3.5" />}
					</button>
				</div>
			</div>
			{view === 'rendered' ? (
				children
			) : (
				<pre
					className="m-0 p-3 overflow-x-auto"
					style={{ background: 'transparent', color: theme.colors.textMain, whiteSpace: 'pre' }}
				>
					<code>{code}</code>
				</pre>
			)}
		</div>
	);
}
