/**
 * Behavior tests for `useFilePreviewSearch` focused on the count-vs-navigate
 * effect split (B1 of the search-hardening plan).
 *
 * Why: before the split, both effects lived in one. Listing `currentMatchIndex`
 * in the deps meant every prev/next press re-ran `findHits` and re-walked the
 * DOM, producing the "wobble" the user reported. These tests assert:
 *   - `findHits` is called once per query, not per navigation
 *   - `totalMatches` is stable across navigation
 *   - `currentMatchIndex` resets to 0 on query change
 *   - the CSS Highlight "search-current" swaps without re-counting
 */

import React, { useRef } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import {
	useFilePreviewSearch,
	SHIKI_HIGHLIGHTED_EVENT,
} from '../../../../renderer/hooks/file/useFilePreviewSearch';
import type {
	FilePreviewSearchAdapter,
	SearchHit,
} from '../../../../renderer/components/FilePreview/search/types';
import type { MarkdownEditorHandle } from '../../../../renderer/components/FilePreview/markdownEditor';

// jsdom doesn't ship the CSS Custom Highlight API. Polyfill enough surface so
// the hook's `'highlights' in CSS` branch executes and we can introspect what
// was registered.
class FakeHighlight {
	ranges: Range[];
	constructor(...ranges: Range[]) {
		this.ranges = ranges;
	}
}
const fakeHighlightStore = new Map<string, FakeHighlight>();
const fakeHighlightsApi = {
	set: vi.fn((name: string, hl: FakeHighlight) => {
		fakeHighlightStore.set(name, hl);
	}),
	delete: vi.fn((name: string) => {
		fakeHighlightStore.delete(name);
	}),
	clear: vi.fn(() => fakeHighlightStore.clear()),
};

interface HostHandle {
	setSearchQuery: (q: string) => void;
	goToNextMatch: () => void;
	goToPrevMatch: () => void;
	getTotalMatches: () => number;
	getCurrentMatchIndex: () => number;
	// Exposed by the main Host only (the scrollbar-marker tests read them).
	goToMatch?: (index: number) => void;
	getMatchesRevision?: () => number;
	measureMatchPositions?: (scroller: HTMLElement) => readonly number[];
}

function makeAdapter(
	hits: SearchHit[],
	findHitsSpy?: ReturnType<typeof vi.fn>
): FilePreviewSearchAdapter {
	const spy =
		findHitsSpy ??
		vi.fn((q: string) => {
			if (!q) return [];
			return hits;
		});
	return {
		findHits: spy as unknown as FilePreviewSearchAdapter['findHits'],
		scrollToMatch: vi.fn(),
	};
}

