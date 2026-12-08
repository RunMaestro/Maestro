/**
 * Main-process registry and protocol response for interactive Concerto HTML.
 * Documents stay in memory and are served under a dedicated scheme so their
 * own restrictive CSP can permit inline scripts without weakening Maestro's
 * renderer CSP.
 */

import type { WebContents } from 'electron';
import type { CadenzaPayload } from '../shared/cadenza-types';
import type { MovementPayload } from '../shared/movement-types';
import {
	CONCERTO_DESIGNER_CHANNEL,
	parseConcertoHtmlUrl,
	isConcertoHtmlUrl,
	type ConcertoHtmlSurface,
} from '../shared/concerto-html';

export const MAX_CONCERTO_HTML_BYTES = 1_000_000;
export const MAX_CONCERTO_HTML_DOCUMENTS = 64;

export const CONCERTO_HTML_CSP = [
	"default-src 'none'",
	"script-src 'unsafe-inline' blob:",
	"style-src 'unsafe-inline'",
	'img-src data: blob:',
	'font-src data:',
	'media-src data: blob:',
	"connect-src 'none'",
	"webrtc 'block'",
	"object-src 'none'",
	"frame-src 'none'",
	"child-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	'sandbox allow-scripts',
].join('; ');

/**
 * CDN origins a Codex `visualize` fragment may load scripts, styles, fonts and
 * images from. Mirrors the allowlist in the visualize skill's own `render.py`
 * (`_RESOURCE_SOURCES`): the skill tells the model these are the only hosts it
 * may use, so a narrower list breaks real charts and a wider one grants more
 * than Codex itself does.
 */
const CODEX_VISUALIZATION_RESOURCE_SOURCES = [
	'blob:',
	'data:',
	'https://cdnjs.cloudflare.com',
	'https://cdn.jsdelivr.net',
	'https://esm.sh',
	'https://fonts.bunny.net',
	'https://fonts.googleapis.com',
	'https://fonts.gstatic.com',
	'https://unpkg.com',
].join(' ');

/**
 * Where the visualize skill's own component runtime lives: the chart engine
 * (`charts/<version>/element.js`) and the widgets. Mirrors `_COMPONENT_SOURCE`
 * in `render.py`, which allows it for scripts and its `charts/` subtree for
 * styles. Without it every `mountChart` import fails, so the fragment's module
 * script never runs and its controls stay disabled over an empty chart.
 */
const CODEX_VISUALIZATION_COMPONENT_SOURCE = 'https://persistent.oaistatic.com/plugins/visualize/';

/**
 * The `visualization` surface's policy: Codex's frame CSP, plus the two lines
 * every Concerto document carries (`webrtc 'block'`, `sandbox allow-scripts`).
 * `connect-src` stays closed to the network, so a fragment can pull a charting
 * library but cannot send anything anywhere.
 */
export const CODEX_VISUALIZATION_CSP = [
	"default-src 'none'",
	`script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${CODEX_VISUALIZATION_RESOURCE_SOURCES} ${CODEX_VISUALIZATION_COMPONENT_SOURCE}`,
	`style-src 'unsafe-inline' ${CODEX_VISUALIZATION_RESOURCE_SOURCES} ${CODEX_VISUALIZATION_COMPONENT_SOURCE}charts/`,
	`img-src ${CODEX_VISUALIZATION_RESOURCE_SOURCES}`,
	`font-src ${CODEX_VISUALIZATION_RESOURCE_SOURCES}`,
	`media-src ${CODEX_VISUALIZATION_RESOURCE_SOURCES}`,
	'worker-src blob:',
	'connect-src blob: data:',
	"webrtc 'block'",
	"object-src 'none'",
	"frame-src 'none'",
	"child-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	'sandbox allow-scripts',
].join('; ');

/**
 * Visualizations are registered as transcripts render, not opened and closed
 * like a Movement panel, so nothing ever releases them. They get their own
 * slice of the registry and the oldest one is evicted to make room, which only
 * costs a reload if that message is scrolled back into view.
 */
export const MAX_CODEX_VISUALIZATION_DOCUMENTS = 24;

