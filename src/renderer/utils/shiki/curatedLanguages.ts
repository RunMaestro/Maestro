/**
 * Curated Shiki language & theme registry with explicit per-module dynamic imports.
 *
 * Why curated instead of `import('shiki')`:
 *   Shiki's full bundle statically references all ~250+ grammars (~15 MB), ~60 themes,
 *   and the 608 KB Oniguruma WASM engine. Vite/Rolldown must emit every referenced
 *   grammar and theme into BOTH `dist/renderer/assets` and `dist/web-desktop/assets`.
 *   Listing explicit dynamic imports for the two themes Maestro maps (`github-light`,
 *   `github-dark`) and the ~60 real developer languages keeps every grammar lazy-loaded
 *   on demand while eliminating ~200 esoteric grammars (e.g. 762 KB `emacs-lisp`),
 *   58 unused themes, and the Oniguruma WASM binary.
 */

import type { LanguageRegistration, ThemeRegistrationAny } from 'shiki/core';

export type CuratedThemeName = 'github-light' | 'github-dark';

export interface CuratedLanguageMetadata {
	id: string;
	name: string;
	aliases: readonly string[];
}

export interface CuratedLanguageSpec extends CuratedLanguageMetadata {
	load: () => Promise<unknown>;
}

/**
 * Unwrap CJS/ESM default-export interop wrappers produced by Vite/Rolldown
 * dynamic imports so Shiki always receives the raw theme or grammar value.
 */
function unwrapDefault<T>(mod: unknown): T {
	if (typeof mod === 'object' && mod !== null && 'default' in mod) {
		return (mod as { default: T }).default;
	}
	return mod as T;
}

/** Explicit dynamic-import loaders for ONLY the themes Maestro maps. */
const CURATED_THEME_LOADERS: Record<CuratedThemeName, () => Promise<unknown>> = {
	'github-light': () => import('shiki/themes/github-light.mjs'),
	'github-dark': () => import('shiki/themes/github-dark.mjs'),
};

export async function loadCuratedTheme(name: CuratedThemeName): Promise<ThemeRegistrationAny> {
	const mod = await CURATED_THEME_LOADERS[name]();
	return unwrapDefault<ThemeRegistrationAny>(mod);
}

/**
 * Curated developer languages with canonical ids, display names, aliases, and
 * explicit dynamic-import loaders so Rolldown emits one lazy chunk per grammar.
 */