function Host(props: {
	adapter?: FilePreviewSearchAdapter;
	fileContent?: string;
	expose: (h: HostHandle) => void;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const codeRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<MarkdownEditorHandle>(null);

	const hook = useFilePreviewSearch({
		codeContainerRef: codeRef,
		markdownContainerRef: containerRef,
		contentRef,
		editorRef,
		isMarkdown: true,
		isReadableText: false,
		isImage: false,
		isCsv: false,
		isJsonl: false,
		isJson: false,
		isEditableText: false,
		markdownEditMode: false,
		editContent: '',
		fileContent: props.fileContent ?? 'Hello world hello again hello upper',
		searchMode: 'text',
		searchAdapter: props.adapter,
	});

	// Expose the imperative bits to the test.
	props.expose({
		setSearchQuery: hook.setSearchQuery,
		goToNextMatch: hook.goToNextMatch,
		goToPrevMatch: hook.goToPrevMatch,
		getTotalMatches: () => hook.totalMatches,
		getCurrentMatchIndex: () => hook.currentMatchIndex,
		goToMatch: hook.goToMatch,
		getMatchesRevision: () => hook.matchesRevision,
		measureMatchPositions: hook.measureMatchPositions,
	});

	return (
		<div>
			<div ref={contentRef} style={{ height: 200, overflow: 'auto' }}>
				<div ref={containerRef}>
					<p>Hello world</p>
					<p>hello again</p>
					<p>hello upper</p>
				</div>
			</div>
			<div ref={codeRef} />
		</div>
	);
}

beforeEach(() => {
	fakeHighlightStore.clear();
	fakeHighlightsApi.set.mockClear();
	fakeHighlightsApi.delete.mockClear();
	// Patch jsdom's CSS object with our Custom Highlight stub.
	(globalThis as { CSS: typeof CSS }).CSS = {
		...(globalThis.CSS ?? {}),
		highlights: fakeHighlightsApi,
	} as unknown as typeof CSS;
	(globalThis as { Highlight: typeof FakeHighlight }).Highlight = FakeHighlight;
	(window as unknown as { Highlight: typeof FakeHighlight }).Highlight = FakeHighlight;
});

// NOTE: don't delete globalThis.CSS / Highlight here. React schedules effect
// cleanups asynchronously and they may run *after* afterEach; deleting the
// globals first crashes the cleanup path. beforeEach reassigns both fresh.

function renderHost(props: Omit<Parameters<typeof Host>[0], 'expose'>) {
	// Mutable holder so the test sees the LATEST hook state after re-renders.
	// (Destructuring a `handle` value captures the first render only and goes
	// stale once setState triggers re-renders.)
	const ref: { current: HostHandle | undefined } = { current: undefined };
	const utils = render(
		<Host
			{...props}
			expose={(h) => {
				ref.current = h;
			}}
		/>
	);
	if (!ref.current) throw new Error('Host failed to expose handle');
	const handle: HostHandle = {
		setSearchQuery: (q) => ref.current!.setSearchQuery(q),
		goToNextMatch: () => ref.current!.goToNextMatch(),
		goToPrevMatch: () => ref.current!.goToPrevMatch(),
		getTotalMatches: () => ref.current!.getTotalMatches(),
		getCurrentMatchIndex: () => ref.current!.getCurrentMatchIndex(),
		goToMatch: (index) => ref.current!.goToMatch!(index),
		getMatchesRevision: () => ref.current!.getMatchesRevision!(),
		measureMatchPositions: (scroller) => ref.current!.measureMatchPositions!(scroller),
	};
	return { ...utils, handle };
}

describe('useFilePreviewSearch - count vs navigate split', () => {
	it('calls adapter.findHits exactly once per query change, not per navigation', async () => {
		const findHits = vi.fn((): SearchHit[] => [
			{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 },
			{ sourceOffset: 12, length: 5, blockIndex: 1, offsetWithinBlock: 0 },
			{ sourceOffset: 24, length: 5, blockIndex: 2, offsetWithinBlock: 0 },
		]);
		const adapter = makeAdapter([], findHits);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('hello');
		});
		// First call: count effect on query change.
		expect(findHits).toHaveBeenCalledTimes(1);

		// Three nav presses must NOT trigger any additional findHits calls.
		await act(async () => {
			handle.goToNextMatch();
		});
		await act(async () => {
			handle.goToNextMatch();
		});
		await act(async () => {
			handle.goToPrevMatch();
		});

		expect(findHits).toHaveBeenCalledTimes(1);
	});

	it('keeps totalMatches stable across prev/next navigation', async () => {
		const adapter = makeAdapter([
			{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 },
			{ sourceOffset: 12, length: 5, blockIndex: 1, offsetWithinBlock: 0 },
			{ sourceOffset: 24, length: 5, blockIndex: 2, offsetWithinBlock: 0 },
		]);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('hello');
		});
		expect(handle.getTotalMatches()).toBe(3);

		for (let i = 0; i < 5; i++) {
			await act(async () => {
				handle.goToNextMatch();
			});
			expect(handle.getTotalMatches()).toBe(3);
		}
	});

	it('resets currentMatchIndex to 0 when a new query produces matches', async () => {
		const adapter = makeAdapter([
			{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 },
			{ sourceOffset: 12, length: 5, blockIndex: 1, offsetWithinBlock: 0 },
		]);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('hello');
		});
		expect(handle.getCurrentMatchIndex()).toBe(0);

		// Navigate forward so the index is non-zero before the next query.
		await act(async () => {
			handle.goToNextMatch();
		});
		expect(handle.getCurrentMatchIndex()).toBe(1);

		// Change query → count effect re-runs and bumps index back to 0.
		await act(async () => {
			handle.setSearchQuery('world');
		});
		expect(handle.getCurrentMatchIndex()).toBe(0);
	});

	it('sets currentMatchIndex to -1 and total to 0 when the new query has no matches', async () => {
		const adapter = makeAdapter([]);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('nothing');
		});
		expect(handle.getTotalMatches()).toBe(0);
		expect(handle.getCurrentMatchIndex()).toBe(-1);
	});

	it('calls adapter.scrollToMatch on every navigation with the right hit', async () => {
		const hits: SearchHit[] = [
			{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 },
			{ sourceOffset: 12, length: 5, blockIndex: 1, offsetWithinBlock: 0 },
			{ sourceOffset: 24, length: 5, blockIndex: 2, offsetWithinBlock: 0 },
		];
		const adapter = makeAdapter(hits);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('hello');
		});
		// Count effect already triggered one scroll (to hit 0).
		expect(adapter.scrollToMatch).toHaveBeenLastCalledWith(hits[0]);

		await act(async () => {
			handle.goToNextMatch();
		});
		expect(adapter.scrollToMatch).toHaveBeenLastCalledWith(hits[1]);

		await act(async () => {
			handle.goToNextMatch();
		});
		expect(adapter.scrollToMatch).toHaveBeenLastCalledWith(hits[2]);

		await act(async () => {
			handle.goToPrevMatch();
		});
		expect(adapter.scrollToMatch).toHaveBeenLastCalledWith(hits[1]);
	});

	it('does not crash when the new query shrinks hits below currentMatchIndex', async () => {
		// Reproduces the race that crashed FilePreview with
		// "Cannot read properties of undefined (reading 'blockIndex')":
		// 1. Old query returned many hits, user navigated to index N.
		// 2. New query returns fewer hits (< N+1). The count effect updates
		//    hitsRef + dispatches setCurrentMatchIndex(0) in the same render,
		//    but the navigate effect still reads the OLD currentMatchIndex
		//    before React commits the new one. `hits[OLD_INDEX]` is undefined.
		// The hook must guard this without crashing.
		const manyHits: SearchHit[] = Array.from({ length: 10 }, (_, i) => ({
			sourceOffset: i,
			length: 3,
			blockIndex: 0,
			offsetWithinBlock: i,
		}));
		const oneHit: SearchHit[] = [
			{ sourceOffset: 0, length: 3, blockIndex: 0, offsetWithinBlock: 0 },
		];
		// findHits return depends on the active query - flip the array when
		// the query changes to simulate a shrinking result set.
		const findHitsSpy = vi.fn((q: string) => {
			if (q === 'aaa') return manyHits;
			if (q === 'bbb') return oneHit;
			return [];
		});
		const adapter = makeAdapter([], findHitsSpy);
		const { handle } = renderHost({ adapter });

		// Get to a high index against the long results.
		await act(async () => {
			handle.setSearchQuery('aaa');
		});
		for (let i = 0; i < 9; i++) {
			await act(async () => {
				handle.goToNextMatch();
			});
		}
		expect(handle.getCurrentMatchIndex()).toBe(9);

		// Switch to a query with only one hit. The navigate effect may fire
		// once with the old index against the new hits array; it must NOT
		// throw. The next render commits index 0 and recovers.
		await act(async () => {
			handle.setSearchQuery('bbb');
		});
		expect(handle.getTotalMatches()).toBe(1);
		expect(handle.getCurrentMatchIndex()).toBe(0);
	});

	it('clears Highlights when the query is cleared', async () => {
		const hits: SearchHit[] = [{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 }];
		const adapter = makeAdapter(hits);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('hello');
		});
		expect(fakeHighlightStore.has('search-results') || fakeHighlightStore.size === 0).toBe(true);

		await act(async () => {
			handle.setSearchQuery('');
		});
		// After clearing, neither Highlight should be registered (either deleted
		// or never reapplied).
		expect(fakeHighlightStore.has('search-results')).toBe(false);
		expect(fakeHighlightStore.has('search-current')).toBe(false);
		expect(handle.getTotalMatches()).toBe(0);
		expect(handle.getCurrentMatchIndex()).toBe(-1);
	});

	it('registers both search-results AND search-current Highlights on initial count + navigate', async () => {
		const hits: SearchHit[] = [
			{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 },
			{ sourceOffset: 12, length: 5, blockIndex: 0, offsetWithinBlock: 12 },
		];
		const adapter = makeAdapter(hits);
		const { handle } = renderHost({ adapter });

		await act(async () => {
			handle.setSearchQuery('hello');
		});
		// Wait one rAF for the navigate effect's post-scroll DOM walk to apply
		// the current-match Highlight (adapter-driven tier path).
		await act(async () => {
			await new Promise((r) => requestAnimationFrame(() => r(undefined)));
		});

		expect(fakeHighlightStore.has('search-results')).toBe(true);
		expect(fakeHighlightStore.has('search-current')).toBe(true);
	});
});

