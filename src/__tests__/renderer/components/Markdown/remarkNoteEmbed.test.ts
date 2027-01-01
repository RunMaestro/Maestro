/** The Rich tier's note embed transform: an embed line becomes a `noteembed` code node. */

import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { toString } from 'mdast-util-to-string';
import type { Root } from 'mdast';
import { remarkNoteEmbed } from '../../../../renderer/components/Markdown/remarkNoteEmbed';

function shape(markdown: string): string[] {
	const processor = unified().use(remarkParse).use(remarkNoteEmbed);
	const tree = processor.runSync(processor.parse(markdown), { value: markdown }) as Root;
	return tree.children.map((node) =>
		node.type === 'code' ? `${node.lang}:${node.value}` : `${node.type}:${toString(node)}`
	);
}

describe('remarkNoteEmbed', () => {
	it('turns an embed alone in its paragraph into a fence', () => {
		expect(shape('![[Note#Heading|Shown]]')).toEqual(['noteembed:Note#Heading|Shown']);
	});

	it('splits the paragraph around an embed line', () => {
		expect(shape('above\nstill above\n![[A]]\n![[B]]\nbelow **bold**')).toEqual([
			'paragraph:above\nstill above',
			'noteembed:A',
			'noteembed:B',
			'paragraph:below bold',
		]);
	});

	it('leaves an embed inside a sentence, an image embed, and code', () => {
		expect(shape('see ![[Note]] here')).toEqual(['paragraph:see ![[Note]] here']);
		expect(shape('![[a.png]]')).toEqual(['paragraph:![[a.png]]']);
		expect(shape('`![[Note]]`')).toEqual(['paragraph:![[Note]]']);
	});

	it('reaches an embed in a list item and in a quote', () => {
		const processor = unified().use(remarkParse).use(remarkNoteEmbed);
		const markdown = '- item\n  ![[A]]\n\n> ![[B]]';
		const tree = processor.runSync(processor.parse(markdown), { value: markdown });
		expect(JSON.stringify(tree).match(/"lang":"noteembed"/g)).toHaveLength(2);
	});
});
