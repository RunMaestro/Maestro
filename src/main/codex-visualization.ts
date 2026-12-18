/**
 * Codex `visualize` content references, rendered inline.
 *
 * Codex's bundled `visualize` plugin (OpenAI, `openai-bundled/visualize`) has
 * the model write an HTML FRAGMENT to disk and then emit
 * `U+E200 visualize U+E202 {"path": ...} U+E201` in its reply. The Codex app
 * wraps that fragment in the skill's own stylesheet, component kit, and host
 * bridge, and runs it in a sandboxed frame.
 *
 * This is the same wrapping, done the way the skill's `scripts/render.py` does
 * it: the assets are read from the user's OWN Codex install at render time,
 * never shipped with Maestro (they are OpenAI's, and they move with the plugin
 * version the model was prompted against). The result is registered as a
 * Concerto document on the `visualization` surface, which serves it under its
 * own scheme and a CSP built from the origins that same install's `render.py`
 * declares (`parseRenderPySources()`), so a plugin update that adds a host
 * cannot silently break every chart again.
 *
 * `exportCodexVisualization()` writes the same frame inside Codex's own
 * standalone shell, the page `render.py` exports, for "Open in browser".
 *
 * Local agents only. An SSH agent's fragment and its Codex install both live on
 * the remote host, and the renderer falls back to the file chip there.
 */

import { createHash } from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { resolveAgentAccountDir } from './agents/provider-account-dirs';
import {
	DEFAULT_CODEX_VISUALIZATION_SOURCES,
	buildCodexVisualizationCsp,
	buildCodexVisualizationStandaloneCsp,
	registerCodexVisualizationDocument,
	type CodexVisualizationSources,
} from './concerto-html';
import { isInitialized } from './stores/instances';
import { getSessionsStore } from './stores/getters';
import { logger } from './utils/logger';
import type {
	CodexVisualizationExportRequest,
	CodexVisualizationExportResult,
	CodexVisualizationFailure,
	CodexVisualizationLoadRequest,
	CodexVisualizationLoadResult,
} from '../shared/codexVisualization';

const LOG_CONTEXT = 'CodexVisualization';

/** Same cap as the skill's `render.py`; the skill tells the model about it. */
export const MAX_CODEX_VISUALIZATION_FRAGMENT_BYTES = 1_000_000;

const DOCUMENT_MARKUP = /<!doctype\s|<\s*(?:html|head|body)(?:\s|>)/i;
const FRAGMENT_PLACEHOLDER = '<!--__INLINE_VISUALIZATION_FRAGMENT__-->';
/** The trusted bootstrap element the standalone shell fills with saved widget state. */
const WIDGET_STATE_PLACEHOLDER = '__CODEX_VISUALIZATION_WIDGET_STATE__';
const VISUALIZE_PLUGIN_DIR = path.join('plugins', 'cache', 'openai-bundled', 'visualize');
const ASSETS_SUBDIR = path.join('skills', 'visualize', 'assets');
/** `render.py`, relative to the assets dir. */
const RENDER_SCRIPT = path.join('..', 'scripts', 'render.py');
/** Where an exported page goes when the caller names no file. */
const EXPORT_DIR_NAME = 'maestro-codex-visualizations';

export interface CodexVisualizationAssets {
	stylesheet: string;
	kit: string;
	hostBridge: string;
	/** Only needed by fragments that use `<viz-calendar>`. */
	calendar: string | null;
	/** Only needed by fragments that author a `<dash-sources>` element. */
	dashboardSources: string | null;
	/** Codex's own host page script; only the standalone export needs it. */
	standaloneShell: string | null;
	/** The origins this plugin version's `render.py` allows. */
	sources: CodexVisualizationSources;
}

/**
 * One CSP source token `render.py` may declare: `blob:`, `data:`, or a plain
 * https origin with an optional path. Anything else (a keyword, a wildcard, a
 * `;`, plain http) means the file is not what this parser expects, and the
 * built-in sources are used instead of a policy built from it.
 */
const SOURCE_TOKEN =
	/^(?:blob:|data:|https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?)$/;

/**
 * Read `_RESOURCE_SOURCES` and `_COMPONENT_SOURCE` out of `render.py`'s text,
 * or null when either is missing or holds a token `SOURCE_TOKEN` rejects.
 * The file is read, never run.
 */