describe('useFilePreviewSearch - gutter exclusion (B5)', () => {
	it('skips text inside .text-fast-gutter and .cm-gutters elements', async () => {
		// Rich-tier path (no adapter): count comes from the DOM walker. A
		// container with a gutter line-number "42" and a body "42" must count
		// only the body one - the search bar should never highlight gutter
		// chrome.
		function GutterHost(props: { expose: (h: HostHandle) => void }) {
			const containerRef = React.useRef<HTMLDivElement>(null);
			const codeRef = React.useRef<HTMLDivElement>(null);
			const contentRef = React.useRef<HTMLDivElement>(null);
			const editorRef = React.useRef<MarkdownEditorHandle>(null);
			const hook = useFilePreviewSearch({
				codeContainerRef: codeRef,
				markdownContainerRef: containerRef,
				contentRef,
				editorRef,
				isMarkdown: false,
				isReadableText: true,
				isImage: false,
				isCsv: false,
				isJsonl: false,
				isJson: false,
				isEditableText: false,
				markdownEditMode: false,
				editContent: '',
				fileContent: '42 in body\nline 42',
				searchMode: 'text',
			});
			props.expose({
				setSearchQuery: hook.setSearchQuery,
				goToNextMatch: hook.goToNextMatch,
				goToPrevMatch: hook.goToPrevMatch,
				getTotalMatches: () => hook.totalMatches,
				getCurrentMatchIndex: () => hook.currentMatchIndex,
			});
			return (
				<div ref={contentRef}>
					<div ref={containerRef}>
						<div className="text-fast-gutter">42</div>
						<div>body text 42 here</div>
					</div>
				</div>
			);
		}

		const ref: { current: HostHandle | undefined } = { current: undefined };
		render(<GutterHost expose={(h) => (ref.current = h)} />);
		const handle: HostHandle = {
			setSearchQuery: (q) => ref.current!.setSearchQuery(q),
			goToNextMatch: () => ref.current!.goToNextMatch(),
			goToPrevMatch: () => ref.current!.goToPrevMatch(),
			getTotalMatches: () => ref.current!.getTotalMatches(),
			getCurrentMatchIndex: () => ref.current!.getCurrentMatchIndex(),
		};

		await act(async () => {
			handle.setSearchQuery('42');
		});

		// Gutter "42" is excluded → only the body "42" counts.
		expect(handle.getTotalMatches()).toBe(1);
	});
});

describe('useFilePreviewSearch - search kind (text / regex / line)', () => {
	interface KindHandle extends HostHandle {
		setSearchKind: (k: 'text' | 'regex' | 'line') => void;
		getSearchKind: () => string;
	}

	function KindHost(props: {
		adapter: FilePreviewSearchAdapter;
		supportsLineSearch: boolean;
		expose: (h: KindHandle) => void;
	}) {
		const containerRef = useRef<HTMLDivElement>(null);
		const codeRef = useRef<HTMLDivElement>(null);
		const contentRef = useRef<HTMLDivElement>(null);
		const editorRef = useRef<MarkdownEditorHandle>(null);
		const hook = useFilePreviewSearch({
			codeContainerRef: codeRef,
			markdownContainerRef: containerRef,
			contentRef,
			editorRef,
			isMarkdown: true,
			isReadableText: false,
			isImage: false,
			isCsv: false,
			isJsonl: false,
			isJson: false,
			isEditableText: false,
			markdownEditMode: false,
			editContent: '',
			fileContent: 'axb a.b\nline three',
			searchMode: 'text',
			supportsLineSearch: props.supportsLineSearch,
			searchAdapter: props.adapter,
		});
		props.expose({
			setSearchQuery: hook.setSearchQuery,
			goToNextMatch: hook.goToNextMatch,
			goToPrevMatch: hook.goToPrevMatch,
			getTotalMatches: () => hook.totalMatches,
			getCurrentMatchIndex: () => hook.currentMatchIndex,
			setSearchKind: hook.setSearchKind,
			getSearchKind: () => hook.searchKind,
		});
		return (
			<div>
				<div ref={contentRef}>
					<div ref={containerRef}>
						<p>axb a.b</p>
						<p>line three</p>
					</div>
				</div>
				<div ref={codeRef} />
			</div>
		);
	}

	function renderKindHost(adapter: FilePreviewSearchAdapter, supportsLineSearch = true) {
		const ref: { current: KindHandle | undefined } = { current: undefined };
		render(
			<KindHost
				adapter={adapter}
				supportsLineSearch={supportsLineSearch}
				expose={(h) => (ref.current = h)}
			/>
		);
		if (!ref.current) throw new Error('KindHost failed to expose handle');
		return ref.current;
	}

	it('forwards { regex: true } to the adapter in regex mode', async () => {
		const findHits = vi.fn((): SearchHit[] => []);
		const adapter: FilePreviewSearchAdapter = {
			findHits: findHits as unknown as FilePreviewSearchAdapter['findHits'],
			scrollToMatch: vi.fn(),
		};
		const handle = renderKindHost(adapter);

		await act(async () => {
			handle.setSearchKind('regex');
		});
		await act(async () => {
			handle.setSearchQuery('a.b');
		});

		expect(findHits).toHaveBeenLastCalledWith('a.b', { regex: true });
	});

	it('jumps via adapter.scrollToLine in line mode and reports no text matches', async () => {
		const scrollToLine = vi.fn();
		const adapter: FilePreviewSearchAdapter = {
			findHits: vi.fn(() => [{ sourceOffset: 0, length: 3, blockIndex: 0, offsetWithinBlock: 0 }]),
			scrollToMatch: vi.fn(),
			scrollToLine,
		};
		const handle = renderKindHost(adapter);

		await act(async () => {
			handle.setSearchKind('line');
		});
		await act(async () => {
			handle.setSearchQuery('2');
		});

		expect(scrollToLine).toHaveBeenLastCalledWith(2);
		// Line mode shows no match count / navigation chrome.
		expect(handle.getTotalMatches()).toBe(0);
	});

	it('ignores a non-numeric query in line mode (no jump)', async () => {
		const scrollToLine = vi.fn();
		const adapter: FilePreviewSearchAdapter = {
			findHits: vi.fn(() => []),
			scrollToMatch: vi.fn(),
			scrollToLine,
		};
		const handle = renderKindHost(adapter);

		await act(async () => {
			handle.setSearchKind('line');
		});
		await act(async () => {
			handle.setSearchQuery('not-a-line');
		});

		expect(scrollToLine).not.toHaveBeenCalled();
	});

	it('collapses to plain text when the view does not support line search', async () => {
		const findHits = vi.fn((): SearchHit[] => []);
		const adapter: FilePreviewSearchAdapter = {
			findHits: findHits as unknown as FilePreviewSearchAdapter['findHits'],
			scrollToMatch: vi.fn(),
		};
		const handle = renderKindHost(adapter, /* supportsLineSearch */ false);

		await act(async () => {
			handle.setSearchKind('regex');
		});
		// Even after requesting regex, an unsupported view reports plain 'text'.
		expect(handle.getSearchKind()).toBe('text');

		await act(async () => {
			handle.setSearchQuery('a.b');
		});
		expect(findHits).toHaveBeenLastCalledWith('a.b', { regex: false });
	});
});

