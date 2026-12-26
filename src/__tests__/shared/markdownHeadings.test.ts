import { describe, expect, it } from 'vitest';
import { findHeadingLine, headingSlug, scanMarkdownHeadings } from '../../shared/markdownHeadings';

const DOC = ['# Title', '', '## Setup', '```', '## Not a heading', '```', '## Setup', 'text'].join(
	'\n'
);

describe('scanMarkdownHeadings', () => {
	it('reports level, text, unique slug and 1-based line, skipping fences', () => {
		expect(scanMarkdownHeadings(DOC)).toEqual([
			{ level: 1, text: 'Title', slug: 'title', line: 1 },
			{ level: 2, text: 'Setup', slug: 'setup', line: 3 },
			{ level: 2, text: 'Setup', slug: 'setup-1', line: 7 },
		]);
	});
});

describe('headingSlug', () => {
	it.each([
		'Install Steps',
		'## Install Steps',
		'#install-steps',
		'install-steps',
		' Install Steps ',
	])('gives one slug for %s', (name) => {
		expect(headingSlug(name)).toBe('install-steps');
	});
});

describe('findHeadingLine', () => {
	it('finds the first of a repeated heading, and the next by its suffix', () => {
		expect(findHeadingLine(DOC, 'setup')).toBe(3);
		expect(findHeadingLine(DOC, 'setup-1')).toBe(7);
	});

	it('returns null for a missing heading', () => {
		expect(findHeadingLine(DOC, 'not-a-heading')).toBeNull();
	});
});
