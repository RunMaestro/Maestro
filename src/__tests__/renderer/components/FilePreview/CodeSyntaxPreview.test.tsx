import { useCallback, useRef, useState } from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { CodeSyntaxPreview } from '../../../../renderer/components/FilePreview/CodeSyntaxPreview';
import { useFilePreviewSearch } from '../../../../renderer/hooks/file/useFilePreviewSearch';
import type { MarkdownEditorHandle } from '../../../../renderer/components/FilePreview/markdownEditor';
import { __resetTokenCacheForTests } from '../../../../renderer/utils/shiki/tokenize';

/** Shiki loads its grammar and theme on demand, which takes over a second on a busy CI runner. */
const waitForShikiColors = (container: HTMLElement) =>
	waitFor(
		() => expect(container.querySelectorAll('code span[style*="color"]').length).toBeGreaterThan(0),
		{ timeout: 8_000 }
	);

describe('CodeSyntaxPreview (Shiki core)', () => {
	beforeEach(() => {
		__resetTokenCacheForTests();
	});

	it('renders line numbers, data-source-line attributes, and highlights code via Shiki', async () => {
		const content = 'const x: number = 1;\nexport const y = x + 2;';
		const { container } = render(
			<CodeSyntaxPreview content={content} language="typescript" themeMode="dark" fontSizePx={13} />
		);

		// Immediate render keeps line numbers and source-line tags available before Shiki resolves.
		const gutters = container.querySelectorAll('.react-syntax-highlighter-line-number');
		expect(gutters).toHaveLength(2);
		expect(gutters[0].textContent).toBe('1');
		expect(gutters[1].textContent).toBe('2');

		expect(container.querySelector('[data-source-line="1"]')).not.toBeNull();
		expect(container.querySelector('[data-source-line="2"]')).not.toBeNull();

		await waitForShikiColors(container);
	});

	it('falls back cleanly to plain lines for unknown languages', async () => {
		const content = 'line one\nline two';
		const { container } = render(
			<CodeSyntaxPreview
				content={content}
				language="unknown-lang-xyz"
				themeMode="light"
				fontSizePx={14}
			/>
		);

		const gutters = container.querySelectorAll('.react-syntax-highlighter-line-number');
		expect(gutters).toHaveLength(2);
		expect(container.textContent).toContain('line one');
		expect(container.textContent).toContain('line two');

		await new Promise((r) => setTimeout(r, 20));
		expect(container.querySelectorAll('code span[style*="color"]').length).toBe(0);
	});

	it('preserves active search highlights and match index across plain-text -> Shiki transition and theme switch', async () => {
		class FakeHighlight {
			ranges: Range[];
			constructor(...ranges: Range[]) {
				this.ranges = ranges;
			}
		}
		const highlightStore = new Map<string, FakeHighlight>();
		(globalThis as { CSS: typeof CSS }).CSS = {
			...(globalThis.CSS ?? {}),
			highlights: {
				set: vi.fn((name: string, hl: FakeHighlight) => {
					highlightStore.set(name, hl);
				}),
				delete: vi.fn((name: string) => {
					highlightStore.delete(name);
				}),
			},
		} as unknown as typeof CSS;
		(globalThis as { Highlight: typeof FakeHighlight }).Highlight = FakeHighlight;
		(window as unknown as { Highlight: typeof FakeHighlight }).Highlight = FakeHighlight;

		interface SearchHandle {
			setSearchQuery: (q: string) => void;
			goToNextMatch: () => void;
			getTotalMatches: () => number;
			getCurrentMatchIndex: () => number;
		}

		const content = 'const alpha = 1;\nconst beta = alpha + alpha;';
		let handle: SearchHandle | undefined;

		function SearchableCodeHost({ themeMode }: { themeMode: 'dark' | 'light' }) {
			const codeContainerRef = useRef<HTMLDivElement>(null);
			const markdownContainerRef = useRef<HTMLDivElement>(null);
			const contentRef = useRef<HTMLDivElement>(null);
			const editorRef = useRef<MarkdownEditorHandle>(null);
			const [codeContentVersion, setCodeContentVersion] = useState(0);
			const onContentRendered = useCallback(() => {
				setCodeContentVersion((v) => v + 1);
			}, []);

			const search = useFilePreviewSearch({
				codeContainerRef,
				markdownContainerRef,
				contentRef,
				editorRef,
				isMarkdown: false,
				isReadableText: false,
				isImage: false,
				isCsv: false,
				isJsonl: false,
				isJson: false,
				isEditableText: true,
				markdownEditMode: false,
				editContent: content,
				fileContent: content,
				searchMode: 'text',
				codeContentVersion,
			});

			handle = {
				setSearchQuery: search.setSearchQuery,
				goToNextMatch: search.goToNextMatch,
				getTotalMatches: () => search.totalMatches,
				getCurrentMatchIndex: () => search.currentMatchIndex,
			};

			return (
				<div ref={contentRef}>
					<div ref={codeContainerRef}>
						<CodeSyntaxPreview
							content={content}
							language="typescript"
							themeMode={themeMode}
							fontSizePx={13}
							onContentRendered={onContentRendered}
						/>
					</div>
					<div ref={markdownContainerRef} />
				</div>
			);
		}

		const { container, rerender } = render(<SearchableCodeHost themeMode="dark" />);

		// Start searching while Shiki is still loading (plain text fallback).
		await act(async () => {
			handle!.setSearchQuery('alpha');
		});
		expect(handle!.getTotalMatches()).toBe(3);

		// Advance to match index 1 before Shiki finishes.
		await act(async () => {
			handle!.goToNextMatch();
		});
		expect(handle!.getCurrentMatchIndex()).toBe(1);

		// Wait for Shiki token spans to replace the plain text nodes.
		await waitForShikiColors(container);

		// Highlights must be rebuilt onto live Shiki DOM nodes and keep match index 1.
		await waitFor(() => {
			const allRanges = highlightStore.get('search-results')?.ranges ?? [];
			const currentRange = highlightStore.get('search-current')?.ranges[0];
			expect(allRanges).toHaveLength(3);
			expect(allRanges.every((r) => r.startContainer.isConnected)).toBe(true);
			expect(currentRange?.startContainer.isConnected).toBe(true);
			expect(currentRange?.toString()).toBe('alpha');
			expect(handle!.getCurrentMatchIndex()).toBe(1);
		});

		// Multi-token queries spanning adjacent Shiki spans also match cleanly.
		await act(async () => {
			handle!.setSearchQuery('const alpha = 1');
		});
		expect(handle!.getTotalMatches()).toBe(1);
		expect(highlightStore.get('search-current')?.ranges[0]?.toString()).toBe('const alpha = 1');

		// Switching theme while search is active must keep live highlights after light tokens commit.
		rerender(<SearchableCodeHost themeMode="light" />);
		await waitFor(() => {
			const currentRange = highlightStore.get('search-current')?.ranges[0];
			expect(currentRange?.startContainer.isConnected).toBe(true);
			expect(currentRange?.toString()).toBe('const alpha = 1');
			expect(handle!.getTotalMatches()).toBe(1);
			expect(handle!.getCurrentMatchIndex()).toBe(0);
		});
	});

	it('wraps larger rich code files (>50 lines) in content-visibility containment chunks while preserving line numbers', async () => {
		const content = Array.from({ length: 120 }, (_, i) => `const line${i + 1} = ${i + 1};`).join(
			'\n'
		);
		const { container } = render(
			<CodeSyntaxPreview content={content} language="typescript" themeMode="dark" fontSizePx={13} />
		);

		await waitForShikiColors(container);

		const gutters = container.querySelectorAll('.react-syntax-highlighter-line-number');
		expect(gutters).toHaveLength(120);
		expect(container.querySelector('[data-source-line="1"]')).not.toBeNull();
		expect(container.querySelector('[data-source-line="120"]')).not.toBeNull();

		const containedChunks = Array.from(container.querySelectorAll('code > span')).filter(
			(el) => (el as HTMLElement).style.contentVisibility === 'auto'
		);
		expect(containedChunks).toHaveLength(3); // 50 + 50 + 20
	});
});
