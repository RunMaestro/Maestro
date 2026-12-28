import { describe, it, expect, beforeEach } from 'vitest';
import {
	DARK_THEME,
	LIGHT_THEME,
	ensureLanguage,
	getBundledLanguageEntries,
	getBundledLanguageIds,
	getHighlighter,
	resolveCanonicalLanguageId,
	resolveLanguage,
	resolveLanguageSync,
	themeNameForMode,
	__resetForTests,
} from '../../../../renderer/utils/shiki/highlighterManager';
import {
	highlightCodeToTokenLines,
	readCachedTokenLines,
	__getTokenCacheStatsForTests,
	__resetTokenCacheForTests,
} from '../../../../renderer/utils/shiki/tokenize';

const REAL_LANGUAGE_SAMPLES: ReadonlyArray<{ lang: string; code: string }> = [
	{ lang: 'javascript', code: 'const greet = (name) => `Hello ${name}`;' },
	{ lang: 'typescript', code: 'export interface User { id: number; name: string; }' },
	{ lang: 'tsx', code: 'export const Button = () => <button type="button">OK</button>;' },
	{ lang: 'python', code: 'def fib(n: int) -> int:\n    return n if n <= 1 else fib(n - 1)' },
	{ lang: 'rust', code: 'pub fn add(a: i32, b: i32) -> i32 { a + b }' },
	{ lang: 'go', code: 'package main\nfunc main() { println("hi") }' },
	{ lang: 'bash', code: 'if [ -f "README.md" ]; then echo "found"; fi' },
	{ lang: 'json', code: '{"name": "maestro", "count": 42, "ok": true}' },
	{ lang: 'yaml', code: 'server:\n  port: 8080\n  enabled: true' },
	{ lang: 'sql', code: 'SELECT id, name FROM users WHERE active = 1 ORDER BY id DESC;' },
	{ lang: 'css', code: '.panel { display: flex; color: #ff00aa; }' },
	{ lang: 'html', code: '<div class="card"><h1>Title</h1></div>' },
	{ lang: 'diff', code: '--- a/file.ts\n+++ b/file.ts\n-const a = 1;\n+const a = 2;' },
	{ lang: 'markdown', code: '# Heading\n\nSome **bold** and `code` text.' },
	{ lang: 'c', code: '#include <stdio.h>\nint main(void) { return 0; }' },
	{ lang: 'cpp', code: '#include <vector>\nstd::vector<int> nums = {1, 2, 3};' },
	{ lang: 'java', code: 'public class Main { public static void main(String[] args) {} }' },
	{ lang: 'powershell', code: '$items = Get-ChildItem -Path . | Where-Object { $_.Length -gt 0 }' },
];