/**
 * Regression: the syntax-highlighted code tier used to wrap every match in an
 * injected `<mark>` via `replaceChild`, mutating DOM that React owns. When the
 * highlighter later re-rendered a token that now sat under one of those
 * wrappers, Chromium threw
 * `NotFoundError: Failed to execute 'removeChild' on 'Node'` and the app-level
 * error boundary took the whole window down. Reported live from a file preview.
 *
 * The tier now paints through the CSS Custom Highlight API instead, so these
 * tests assert the DOM is left byte-identical and the highlight registry does
 * the work.
 */
describe('useFilePreviewSearch - code tier does not mutate React-owned DOM', () => {
	interface CodeHandle {
		setSearchQuery: (q: string) => void;
		goToNextMatch: () => void;
		getTotalMatches: () => number;
		getCurrentMatchIndex: () => number;
	}

	function CodeHost(props: { expose: (h: CodeHandle) => void }) {
		const containerRef = useRef<HTMLDivElement>(null);
		const codeRef = useRef<HTMLDivElement>(null);
		const contentRef = useRef<HTMLDivElement>(null);
		const editorRef = useRef<MarkdownEditorHandle>(null);

		const hook = useFilePreviewSearch({
			codeContainerRef: codeRef,
			markdownContainerRef: containerRef,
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
			editContent: '',
			fileContent: 'const alpha = 1;\nconst beta = alpha + alpha;',
			searchMode: 'text',
		});

		props.expose({
			setSearchQuery: hook.setSearchQuery,
			goToNextMatch: hook.goToNextMatch,
			getTotalMatches: () => hook.totalMatches,
			getCurrentMatchIndex: () => hook.currentMatchIndex,
		});

		return (
			<div>
				<div ref={contentRef} style={{ height: 200, overflow: 'auto' }}>
					{/* Mimics the highlighter's nested token tree. */}
					<div ref={codeRef}>
						<pre>
							<code>
								<span>const alpha = 1;</span>
								<span>const beta = alpha + alpha;</span>
							</code>
						</pre>
					</div>
				</div>
				<div ref={containerRef} />
			</div>
		);
	}

	function renderCodeHost() {
		const ref: { current: CodeHandle | undefined } = { current: undefined };
		const utils = render(
			<CodeHost
				expose={(h) => {
					ref.current = h;
				}}
			/>
		);
		if (!ref.current) throw new Error('CodeHost failed to expose handle');
		// Indirect through the holder, same reason as `renderHost` above: a
		// captured handle goes stale the moment setState re-renders.
		const handle: CodeHandle = {
			setSearchQuery: (q) => ref.current!.setSearchQuery(q),
			goToNextMatch: () => ref.current!.goToNextMatch(),
			getTotalMatches: () => ref.current!.getTotalMatches(),
			getCurrentMatchIndex: () => ref.current!.getCurrentMatchIndex(),
		};
		return { ...utils, handle };
	}

	it('leaves the code container untouched while highlighting matches', async () => {
		const { handle, container } = renderCodeHost();
		const codeEl = container.querySelector('pre') as HTMLElement;
		const before = codeEl.innerHTML;

		await act(async () => {
			handle.setSearchQuery('alpha');
		});

		// The defect: any `<mark>` here means the crash path is back.
		expect(codeEl.querySelectorAll('mark').length).toBe(0);
		expect(codeEl.innerHTML).toBe(before);
		// And the search still works: 3 occurrences of "alpha".
		expect(handle.getTotalMatches()).toBe(3);
		expect(fakeHighlightStore.get('search-results')?.ranges).toHaveLength(3);
	});

	it('swaps the current-match highlight without touching the DOM', async () => {
		const { handle, container } = renderCodeHost();
		const codeEl = container.querySelector('pre') as HTMLElement;

		await act(async () => {
			handle.setSearchQuery('alpha');
		});
		const afterQuery = codeEl.innerHTML;
		const first = fakeHighlightStore.get('search-current')?.ranges[0];

		await act(async () => {
			handle.goToNextMatch();
		});

		expect(handle.getCurrentMatchIndex()).toBe(1);
		expect(fakeHighlightStore.get('search-current')?.ranges[0]).not.toBe(first);
		expect(codeEl.querySelectorAll('mark').length).toBe(0);
		expect(codeEl.innerHTML).toBe(afterQuery);
	});

	it('clears its highlights when the query is emptied', async () => {
		const { handle } = renderCodeHost();

		await act(async () => {
			handle.setSearchQuery('alpha');
		});
		expect(fakeHighlightStore.has('search-results')).toBe(true);

		await act(async () => {
			handle.setSearchQuery('');
		});
		expect(fakeHighlightStore.has('search-results')).toBe(false);
		expect(fakeHighlightStore.has('search-current')).toBe(false);
		expect(handle.getTotalMatches()).toBe(0);
	});

	it('rebuilds code ranges on codeContentVersion bump while preserving currentMatchIndex and skipping line-number gutters', async () => {
		interface ReindexHandle extends CodeHandle {
			switchToTokens: () => void;
		}
		const ref: { current: ReindexHandle | undefined } = { current: undefined };

		function ReindexCodeHost() {
			const [tokenized, setTokenized] = React.useState(false);
			const [codeContentVersion, setCodeContentVersion] = React.useState(0);
			const containerRef = useRef<HTMLDivElement>(null);
			const codeRef = useRef<HTMLDivElement>(null);
			const contentRef = useRef<HTMLDivElement>(null);
			const editorRef = useRef<MarkdownEditorHandle>(null);

			const hook = useFilePreviewSearch({
				codeContainerRef: codeRef,
				markdownContainerRef: containerRef,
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
				editContent: '',
				fileContent: 'const x1 = 1;\nconst y1 = x1 + 1;',
				searchMode: 'text',
				codeContentVersion,
			});

			ref.current = {
				setSearchQuery: hook.setSearchQuery,
				goToNextMatch: hook.goToNextMatch,
				getTotalMatches: () => hook.totalMatches,
				getCurrentMatchIndex: () => hook.currentMatchIndex,
				switchToTokens: () => {
					setTokenized(true);
					setCodeContentVersion((v) => v + 1);
				},
			};

			return (
				<div ref={contentRef}>
					<div ref={codeRef}>
						<code>
							{tokenized ? (
								<>
									<span data-source-line="1">
										<span className="react-syntax-highlighter-line-number linenumber">1</span>
										<span>const</span>
										<span> x1 = 1;</span>
									</span>
									<span data-source-line="2">
										<span className="react-syntax-highlighter-line-number linenumber">2</span>
										<span>const</span>
										<span> y1 = x1 + 1;</span>
									</span>
								</>
							) : (
								<>
									<span data-source-line="1">
										<span className="react-syntax-highlighter-line-number linenumber">1</span>
										{'const x1 = 1;'}
									</span>
									<span data-source-line="2">
										<span className="react-syntax-highlighter-line-number linenumber">2</span>
										{'const y1 = x1 + 1;'}
									</span>
								</>
							)}
						</code>
					</div>
					<div ref={containerRef} />
				</div>
			);
		}

		render(<ReindexCodeHost />);

		// Search for "1" - must skip line-number gutter "1" and match only the 5 code occurrences.
		await act(async () => {
			ref.current!.setSearchQuery('1');
		});
		expect(ref.current!.getTotalMatches()).toBe(5);

		// Move to match index 2 before tokenization commits.
		await act(async () => {
			ref.current!.goToNextMatch();
		});
		await act(async () => {
			ref.current!.goToNextMatch();
		});
		expect(ref.current!.getCurrentMatchIndex()).toBe(2);
		const staleCurrentRange = fakeHighlightStore.get('search-current')?.ranges[0];

		// Replace plain text nodes with tokenized spans and bump codeContentVersion.
		await act(async () => {
			ref.current!.switchToTokens();
		});

		expect(ref.current!.getTotalMatches()).toBe(5);
		expect(ref.current!.getCurrentMatchIndex()).toBe(2);
		const freshRanges = fakeHighlightStore.get('search-results')?.ranges ?? [];
		const freshCurrent = fakeHighlightStore.get('search-current')?.ranges[0];
		expect(freshRanges).toHaveLength(5);
		expect(freshRanges.every((r) => r.startContainer.isConnected)).toBe(true);
		expect(freshCurrent).not.toBe(staleCurrentRange);
		expect(freshCurrent?.startContainer.isConnected).toBe(true);
	});
});