export const CURATED_LANGUAGES: readonly CuratedLanguageSpec[] = [
	{
		id: 'astro',
		name: 'Astro',
		aliases: [],
		load: () => import('shiki/langs/astro.mjs'),
	},
	{
		id: 'bash',
		name: 'Shell',
		aliases: ['sh', 'shell', 'zsh', 'shellscript', 'console', 'terminal'],
		load: () => import('shiki/langs/shellscript.mjs'),
	},
	{
		id: 'bat',
		name: 'Batch File',
		aliases: ['batch', 'cmd'],
		load: () => import('shiki/langs/bat.mjs'),
	},
	{
		id: 'c',
		name: 'C',
		aliases: ['h'],
		load: () => import('shiki/langs/c.mjs'),
	},
	{
		id: 'cpp',
		name: 'C++',
		aliases: ['c++', 'cc', 'cxx', 'hpp'],
		load: () => import('shiki/langs/cpp.mjs'),
	},
	{
		id: 'csharp',
		name: 'C#',
		aliases: ['c#', 'cs'],
		load: () => import('shiki/langs/csharp.mjs'),
	},
	{
		id: 'css',
		name: 'CSS',
		aliases: [],
		load: () => import('shiki/langs/css.mjs'),
	},
	{
		id: 'csv',
		name: 'CSV',
		aliases: ['tsv'],
		load: () => import('shiki/langs/csv.mjs'),
	},
	{
		id: 'dart',
		name: 'Dart',
		aliases: [],
		load: () => import('shiki/langs/dart.mjs'),
	},
	{
		id: 'diff',
		name: 'Diff',
		aliases: ['patch'],
		load: () => import('shiki/langs/diff.mjs'),
	},
	{
		id: 'docker',
		name: 'Dockerfile',
		aliases: ['dockerfile'],
		load: () => import('shiki/langs/docker.mjs'),
	},
	{
		id: 'dotenv',
		name: 'dotEnv',
		aliases: ['env'],
		load: () => import('shiki/langs/dotenv.mjs'),
	},
	{
		id: 'elixir',
		name: 'Elixir',
		aliases: [],
		load: () => import('shiki/langs/elixir.mjs'),
	},
	{
		id: 'erlang',
		name: 'Erlang',
		aliases: ['erl'],
		load: () => import('shiki/langs/erlang.mjs'),
	},
	{
		id: 'go',
		name: 'Go',
		aliases: ['golang'],
		load: () => import('shiki/langs/go.mjs'),
	},
	{
		id: 'graphql',
		name: 'GraphQL',
		aliases: ['gql'],
		load: () => import('shiki/langs/graphql.mjs'),
	},
	{
		id: 'groovy',
		name: 'Groovy',
		aliases: [],
		load: () => import('shiki/langs/groovy.mjs'),
	},
	{
		id: 'haskell',
		name: 'Haskell',
		aliases: ['hs'],
		load: () => import('shiki/langs/haskell.mjs'),
	},
	{
		id: 'hcl',
		name: 'HashiCorp HCL',
		aliases: [],
		load: () => import('shiki/langs/hcl.mjs'),
	},
	{
		id: 'html',
		name: 'HTML',
		aliases: [],
		load: () => import('shiki/langs/html.mjs'),
	},
	{
		id: 'ini',
		name: 'INI',
		aliases: ['properties', 'conf'],
		load: () => import('shiki/langs/ini.mjs'),
	},
	{
		id: 'java',
		name: 'Java',
		aliases: [],
		load: () => import('shiki/langs/java.mjs'),
	},
	{
		id: 'javascript',
		name: 'JavaScript',
		aliases: ['js', 'cjs', 'mjs'],
		load: () => import('shiki/langs/javascript.mjs'),
	},
	{
		id: 'json',
		name: 'JSON',
		aliases: [],
		load: () => import('shiki/langs/json.mjs'),
	},
	{
		id: 'jsonc',
		name: 'JSON with Comments',
		aliases: [],
		load: () => import('shiki/langs/jsonc.mjs'),
	},
	{
		id: 'jsonl',
		name: 'JSON Lines',
		aliases: ['ndjson'],
		load: () => import('shiki/langs/jsonl.mjs'),
	},
	{
		id: 'jsx',
		name: 'JSX',
		aliases: [],
		load: () => import('shiki/langs/jsx.mjs'),
	},
	{
		id: 'kotlin',
		name: 'Kotlin',
		aliases: ['kt', 'kts'],
		load: () => import('shiki/langs/kotlin.mjs'),
	},
	{
		id: 'less',
		name: 'Less',
		aliases: [],
		load: () => import('shiki/langs/less.mjs'),
	},
	{
		id: 'lua',
		name: 'Lua',
		aliases: [],
		load: () => import('shiki/langs/lua.mjs'),
	},
	{
		id: 'make',
		name: 'Makefile',
		aliases: ['makefile'],
		load: () => import('shiki/langs/make.mjs'),
	},
	{
		id: 'markdown',
		name: 'Markdown',
		aliases: ['md'],
		load: () => import('shiki/langs/markdown.mjs'),
	},
	{
		id: 'mdx',
		name: 'MDX',
		aliases: [],
		load: () => import('shiki/langs/mdx.mjs'),
	},
	{
		id: 'nginx',
		name: 'Nginx',
		aliases: [],
		load: () => import('shiki/langs/nginx.mjs'),
	},
	{
		id: 'nix',
		name: 'Nix',
		aliases: [],
		load: () => import('shiki/langs/nix.mjs'),
	},
	{
		id: 'ocaml',
		name: 'OCaml',
		aliases: [],
		load: () => import('shiki/langs/ocaml.mjs'),
	},
	{
		id: 'perl',
		name: 'Perl',
		aliases: [],
		load: () => import('shiki/langs/perl.mjs'),
	},
	{
		id: 'php',
		name: 'PHP',
		aliases: [],
		load: () => import('shiki/langs/php.mjs'),
	},
	{
		id: 'powershell',
		name: 'PowerShell',
		aliases: ['ps', 'ps1'],
		load: () => import('shiki/langs/powershell.mjs'),
	},
	{
		id: 'prisma',
		name: 'Prisma',
		aliases: [],
		load: () => import('shiki/langs/prisma.mjs'),
	},
	{
		id: 'proto',
		name: 'Protocol Buffer 3',
		aliases: ['protobuf'],
		load: () => import('shiki/langs/proto.mjs'),
	},
	{
		id: 'python',
		name: 'Python',
		aliases: ['py'],
		load: () => import('shiki/langs/python.mjs'),
	},
	{
		id: 'r',
		name: 'R',
		aliases: [],
		load: () => import('shiki/langs/r.mjs'),
	},
	{
		id: 'regexp',
		name: 'RegExp',
		aliases: ['regex'],
		load: () => import('shiki/langs/regexp.mjs'),
	},
	{
		id: 'ruby',
		name: 'Ruby',
		aliases: ['rb'],
		load: () => import('shiki/langs/ruby.mjs'),
	},
	{
		id: 'rust',
		name: 'Rust',
		aliases: ['rs'],
		load: () => import('shiki/langs/rust.mjs'),
	},
	{
		id: 'scala',
		name: 'Scala',
		aliases: [],
		load: () => import('shiki/langs/scala.mjs'),
	},
	{
		id: 'scss',
		name: 'SCSS',
		aliases: [],
		load: () => import('shiki/langs/scss.mjs'),
	},
	{
		id: 'sql',
		name: 'SQL',
		aliases: [],
		load: () => import('shiki/langs/sql.mjs'),
	},
	{
		id: 'svelte',
		name: 'Svelte',
		aliases: [],
		load: () => import('shiki/langs/svelte.mjs'),
	},
	{
		id: 'swift',
		name: 'Swift',
		aliases: [],
		load: () => import('shiki/langs/swift.mjs'),
	},
	{
		id: 'terraform',
		name: 'Terraform',
		aliases: ['tf', 'tfvars'],
		load: () => import('shiki/langs/terraform.mjs'),
	},
	{
		id: 'toml',
		name: 'TOML',
		aliases: [],
		load: () => import('shiki/langs/toml.mjs'),
	},
	{
		id: 'tsx',
		name: 'TSX',
		aliases: [],
		load: () => import('shiki/langs/tsx.mjs'),
	},
	{
		id: 'typescript',
		name: 'TypeScript',
		aliases: ['ts', 'cts', 'mts'],
		load: () => import('shiki/langs/typescript.mjs'),
	},
	{
		id: 'viml',
		name: 'Vim Script',
		aliases: ['vim', 'vimscript'],
		load: () => import('shiki/langs/viml.mjs'),
	},
	{
		id: 'vue',
		name: 'Vue',
		aliases: [],
		load: () => import('shiki/langs/vue.mjs'),
	},
	{
		id: 'xml',
		name: 'XML',
		aliases: ['svg'],
		load: () => import('shiki/langs/xml.mjs'),
	},
	{
		id: 'yaml',
		name: 'YAML',
		aliases: ['yml'],
		load: () => import('shiki/langs/yaml.mjs'),
	},
	{
		id: 'zig',
		name: 'Zig',
		aliases: [],
		load: () => import('shiki/langs/zig.mjs'),
	},
];