interface ConcertoHtmlDocument {
	html: string;
	revision: number;
}

const documents = new Map<string, ConcertoHtmlDocument>();
let nextDocumentRevision = 1;

/**
 * Runs inside the sandboxed mockup. It exposes a narrow designer harness to
 * the parent renderer: lifecycle/console diagnostics plus click and type by
 * CSS selector. It cannot access Maestro, Node.js, Electron, or the network.
 */
const CONCERTO_DESIGNER_BOOTSTRAP = `<script>
(() => {
	// Chromium does not apply connect-src to RTCPeerConnection. Lock both
	// constructor names before any document-authored script can retain them.
	for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
		let owner = globalThis;
		while (owner && !Object.prototype.hasOwnProperty.call(owner, name)) {
			owner = Object.getPrototypeOf(owner);
		}
		try {
			if (owner) Object.defineProperty(owner, name, {
				value: undefined,
				writable: false,
				configurable: false,
			});
		} catch {}
		try {
			Object.defineProperty(globalThis, name, {
				value: undefined,
				writable: false,
				configurable: false,
			});
		} catch {}
	}
	const channel = ${JSON.stringify(CONCERTO_DESIGNER_CHANNEL)};
	const send = (payload) => parent.postMessage({ channel, ...payload }, '*');
	const format = (value) => {
		if (value instanceof Error) return value.stack || value.message;
		if (typeof value === 'string') return value;
		if (typeof value === 'undefined') return 'undefined';
		if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
		try {
			const seen = new WeakSet();
			return JSON.stringify(value, (_key, item) => {
				if (item && typeof item === 'object') {
					if (seen.has(item)) return '[Circular]';
					seen.add(item);
				}
				return item;
			});
		} catch {
			return String(value);
		}
	};
	for (const level of ['log', 'info', 'warn', 'error']) {
		const original = console[level].bind(console);
		console[level] = (...args) => {
			send({ kind: 'console', level, message: args.map(format).join(' ').slice(0, 4000), timestamp: Date.now() });
			original(...args);
		};
	}
	addEventListener('error', (event) => {
		send({
			kind: 'console',
			level: 'error',
			message: String(event.error?.stack || event.message || 'Unknown runtime error').slice(0, 4000),
			timestamp: Date.now(),
			line: event.lineno || undefined,
			column: event.colno || undefined,
		});
	});
	addEventListener('unhandledrejection', (event) => {
		send({
			kind: 'console',
			level: 'error',
			message: ('Unhandled promise rejection: ' + format(event.reason)).slice(0, 4000),
			timestamp: Date.now(),
		});
	});
	const summarize = (element) => ({
		tag: element.tagName.toLowerCase(),
		text: String(element.innerText || element.textContent || '').trim().slice(0, 500),
		ariaLabel: element.getAttribute('aria-label') || undefined,
	});
	addEventListener('message', (event) => {
		const data = event.data;
		if (event.source !== parent || !data || data.channel !== channel || data.kind !== 'command') return;
		const reply = (result) => send({ kind: 'command-result', requestId: data.requestId, ...result });
		let element;
		try {
			element = document.querySelector(data.selector);
		} catch (error) {
			reply({ ok: false, action: data.action, selector: data.selector, message: 'Invalid CSS selector: ' + format(error) });
			return;
		}
		if (!element) {
			reply({ ok: false, action: data.action, selector: data.selector, message: 'No element matched the selector' });
			return;
		}
		if (data.action === 'click') {
			if (typeof element.click === 'function') element.click();
			else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
			reply({ ok: true, action: data.action, selector: data.selector, message: 'Clicked element', element: summarize(element) });
			return;
		}
		if (data.action === 'type') {
			const value = String(data.value ?? '');
			if ('value' in element) element.value = value;
			else if (element.isContentEditable) element.textContent = value;
			else {
				reply({ ok: false, action: data.action, selector: data.selector, message: 'Matched element is not editable', element: summarize(element) });
				return;
			}
			element.dispatchEvent(new Event('input', { bubbles: true }));
			element.dispatchEvent(new Event('change', { bubbles: true }));
			reply({ ok: true, action: data.action, selector: data.selector, message: 'Entered text', element: summarize(element) });
			return;
		}
		reply({ ok: false, action: String(data.action), selector: data.selector, message: 'Unsupported designer action' });
	});
	const ready = () => send({ kind: 'ready', timestamp: Date.now() });
	if (document.readyState === 'loading') addEventListener('DOMContentLoaded', ready, { once: true });
	else queueMicrotask(ready);
})();
</script>`;

