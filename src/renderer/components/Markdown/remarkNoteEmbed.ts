/**
 * remarkNoteEmbed - an Obsidian note embed alone on its line (`![[Note]]`, `![[Note#Heading]]`,
 * `![[Note#^block]]`) becomes a code node of `NOTE_EMBED_LANGUAGE`, which `NoteEmbed` renders as the note.
 *
 * Obsidian reads an embed line by line, so a paragraph of text, an embed, and more text splits in three. Runs
 * before the plugins that rewrite text nodes (`remarkHighlight`, `remarkFileLinks`). The File Preview's Fast
 * tier does the same to markdown-it tokens (`markdownFast/noteEmbedTagger.ts`), over the same matcher.
 */

import { visit } from 'unist-util-visit';
import type { Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import type { VFile } from 'vfile';
import {
	NOTE_EMBED_LANGUAGE,
	hasNoteEmbedSyntax,
	matchNoteEmbedLine,
} from '../../../shared/obsidian/noteEmbed';

/** One source line of a paragraph. */
interface ParagraphLine {
	nodes: PhrasingContent[];
	/** What ended the line before this one: a soft break, or a hard break node. */
	breakBefore: PhrasingContent | null;
}

const SOFT_BREAK: PhrasingContent = { type: 'text', value: '\n' };

function splitLines(children: PhrasingContent[]): ParagraphLine[] {
	const lines: ParagraphLine[] = [{ nodes: [], breakBefore: null }];
	const next = (breakBefore: PhrasingContent) => lines.push({ nodes: [], breakBefore });
	for (const child of children) {
		if (child.type === 'break') {
			next(child);
		} else if (child.type === 'text') {
			child.value.split('\n').forEach((value, index) => {
				if (index > 0) next(SOFT_BREAK);
				if (value) lines[lines.length - 1].nodes.push({ type: 'text', value });
			});
		} else {
			lines[lines.length - 1].nodes.push(child);
		}
	}
	return lines;
}

function embedOf({ nodes }: ParagraphLine): string | null {
	let text = '';
	for (const node of nodes) {
		if (node.type !== 'text') return null;
		text += node.value;
	}
	return matchNoteEmbedLine(text);
}

export function remarkNoteEmbed() {
	return (tree: Root, file: VFile) => {
		if (!hasNoteEmbedSyntax(String(file.value))) return;
		visit(tree, 'paragraph', (paragraph: Paragraph, index, parent) => {
			if (!parent || index === undefined) return;
			const lines = splitLines(paragraph.children);
			const embeds = lines.map(embedOf);
			if (embeds.every((embed) => embed === null)) return;

			const parts: RootContent[] = [];
			let open: Paragraph | null = null;
			lines.forEach((line, i) => {
				const embed = embeds[i];
				if (embed !== null) {
					open = null;
					parts.push({
						type: 'code',
						lang: NOTE_EMBED_LANGUAGE,
						value: embed,
						position: paragraph.position,
					});
					return;
				}
				if (line.nodes.length === 0) return;
				if (open) {
					open.children.push(line.breakBefore ?? SOFT_BREAK, ...line.nodes);
				} else {
					open = { type: 'paragraph', children: [...line.nodes], position: paragraph.position };
					parts.push(open);
				}
			});
			parent.children.splice(index, 1, ...parts);
			return index + parts.length;
		});
	};
}
