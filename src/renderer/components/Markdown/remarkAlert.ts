/**
 * remark plugin: GitHub alerts and Obsidian callouts.
 *
 * GitHub and Obsidian render a blockquote whose first line is `[!NOTE]` as a
 * colored callout with an icon. `remark-gfm` does NOT implement this - it leaves
 * the marker as literal text inside a plain blockquote. AI agents emit this syntax
 * constantly, so this transform detects the marker, strips it, and tags the
 * blockquote with a `markdown-alert` / `markdown-alert-<type>` class. The matching
 * `<AlertCallout>` renderer (wired into the chat + document component maps) turns
 * that class into the styled callout.
 *
 * ANY label is a callout. A label we have no style for (`[!money]`) gets the `note`
 * style with its own name as the header, which is what Obsidian does.
 *
 * Text after the marker (`> [!WARNING] Revised on Friday`) is the callout's title
 * and replaces the label. GitHub leaves that form as a plain blockquote,
 * but Obsidian renders it, and users preview Obsidian vaults here.
 *
 * Obsidian's fold marker makes a callout the reader can open and close: `[!NOTE]-`
 * starts closed, `[!NOTE]+` starts open. It travels as a second class,
 * `markdown-alert-fold-closed` / `markdown-alert-fold-open`.
 *
 * Class (not a data-attribute) is the carrier because it survives rehype-sanitize
 * on the chat surface (className is allow-listed in svgSanitizeSchema) and
 * react-markdown passes it to the blockquote component reliably.
 */

import { visit } from 'unist-util-visit';

/**
 * Alert marker at the head of a blockquote: `[!label]`, an optional Obsidian fold
 * marker, then whitespace or the end of the line. The match stops before the
 * newline, so what follows on the same line is the title.
 *
 * The label is free text, but it cannot contain a bracket and nothing may be
 * jammed against the marker. That keeps an image link (`[![badge](a)](b)`) and a
 * link whose text starts with `!` from reading as a callout.
 */
const ALERT_MARKER_RE = /^\[!([^[\]\r\n]+)\]([+-]?)(?:[ \t]+|(?=\r?\n)|$)/;

/** Class on the title element. */
export const ALERT_TITLE_CLASS = 'markdown-alert-title';

/** How a foldable callout starts out. A callout without a fold marker cannot be folded. */
export type AlertFold = 'open' | 'closed';

const ALERT_FOLD_CLASS_PREFIX = 'markdown-alert-fold-';

