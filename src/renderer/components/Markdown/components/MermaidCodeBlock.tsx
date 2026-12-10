/**
 * MermaidCodeBlock - the chat surface's renderer for ```mermaid fences. The
 * shared ShikiCodeBlock can only syntax-highlight a fence, so mermaid diagrams
 * used to leak through as plain source. This wraps MermaidRenderer with a
 * Diagram/Source toggle so the diagram renders inline by default while the raw
 * source is always one click away (and a copy button for the source). The
 * header's expand button opens the rendered diagram in the full-screen
 * pan/zoom viewer.
 *
 * The document surface gets the same capability through customLanguageRenderers
 * (see PrismCodeBlock); this is the chat-only equivalent.
 */

import { useRef, useState } from 'react';
import { Check, Clipboard, Code2, Maximize2, Workflow } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CodeCopyHandler } from '../../CodeFence/CodeCopyButton';
import { useCopiedFeedback } from '../../../hooks/ui/useCopiedFeedback';
import { MermaidRenderer } from '../../MermaidRenderer';
import { openZoomViewer } from '../../ZoomViewer/zoomViewerStore';

interface MermaidCodeBlockProps {
	code: string;
	theme: Theme;
	onCopy: CodeCopyHandler;
}

export function MermaidCodeBlock({ code, theme, onCopy }: MermaidCodeBlockProps) {
	const [view, setView] = useState<'diagram' | 'source'>('diagram');
	const blockRef = useRef<HTMLDivElement>(null);
	const { copied, runCopy } = useCopiedFeedback();

	// The SVG is injected by MermaidRenderer after render, so look it up at click
	// time. Nothing to expand while it is still rendering or failed to parse.
	const expandDiagram = () => {
		const svg = blockRef.current?.querySelector<SVGSVGElement>('.mermaid-container svg');
		if (svg) openZoomViewer(svg, 'Diagram');
	};

	const containerStyle = {
		margin: '0.5em 0',
		borderRadius: '6px',
		background: theme.colors.bgSidebar,
		border: `1px solid ${theme.colors.border}`,
		overflow: 'hidden' as const,
		fontSize: '0.9em',
	};

	const toggleBtnStyle = (active: boolean) => ({
		backgroundColor: active ? theme.colors.bgActivity : 'transparent',
		color: active ? theme.colors.textMain : theme.colors.textDim,
		border: `1px solid ${active ? theme.colors.border : 'transparent'}`,
	});

	return (
		<div ref={blockRef} className="mermaid-code-block" style={containerStyle}>
			<div
				className="flex items-center justify-between px-2 py-1.5"
				style={{ borderBottom: `1px solid ${theme.colors.border}` }}
			>
				<div className="flex items-center gap-1">
					<button
						onClick={() => setView('diagram')}
						className="flex items-center gap-1 px-2 py-0.5 rounded text-xs transition-colors"
						style={toggleBtnStyle(view === 'diagram')}
						title="Show rendered diagram"
					>
						<Workflow className="w-3 h-3" />
						Diagram
					</button>
					<button
						onClick={() => setView('source')}
						className="flex items-center gap-1 px-2 py-0.5 rounded text-xs transition-colors"
						style={toggleBtnStyle(view === 'source')}
						title="Show diagram source"
					>
						<Code2 className="w-3 h-3" />
						Source
					</button>
				</div>
				<div className="flex items-center gap-1">
					{view === 'diagram' && (
						<button
							onClick={expandDiagram}
							className="p-1 rounded opacity-70 hover:opacity-100 transition-opacity"
							style={{ color: theme.colors.textDim }}
							title="Expand (pan and zoom)"
							aria-label="Expand diagram"
						>
							<Maximize2 className="w-3.5 h-3.5" />
						</button>
					)}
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
			{view === 'diagram' ? (
				<MermaidRenderer chart={code} theme={theme} expandable={false} />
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
