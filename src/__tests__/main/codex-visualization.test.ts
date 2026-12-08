import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	home: '',
	accountDir: undefined as string | undefined,
	sessions: [] as Array<Record<string, unknown>>,
	/** Where the module under test sees os.tmpdir(); unset means the real one. */
	tmp: undefined as string | undefined,
}));

vi.mock('os', async (importOriginal) => {
	const actual = await importOriginal<typeof import('os')>();
	const homedir = () => state.home;
	const tmpdir = () => state.tmp ?? actual.tmpdir();
	return { ...actual, homedir, tmpdir, default: { ...actual, homedir, tmpdir } };
});
vi.mock('../../main/agents/provider-account-dirs', () => ({
	resolveAgentAccountDir: () => state.accountDir,
}));
vi.mock('../../main/stores/instances', () => ({ isInitialized: () => true }));
vi.mock('../../main/stores/getters', () => ({
	getSessionsStore: () => ({ get: () => state.sessions }),
}));
vi.mock('../../main/utils/logger', () => ({
	logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import {
	buildCodexVisualizationDocument,
	buildCodexVisualizationStandaloneDocument,
	defaultCodexVisualizationExportPath,
	defaultVisualizationTitle,
	exportCodexVisualization,
	findVisualizeAssetsDir,
	importsVisualizeWidget,
	loadCodexVisualization,
	parseRenderPySources,
} from '../../main/codex-visualization';
import {
	DEFAULT_CODEX_VISUALIZATION_SOURCES,
	clearConcertoHtmlDocumentsForTests,
	concertoHtmlResponseHeaders,
	getConcertoHtmlDocumentBody,
	CODEX_VISUALIZATION_CSP,
} from '../../main/concerto-html';
import { logger } from '../../main/utils/logger';

const ASSETS = {
	stylesheet: '.kit{color:red}',
	kit: '<div class="kit"><!--__INLINE_VISUALIZATION_FRAGMENT__--></div><script>kit()</script>',
	hostBridge: 'bridge("</script>")',
	calendar: 'calendar()',
	dashboardSources: 'dashSources()',
	standaloneShell: 'shell()',
	sources: DEFAULT_CODEX_VISUALIZATION_SOURCES,
};

/** The two declarations `render.py` carries, in its own formatting. */
function renderPy(resources: string[], component: string): string {
	return [
		'_FRAGMENT_PLACEHOLDER = "<!--__INLINE_VISUALIZATION_FRAGMENT__-->"',
		`_COMPONENT_SOURCE = "${component}"`,
		'_RESOURCE_SOURCES = " ".join(',
		'    (',
		...resources.map((r) => `        "${r}",`),
		'    ),',
		')',
		'_FRAME_CSP = "; ".join(("default-src \'none\'",))',
	].join('\n');
}

const EXTRA_CDN = 'https://cdn.example.org';
const COMPONENT = 'https://persistent.oaistatic.com/plugins/visualize/';

const CALENDAR_WIDGET =
	'https://persistent.oaistatic.com/plugins/visualize/widgets/1.0.0/calendar.js';
const SOURCES_WIDGET =
	'https://persistent.oaistatic.com/plugins/visualize/widgets/1.0.0/sources.js';

function writeAssets(
	codexHome: string,
	version: string,
	extras: { renderPy?: string | null; shell?: boolean } = {}
): string {
	const dir = path.join(
		codexHome,
		'plugins',
		'cache',
		'openai-bundled',
		'visualize',
		version,
		'skills',
		'visualize',
		'assets'
	);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'visualize.css'), ASSETS.stylesheet);
	fs.writeFileSync(path.join(dir, 'visualize.html'), ASSETS.kit);
	fs.writeFileSync(path.join(dir, 'standalone-host-bridge.js'), ASSETS.hostBridge);
	fs.writeFileSync(path.join(dir, 'calendar.js'), ASSETS.calendar);
	fs.writeFileSync(path.join(dir, 'dashboard-sources.js'), ASSETS.dashboardSources);
	if (extras.shell !== false) {
		fs.writeFileSync(path.join(dir, 'standalone-shell.js'), ASSETS.standaloneShell);
	}
	const renderSource =
		extras.renderPy === undefined
			? renderPy([...DEFAULT_CODEX_VISUALIZATION_SOURCES.resources, EXTRA_CDN], COMPONENT)
			: extras.renderPy;
	if (renderSource !== null) {
		const scripts = path.join(dir, '..', 'scripts');
		fs.mkdirSync(scripts, { recursive: true });
		fs.writeFileSync(path.join(scripts, 'render.py'), renderSource);
	}
	return dir;
}

describe('parseRenderPySources', () => {
	it("reads render.py's resource tuple and component source", () => {
		expect(parseRenderPySources(renderPy(['blob:', 'https://unpkg.com'], COMPONENT))).toEqual({
			resources: ['blob:', 'https://unpkg.com'],
			component: COMPONENT,
		});
	});

	it('refuses anything a policy should not be built from', () => {
		for (const bad of ["'unsafe-inline'", '*', 'http://cdn.example.org', 'https://a.com; x']) {
			expect(parseRenderPySources(renderPy(['blob:', bad], COMPONENT))).toBeNull();
		}
		expect(
			parseRenderPySources(renderPy(['blob:'], 'https://cdn.example.org/no-slash'))
		).toBeNull();
		expect(parseRenderPySources(renderPy([], COMPONENT))).toBeNull();
		expect(parseRenderPySources('print("not the file we know")')).toBeNull();
	});
});

describe('buildCodexVisualizationStandaloneDocument', () => {
	it("wraps the frame in Codex's shell, each with its own meta policy", () => {
		const html = buildCodexVisualizationStandaloneDocument('<p id="x">"hi"</p>', 'Chart', ASSETS);
		expect(html).toContain('<script>shell()</script>');
		expect(html).toContain('<iframe id="codex-visualization" sandbox="allow-scripts"');
		// The shell may host the srcdoc frame; the frame may not nest another.
		expect(html).toMatch(
			/<meta http-equiv="Content-Security-Policy" content="[^"]*frame-src 'self'/
		);
		const srcdoc = /data-srcdoc="([^"]*)"/.exec(html)?.[1] ?? '';
		expect(srcdoc).toContain('&lt;p id=&quot;x&quot;&gt;&quot;hi&quot;&lt;/p&gt;');
		expect(srcdoc).toContain("frame-src 'none'");
		// The shell fills saved widget state into this exact element.
		expect(srcdoc).toContain(
			'id=&quot;codex-visualization-widget-state&quot;&gt;__CODEX_VISUALIZATION_WIDGET_STATE__&lt;/script&gt;'
		);
		// A meta policy cannot sandbox; the frame attribute does.
		expect(html).not.toContain('sandbox allow-scripts');
	});

	it('refuses to build without the shell', () => {
		expect(() =>
			buildCodexVisualizationStandaloneDocument('', 'T', { ...ASSETS, standaloneShell: null })
		).toThrow(/standalone shell/);
	});
});