/**
 * Replace in the code editor. The hook computes the edits from the same
 * pattern that paints the matches and hands them to the editor in one
 * `replaceRanges` call, which is what makes Replace All a single undo step.
 */
describe('useFilePreviewSearch - replace (edit mode)', () => {
	interface ReplaceHandle {
		setSearchQuery: (q: string) => void;
		cycleSearchKind: () => void;
		replaceCurrent: (r: string) => boolean;
		replaceAll: (r: string) => number;
		canReplace: () => boolean;
		currentMatchIndex: () => number;
		content: () => string;
	}

	function makeEditor(apply: (next: (prev: string) => string) => void) {
		const replaceRanges = vi.fn((changes: { from: number; to: number; insert: string }[]) => {
			apply((prev) =>
				[...changes]
					.sort((a, b) => b.from - a.from)
					.reduce((text, c) => text.slice(0, c.from) + c.insert + text.slice(c.to), prev)
			);
		});
		const editor = {
			setSearchMatches: vi.fn(),
			setSelection: vi.fn(),
			replaceRanges,
		} as unknown as MarkdownEditorHandle;
		return { editor, replaceRanges, setSelection: editor.setSelection as ReturnType<typeof vi.fn> };
	}

	function renderReplaceHost(initial: string, opts: { markdownEditMode?: boolean } = {}) {
		const ref: { current: ReplaceHandle | undefined } = { current: undefined };
		let editorParts: ReturnType<typeof makeEditor> | undefined;

		function ReplaceHost() {
			const [content, setContent] = React.useState(initial);
			const containerRef = useRef<HTMLDivElement>(null);
			const codeRef = useRef<HTMLDivElement>(null);
			const contentRef = useRef<HTMLDivElement>(null);
			const editorRef = useRef<MarkdownEditorHandle | null>(null);
			if (!editorRef.current) {
				editorParts = makeEditor((next) => setContent(next));
				editorRef.current = editorParts.editor;
			}
			const hook = useFilePreviewSearch({
				codeContainerRef: codeRef,
				markdownContainerRef: containerRef,
				contentRef,
				editorRef,
				isMarkdown: false,
				isImage: false,
				isCsv: false,
				isJsonl: false,
				isJson: false,
				isEditableText: true,
				markdownEditMode: opts.markdownEditMode ?? true,
				editContent: content,
				fileContent: initial,
				searchMode: 'text',
				supportsLineSearch: true,
			});
			ref.current = {
				setSearchQuery: hook.setSearchQuery,
				cycleSearchKind: hook.cycleSearchKind,
				replaceCurrent: hook.replaceCurrent,
				replaceAll: hook.replaceAll,
				canReplace: () => hook.canReplace,
				currentMatchIndex: () => hook.currentMatchIndex,
				content: () => content,
			};
			return (
				<div>
					<div ref={contentRef} />
					<div ref={codeRef} />
					<div ref={containerRef} />
				</div>
			);
		}

		render(<ReplaceHost />);
		const handle = new Proxy({} as ReplaceHandle, {
			get: (_t, key: keyof ReplaceHandle) => ref.current![key],
		});
		return { handle, editor: editorParts! };
	}

	it('replaces every match in ONE editor call (one undo step)', async () => {
		const { handle, editor } = renderReplaceHost('foo bar Foo baz foo');
		await act(async () => handle.setSearchQuery('foo'));

		let replaced = 0;
		await act(async () => {
			replaced = handle.replaceAll('qux');
		});

		expect(replaced).toBe(3);
		expect(editor.replaceRanges).toHaveBeenCalledTimes(1);
		expect(handle.content()).toBe('qux bar qux baz qux');
	});

	it('replaces the current match and reveals the next one', async () => {
		const { handle, editor } = renderReplaceHost('a1 a2 a3');
		await act(async () => handle.setSearchQuery('a'));
		expect(handle.currentMatchIndex()).toBe(0);

		await act(async () => {
			handle.replaceCurrent('b');
		});

		expect(handle.content()).toBe('b1 a2 a3');
		// The index stays at 0, which now names "a2": selected and scrolled to.
		expect(editor.setSelection).toHaveBeenLastCalledWith(3, 4, true);
	});

	it('expands capture groups in regex mode', async () => {
		const { handle } = renderReplaceHost('key=value');
		await act(async () => handle.cycleSearchKind()); // text -> regex
		await act(async () => handle.setSearchQuery('(\\w+)=(\\w+)'));

		await act(async () => {
			handle.replaceAll('$2=$1');
		});

		expect(handle.content()).toBe('value=key');
	});

	it('treats a text-mode query and replacement literally', async () => {
		const { handle } = renderReplaceHost('a.b axb');
		await act(async () => handle.setSearchQuery('a.b'));

		await act(async () => {
			handle.replaceAll('$1');
		});

		expect(handle.content()).toBe('$1 axb');
	});

	it('cannot replace outside the editor, or in line mode', async () => {
		const preview = renderReplaceHost('foo', { markdownEditMode: false });
		await act(async () => preview.handle.setSearchQuery('foo'));
		expect(preview.handle.canReplace()).toBe(false);
		expect(preview.handle.replaceAll('x')).toBe(0);

		const editing = renderReplaceHost('foo');
		await act(async () => editing.handle.setSearchQuery('foo'));
		expect(editing.handle.canReplace()).toBe(true);
		await act(async () => editing.handle.cycleSearchKind()); // regex
		await act(async () => editing.handle.cycleSearchKind()); // line
		expect(editing.handle.canReplace()).toBe(false);
	});
});

