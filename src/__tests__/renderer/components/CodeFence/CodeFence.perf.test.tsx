import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import {
	CodeFence,
	HIGHLIGHT_STREAM_DEBOUNCE_MS,
	HIGHLIGHT_CACHE_MAX_BYTES,
	__resetHighlightCacheForTests,
	__getHighlightCacheStatsForTests,
} from '../../../../renderer/components/CodeFence/CodeFence';
import {
	PRELOADED_LANGUAGES,
	resolveLanguageSync,
	__resetForTests,
} from '../../../../renderer/utils/shiki/highlighterManager';
import { mockTheme } from '../../../helpers/mockTheme';

const { codeToHtmlSpy, createHighlighterSpy } = vi.hoisted(() => {
	const codeToHtmlSpy = vi.fn((code: string, opts: { lang: string }) => {
		return `<pre class="shiki"><code class="language-${opts.lang}">HL:${code}</code></pre>`;
	});
	const createHighlighterSpy = vi.fn(async () => ({
		codeToHtml: codeToHtmlSpy,
		getLoadedLanguages: () => [...PRELOADED_LANGUAGES],
		loadLanguage: vi.fn(async () => {}),
	}));
	return { codeToHtmlSpy, createHighlighterSpy };
});

vi.mock('shiki/core', () => ({
	createHighlighterCore: createHighlighterSpy,
}));

vi.mock('shiki/engine/javascript', () => ({
	createJavaScriptRegexEngine: vi.fn(() => ({})),
}));

vi.mock('../../../../renderer/utils/shiki/curatedLanguages', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../renderer/utils/shiki/curatedLanguages')>();
	return {
		...actual,
		loadCuratedTheme: vi.fn(async () => ({})),
		loadCuratedLanguage: vi.fn(async () => []),
	};
});

vi.mock('../../../../renderer/utils/shiki/languageDetect', () => ({
	detectLanguage: vi.fn(async () => null),
}));

async function flushMicrotasks() {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	});
}

describe('CodeFence & Shiki performance optimizations', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		__resetForTests();
		__resetHighlightCacheForTests();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('trims PRELOADED_LANGUAGES to 8 core languages while keeping common aliases synchronous', () => {
		expect(PRELOADED_LANGUAGES).toEqual([
			'javascript',
			'typescript',
			'tsx',
			'json',
			'bash',
			'python',
			'markdown',
			'diff',
		]);
		expect(resolveLanguageSync('sh')).toBe('bash');
		expect(resolveLanguageSync('shell')).toBe('bash');
		expect(resolveLanguageSync('md')).toBe('markdown');
		expect(resolveLanguageSync('yml')).toBe('yaml');
		expect(resolveLanguageSync('ts')).toBe('typescript');
	});

	it('preserves synchronous cache-hit fast path on mount without calling codeToHtml again', async () => {
		const onCopy = vi.fn();
		const first = render(
			<CodeFence language="ts" code="const a = 1;" theme={mockTheme} onCopy={onCopy} />
		);
		await flushMicrotasks();

		expect(codeToHtmlSpy).toHaveBeenCalledTimes(1);
		expect(first.container.querySelector('.shiki-host')?.innerHTML).toContain('HL:const a = 1;');
		expect(__getHighlightCacheStatsForTests().entries).toBe(1);
		first.unmount();

		codeToHtmlSpy.mockClear();

		// Second mount with same code renders highlighted synchronously from cache
		const second = render(
			<CodeFence language="ts" code="const a = 1;" theme={mockTheme} onCopy={onCopy} />
		);
		expect(second.container.querySelector('.shiki-host')?.innerHTML).toContain('HL:const a = 1;');
		await flushMicrotasks();
		expect(codeToHtmlSpy).not.toHaveBeenCalled();
		second.unmount();
	});

	it('debounces streaming code changes by 180ms trailing and never caches unsettled prefixes', async () => {
		const onCopy = vi.fn();
		const view = render(
			<CodeFence language="ts" code="const x = 1;" theme={mockTheme} onCopy={onCopy} />
		);
		await flushMicrotasks();
		expect(codeToHtmlSpy).toHaveBeenCalledTimes(1);
		expect(__getHighlightCacheStatsForTests().entries).toBe(1);

		// Stream multiple chunks within 180ms window
		view.rerender(
			<CodeFence language="ts" code={'const x = 1;\nconst y'} theme={mockTheme} onCopy={onCopy} />
		);
		act(() => {
			vi.advanceTimersByTime(60);
		});
		view.rerender(
			<CodeFence
				language="ts"
				code={'const x = 1;\nconst y = 2;'}
				theme={mockTheme}
				onCopy={onCopy}
			/>
		);
		act(() => {
			vi.advanceTimersByTime(HIGHLIGHT_STREAM_DEBOUNCE_MS - 1);
		});

		// Neither streaming prefix invoked codeToHtml or polluted the cache
		expect(codeToHtmlSpy).toHaveBeenCalledTimes(1);
		expect(__getHighlightCacheStatsForTests().entries).toBe(1);
		// Live code text is still immediately visible in plain fallback while unsettled
		expect(view.container.querySelector('pre code')?.textContent).toBe(
			'const x = 1;\nconst y = 2;'
		);

		// Once 180ms trailing settles, highlights ONCE and caches the settled snippet
		act(() => {
			vi.advanceTimersByTime(1);
		});
		await flushMicrotasks();

		expect(codeToHtmlSpy).toHaveBeenCalledTimes(2);
		expect(codeToHtmlSpy).toHaveBeenLastCalledWith('const x = 1;\nconst y = 2;', {
			lang: 'typescript',
			theme: 'github-dark',
		});
		expect(__getHighlightCacheStatsForTests().entries).toBe(2);
		expect(view.container.querySelector('.shiki-host')?.innerHTML).toContain(
			'HL:const x = 1;\nconst y = 2;'
		);
	});

	it('enforces the 12 MB byte cap on highlightedCodeCache alongside the 256-entry limit', async () => {
		// Return ~2 MB of HTML per highlight (1M UTF-16 chars * 2 bytes = 2 MB)
		const bigHtmlChunk = 'x'.repeat(1_000_000);
		codeToHtmlSpy.mockImplementation(
			(code: string) => `<pre class="shiki"><code>${code}:${bigHtmlChunk}</code></pre>`
		);

		const onCopy = vi.fn();
		// Insert 8 distinct fences (~16 MB total) -> must evict oldest to stay <= 12 MB
		for (let i = 0; i < 8; i++) {
			const view = render(
				<CodeFence language="ts" code={`const v = ${i};`} theme={mockTheme} onCopy={onCopy} />
			);
			await flushMicrotasks();
			view.unmount();
		}

		const stats = __getHighlightCacheStatsForTests();
		expect(stats.bytes).toBeLessThanOrEqual(HIGHLIGHT_CACHE_MAX_BYTES);
		expect(stats.entries).toBeLessThanOrEqual(6);
		expect(stats.entries).toBeGreaterThan(0);
	});
});
