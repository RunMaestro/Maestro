/**
 * The part of a note an embed shows: the whole note, one heading's section, or one block.
 *
 * Reads the note with the parser Dataview indexes with (`extractMetadata`), so a heading or a block id inside
 * a code block never counts, and an embed finds the same blocks a query does.
 */

import { BLOCK_ID, extractMetadata } from '../dataview/metadata';
import { headingSlug } from '../markdownHeadings';
import type { WikiReference } from '../wikiReference';

/** Lines `from` to `to` (0-based, inclusive), with the first line's indentation taken off each. */
function sliceLines(lines: string[], from: number, to: number): string[] {
	const indent = /^\s*/.exec(lines[from])![0];
	const slice = lines.slice(from, to + 1);
	return indent
		? slice.map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()))
		: slice;
}

/**
 * The markdown `reference` shows of a note, or null when the note has no such heading or block.
 *
 * - No fragment: the note without its frontmatter.
 * - `#H1#H2`: from heading H2 under H1 to the next heading of the same or a higher level, heading included.
 * - `#^id`: the block that carries the id, or the block above an id that stands alone. A list item brings the
 *   items nested in it. The id itself is left out.
 */
export function extractNoteSection(
	content: string,
	{ headings: wanted, blockId }: Pick<WikiReference, 'headings' | 'blockId'>
): string | null {
	const lines = content.replace(/\r\n?/g, '\n').split('\n');
	const { metadata } = extractMetadata(lines.join('\n'));
	const { headings = [], sections = [], listItems = [] } = metadata;

	if (blockId !== undefined) {
		const id = blockId.toLowerCase();
		const block = (from: number, to: number, idLine = to) => {
			const text = [...lines];
			text[idLine] = text[idLine].replace(BLOCK_ID, '');
			return sliceLines(text, from, to).join('\n').trimEnd();
		};

		const itemIndex = listItems.findIndex((item) => item.id?.toLowerCase() === id);
		if (itemIndex >= 0) {
			const { start, end } = listItems[itemIndex].position;
			let last = end.line;
			for (const { position } of listItems.slice(itemIndex + 1)) {
				if (position.start.col <= start.col) break;
				last = position.end.line;
			}
			return block(start.line, last, end.line);
		}

		const blocks = sections.filter((section) => section.type !== 'yaml');
		const index = blocks.findIndex(
			({ type, position }) =>
				type !== 'code' && BLOCK_ID.exec(lines[position.end.line])?.[1].toLowerCase() === id
		);
		if (index < 0) return null;
		const { start, end } = blocks[index].position;
		const standsAlone = start.line === end.line && lines[start.line].trim().startsWith('^');
		if (!standsAlone) return block(start.line, end.line);
		const above = blocks[index - 1]?.position;
		return above ? sliceLines(lines, above.start.line, above.end.line).join('\n') : null;
	}

	let from = (metadata.frontmatterPosition?.end.line ?? -1) + 1;
	let to = lines.length - 1;
	for (const name of wanted) {
		const slug = headingSlug(name);
		const index = headings.findIndex(
			({ heading, position: { start } }) =>
				start.line >= from && start.line <= to && headingSlug(heading) === slug
		);
		if (index < 0) return null;
		const next = headings.slice(index + 1).find(({ level }) => level <= headings[index].level);
		from = headings[index].position.start.line;
		if (next) to = Math.min(to, next.position.start.line - 1);
	}
	return lines
		.slice(from, to + 1)
		.join('\n')
		.replace(/^\n+/, '')
		.trimEnd();
}
