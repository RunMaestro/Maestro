import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FilePreview } from '../../../renderer/components/FilePreview';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="markdown-content">{children}</div>
	),
}));
vi.mock('remark-gfm', () => ({ default: () => {} }));
vi.mock('rehype-raw', () => ({ default: () => {} }));
vi.mock('rehype-slug', () => ({ default: () => {} }));
vi.mock('remark-frontmatter', () => ({ default: () => {} }));
vi.mock('react-syntax-highlighter', () => ({
	Prism: ({ children }: { children: string }) => (
		<pre data-testid="syntax-highlighter">{children}</pre>
	),
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({
	vscDarkPlus: {},
	vs: {},
}));
vi.mock('unist-util-visit', () => ({ visit: vi.fn() }));
vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-123'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));
vi.mock('../../../renderer/components/MermaidRenderer', () => ({
	MermaidRenderer: () => <div data-testid="mermaid-renderer">Mermaid</div>,
}));
vi.mock('../../../renderer/utils/tokenCounter', () => ({
	countTokens: vi.fn(() => Promise.resolve(3)),
	formatTokenCount: vi.fn((count: number) => `${count} tokens`),
}));
vi.mock('../../../renderer/utils/remarkFileLinks', () => ({
	remarkFileLinks: vi.fn(() => () => {}),
}));
vi.mock('../../../renderer/utils/remarkFrontmatterTable', () => ({
	remarkFrontmatterTable: vi.fn(() => () => {}),
}));
vi.mock('../../../renderer/components/FilePreview/markdownEditor', () => ({
	MarkdownEditor: React.forwardRef<unknown, { value: string; onChange: (v: string) => void }>(
		({ value, onChange }, _ref) => (
			<textarea value={value} onChange={(e) => onChange(e.target.value)} />
		)
	),
}));

const defaultProps = {
	file: { name: 'test.md', content: '# Hello World', path: '/test/test.md' },
	onClose: vi.fn(),
	theme: mockTheme,
	markdownEditMode: false,
	setMarkdownEditMode: vi.fn(),
	shortcuts: {},
};

const htmlFile = {
	name: 'demo.html',
	content: '<!doctype html><html><body><h1>Demo</h1><script>window.x=1</script></body></html>',
	path: '/test/demo.html',
};

describe('FilePreview HTML sandbox security', () => {
	it('does not render the iframe when htmlRenderMode is false', () => {
		render(<FilePreview {...defaultProps} file={htmlFile} htmlRenderMode={false} />);
		expect(screen.queryByTestId('html-render-iframe')).not.toBeInTheDocument();
	});

	it('renders a sandboxed iframe without allow-same-origin and with no-referrer when htmlRenderMode is true', () => {
		render(<FilePreview {...defaultProps} file={htmlFile} htmlRenderMode={true} />);
		const iframe = screen.getByTestId('html-render-iframe') as HTMLIFrameElement;
		expect(iframe).toBeInTheDocument();
		// Security-critical: scripts may run but the iframe must not be
		// same-origin (no `allow-same-origin`), so the rendered page cannot
		// reach the host renderer.
		const sandbox = iframe.getAttribute('sandbox') ?? '';
		expect(sandbox).toContain('allow-scripts');
		expect(sandbox).not.toContain('allow-same-origin');
		expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
		expect(iframe.getAttribute('srcdoc')).toBe(htmlFile.content);
	});

	it('does not render the iframe while in edit mode even if htmlRenderMode is true', () => {
		render(
			<FilePreview
				{...defaultProps}
				file={htmlFile}
				htmlRenderMode={true}
				markdownEditMode={true}
			/>
		);
		expect(screen.queryByTestId('html-render-iframe')).not.toBeInTheDocument();
	});
});
