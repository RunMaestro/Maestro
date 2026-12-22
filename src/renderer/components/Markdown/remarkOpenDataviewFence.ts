/**
 * remarkOpenDataviewFence - marks a `dataview`, `dataviewjs`, or `tasks` fence whose closing line has not arrived.
 *
 * A reply streams in, so its fence grows line by line. Without the mark, every flush would run the half-written
 * query (or, in a trusted vault, the half-written script). The code-block renderers keep a marked fence as plain
 * code until the fence closes.
 */

import { visit } from 'unist-util-visit';
import type { Code, Root } from 'mdast';
import type { VFile } from 'vfile';

const DATAVIEW_LANGUAGES = new Set(['dataview', 'dataviewjs', 'tasks']);

/** The hast property; `sanitizeSchema.ts` lets it through. */
export const OPEN_FENCE_PROPERTY = 'dataMaestroOpenFence';

/** Whether the `code` element a block renderer holds is a fence still being written. */
export function isOpenFence(codeProps: object): boolean {
	return 'data-maestro-open-fence' in codeProps;
}

/** Whether `source`, the text of one fenced code node, ends with the line that closes it. */
export function isFenceClosed(source: string): boolean {
	const opener = /^(`{3,}|~{3,})/.exec(source)?.[1];
	if (!opener) return true;
	const lastBreak = source.lastIndexOf('\n');
	if (lastBreak === -1) return false;
	// A fence in a list item or a quote carries that container's prefix on every line.
	const closer = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(source.slice(lastBreak + 1))?.[1];
	return closer !== undefined && closer[0] === opener[0] && closer.length >= opener.length;
}

export function remarkOpenDataviewFence() {
	return (tree: Root, file: VFile) => {
		const text = String(file);
		visit(tree, 'code', (node: Code) => {
			if (!node.lang || !DATAVIEW_LANGUAGES.has(node.lang)) return;
			const start = node.position?.start.offset;
			const end = node.position?.end.offset;
			if (start === undefined || end === undefined) return;
			if (isFenceClosed(text.slice(start, end))) return;
			node.data = {
				...node.data,
				hProperties: { ...node.data?.hProperties, [OPEN_FENCE_PROPERTY]: '' },
			};
		});
	};
}