export function injectConcertoDesignerBootstrap(html: string): string {
	const head = /<head(?:\s[^>]*)?>/i.exec(html);
	if (head?.index !== undefined) {
		const insertionPoint = head.index + head[0].length;
		return `${html.slice(0, insertionPoint)}${CONCERTO_DESIGNER_BOOTSTRAP}${html.slice(insertionPoint)}`;
	}
	const doctype = /<!doctype[^>]*>/i.exec(html);
	if (doctype?.index !== undefined) {
		const insertionPoint = doctype.index + doctype[0].length;
		return `${html.slice(0, insertionPoint)}${CONCERTO_DESIGNER_BOOTSTRAP}${html.slice(insertionPoint)}`;
	}
	return `${CONCERTO_DESIGNER_BOOTSTRAP}${html}`;
}

function documentKey(surface: ConcertoHtmlSurface, id: string): string {
	return `${surface}\0${id}`;
}

function setDocument(surface: ConcertoHtmlSurface, id: string, html: string): number {
	const bytes = Buffer.byteLength(html, 'utf8');
	if (bytes > MAX_CONCERTO_HTML_BYTES) {
		throw new Error(`Concerto HTML exceeds the ${MAX_CONCERTO_HTML_BYTES}-byte size limit`);
	}
	const key = documentKey(surface, id);
	if (!documents.has(key) && documents.size >= MAX_CONCERTO_HTML_DOCUMENTS) {
		throw new Error(
			`Concerto HTML document limit reached (${MAX_CONCERTO_HTML_DOCUMENTS}); close an existing HTML view before opening another`
		);
	}
	const revision = nextDocumentRevision++;
	documents.set(key, { html, revision });
	return revision;
}

/**
 * Register a Codex visualization document and return its revision.
 *
 * Re-registering identical HTML keeps the existing revision, so a transcript
 * re-rendering (streaming, scrolling, a tab switch) hands the frame the same
 * URL and it does not reload. Changed HTML (the agent rewrote the file) gets
 * a new revision, which is what makes the frame pick it up.
 */
export function registerCodexVisualizationDocument(id: string, html: string): number {
	const key = documentKey('visualization', id);
	const existing = documents.get(key);
	if (existing && existing.html === html) return existing.revision;
	if (!existing) {
		const held = [...documents.keys()].filter((k) => k.startsWith('visualization\0'));
		const excess = Math.max(0, held.length + 1 - MAX_CODEX_VISUALIZATION_DOCUMENTS);
		for (const stale of held.slice(0, excess)) {
			documents.delete(stale);
		}
	}
	return setDocument('visualization', id, html);
}

function deleteDocument(surface: ConcertoHtmlSurface, id: string): void {
	documents.delete(documentKey(surface, id));
}

function clearSurface(surface: ConcertoHtmlSurface): void {
	for (const key of documents.keys()) {
		if (key.startsWith(`${surface}\0`)) documents.delete(key);
	}
}

function hasDocument(surface: ConcertoHtmlSurface, id: string): boolean {
	return documents.has(documentKey(surface, id));
}

export function getConcertoHtmlDocumentRevision(
	surface: ConcertoHtmlSurface,
	id: string
): number | null {
	return documents.get(documentKey(surface, id))?.revision ?? null;
}

export function releaseConcertoHtmlDocument(surface: ConcertoHtmlSurface, id: string): void {
	deleteDocument(surface, id);
}

/** Re-register a recently closed document before its renderer view is recreated. */
export function restoreConcertoHtmlDocument(
	surface: ConcertoHtmlSurface,
	id: string,
	html: string
): number {
	return setDocument(surface, id, html);
}