describe('useFilePreviewSearch - Shiki code fence re-indexing in Rich Markdown', () => {
	interface MarkdownCodeHandle extends HostHandle {
		highlightCodeFence: () => void;
		dispatchHighlightEvent: () => void;
		getScrollToSpy: () => ReturnType<typeof vi.fn>;
	}

	function MarkdownShikiHost(props: {
		adapter?: FilePreviewSearchAdapter;
		expose: (h: MarkdownCodeHandle) => void;
	}) {
		const [highlighted, setHighlighted] = React.useState(false);
		const containerRef = useRef<HTMLDivElement>(null);
		const codeRef = useRef<HTMLDivElement>(null);
		const contentRef = useRef<HTMLDivElement>(null);
		const editorRef = useRef<MarkdownEditorHandle>(null);
		const fenceWrapperRef = useRef<HTMLDivElement>(null);
		const scrollToSpyRef = useRef(vi.fn());

		React.useEffect(() => {
			if (contentRef.current) {
				contentRef.current.scrollTo = scrollToSpyRef.current;
			}
		}, []);

		React.useLayoutEffect(() => {
			if (!highlighted) return;
			fenceWrapperRef.current?.dispatchEvent(
				new CustomEvent(SHIKI_HIGHLIGHTED_EVENT, { bubbles: true })
			);
		}, [highlighted]);

		const hook = useFilePreviewSearch({
			codeContainerRef: codeRef,
			markdownContainerRef: containerRef,
			contentRef,
			editorRef,
			isMarkdown: true,
			isReadableText: false,
			isImage: false,
			isCsv: false,
			isJsonl: false,
			isJson: false,
			isEditableText: false,
			markdownEditMode: false,
			editContent: '',
			fileContent: 'Before const answer\n```ts\nconst answer = 42;\n```\nAfter const answer',
			searchMode: 'text',
			searchAdapter: props.adapter,
		});

		props.expose({
			setSearchQuery: hook.setSearchQuery,
			goToNextMatch: hook.goToNextMatch,
			goToPrevMatch: hook.goToPrevMatch,
			getTotalMatches: () => hook.totalMatches,
			getCurrentMatchIndex: () => hook.currentMatchIndex,
			highlightCodeFence: () => setHighlighted(true),
			dispatchHighlightEvent: () => {
				fenceWrapperRef.current?.dispatchEvent(
					new CustomEvent(SHIKI_HIGHLIGHTED_EVENT, { bubbles: true })
				);
			},
			getScrollToSpy: () => scrollToSpyRef.current,
		});

		return (
			<div>
				<div ref={contentRef} style={{ height: 200, overflow: 'auto' }}>
					<div ref={containerRef}>
						<p>Before const answer</p>
						<div ref={fenceWrapperRef} className="relative" data-source-line="2">
							<div translate="no">
								<code className="language-typescript">
									{highlighted ? (
										<>
											<span style={{ color: '#c678dd' }}>const</span>
											<span style={{ color: '#e5c07b' }}> answer</span>
											<span style={{ color: '#abb2bf' }}> = </span>
											<span style={{ color: '#d19a66' }}>42</span>
											<span style={{ color: '#abb2bf' }}>;</span>
											{'\n'}
											<span style={{ color: '#c678dd' }}>const</span>
											<span style={{ color: '#e5c07b' }}> other</span>
											<span style={{ color: '#abb2bf' }}> = 1;</span>
										</>
									) : (
										'const answer = 42;\nconst other = 1;'
									)}
								</code>
							</div>
						</div>
						<p>After const answer</p>
					</div>
				</div>
				<div ref={codeRef} />
			</div>
		);
	}

	function renderMarkdownShikiHost(adapter?: FilePreviewSearchAdapter) {
		const ref: { current: MarkdownCodeHandle | undefined } = { current: undefined };
		const utils = render(
			<MarkdownShikiHost
				adapter={adapter}
				expose={(h) => {
					ref.current = h;
				}}
			/>
		);
		if (!ref.current) throw new Error('MarkdownShikiHost failed to expose handle');
		const handle: MarkdownCodeHandle = {
			setSearchQuery: (q) => ref.current!.setSearchQuery(q),
			goToNextMatch: () => ref.current!.goToNextMatch(),
			goToPrevMatch: () => ref.current!.goToPrevMatch(),
			getTotalMatches: () => ref.current!.getTotalMatches(),
			getCurrentMatchIndex: () => ref.current!.getCurrentMatchIndex(),
			highlightCodeFence: () => ref.current!.highlightCodeFence(),
			dispatchHighlightEvent: () => ref.current!.dispatchHighlightEvent(),
			getScrollToSpy: () => ref.current!.getScrollToSpy(),
		};
		return { ...utils, handle };
	}

	it('rebuilds connected ranges across Shiki token spans and preserves currentMatchIndex on SHIKI_HIGHLIGHTED_EVENT', async () => {
		const { handle } = renderMarkdownShikiHost();

		await act(async () => {
			handle.setSearchQuery('const answer');
		});
		expect(handle.getTotalMatches()).toBe(3);
		expect(handle.getCurrentMatchIndex()).toBe(0);

		// Navigate to match index 1 (inside the unhighlighted plain-text code fence).
		await act(async () => {
			handle.goToNextMatch();
		});
		expect(handle.getCurrentMatchIndex()).toBe(1);
		const staleCurrentRange = fakeHighlightStore.get('search-current')?.ranges[0];
		const staleStartNode = staleCurrentRange?.startContainer;
		expect(staleCurrentRange?.toString()).toBe('const answer');
		expect(staleStartNode?.isConnected).toBe(true);

		handle.getScrollToSpy().mockClear();

		// Commit Shiki token spans and dispatch the bubbling event.
		await act(async () => {
			handle.highlightCodeFence();
		});

		// The old text node was detached and the browser collapsed the stale Range
		// when React replaced the plain text node with Shiki token spans.
		expect(staleStartNode?.isConnected).toBe(false);
		expect(staleCurrentRange?.collapsed).toBe(true);

		// Count and selected match index must be preserved without yanking scroll.
		expect(handle.getTotalMatches()).toBe(3);
		expect(handle.getCurrentMatchIndex()).toBe(1);
		expect(handle.getScrollToSpy()).not.toHaveBeenCalled();

		// Both CSS Highlights must point to fresh, connected DOM Ranges, and
		// match #1 must span the two Shiki token <span> nodes (`const` + ` answer`).
		const freshAll = fakeHighlightStore.get('search-results')?.ranges ?? [];
		const freshCurrent = fakeHighlightStore.get('search-current')?.ranges[0];
		expect(freshAll).toHaveLength(3);
		expect(freshAll.every((r) => r.startContainer.isConnected && r.endContainer.isConnected)).toBe(
			true
		);
		expect(freshCurrent).toBe(freshAll[1]);
		expect(freshCurrent).not.toBe(staleCurrentRange);
		expect(freshCurrent?.collapsed).toBe(false);
		expect(freshCurrent?.startContainer).not.toBe(freshCurrent?.endContainer);
		expect(freshCurrent?.toString()).toBe('const answer');
	});

	it('removes the SHIKI_HIGHLIGHTED_EVENT listener when search is cleared', async () => {
		const { handle } = renderMarkdownShikiHost();

		await act(async () => {
			handle.setSearchQuery('const answer');
		});
		expect(fakeHighlightStore.has('search-results')).toBe(true);

		await act(async () => {
			handle.setSearchQuery('');
		});
		expect(fakeHighlightStore.has('search-results')).toBe(false);
		expect(fakeHighlightStore.has('search-current')).toBe(false);

		fakeHighlightsApi.set.mockClear();

		// Dispatching after search is inactive must be a no-op.
		await act(async () => {
			handle.dispatchHighlightEvent();
		});
		expect(fakeHighlightsApi.set).not.toHaveBeenCalled();
		expect(fakeHighlightStore.has('search-results')).toBe(false);
	});

	it('refreshes visible ranges for adapter-driven tiers without re-calling findHits or scrollToMatch', async () => {
		const hits: SearchHit[] = [
			{ sourceOffset: 0, length: 12, blockIndex: 0, offsetWithinBlock: 7 },
			{ sourceOffset: 26, length: 12, blockIndex: 1, offsetWithinBlock: 0 },
			{ sourceOffset: 56, length: 12, blockIndex: 2, offsetWithinBlock: 6 },
		];
		const findHits = vi.fn(() => hits);
		const adapter = makeAdapter([], findHits);
		const { handle } = renderMarkdownShikiHost(adapter);

		await act(async () => {
			handle.setSearchQuery('const answer');
		});
		expect(findHits).toHaveBeenCalledTimes(1);
		expect(adapter.scrollToMatch).toHaveBeenCalledTimes(1);

		// Commit Shiki token spans while adapter search is active.
		await act(async () => {
			handle.highlightCodeFence();
		});

		expect(findHits).toHaveBeenCalledTimes(1);
		expect(adapter.scrollToMatch).toHaveBeenCalledTimes(1);
		const freshAll = fakeHighlightStore.get('search-results')?.ranges ?? [];
		expect(freshAll).toHaveLength(3);
		expect(freshAll[1]?.toString()).toBe('const answer');
		expect(freshAll[1]?.startContainer.isConnected).toBe(true);
	});

	it('applies active Find match decorations when lazy editor mounts late (editorMountCount ticks)', async () => {
		const setSearchMatches = vi.fn();
		const scrollToLine = vi.fn();
		let attachEditor!: () => void;
		let getTotalMatches!: () => number;

		function LazyEditorFindHost() {
			const containerRef = useRef<HTMLDivElement>(null);
			const codeRef = useRef<HTMLDivElement>(null);
			const contentRef = useRef<HTMLDivElement>(null);
			const editorRef = useRef<MarkdownEditorHandle | null>(null);
			const [editorMountCount, setEditorMountCount] = React.useState(0);

			const hook = useFilePreviewSearch({
				codeContainerRef: codeRef,
				markdownContainerRef: containerRef,
				contentRef,
				editorRef,
				editorMountCount,
				isMarkdown: true,
				isImage: false,
				isCsv: false,
				isJsonl: false,
				isJson: false,
				isEditableText: true,
				markdownEditMode: true,
				editContent: 'alpha beta\nalpha gamma',
				fileContent: 'alpha beta\nalpha gamma',
				searchMode: 'text',
				supportsLineSearch: true,
				initialSearchQuery: 'alpha',
			});

			attachEditor = () => {
				editorRef.current = {
					setSearchMatches,
					scrollToLine,
					getScrollEl: () => null,
				} as unknown as MarkdownEditorHandle;
				setEditorMountCount((c) => c + 1);
			};
			getTotalMatches = () => hook.totalMatches;

			return (
				<div>
					<div ref={contentRef} />
					<div ref={codeRef} />
					<div ref={containerRef} />
				</div>
			);
		}

		render(<LazyEditorFindHost />);
		// Before lazy editor mounts, no decorations can be applied yet.
		expect(getTotalMatches()).toBe(0);
		expect(setSearchMatches).not.toHaveBeenCalled();

		// Simulate lazy MarkdownEditor finishing mount and bumping editorMountCount.
		await act(async () => {
			attachEditor();
		});

		expect(getTotalMatches()).toBe(2);
		expect(setSearchMatches).toHaveBeenCalledWith(
			[
				{ from: 0, to: 5 },
				{ from: 11, to: 16 },
			],
			0
		);
	});
});

