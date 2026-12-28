import nodePath from 'node:path';
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MarkdownRenderer } from '../../../renderer/components/MarkdownRenderer';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('shiki/core', () => ({
	createHighlighterCore: vi.fn(async () => ({
		codeToHtml: () => '<pre class="shiki"><code>mocked</code></pre>',
		codeToTokensBase: (code: string) => code.split('\n').map((line) => [{ content: line }]),
		getLoadedLanguages: () => [],
		loadLanguage: async () => undefined,
	})),
}));

vi.mock('shiki/engine/javascript', () => ({
	createJavaScriptRegexEngine: vi.fn(() => ({})),
}));

vi.mock('../../../renderer/utils/shiki/curatedLanguages', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../renderer/utils/shiki/curatedLanguages')>();
	return {
		...actual,
		loadCuratedTheme: vi.fn(async () => ({})),
		loadCuratedLanguage: vi.fn(async () => []),
	};
});

vi.mock('highlight.js', () => ({
	default: { highlightAuto: vi.fn(() => ({ language: null, relevance: 0 })) },
}));

vi.mock('../../../renderer/utils/openUrl', () => ({
	openUrl: vi.fn(),
	openInSystemBrowser: vi.fn(),
	openInMaestroBrowser: vi.fn(),
}));

vi.mock('../../../renderer/stores/fileExplorerStore', () => ({
	useFileExplorerStore: {
		getState: () => ({
			focusFileInGraph: vi.fn(),
		}),
	},
}));

// Hosted files use the remote host's POSIX paths on every conductor OS.
const REMOTE_PROJECT_ROOT = nodePath.posix.join(nodePath.posix.sep, 'srv', 'project');
const REMOTE_REPORT_RELATIVE_PATH = nodePath.posix.join('.maestro', 'release', 'pilot.md');
const REMOTE_REPORT_PATH = nodePath.posix.join(REMOTE_PROJECT_ROOT, REMOTE_REPORT_RELATIVE_PATH);

const defaultProps = {
	content: '',
	theme: mockTheme,
	onCopy: vi.fn(),
};

function renderMd(content: string, extra: Record<string, unknown> = {}) {
	return render(<MarkdownRenderer {...defaultProps} content={content} {...extra} />);
}

describe('MarkdownRenderer file links', () => {
	it.each([
		['angle brackets', `[Report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')} >)`],
		[
			'percent encoding',
			`[Report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my%20report.md%20')})`,
		],
	])(
		'preserves a literal trailing filename space through %s at the click boundary',
		async (_name, content) => {
			const onFileClick = vi.fn();
			renderMd(content, { projectRoot: REMOTE_PROJECT_ROOT, fileTree: [], onFileClick });

			fireEvent.click(await screen.findByRole('link', { name: 'Report' }));

			expect(onFileClick).toHaveBeenCalledWith('my report.md ');
		}
	);

	it('opens a hosted report with destination padding before the file tree has loaded', async () => {
		const onFileClick = vi.fn();
		renderMd(`[Ausführlicher Prüfbeleg]( ${REMOTE_REPORT_PATH})`, {
			projectRoot: REMOTE_PROJECT_ROOT,
			fileTree: [],
			sshRemoteId: 'report-host',
			onFileClick,
		});

		fireEvent.click(await screen.findByRole('link', { name: 'Ausführlicher Prüfbeleg' }));

		expect(onFileClick).toHaveBeenCalledWith(REMOTE_REPORT_RELATIVE_PATH);
	});
});

describe('MarkdownRenderer XSS and HTML sanitization', () => {
	describe('raw HTML sanitization with allowRawHtml', () => {
		it('strips script tags when allowRawHtml is true', () => {
			const maliciousContent = 'Hello <script>alert("xss")</script> world';
			const { container } = renderMd(maliciousContent, { allowRawHtml: true });
			expect(container.innerHTML).not.toContain('<script>');
			expect(container.innerHTML).not.toContain('alert');
			expect(screen.getByText(/Hello/)).toBeInTheDocument();
			expect(screen.getByText(/world/)).toBeInTheDocument();
		});

		it('strips event handler attributes when allowRawHtml is true', () => {
			const maliciousContent = '<img src="x" onerror="alert(1)">';
			const { container } = renderMd(maliciousContent, { allowRawHtml: true });
			expect(container.innerHTML).not.toContain('onerror');
			expect(container.innerHTML).not.toContain('alert');
		});

		it('strips iframe tags when allowRawHtml is true', () => {
			const maliciousContent = 'Text <iframe src="https://evil.com"></iframe> more text';
			const { container } = renderMd(maliciousContent, { allowRawHtml: true });
			expect(container.innerHTML).not.toContain('<iframe');
			expect(screen.getByText(/Text/)).toBeInTheDocument();
		});

		it('preserves safe HTML when allowRawHtml is true', () => {
			const safeContent = '<strong>bold</strong> and <em>italic</em>';
			const { container } = renderMd(safeContent, { allowRawHtml: true });
			expect(container.querySelector('strong')).toBeInTheDocument();
			expect(container.querySelector('em')).toBeInTheDocument();
		});

		it('does not render raw HTML when allowRawHtml is explicitly false', () => {
			const content = 'Hello <b>bold</b> world';
			const { container } = renderMd(content, { allowRawHtml: false });
			expect(container.innerHTML).not.toContain('<script>');
			expect(container.querySelector('b')).toBeNull();
		});

		it('strips onload event handlers from body tags when allowRawHtml is true', () => {
			const maliciousContent = '<body onload="alert(1)"><p>Content</p></body>';
			const { container } = renderMd(maliciousContent, { allowRawHtml: true });
			expect(container.innerHTML).not.toContain('onload');
		});

		it('strips javascript: URLs from anchor tags when allowRawHtml is true', () => {
			const maliciousContent = '<a href="javascript:alert(1)">click me</a>';
			const { container } = renderMd(maliciousContent, { allowRawHtml: true });
			expect(container.innerHTML).not.toContain('javascript:');
		});

		it('strips style-based XSS when allowRawHtml is true', () => {
			const maliciousContent = '<div style="background:url(javascript:alert(1))">styled</div>';
			const { container } = renderMd(maliciousContent, { allowRawHtml: true });
			expect(container.innerHTML).not.toContain('javascript:');
		});
	});

	describe('inline SVG sanitization', () => {
		it('strips <script> and event handlers nested inside an SVG', () => {
			const evil = '<svg onload="alert(1)"><script>alert(2)</script><rect fill="red"/></svg>';
			const { container } = renderMd(evil);
			expect(container.querySelector('svg')).toBeInTheDocument();
			expect(container.querySelector('rect')).toBeInTheDocument();
			expect(container.innerHTML).not.toContain('alert');
			expect(container.innerHTML).not.toContain('onload');
			expect(container.querySelector('script')).toBeNull();
		});

		it('does not corrupt inline code containing generics next to markdown', () => {
			const { container } = renderMd('Use `List<int>` and `Map<string, Foo>` here.');
			const codes = container.querySelectorAll('code');
			expect(codes[0].textContent).toBe('List<int>');
			expect(codes[1].textContent).toBe('Map<string, Foo>');
		});
	});
});
