/**
 * MermaidCodeBlock - the chat surface's renderer for ```mermaid fences. The
 * shared ShikiCodeBlock can only syntax-highlight a fence, so mermaid diagrams
 * used to leak through as plain source. This wraps MermaidRenderer in
 * `RenderedCodeBlock`, whose Diagram/Source toggle renders the diagram inline
 * by default and keeps the raw source one click away. The
 * header's expand button opens the rendered diagram in the full-screen
 * pan/zoom viewer.
 *
 * The document surface gets the same capability through customLanguageRenderers
 * (see PrismCodeBlock); this is the chat-only equivalent.
 */

import { useRef } from 'react';
import { Maximize2, Workflow } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CodeCopyHandler } from '../../CodeFence/CodeCopyButton';
import { MermaidRenderer } from '../../MermaidRenderer';
import { openZoomViewer } from '../../ZoomViewer/zoomViewerStore';
import { RenderedCodeBlock } from './RenderedCodeBlock';

interface MermaidCodeBlockProps {
	code: string;
	theme: Theme;
	onCopy: CodeCopyHandler;
}

const DIAGRAM_VIEW = { label: 'Diagram', title: 'Show rendered diagram', icon: Workflow };

export function MermaidCodeBlock({ code, theme, onCopy }: MermaidCodeBlockProps) {
	const blockRef = useRef<HTMLDivElement>(null);

	// The SVG is injected by MermaidRenderer after render, so look it up at click
	// time. Nothing to expand while it is still rendering or failed to parse.
	const expandDiagram = () => {
		const svg = blockRef.current?.querySelector<SVGSVGElement>('.mermaid-container svg');
		if (svg) openZoomViewer(svg, 'Diagram');
	};

	return (
		<RenderedCodeBlock
			code={code}
			theme={theme}
			onCopy={onCopy}
			className="mermaid-code-block"
			rendered={DIAGRAM_VIEW}
			sourceTitle="Show diagram source"
			blockRef={blockRef}
			actions={
				<button
					onClick={expandDiagram}
					className="p-1 rounded opacity-70 hover:opacity-100 transition-opacity"
					style={{ color: theme.colors.textDim }}
					title="Expand (pan and zoom)"
					aria-label="Expand diagram"
				>
					<Maximize2 className="w-3.5 h-3.5" />
				</button>
			}
		>
			<MermaidRenderer chart={code} theme={theme} expandable={false} />
		</RenderedCodeBlock>
	);
}