export function applyMovementHtmlPayload(payload: MovementPayload): MovementPayload {
	// `begin` is a host-rendered placeholder, not an HTML document revision.
	// Existing documents stay registered so a revision can remain visible while
	// the agent prepares its replacement.
	if (payload.op === 'begin' || payload.op === 'progress') return payload;
	if (payload.op === 'clear') {
		clearSurface('movement');
		return payload;
	}
	if (!payload.id) return payload;
	if (payload.op === 'remove') {
		deleteDocument('movement', payload.id);
		return payload;
	}
	if (payload.op === 'move') return payload;
	if (payload.viewType === 'view') {
		deleteDocument('movement', payload.id);
		return payload;
	}
	const isHtml = payload.viewType === 'html' || hasDocument('movement', payload.id);
	if (!isHtml) return payload;
	const revision =
		payload.body !== undefined
			? setDocument('movement', payload.id, payload.body)
			: getConcertoHtmlDocumentRevision('movement', payload.id);
	return revision === null ? payload : { ...payload, revision };
}

export function applyCadenzaHtmlPayload(payload: CadenzaPayload): void {
	if (payload.op === 'close') {
		deleteDocument('cadenza', payload.id);
		return;
	}
	if (payload.viewType !== undefined && payload.viewType !== 'html') {
		deleteDocument('cadenza', payload.id);
		return;
	}
	const isHtml = payload.viewType === 'html' || hasDocument('cadenza', payload.id);
	if (isHtml && payload.body !== undefined) setDocument('cadenza', payload.id, payload.body);
}

/**
 * Response headers every served Concerto document carries. The CSP (including
 * its `sandbox` directive) is what keeps an agent-authored document from
 * reaching the network or the embedding page, so the custom-scheme handler and
 * the web server's HTTP route MUST send the identical set - a browser client
 * served without these would run the same document unsandboxed.
 */
export const CONCERTO_HTML_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
	'content-type': 'text/html; charset=utf-8',
	'cache-control': 'no-store',
	'content-security-policy': CONCERTO_HTML_CSP,
	'permissions-policy':
		'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), fullscreen=(), payment=(), usb=()',
	'x-dns-prefetch-control': 'off',
	'x-content-type-options': 'nosniff',
};

/** The response headers for one surface. Only the CSP differs between surfaces. */
export function concertoHtmlResponseHeaders(surface: ConcertoHtmlSurface): Record<string, string> {
	if (surface !== 'visualization') return { ...CONCERTO_HTML_RESPONSE_HEADERS };
	return { ...CONCERTO_HTML_RESPONSE_HEADERS, 'content-security-policy': CODEX_VISUALIZATION_CSP };
}

/**
 * The registered document for a surface/id, with the designer harness injected,
 * or null when nothing is registered under that key. Shared by the Electron
 * protocol handler and the web server's HTTP route so both serve one body.
 */
export function getConcertoHtmlDocumentBody(
	surface: ConcertoHtmlSurface,
	id: string
): string | null {
	const document = documents.get(documentKey(surface, id));
	if (document === undefined) return null;
	return injectConcertoDesignerBootstrap(document.html);
}

export function createConcertoHtmlResponse(requestUrl: string): Response {
	const target = parseConcertoHtmlUrl(requestUrl);
	if (!target) return new Response('bad request', { status: 400 });
	const body = getConcertoHtmlDocumentBody(target.surface, target.id);
	if (body === null) return new Response('not found', { status: 404 });
	return new Response(body, {
		status: 200,
		headers: concertoHtmlResponseHeaders(target.surface),
	});
}

/** Block a Concerto document from navigating its own frame away from the local scheme. */
export function attachConcertoHtmlNavigationGuard(webContents: WebContents): void {
	webContents.on('will-frame-navigate', (details) => {
		if (isConcertoHtmlUrl(details.url)) return;
		const currentUrl = details.frame?.url;
		const initiatorUrl = details.initiator?.url;
		if (isConcertoHtmlUrl(currentUrl) || isConcertoHtmlUrl(initiatorUrl)) {
			details.preventDefault();
		}
	});
}

/** Test-only reset for the in-memory registry. */
export function clearConcertoHtmlDocumentsForTests(): void {
	documents.clear();
	nextDocumentRevision = 1;
}
