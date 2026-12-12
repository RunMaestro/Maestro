import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import ReactMarkdown from 'react-markdown';
import {
	isFenceClosed,
	isOpenFence,
	remarkOpenDataviewFence,
} from '../../../../renderer/components/Markdown/remarkOpenDataviewFence';

describe('isFenceClosed', () => {
	it.each([
		['```dataview\nLIST\n```', true],
		['~~~~dataview\nLIST\n~~~~', true],
		// Inside a list item or a quote, every line carries the prefix of its container.
		['```dataview\n  LIST\n  ```', true],
		['```dataview\n> LIST\n> ```', true],
		['```dataview', false],
		['```dataview\nLIST', false],
		['```dataview\nLIST\n``', false],
		['````dataview\nLIST\n```', false],
		['```dataview\nLIST\n~~~', false],
	])('%j is closed: %s', (source, closed) => {
		expect(isFenceClosed(source)).toBe(closed);
	});
});

describe('remarkOpenDataviewFence', () => {
	function openFences(markdown: string): boolean[] {
		const seen: boolean[] = [];
		renderToStaticMarkup(
			createElement(ReactMarkdown, {
				remarkPlugins: [remarkOpenDataviewFence],
				components: {
					code: (props) => {
						seen.push(isOpenFence(props));
						return null;
					},
				},
				children: markdown,
			})
		);
		return seen;
	}

	it('marks only the Dataview fence that is still being written', () => {
		expect(openFences('```dataview\nLIST\n```\n\n```dataviewjs\ndv.pages(')).toEqual([false, true]);
		expect(openFences('```js\nconst x')).toEqual([false]);
	});
});