export function parseRenderPySources(source: string): CodexVisualizationSources | null {
	const component = /^_COMPONENT_SOURCE\s*=\s*"([^"\n]+)"/m.exec(source)?.[1];
	const tuple = /^_RESOURCE_SOURCES\s*=\s*"\s"\.join\(\s*\(([\s\S]*?)\)\s*,?\s*\)/m.exec(
		source
	)?.[1];
	if (!component || tuple === undefined) return null;
	const resources = [...tuple.matchAll(/"([^"\n]*)"/g)].map((match) => match[1]);
	if (resources.length === 0 || !resources.every((token) => SOURCE_TOKEN.test(token))) return null;
	if (!component.startsWith('https://') || !component.endsWith('/')) return null;
	if (!SOURCE_TOKEN.test(component)) return null;
	return { resources, component };
}

const warnedSourceFallbacks = new Set<string>();

/**
 * The sources this plugin version's `render.py` declares, falling back to the
 * built-in copy (logged once per install) when the file is missing or no
 * longer parses.
 */
async function readVisualizeFrameSources(assetsDir: string): Promise<CodexVisualizationSources> {
	const scriptPath = path.join(assetsDir, RENDER_SCRIPT);
	const parsed = await fsp
		.readFile(scriptPath, 'utf8')
		.then(parseRenderPySources)
		.catch(() => null);
	if (parsed) return parsed;
	if (!warnedSourceFallbacks.has(scriptPath)) {
		warnedSourceFallbacks.add(scriptPath);
		logger.warn(
			`Could not read the allowed origins from ${scriptPath}; using the built-in list`,
			LOG_CONTEXT
		);
	}
	return DEFAULT_CODEX_VISUALIZATION_SOURCES;
}

/**
 * The widget modules a fragment may import itself, as `render.py` matches them.
 * A fragment that imports one registers its own pinned element, so the bundled
 * copy must step aside (calendar) or wait for it (dashboard sources).
 */