describe('shiki/core highlighterManager (real JS regex engine)', () => {
	beforeEach(() => {
		__resetTokenCacheForTests();
	});

	it('maps theme modes to github-light and github-dark', () => {
		expect(themeNameForMode('light')).toBe(LIGHT_THEME);
		expect(themeNameForMode('dark')).toBe(DARK_THEME);
		expect(themeNameForMode('vibe')).toBe(DARK_THEME);
	});

	it('resolves curated aliases and returns null for unknown languages', async () => {
		expect(resolveLanguageSync('ts')).toBe('typescript');
		expect(resolveLanguageSync('py')).toBe('python');
		expect(resolveLanguageSync('sh')).toBe('bash');
		expect(resolveLanguageSync('')).toBe('text');
		expect(resolveLanguageSync('plaintext')).toBe('text');

		await expect(resolveLanguage('c++')).resolves.toBe('cpp');
		await expect(resolveLanguage('cs')).resolves.toBe('csharp');
		await expect(resolveLanguage('rs')).resolves.toBe('rust');
		await expect(resolveLanguage('ps1')).resolves.toBe('powershell');
		await expect(resolveLanguage('tf')).resolves.toBe('terraform');
		await expect(resolveLanguage('protobuf')).resolves.toBe('proto');
		await expect(resolveLanguage('makefile')).resolves.toBe('make');
		await expect(resolveLanguage('vim')).resolves.toBe('viml');
		await expect(resolveLanguage('batch')).resolves.toBe('bat');
		await expect(resolveLanguage('dotenv')).resolves.toBe('dotenv');
		await expect(resolveLanguage('env')).resolves.toBe('dotenv');
		await expect(resolveLanguage('ini')).resolves.toBe('ini');
		await expect(resolveLanguage('unknown-exotic-lang')).resolves.toBeNull();

		expect(resolveCanonicalLanguageId('c++')).toBe('cpp');
		expect(resolveCanonicalLanguageId('rs')).toBe('rust');
		expect(resolveCanonicalLanguageId('env')).toBe('dotenv');
		expect(resolveCanonicalLanguageId('unknown-exotic-lang')).toBeNull();
	});

	it('exposes curated language ids and sorted entries without full shiki bundle', async () => {
		const ids = await getBundledLanguageIds();
		expect(ids.has('typescript')).toBe(true);
		expect(ids.has('rust')).toBe(true);
		expect(ids.has('cpp')).toBe(true);
		// Esoteric grammars dropped from the curated bundle stay absent.
		expect(ids.has('emacs-lisp')).toBe(false);

		const entries = await getBundledLanguageEntries();
		expect(entries.length).toBeGreaterThanOrEqual(50);
		for (let i = 1; i < entries.length; i++) {
			expect(entries[i - 1].name.localeCompare(entries[i].name)).toBeLessThanOrEqual(0);
		}
	});

	it('highlights all core developer languages accurately with JS regex engine', async () => {
		const hl = await getHighlighter();
		for (const { lang, code } of REAL_LANGUAGE_SAMPLES) {
			const loaded = await ensureLanguage(hl, lang);
			expect(loaded, `ensureLanguage(${lang})`).toBe(lang);

			const htmlDark = hl.codeToHtml(code, { lang: loaded!, theme: DARK_THEME });
			expect(htmlDark, `codeToHtml(${lang}) dark`).toContain('<pre class="shiki');
			expect(htmlDark, `codeToHtml(${lang}) dark color spans`).toContain('style="color:');

			const htmlLight = hl.codeToHtml(code, { lang: loaded!, theme: LIGHT_THEME });
			expect(htmlLight, `codeToHtml(${lang}) light`).toContain('github-light');
		}
	}, 30_000);

	it('handles unknown languages and plain text gracefully', async () => {
		const hl = await getHighlighter();
		await expect(ensureLanguage(hl, 'totally-unknown-xyz')).resolves.toBeNull();
		await expect(ensureLanguage(hl, 'text')).resolves.toBe('text');
		await expect(ensureLanguage(hl, 'plaintext')).resolves.toBe('text');
	});

	it('deduplicates concurrent ensureLanguage calls for the same language', async () => {
		__resetForTests();
		const hl = await getHighlighter();
		const [first, second, third] = await Promise.all([
			ensureLanguage(hl, 'zig'),
			ensureLanguage(hl, 'zig'),
			ensureLanguage(hl, 'zig'),
		]);
		expect(first).toBe('zig');
		expect(second).toBe('zig');
		expect(third).toBe('zig');
	});

	it('caches tokenized lines in the bounded LRU cache and serves synchronous hits', async () => {
		const code = 'const total: number = 1 + 2;';
		expect(readCachedTokenLines('dark', 'ts', code)).toBeNull();

		const lines = await highlightCodeToTokenLines(code, 'ts', 'dark', 'test');
		expect(lines).not.toBeNull();
		expect(lines!.length).toBe(1);
		expect(lines![0].some((t) => Boolean(t.color))).toBe(true);
		expect(__getTokenCacheStatsForTests().entries).toBe(1);

		const syncHit = readCachedTokenLines('dark', 'typescript', code);
		expect(syncHit).toBe(lines);
	});

	it('serves synchronous token cache hits for curated aliases like c++ and cpp', async () => {
		const code = 'std::vector<int> values = {1, 2, 3};';
		expect(readCachedTokenLines('dark', 'c++', code)).toBeNull();
		expect(readCachedTokenLines('dark', 'cpp', code)).toBeNull();

		const linesFromAlias = await highlightCodeToTokenLines(code, 'c++', 'dark', 'test');
		expect(linesFromAlias).not.toBeNull();
		expect(readCachedTokenLines('dark', 'c++', code)).toBe(linesFromAlias);
		expect(readCachedTokenLines('dark', 'cpp', code)).toBe(linesFromAlias);

		__resetTokenCacheForTests();
		const linesFromCanonical = await highlightCodeToTokenLines(code, 'cpp', 'light', 'test');
		expect(linesFromCanonical).not.toBeNull();
		expect(readCachedTokenLines('light', 'c++', code)).toBe(linesFromCanonical);
		expect(readCachedTokenLines('light', 'cxx', code)).toBe(linesFromCanonical);
	});

	it('highlights dotenv with the dedicated dotenv grammar including ${HOME} interpolation', async () => {
		const code = 'API_URL="https://example.com/${HOME}/bin"\n# comment\nPORT=8080';
		const lines = await highlightCodeToTokenLines(code, 'dotenv', 'dark', 'test');
		expect(lines).not.toBeNull();
		expect(lines!.length).toBe(3);

		const firstLine = lines![0];
		const stringToken = firstLine.find((t) => t.content.includes('https://example.com/'));
		const interpVarToken = firstLine.find((t) => t.content === 'HOME');
		const interpOpenToken = firstLine.find((t) => t.content === '${');
		expect(stringToken?.color).toBeTruthy();
		expect(interpVarToken?.color).toBeTruthy();
		expect(interpOpenToken?.color).toBeTruthy();
		// Dedicated dotenv grammar tokenizes ${HOME} distinctly from the surrounding string.
		expect(interpVarToken?.color).not.toBe(stringToken?.color);
		expect(interpOpenToken?.color).not.toBe(stringToken?.color);

		// Alias `env` resolves to the same cached dotenv tokens synchronously.
		expect(readCachedTokenLines('dark', 'env', code)).toBe(lines);
	});
});