describe('buildCodexVisualizationDocument', () => {
	it('places the fragment in the kit and reports non-persistent widget state', () => {
		const html = buildCodexVisualizationDocument('<p id="x">hi</p>', 'Chart', ASSETS);
		expect(html).toContain('<div class="kit"><p id="x">hi</p></div>');
		expect(html).toContain('<title>Chart</title>');
		expect(html).toContain('{"widgetState":null,"statePersistence":"none"}');
		expect(html).toContain('<style>.kit{color:red}');
	});

	it('cannot be broken out of by a script body or a $ pattern in the fragment', () => {
		const html = buildCodexVisualizationDocument("<p>$& $' $1</p>", 'T', ASSETS);
		expect(html).toContain("<p>$& $' $1</p>");
		expect(html).toContain('bridge("<\\/script>")');
	});

	it('includes the calendar element only when the fragment uses it', () => {
		expect(buildCodexVisualizationDocument('<p></p>', 'T', ASSETS)).not.toContain('calendar()');
		expect(buildCodexVisualizationDocument('<viz-calendar></viz-calendar>', 'T', ASSETS)).toContain(
			'calendar()'
		);
		// A longer element name is not the calendar.
		expect(
			buildCodexVisualizationDocument('<viz-calendar-strip></viz-calendar-strip>', 'T', ASSETS)
		).not.toContain('calendar()');
	});

	it('leaves the calendar to a fragment that imports its own pinned widget', () => {
		const pinned = `<viz-calendar></viz-calendar><script type="module">import "${CALENDAR_WIDGET}";</script>`;
		expect(buildCodexVisualizationDocument(pinned, 'T', ASSETS)).not.toContain('calendar()');
		// A link to the module is not an import.
		const linked = `<viz-calendar></viz-calendar><a href="${CALENDAR_WIDGET}">source</a>`;
		expect(buildCodexVisualizationDocument(linked, 'T', ASSETS)).toContain('calendar()');
	});

	it('installs the dashboard sources inspector only for a <dash-sources> element', () => {
		expect(buildCodexVisualizationDocument('<p>dash-sources</p>', 'T', ASSETS)).not.toContain(
			'dashSources()'
		);
		const html = buildCodexVisualizationDocument('<dash-sources></dash-sources>', 'T', ASSETS);
		expect(html).toContain('<script>dashSources()</script>');
	});

	it('defers the bundled inspector behind a pinned Widgets module', () => {
		const html = buildCodexVisualizationDocument(
			`<dash-sources></dash-sources><script type="module" src="${SOURCES_WIDGET}"></script>`,
			'T',
			ASSETS
		);
		expect(html).toContain("document.addEventListener('DOMContentLoaded', () => {\ndashSources()");
	});

	it('escapes the title', () => {
		expect(buildCodexVisualizationDocument('', '<b>&', ASSETS)).toContain(
			'<title>&lt;b&gt;&amp;</title>'
		);
	});
});