/** The styles we draw. Every label resolves to one of these. */
export const ALERT_TYPES = [
	'note',
	'abstract',
	'info',
	'todo',
	'tip',
	'important',
	'success',
	'question',
	'warning',
	'caution',
	'failure',
	'danger',
	'bug',
	'example',
	'quote',
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

/**
 * Labels that borrow another type's style: Obsidian's documented aliases plus a few
 * common variants. A Map, so a label such as `constructor` cannot hit a prototype.
 */
const ALERT_TYPE_BY_LABEL = new Map<string, AlertType>([
	...ALERT_TYPES.map((type): [string, AlertType] => [type, type]),
	['summary', 'abstract'],
	['tldr', 'abstract'],
	['overview', 'abstract'],
	['information', 'info'],
	['fyi', 'info'],
	['task', 'todo'],
	['hint', 'tip'],
	['check', 'success'],
	['done', 'success'],
	['pass', 'success'],
	['help', 'question'],
	['faq', 'question'],
	['attention', 'warning'],
	['warn', 'warning'],
	['fail', 'failure'],
	['missing', 'failure'],
	['error', 'danger'],
	['critical', 'danger'],
	['cite', 'quote'],
]);

const ACRONYM_LABELS = new Set(['tldr', 'faq', 'fyi']);

/** Header text for a label: `WARNING` -> `Warning`, `my-type` -> `My type`. */
export function alertLabel(label: string): string {
	const lower = label.toLowerCase();
	if (ACRONYM_LABELS.has(lower)) return label.toUpperCase();
	// Mixed case is deliberate (`API keys`), so only a single-case label is recased.
	const text = (label === label.toUpperCase() ? lower : label).replace(/[-_]+/g, ' ').trim();
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface AlertMarker {
	/** Style to draw. */
	type: AlertType;
	/** Header text when the author wrote no title. */
	label: string;
	/** Set when the author wrote a fold marker. */
	fold?: AlertFold;
	/** Characters to strip from the start of the text. */
	length: number;
}

/**
 * Read the alert marker at the start of a blockquote's text, or null when there is
 * none. Shared with the File Preview Fast tier so both accept the same syntax.
 */
export function parseAlertMarker(text: string): AlertMarker | null {
	const match = text.match(ALERT_MARKER_RE);
	if (!match) return null;
	// Obsidian's `[!note|wide]` carries CSS metadata after the pipe, not label text.
	const identifier = match[1].split('|')[0].trim();
	const label = alertLabel(identifier);
	if (!label) return null;
	return {
		type: ALERT_TYPE_BY_LABEL.get(identifier.toLowerCase()) ?? 'note',
		label,
		...(match[2] ? { fold: match[2] === '-' ? 'closed' : 'open' } : {}),
		length: match[0].length,
	};
}

/** The blockquote's classes for a marker. Both File Preview tiers and chat carry the callout this way. */
export function alertClassNames({ type, fold }: Pick<AlertMarker, 'type' | 'fold'>): string[] {
	return [
		'markdown-alert',
		`markdown-alert-${type}`,
		...(fold ? [`${ALERT_FOLD_CLASS_PREFIX}${fold}`] : []),
	];
}

interface MdastNode {
	type: string;
	value?: string;
	children?: MdastNode[];
	position?: { start: unknown; end: unknown };
	data?: {
		hName?: string;
		hProperties?: Record<string, unknown>;
		[key: string]: unknown;
	};
}

/** Split a paragraph's inline nodes at its first line break. */
function splitFirstLine(nodes: MdastNode[]): { firstLine: MdastNode[]; rest: MdastNode[] } {
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		if (node.type === 'break') {
			return { firstLine: nodes.slice(0, i), rest: nodes.slice(i + 1) };
		}
		const newline = node.type === 'text' ? node.value?.match(/\r?\n/) : null;
		if (!newline) continue;

		const before = node.value!.slice(0, newline.index);
		const after = node.value!.slice(newline.index! + newline[0].length);
		return {
			firstLine: [...nodes.slice(0, i), ...(before ? [{ ...node, value: before }] : [])],
			rest: [...(after ? [{ ...node, value: after }] : []), ...nodes.slice(i + 1)],
		};
	}
	return { firstLine: nodes, rest: [] };
}

export function remarkAlert() {
	return (tree: MdastNode) => {
		// Every depth: callouts nest inside callouts and sit inside list items.
		visit(tree as Parameters<typeof visit>[0], 'blockquote', (visited) => {
			const node = visited as unknown as MdastNode;
			const firstBlock = node.children?.[0];
			if (!node.children || firstBlock?.type !== 'paragraph') return;

			const firstInline = firstBlock.children?.[0];
			if (!firstBlock.children || firstInline?.type !== 'text') return;

			const marker = parseAlertMarker(firstInline.value ?? '');
			if (!marker) return;

			// Drop the marker, then separate the title from the body. This runs before
			// remark-breaks, so the line break is still a newline inside a text node.
			const remainder = firstInline.value!.slice(marker.length);
			const { firstLine: title, rest: body } = splitFirstLine([
				...(remainder ? [{ ...firstInline, value: remainder }] : []),
				...firstBlock.children.slice(1),
			]);

			// An empty paragraph would render as a blank first line.
			if (body.length) firstBlock.children = body;
			else node.children.shift();

			const start = firstBlock.position?.start;
			node.children.unshift({
				type: 'paragraph',
				children: title.length ? title : [{ type: 'text', value: marker.label }],
				...(start ? { position: { start, end: start } } : {}),
				// A div, so the paragraph margins do not reach the header row.
				data: { hName: 'div', hProperties: { className: [ALERT_TITLE_CLASS] } },
			});

			node.data = {
				...(node.data ?? {}),
				hProperties: {
					...(node.data?.hProperties ?? {}),
					className: alertClassNames(marker),
				},
			};
		});
	};
}

function classList(className: unknown): string[] {
	if (!className) return [];
	return (Array.isArray(className) ? className.join(' ') : String(className)).split(/\s+/);
}

/** Extract the alert type from a blockquote's className (string or array). */
export function alertTypeFromClassName(className: unknown): AlertType | null {
	const classes = classList(className);
	return ALERT_TYPES.find((type) => classes.includes(`markdown-alert-${type}`)) ?? null;
}

/** Whether a tagged blockquote folds, and how it starts out. */
export function alertFoldFromClassName(className: unknown): AlertFold | undefined {
	const classes = classList(className);
	return (['open', 'closed'] as const).find((fold) =>
		classes.includes(`${ALERT_FOLD_CLASS_PREFIX}${fold}`)
	);
}
