/** Shared URL contract for isolated Concerto HTML documents. */

export const CONCERTO_HTML_SCHEME = 'maestro-concerto';
export const CONCERTO_DESIGNER_CHANNEL = 'maestro-concerto-designer-v1';

/**
 * `visualization` is a Codex `visualize` content reference: an HTML fragment
 * the agent wrote to disk, served in the same isolated frame as Concerto's own
 * documents but under the CSP Codex's visualize skill was written against.
 *
 * `agent-modal` is the page of an HTML modal (`maestro-cli modal open
 * --html-file`), served under Concerto's own policy. See src/shared/agentModal.ts.
 */
export type ConcertoHtmlSurface = 'movement' | 'cadenza' | 'visualization' | 'agent-modal';

const CONCERTO_HTML_SURFACES: ReadonlySet<string> = new Set<ConcertoHtmlSurface>([
	'movement',
	'cadenza',
	'visualization',
	'agent-modal',
]);

export function isConcertoHtmlSurface(value: unknown): value is ConcertoHtmlSurface {
	return typeof value === 'string' && CONCERTO_HTML_SURFACES.has(value);
}

export interface ConcertoHtmlTarget {
	surface: ConcertoHtmlSurface;
	id: string;
}

export type ConcertoDesignerLogLevel = 'log' | 'info' | 'warn' | 'error';

export interface ConcertoDesignerLogEntry {
	level: ConcertoDesignerLogLevel;
	message: string;
	timestamp: number;
	line?: number;
	column?: number;
}

export interface ConcertoDesignerRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Renderer-owned state used by main to crop a live Concerto screenshot. */
export interface ConcertoDesignerFrameSnapshot {
	id: string;
	ready: boolean;
	revision: number;
	rect: ConcertoDesignerRect;
	viewport: { width: number; height: number };
	logs: ConcertoDesignerLogEntry[];
}

/** Agent-facing inspection result. The CLI strips imageDataUrl after saving it. */
export interface MovementDesignerInspection {
	id: string;
	ready: boolean;
	viewport: { width: number; height: number };
	image: { width: number; height: number; scaleFactor: number };
	logs: ConcertoDesignerLogEntry[];
	imageDataUrl: string;
}

export type ConcertoDesignerAction =
	| { kind: 'click'; selector: string }
	| { kind: 'type'; selector: string; value: string };

export interface ConcertoDesignerActionResult {
	ok: boolean;
	action: ConcertoDesignerAction['kind'];
	selector: string;
	message: string;
	element?: {
		tag: string;
		text: string;
		ariaLabel?: string;
	};
}

export function buildConcertoHtmlUrl(
	surface: ConcertoHtmlSurface,
	id: string,
	revision: number
): string {
	const params = new URLSearchParams({ surface, id, revision: String(revision) });
	return `${CONCERTO_HTML_SCHEME}://render/?${params.toString()}`;
}

/**
 * Path the embedded web server serves the same document from, for clients that
 * have no custom-scheme handler (the web-desktop browser bundle).
 *
 * `concertoToken` is a per-server secret that is deliberately NOT the web
 * server's master security token: the document is sandboxed but a sandboxed
 * frame may still navigate ITSELF, so an agent-authored mockup can read its own
 * URL and carry whatever is in it off the machine. Leaking a read-only key to
 * Concerto documents is survivable; leaking the token that grants full remote
 * control of Maestro is not.
 */
export function buildConcertoHtmlHttpPath(
	concertoToken: string,
	surface: ConcertoHtmlSurface,
	id: string,
	revision: number
): string {
	const params = new URLSearchParams({ surface, id, revision: String(revision) });
	return `/${concertoToken}/concerto/render?${params.toString()}`;
}

export function parseConcertoHtmlUrl(value: string): ConcertoHtmlTarget | null {
	try {
		const url = new URL(value);
		if (url.protocol !== `${CONCERTO_HTML_SCHEME}:` || url.hostname !== 'render') return null;
		const surface = url.searchParams.get('surface');
		const id = url.searchParams.get('id');
		if (!isConcertoHtmlSurface(surface) || !id) return null;
		return { surface, id };
	} catch {
		return null;
	}
}

export function isConcertoHtmlUrl(value: string | undefined | null): boolean {
	return !!value && value.startsWith(`${CONCERTO_HTML_SCHEME}://`);
}