describe('importsVisualizeWidget', () => {
	const entry =
		/https:\/\/persistent\.oaistatic\.com\/plugins\/visualize\/widgets\/[^/]+\/calendar\.js/;

	it('counts static, dynamic and script-src module imports', () => {
		expect(importsVisualizeWidget(`import { x } from "${CALENDAR_WIDGET}";`, entry)).toBe(true);
		expect(importsVisualizeWidget(`import '${CALENDAR_WIDGET}';`, entry)).toBe(true);
		expect(importsVisualizeWidget(`await import("${CALENDAR_WIDGET}")`, entry)).toBe(true);
		expect(
			importsVisualizeWidget(`<script src="${CALENDAR_WIDGET}" type="module"></script>`, entry)
		).toBe(true);
	});

	it('ignores links, plain strings, classic scripts and method calls named import', () => {
		expect(importsVisualizeWidget(`const u = "${CALENDAR_WIDGET}";`, entry)).toBe(false);
		expect(importsVisualizeWidget(`<script src="${CALENDAR_WIDGET}"></script>`, entry)).toBe(false);
		expect(importsVisualizeWidget(`loader.import("${CALENDAR_WIDGET}")`, entry)).toBe(false);
	});
});

describe('defaultVisualizationTitle', () => {
	it('titles a file the way render.py does', () => {
		expect(defaultVisualizationTitle('/a/dropdown-hints.html')).toBe('Dropdown Hints');
		expect(defaultVisualizationTitle('/a/my_chart.html')).toBe('My Chart');
	});
});