export const CURATED_LANGUAGE_MAP: ReadonlyMap<string, CuratedLanguageSpec> = new Map(
	CURATED_LANGUAGES.map((spec) => [spec.id, spec])
);

export const CURATED_LANGUAGE_IDS: ReadonlySet<string> = new Set(
	CURATED_LANGUAGES.map((spec) => spec.id)
);

export const CURATED_ALIAS_MAP: ReadonlyMap<string, string> = (() => {
	const map = new Map<string, string>();
	for (const spec of CURATED_LANGUAGES) {
		map.set(spec.id.toLowerCase(), spec.id);
		for (const alias of spec.aliases) {
			map.set(alias.toLowerCase(), spec.id);
		}
	}
	return map;
})();

export const CURATED_LANGUAGE_ENTRIES: readonly {
	id: string;
	name: string;
	aliases: string[];
}[] = [...CURATED_LANGUAGES]
	.map((spec) => ({
		id: spec.id,
		name: spec.name,
		aliases: [...spec.aliases],
	}))
	.sort((a, b) => a.name.localeCompare(b.name));

export async function loadCuratedLanguage(
	id: string
): Promise<LanguageRegistration | LanguageRegistration[] | null> {
	const spec = CURATED_LANGUAGE_MAP.get(id);
	if (!spec) return null;
	const mod = await spec.load();
	return unwrapDefault<LanguageRegistration | LanguageRegistration[]>(mod);
}