describe('useFilePreviewSearch - scrollbar markers', () => {
	const hits: SearchHit[] = [
		{ sourceOffset: 0, length: 5, blockIndex: 0, offsetWithinBlock: 0 },
		{ sourceOffset: 12, length: 5, blockIndex: 1, offsetWithinBlock: 0 },
		{ sourceOffset: 24, length: 5, blockIndex: 2, offsetWithinBlock: 0 },
	];

	it('goToMatch makes a hit current and reveals it, even when it is current already', async () => {
		const adapter = makeAdapter(hits);
		const { handle } = renderHost({ adapter });
		await act(async () => {
			handle.setSearchQuery('hello');
		});
		const scrollToMatch = adapter.scrollToMatch as ReturnType<typeof vi.fn>;
		scrollToMatch.mockClear();

		await act(async () => {
			handle.goToMatch!(2);
		});
		expect(handle.getCurrentMatchIndex()).toBe(2);
		expect(scrollToMatch).toHaveBeenLastCalledWith(hits[2]);

		// The user scrolled away and clicked the same tick: it must scroll back.
		await act(async () => {
			handle.goToMatch!(2);
		});
		expect(scrollToMatch).toHaveBeenCalledTimes(2);
	});

	it('ignores an index outside the hits', async () => {
		const { handle } = renderHost({ adapter: makeAdapter(hits) });
		await act(async () => {
			handle.setSearchQuery('hello');
		});
		await act(async () => {
			handle.goToMatch!(7);
		});
		expect(handle.getCurrentMatchIndex()).toBe(0);
	});

	it('places Fast/Giant hits with the tier, and bumps the revision per recount', async () => {
		const adapter: FilePreviewSearchAdapter = {
			...makeAdapter(hits),
			hitScrollFractions: vi.fn((h: readonly SearchHit[]) => h.map((_, i) => i / 10)),
		};
		const { handle } = renderHost({ adapter });
		const before = handle.getMatchesRevision!();
		await act(async () => {
			handle.setSearchQuery('hello');
		});
		expect(handle.getMatchesRevision!()).toBeGreaterThan(before);
		expect(handle.measureMatchPositions!(document.createElement('div'))).toEqual([0, 0.1, 0.2]);
	});

	it('falls back to the source line share for a tier that cannot place hits', async () => {
		const { handle } = renderHost({
			adapter: makeAdapter(hits),
			fileContent: 'line one\nline two\nline three\nline four',
		});
		await act(async () => {
			handle.setSearchQuery('hello');
		});
		// Offsets 0, 12, 24 sit on lines 0, 1, 2 of 4.
		expect(handle.measureMatchPositions!(document.createElement('div'))).toEqual([0, 0.25, 0.5]);
	});
});