describe('loadCodexVisualization', () => {
	let root: string;
	let fragment: string;

	beforeEach(() => {
		clearConcertoHtmlDocumentsForTests();
		root = fs.mkdtempSync(path.join(tmpdir(), 'codex-viz-'));
		state.home = path.join(root, 'home');
		state.accountDir = path.join(root, 'codex-account');
		state.sessions = [{ id: 'agent-1', toolType: 'codex' }];
		fragment = path.join(root, 'chart.html');
		fs.writeFileSync(fragment, '<div id="chart">bars</div>');
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("picks the newest plugin version in the agent's own CODEX_HOME", async () => {
		writeAssets(state.accountDir!, '1.0.9');
		const newest = writeAssets(state.accountDir!, '1.0.46');
		expect(await findVisualizeAssetsDir(state.accountDir!)).toBe(newest);
	});

	it('registers the built document and returns its id and revision', async () => {
		writeAssets(state.accountDir!, '1.0.46');
		const result = await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const body = getConcertoHtmlDocumentBody('visualization', result.id);
		expect(body).toContain('<div id="chart">bars</div>');
		expect(body).toContain('<title>Chart</title>');

		const again = await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		expect(again).toEqual(result);
	});

	it('serves the document under the origins the installed render.py declares', async () => {
		writeAssets(state.accountDir!, '1.0.46');
		const result = await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		if (!result.ok) throw new Error(result.message);
		const csp = concertoHtmlResponseHeaders('visualization', result.id)['content-security-policy'];
		expect(csp).toContain(EXTRA_CDN);
		expect(csp).toContain('sandbox allow-scripts');
		expect(csp).not.toBe(CODEX_VISUALIZATION_CSP);
	});

	it('falls back to the built-in origins, once logged, when render.py does not parse', async () => {
		vi.mocked(logger.warn).mockClear();
		writeAssets(state.accountDir!, '1.0.46', { renderPy: 'garbage' });
		const first = await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		if (!first.ok) throw new Error(first.message);
		expect(concertoHtmlResponseHeaders('visualization', first.id)['content-security-policy']).toBe(
			CODEX_VISUALIZATION_CSP
		);
		expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
	});

	it('gives the frame a new revision when the policy changes under the same HTML', async () => {
		const dir = writeAssets(state.accountDir!, '1.0.46');
		const before = await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		fs.writeFileSync(
			path.join(dir, '..', 'scripts', 'render.py'),
			renderPy(['blob:', 'https://cdn.example.net'], COMPONENT)
		);
		const after = await loadCodexVisualization({ sessionId: 'agent-1', path: fragment });
		if (!before.ok || !after.ok) throw new Error('load failed');
		expect(after.revision).toBeGreaterThan(before.revision);
	});

	it('falls back to the default Codex home', async () => {
		writeAssets(path.join(state.home, '.codex'), '1.0.46');
		state.accountDir = undefined;
		expect((await loadCodexVisualization({ path: fragment })).ok).toBe(true);
	});

	it('refuses an SSH agent', async () => {
		writeAssets(state.accountDir!, '1.0.46');
		state.sessions = [
			{ id: 'agent-1', toolType: 'codex', sessionSshRemoteConfig: { enabled: true } },
		];
		expect(await loadCodexVisualization({ sessionId: 'agent-1', path: fragment })).toMatchObject({
			ok: false,
			reason: 'remote',
		});
	});

	it('reports a missing plugin, a missing file, and a full document', async () => {
		expect(await loadCodexVisualization({ sessionId: 'agent-1', path: fragment })).toMatchObject({
			ok: false,
			reason: 'no-runtime',
		});

		writeAssets(state.accountDir!, '1.0.46');
		expect(
			await loadCodexVisualization({ sessionId: 'agent-1', path: path.join(root, 'gone.html') })
		).toMatchObject({ ok: false, reason: 'not-found' });

		fs.writeFileSync(fragment, '<!doctype html><html><body></body></html>');
		expect(await loadCodexVisualization({ sessionId: 'agent-1', path: fragment })).toMatchObject({
			ok: false,
			reason: 'invalid',
		});

		expect(await loadCodexVisualization({ path: 'relative.html' })).toMatchObject({
			ok: false,
			reason: 'invalid',
		});
	});
});

describe('exportCodexVisualization', () => {
	let root: string;
	let fragment: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(tmpdir(), 'codex-viz-export-'));
		state.home = path.join(root, 'home');
		state.accountDir = path.join(root, 'codex-account');
		state.sessions = [{ id: 'agent-1', toolType: 'codex' }];
		fragment = path.join(root, 'ledger.html');
		fs.writeFileSync(fragment, '<div id="chart">bars</div>');
		// Default exports land under this test's own root, never the real tmpdir.
		state.tmp = path.join(root, 'tmp');
	});

	afterEach(() => {
		state.tmp = undefined;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('writes the standalone page where asked and opens it', async () => {
		writeAssets(state.accountDir!, '1.0.46');
		const output = path.join(root, 'out', 'page.html');
		const opener = vi.fn().mockResolvedValue('');
		const result = await exportCodexVisualization(
			{ sessionId: 'agent-1', path: fragment, outputPath: output, open: true },
			opener
		);
		expect(result).toEqual({ ok: true, path: output, opened: true });
		expect(opener).toHaveBeenCalledWith(output);
		const html = fs.readFileSync(output, 'utf8');
		expect(html).toContain('<script>shell()</script>');
		expect(html).toContain('<title>Ledger</title>');
		expect(html).toContain(EXTRA_CDN);
	});

	it('writes one stable temp file per fragment, and only opens when asked', async () => {
		writeAssets(state.accountDir!, '1.0.46');
		const opener = vi.fn();
		const result = await exportCodexVisualization({ sessionId: 'agent-1', path: fragment }, opener);
		const expected = defaultCodexVisualizationExportPath(fragment);
		expect(result).toEqual({ ok: true, path: expected, opened: false });
		expect(path.basename(expected)).toMatch(/^ledger-[0-9a-f]{8}\.html$/);
		expect(defaultCodexVisualizationExportPath(fragment)).toBe(expected);
		expect(opener).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === 'win32')(
		'keeps the default export private: 0700 directory, 0600 page',
		async () => {
			writeAssets(state.accountDir!, '1.0.46');
			const dir = path.dirname(defaultCodexVisualizationExportPath(fragment));
			fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
			fs.chmodSync(dir, 0o777);
			const result = await exportCodexVisualization({ sessionId: 'agent-1', path: fragment });
			if (!result.ok) throw new Error(result.message);
			expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
			expect(fs.statSync(result.path).mode & 0o777).toBe(0o600);
		}
	);

	it.skipIf(process.platform === 'win32')(
		'replaces a planted symlink instead of writing through it',
		async () => {
			writeAssets(state.accountDir!, '1.0.46');
			const victim = path.join(root, 'victim.txt');
			fs.writeFileSync(victim, 'untouched');
			const target = defaultCodexVisualizationExportPath(fragment);
			fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
			fs.symlinkSync(victim, target);
			const result = await exportCodexVisualization({ sessionId: 'agent-1', path: fragment });
			expect(result.ok).toBe(true);
			expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
			expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
		}
	);

	it.skipIf(process.platform === 'win32')(
		'refuses a default export directory that is a symlink',
		async () => {
			writeAssets(state.accountDir!, '1.0.46');
			const elsewhere = path.join(root, 'elsewhere');
			fs.mkdirSync(elsewhere);
			const dir = path.dirname(defaultCodexVisualizationExportPath(fragment));
			fs.mkdirSync(path.dirname(dir), { recursive: true });
			fs.symlinkSync(elsewhere, dir);
			expect(
				await exportCodexVisualization({ sessionId: 'agent-1', path: fragment })
			).toMatchObject({ ok: false, reason: 'invalid' });
			expect(fs.readdirSync(elsewhere)).toEqual([]);
		}
	);

	it('reports a browser that would not open, with the page still written', async () => {
		writeAssets(state.accountDir!, '1.0.46');
		const output = path.join(root, 'page.html');
		const result = await exportCodexVisualization(
			{ sessionId: 'agent-1', path: fragment, outputPath: output, open: true },
			vi.fn().mockResolvedValue('No application knows how to open it')
		);
		expect(result).toEqual({
			ok: true,
			path: output,
			opened: false,
			openError: 'No application knows how to open it',
		});
		expect(fs.existsSync(output)).toBe(true);
	});

	it('refuses a relative output, an SSH agent, and a plugin without the shell', async () => {
		writeAssets(state.accountDir!, '1.0.46', { shell: false });
		expect(
			await exportCodexVisualization({ path: fragment, outputPath: 'page.html' })
		).toMatchObject({ ok: false, reason: 'invalid' });
		expect(await exportCodexVisualization({ sessionId: 'agent-1', path: fragment })).toMatchObject({
			ok: false,
			reason: 'no-runtime',
		});
		state.sessions = [
			{ id: 'agent-1', toolType: 'codex', sessionSshRemoteConfig: { enabled: true } },
		];
		expect(await exportCodexVisualization({ sessionId: 'agent-1', path: fragment })).toMatchObject({
			ok: false,
			reason: 'remote',
		});
	});
});
