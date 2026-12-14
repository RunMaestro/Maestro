import { vi } from 'vitest';

export const DEFAULT_SHIKI_LANGUAGES = [
	'javascript',
	'typescript',
	'tsx',
	'jsx',
	'json',
	'python',
	'bash',
	'shell',
	'sh',
	'html',
	'css',
	'scss',
	'markdown',
	'md',
	'yaml',
	'yml',
	'rust',
	'go',
	'java',
	'c',
	'cpp',
	'sql',
	'xml',
] as const;

export interface ShikiMockOptions {
	/** Prefix prepended inside mocked highlighted code output (defaults to `'HL:'`). */
	prefix?: string;
	languages?: readonly string[];
}

export function createShikiMock(options: ShikiMockOptions = {}) {
	const prefix = options.prefix ?? 'HL:';
	const loaded = new Set<string>(options.languages ?? DEFAULT_SHIKI_LANGUAGES);
	return {
		createHighlighter: vi.fn(async () => ({
			codeToHtml: (code: string, opts: { lang: string }) =>
				`<pre class="shiki"><code class="language-${opts.lang}">${prefix}${code}</code></pre>`,
			getLoadedLanguages: () => Array.from(loaded),
			loadLanguage: async (lang: string) => {
				loaded.add(lang);
			},
		})),
		bundledLanguagesInfo: [],
		bundledLanguagesAlias: {},
	};
}
