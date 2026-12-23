/**
 * remark plugin: GitHub-style alert callouts.
 *
 * GitHub renders a blockquote whose first line is `[!NOTE]` (or TIP, IMPORTANT,
 * WARNING, CAUTION) as a colored callout with an icon. `remark-gfm` does NOT
 * implement this - it leaves the `[!NOTE]` marker as literal text inside a plain
 * blockquote. AI agents emit this syntax constantly, so this transform detects
 * the marker, strips it, and tags the blockquote with a `markdown-alert` /
 * `markdown-alert-<type>` class. The matching `<AlertCallout>` renderer (wired
 * into the chat + document component maps) turns that class into the styled
 * callout.
 *
 * Text after the marker (`> [!WARNING] Revised on Friday`) is the callout's title
 * and replaces the default label. GitHub leaves that form as a plain blockquote,
 * but Obsidian renders it, and users preview Obsidian vaults here. Obsidian's fold
 * marker (`[!NOTE]-` / `[!NOTE]+`) is accepted and dropped: callouts are always
 * shown expanded.
 *
 * Class (not a data-attribute) is the carrier because it survives rehype-sanitize
 * on the chat surface (className is allow-listed in svgSanitizeSchema) and
 * react-markdown passes it to the blockquote component reliably.
 */

/**
 * Alert marker at the head of a blockquote: `[!TYPE]`, an optional Obsidian fold
 * marker, then whitespace or the end of the line. The match stops before the
 * newline, so what follows on the same line is the title. Shared with the File
 * Preview Fast tier so both tiers accept the same syntax.
 */
export const ALERT_MARKER_RE =
	/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][+-]?(?:[ \t]+|(?=\r?\n)|$)/i;

/** Class on the title element, when the author wrote one. */
export const ALERT_TITLE_CLASS = 'markdown-alert-title';

/** The five recognized alert types (lowercased), exported for the renderer. */
export const ALERT_TYPES = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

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
		for (const node of tree.children ?? []) {
			if (node.type !== 'blockquote' || !node.children?.length) continue;

			const firstBlock = node.children[0];
			if (firstBlock.type !== 'paragraph' || !firstBlock.children?.length) continue;

			const firstInline = firstBlock.children[0];
			if (firstInline.type !== 'text' || typeof firstInline.value !== 'string') continue;

			const match = firstInline.value.match(ALERT_MARKER_RE);
			if (!match) continue;

			const type = match[1].toLowerCase();

			// Drop the marker, then separate the title from the body. This runs before
			// remark-breaks, so the line break is still a newline inside a text node.
			const remainder = firstInline.value.slice(match[0].length);
			const { firstLine: title, rest: body } = splitFirstLine([
				...(remainder ? [{ ...firstInline, value: remainder }] : []),
				...firstBlock.children.slice(1),
			]);

			// An empty paragraph would render as a blank first line.
			if (body.length) firstBlock.children = body;
			else node.children.shift();

			if (title.length) {
				const start = firstBlock.position?.start;
				node.children.unshift({
					type: 'paragraph',
					children: title,
					...(start ? { position: { start, end: start } } : {}),
					// A div, so the paragraph margins do not reach the header row.
					data: { hName: 'div', hProperties: { className: [ALERT_TITLE_CLASS] } },
				});
			}

			node.data = {
				...(node.data ?? {}),
				hProperties: {
					...(node.data?.hProperties ?? {}),
					className: ['markdown-alert', `markdown-alert-${type}`],
				},
			};
		}
	};
}

/** Extract the alert type from a blockquote's className (string or array). */
export function alertTypeFromClassName(className: unknown): AlertType | null {
	if (!className) return null;
	const classes = Array.isArray(className) ? className.join(' ') : String(className);
	const match = classes.match(/markdown-alert-(note|tip|important|warning|caution)\b/i);
	return match ? (match[1].toLowerCase() as AlertType) : null;
}