const CALENDAR_WIDGET_ENTRY =
	/https:\/\/persistent\.oaistatic\.com\/plugins\/visualize\/widgets\/[^/?#"'`\s]+\/(?:calendar|element)\.js(?:[?#][^"'`\s]*)?/;
const DASHBOARD_SOURCES_WIDGET_ENTRY =
	/https:\/\/(?:persistent\.oaistatic\.com|staging1pstatic\.blob\.core\.windows\.net\/persistent)\/plugins\/visualize\/widgets\/[^/?#"'`\s]+\/(?:sources|element)\.js(?:[?#][^"'`\s]*)?/;

/**
 * Whether the fragment imports `entry` as a module: a static `import`/`from`
 * specifier, a dynamic `import("...")`, or a `<script type="module" src>`.
 * `render.py` tokenizes the JavaScript to the same end; a quoted URL that is
 * none of these (a link, a plain string) does not count.
 */
export function importsVisualizeWidget(fragment: string, entry: RegExp): boolean {
	if (!fragment.includes('/plugins/visualize/widgets/')) return false;
	const url = `["'](?:${entry.source})["']`;
	return (
		new RegExp(`(?:\\bfrom|\\bimport)\\s*${url}`).test(fragment) ||
		new RegExp(`(?<![.\\w$])import\\s*\\(\\s*${url}\\s*[),]`).test(fragment) ||
		new RegExp(
			`<script\\b(?=[^>]*\\btype\\s*=\\s*["']?module\\b)[^>]*\\bsrc\\s*=\\s*${url}`,
			'i'
		).test(fragment)
	);
}

/** The bundled `<viz-calendar>`, only when the fragment uses it and brings no copy of its own. */
function calendarScript(fragment: string, assets: CodexVisualizationAssets): string {
	if (!assets.calendar || !/\bviz-calendar(?![-\w])/i.test(fragment)) return '';
	if (importsVisualizeWidget(fragment, CALENDAR_WIDGET_ENTRY)) return '';
	return inlineScript(assets.calendar);
}

/**
 * The bundled inspector for an authored `<dash-sources>` element. When the
 * fragment pins its own Widgets module, that module registers first and the
 * bundled copy waits for DOMContentLoaded, as `render.py` does.
 */
function dashboardSourcesScript(fragment: string, assets: CodexVisualizationAssets): string {
	if (!assets.dashboardSources || !/<dash-sources(?=[\s/>])/i.test(fragment)) return '';
	const source = importsVisualizeWidget(fragment, DASHBOARD_SOURCES_WIDGET_ENTRY)
		? `document.addEventListener('DOMContentLoaded', () => {\n${assets.dashboardSources}\n}, {once: true});`
		: assets.dashboardSources;
	return inlineScript(source);
}

function compareVersions(a: string, b: string): number {
	const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
	const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** The newest installed visualize plugin's asset dir under one Codex home. */
export async function findVisualizeAssetsDir(codexHome: string): Promise<string | null> {
	const pluginRoot = path.join(codexHome, VISUALIZE_PLUGIN_DIR);
	let versions: string[];
	try {
		versions = await fsp.readdir(pluginRoot);
	} catch {
		return null;
	}
	for (const version of versions.sort(compareVersions).reverse()) {
		const dir = path.join(pluginRoot, version, ASSETS_SUBDIR);
		try {
			await fsp.access(path.join(dir, 'visualize.css'));
			return dir;
		} catch {
			// Partially extracted or a different layout; try the next version.
		}
	}
	return null;
}

export async function readVisualizeAssets(dir: string): Promise<CodexVisualizationAssets> {
	const read = (name: string) => fsp.readFile(path.join(dir, name), 'utf8');
	const [stylesheet, kit, hostBridge, calendar, dashboardSources, standaloneShell, sources] =
		await Promise.all([
			read('visualize.css'),
			read('visualize.html'),
			read('standalone-host-bridge.js'),
			read('calendar.js').catch(() => null),
			read('dashboard-sources.js').catch(() => null),
			read('standalone-shell.js').catch(() => null),
			readVisualizeFrameSources(dir),
		]);
	return { stylesheet, kit, hostBridge, calendar, dashboardSources, standaloneShell, sources };
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

/** A script body that cannot close its own `<script>` element early. */
function inlineScript(source: string): string {
	return `<script>${source.replace(/<\/script/gi, '<\\/script')}</script>`;
}

/** `dropdown-hints.html` -> `Dropdown Hints`, as `render.py` titles it. */
export function defaultVisualizationTitle(fragmentPath: string): string {
	const stem = path.basename(fragmentPath, path.extname(fragmentPath));
	const words = stem.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean);
	return (
		words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ') ||
		'Visualization'
	);
}

/**
 * The inner frame document `render.py` builds. `widgetState` is the body of the
 * bootstrap element the bridge reads its starting globals from; `metaCsp`, when
 * set, is written into the document for a host that serves no CSP header.
 *
 * Every substitution uses a function replacer: a fragment is agent-authored
 * and full of `$`, and a string replacer would expand `$&` and `$'` inside it.
 */
function buildFrameDocument(
	fragment: string,
	title: string,
	assets: CodexVisualizationAssets,
	options: { widgetState: string; metaCsp?: string }
): string {
	const preamble = calendarScript(fragment, assets) + dashboardSourcesScript(fragment, assets);
	const body = assets.kit.replace(FRAGMENT_PLACEHOLDER, () => preamble + fragment);
	return [
		'<!doctype html>',
		'<html lang="en" data-visualize-standalone>',
		'<head>',
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		'<meta name="referrer" content="no-referrer">',
		...(options.metaCsp
			? [`<meta http-equiv="Content-Security-Policy" content="${escapeHtml(options.metaCsp)}">`]
			: []),
		`<title>${escapeHtml(title)}</title>`,
		`<style>${assets.stylesheet.replace(/<\/style/gi, '<\\/style')}\nhtml>body{padding:0}</style>`,
		'</head>',
		'<body>',
		`<script type="application/json" id="codex-visualization-widget-state">${options.widgetState}</script>`,
		inlineScript(assets.hostBridge),
		body,
		'</body>',
		'</html>',
		'',
	].join('\n');
}

/**
 * The frame document for the inline renderer. Maestro's renderer IS the shell,
 * so it answers the bridge's MessageChannel itself; the CSP travels as a
 * response header. Widget state is reported as non-persistent, which the
 * bridge treats as a normal mode rather than an error.
 */
export function buildCodexVisualizationDocument(
	fragment: string,
	title: string,
	assets: CodexVisualizationAssets
): string {
	const widgetState = JSON.stringify({ widgetState: null, statePersistence: 'none' }).replace(
		/</g,
		'\\u003c'
	);
	return buildFrameDocument(fragment, title, assets, { widgetState });
}

/**
 * The standalone page `render.py` exports: Codex's own shell (its
 * `standalone-shell.js`) hosting the frame from a sandboxed srcdoc, each with
 * its `<meta>` policy, so the page runs in any browser opened from a file.
 * The shell keeps widget state in that browser's storage and fills it into the
 * frame through the placeholder it looks for.
 */
export function buildCodexVisualizationStandaloneDocument(
	fragment: string,
	title: string,
	assets: CodexVisualizationAssets
): string {
	if (!assets.standaloneShell) {
		throw new Error("Codex's visualize plugin has no standalone shell to open the page with");
	}
	const csp = buildCodexVisualizationStandaloneCsp(assets.sources);
	const frame = buildFrameDocument(fragment, title, assets, {
		widgetState: WIDGET_STATE_PLACEHOLDER,
		metaCsp: csp.frame,
	});
	const documentTitle = escapeHtml(title);
	return [
		'<!doctype html>',
		'<html lang="en" data-visualize-standalone>',
		'<head>',
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		'<meta name="referrer" content="no-referrer">',
		`<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp.shell)}">`,
		`<title>${documentTitle}</title>`,
		'<style>:root{color-scheme:light dark;background:light-dark(rgb(255 255 255), rgb(24 24 24))}html,body{margin:0}body{box-sizing:border-box;padding:1rem;background:inherit}iframe{display:block;width:100%;height:calc(100vh - 2rem);margin:0 auto;border:0}</style>',
		'</head>',
		'<body>',
		`<iframe id="codex-visualization" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${documentTitle}" data-srcdoc="${escapeHtml(frame)}"></iframe>`,
		inlineScript(assets.standaloneShell),
		'</body>',
		'</html>',
		'',
	].join('\n');
}

/** Read a fragment under the same rules `render.py` enforces. */
async function readFragment(fragmentPath: string): Promise<string> {
	const stat = await fsp.lstat(fragmentPath);
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error('The visualization path is not a regular file');
	}
	if (stat.size > MAX_CODEX_VISUALIZATION_FRAGMENT_BYTES) {
		throw new Error('The visualization exceeds the 1 MB size limit');
	}
	const fragment = await fsp.readFile(fragmentPath, 'utf8');
	if (DOCUMENT_MARKUP.test(fragment)) {
		throw new Error('The visualization is a complete HTML document, not a fragment');
	}
	return fragment;
}

function storedSession(sessionId: string | undefined): Record<string, unknown> | undefined {
	if (!sessionId || !isInitialized()) return undefined;
	const sessions = getSessionsStore().get('sessions', []) as Array<Record<string, unknown>>;
	return sessions.find((s) => s?.id === sessionId);
}

/** The agent's own CODEX_HOME first, then the default, deduplicated. */
function candidateCodexHomes(sessionId: string | undefined): string[] {
	const homes = new Set<string>();
	const own = sessionId ? resolveAgentAccountDir(sessionId) : undefined;
	if (own) homes.add(own);
	homes.add(path.join(os.homedir(), '.codex'));
	return [...homes];
}

type VisualizationFailure = { ok: false; reason: CodexVisualizationFailure; message: string };

interface PreparedVisualization {
	ok: true;
	fragmentPath: string;
	fragment: string;
	title: string;
	assets: CodexVisualizationAssets;
}

/**
 * Everything both renderings need, checked once: the fragment read under
 * `render.py`'s rules and the assets of the newest plugin in the agent's own
 * CODEX_HOME. An SSH agent's fragment and plugin live on the remote host.
 */
async function prepareCodexVisualization(
	request: CodexVisualizationLoadRequest
): Promise<PreparedVisualization | VisualizationFailure> {
	const { sessionId, path: fragmentPath, title } = request;
	if (typeof fragmentPath !== 'string' || !path.isAbsolute(fragmentPath)) {
		return { ok: false, reason: 'invalid', message: 'The visualization path is not absolute' };
	}
	const session = storedSession(sessionId);
	const ssh = session?.sessionSshRemoteConfig as { enabled?: boolean } | undefined;
	if (ssh?.enabled) {
		return {
			ok: false,
			reason: 'remote',
			message: 'Visualizations from agents on an SSH remote are not rendered inline',
		};
	}

	let assetsDir: string | null = null;
	for (const home of candidateCodexHomes(sessionId)) {
		assetsDir = await findVisualizeAssetsDir(home);
		if (assetsDir) break;
	}
	if (!assetsDir) {
		return {
			ok: false,
			reason: 'no-runtime',
			message: "Codex's visualize plugin was not found in this agent's CODEX_HOME",
		};
	}

	let fragment: string;
	try {
		fragment = await readFragment(fragmentPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {
			ok: false,
			reason: code === 'ENOENT' ? 'not-found' : 'invalid',
			message:
				code === 'ENOENT'
					? 'The visualization file no longer exists'
					: String((error as Error).message),
		};
	}

	return {
		ok: true,
		fragmentPath,
		fragment,
		title: title?.trim() || defaultVisualizationTitle(fragmentPath),
		assets: await readVisualizeAssets(assetsDir),
	};
}

/** Keyed by path so every message pointing at one file shares a document. */
function fragmentKey(fragmentPath: string): string {
	return createHash('sha256').update(fragmentPath).digest('hex').slice(0, 32);
}

export async function loadCodexVisualization(
	request: CodexVisualizationLoadRequest
): Promise<CodexVisualizationLoadResult> {
	const prepared = await prepareCodexVisualization(request);
	if (!prepared.ok) return prepared;
	const html = buildCodexVisualizationDocument(prepared.fragment, prepared.title, prepared.assets);
	const id = fragmentKey(prepared.fragmentPath);
	const revision = registerCodexVisualizationDocument(
		id,
		html,
		buildCodexVisualizationCsp(prepared.assets.sources)
	);
	return { ok: true, id, revision };
}

/**
 * Where a page is written when the caller names no file: one stable file per
 * fragment path, so opening it again replaces the page and the browser keeps
 * the widget state it saved under that address.
 */
export function defaultCodexVisualizationExportPath(fragmentPath: string): string {
	const stem = path.basename(fragmentPath, path.extname(fragmentPath)) || 'visualization';
	return path.join(
		os.tmpdir(),
		EXPORT_DIR_NAME,
		`${stem}-${fragmentKey(fragmentPath).slice(0, 8)}.html`
	);
}

/**
 * Write the visualization as a standalone page and, when asked, hand it to
 * `openPath` (Electron's `shell.openPath`: resolves to an error message, empty
 * on success). The one implementation behind the frame's "Open in browser"
 * button and `maestro-cli open-visualization`.
 */
/**
 * Make the default export directory ours alone. On Linux `os.tmpdir()` is the
 * shared `/tmp` and the file names are predictable, so another user could
 * pre-create the directory or plant a symlink in it to read the page or have
 * Maestro write through it. Returns why it refused, or null.
 */
async function claimPrivateExportDir(dir: string): Promise<string | null> {
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	const stat = await fsp.lstat(dir);
	if (!stat.isDirectory()) return `${dir} is not a directory`;
	if (typeof process.getuid === 'function') {
		if (stat.uid !== process.getuid()) return `${dir} belongs to another user`;
		if ((stat.mode & 0o077) !== 0) await fsp.chmod(dir, 0o700);
	}
	return null;
}

export async function exportCodexVisualization(
	request: CodexVisualizationExportRequest,
	openPath?: (target: string) => Promise<string>
): Promise<CodexVisualizationExportResult> {
	const { outputPath, open } = request;
	if (
		outputPath !== undefined &&
		(typeof outputPath !== 'string' || !path.isAbsolute(outputPath))
	) {
		return { ok: false, reason: 'invalid', message: 'The output path is not absolute' };
	}
	const prepared = await prepareCodexVisualization(request);
	if (!prepared.ok) return prepared;
	if (!prepared.assets.standaloneShell) {
		return {
			ok: false,
			reason: 'no-runtime',
			message: "This version of Codex's visualize plugin has no standalone shell",
		};
	}
	const html = buildCodexVisualizationStandaloneDocument(
		prepared.fragment,
		prepared.title,
		prepared.assets
	);
	const target = outputPath ?? defaultCodexVisualizationExportPath(prepared.fragmentPath);
	if (outputPath === undefined) {
		const refusal = await claimPrivateExportDir(path.dirname(target));
		if (refusal) return { ok: false, reason: 'invalid', message: refusal };
	} else {
		await fsp.mkdir(path.dirname(target), { recursive: true });
	}
	// Replace rather than write through: unlinking a planted symlink removes the
	// link, and `wx` refuses anything that reappears before the write.
	await fsp.rm(target, { force: true });
	await fsp.writeFile(target, html, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
	if (!open || !openPath) return { ok: true, path: target, opened: false };
	const openError = await openPath(target);
	return openError
		? { ok: true, path: target, opened: false, openError }
		: { ok: true, path: target, opened: true };
}
