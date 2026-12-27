import { describe, it, expect } from 'vitest';
import {
	hasWikiFragment,
	parseWikiReference,
	resolveWikiLink,
	splitLinkFragment,
	wikiReferenceLabel,
} from '../../../../renderer/utils/fileLinks/wikiReference';
import { buildFileTreeIndices } from '../../../../renderer/utils/fileLinks/matcher';
import type { FileNode } from '../../../../renderer/types/fileTree';

const READINESS = 'NorseStar Golden Path - Run Readiness and Gaps';

const tree: FileNode[] = [
	{
		name: 'Course Content',
		type: 'folder',
		children: [
			{
				name: 'Labs',
				type: 'folder',
				children: [
					{ name: `${READINESS}.md`, type: 'file' },
					{ name: 'NorseStar Range - Chain Map & Answer Key.md', type: 'file' },
				],
			},
		],
	},
	{ name: 'C#.md', type: 'file' },
	{ name: 'C.md', type: 'file' },
	{ name: 'Notes.md', type: 'file' },
];
const indices = buildFileTreeIndices(tree);

describe('parseWikiReference', () => {
	it('returns the whole reference as the target when there is no fragment', () => {
		expect(parseWikiReference('Folder/Note')).toEqual({ target: 'Folder/Note', headings: [] });
	});

	it('splits a heading off the note', () => {
		expect(parseWikiReference('Note#Heading')).toEqual({ target: 'Note', headings: ['Heading'] });
	});

	it('keeps punctuation inside the heading', () => {
		const heading = 'Fixes landed (2026-10-27, the answer key is sealed at rest)';
		expect(parseWikiReference(`${READINESS}#${heading}`)).toEqual({
			target: READINESS,
			headings: [heading],
		});
	});

	it('splits a nested heading path', () => {
		expect(parseWikiReference('Note#H1#H2')).toEqual({ target: 'Note', headings: ['H1', 'H2'] });
	});

	it('reads a block reference', () => {
		expect(parseWikiReference('Note#^abc123')).toEqual({
			target: 'Note',
			headings: [],
			blockId: 'abc123',
		});
	});

	it('reads a same-note heading with an empty target', () => {
		expect(parseWikiReference('#Heading')).toEqual({ target: '', headings: ['Heading'] });
	});

	it('trims whitespace around the note and each heading', () => {
		expect(parseWikiReference(' Note # Heading ')).toEqual({
			target: 'Note',
			headings: ['Heading'],
		});
	});

	it('drops empty fragment segments', () => {
		expect(parseWikiReference('Note#')).toEqual({ target: 'Note', headings: [] });
		expect(parseWikiReference('Note##H')).toEqual({ target: 'Note', headings: ['H'] });
		expect(parseWikiReference('Note#^')).toEqual({ target: 'Note', headings: [] });
	});
});

describe('hasWikiFragment / wikiReferenceLabel', () => {
	it('labels like Obsidian does', () => {
		expect(wikiReferenceLabel(parseWikiReference('Note#Heading'))).toBe('Note > Heading');
		expect(wikiReferenceLabel(parseWikiReference('Note#H1#H2'))).toBe('Note > H1 > H2');
		expect(wikiReferenceLabel(parseWikiReference('Note#^abc'))).toBe('Note > ^abc');
		expect(wikiReferenceLabel(parseWikiReference('#Heading'))).toBe('Heading');
	});

	it('reports whether a fragment is present', () => {
		expect(hasWikiFragment(parseWikiReference('Note'))).toBe(false);
		expect(hasWikiFragment(parseWikiReference('Note#'))).toBe(false);
		expect(hasWikiFragment(parseWikiReference('Note#H'))).toBe(true);
		expect(hasWikiFragment(parseWikiReference('Note#^b'))).toBe(true);
	});
});

describe('resolveWikiLink', () => {
	it('resolves a plain reference exactly as before', () => {
		expect(resolveWikiLink('Notes', undefined, indices, '')).toEqual({
			kind: 'file',
			path: 'Notes.md',
			display: 'Notes',
		});
	});

	it('resolves a heading link to its note (the reported case)', () => {
		const heading = 'Fixes landed (2026-10-27, the answer key is sealed at rest)';
		expect(resolveWikiLink(`${READINESS}#${heading}`, undefined, indices, '')).toEqual({
			kind: 'file',
			path: `Course Content/Labs/${READINESS}.md`,
			display: `${READINESS} > ${heading}`,
			heading: 'fixes-landed-2026-10-27-the-answer-key-is-sealed-at-rest',
		});
	});

	it('prefers the alias for the label', () => {
		expect(resolveWikiLink('Notes#Today', 'today', indices, '')).toEqual({
			kind: 'file',
			path: 'Notes.md',
			display: 'today',
			heading: 'today',
		});
	});

	it('resolves nested headings and block references to the note', () => {
		expect(resolveWikiLink('Notes#H1#H2', undefined, indices, '')).toMatchObject({
			kind: 'file',
			heading: 'h2',
		});
		expect(resolveWikiLink('Notes#^abc', undefined, indices, '')).toEqual({
			kind: 'file',
			path: 'Notes.md',
			display: 'Notes > ^abc',
		});
	});

	it('resolves a folder path with a heading', () => {
		expect(resolveWikiLink(`Labs/${READINESS}#Gaps`, undefined, indices, '')).toMatchObject({
			kind: 'file',
			path: `Course Content/Labs/${READINESS}.md`,
		});
	});

	it('keeps an ampersand in the note name', () => {
		expect(
			resolveWikiLink('NorseStar Range - Chain Map & Answer Key#Control', undefined, indices, '')
		).toMatchObject({
			kind: 'file',
			path: 'Course Content/Labs/NorseStar Range - Chain Map & Answer Key.md',
		});
	});

	it('prefers a file whose name really contains #', () => {
		expect(resolveWikiLink('C#', undefined, indices, '')).toEqual({
			kind: 'file',
			path: 'C#.md',
			display: 'C#',
		});
	});

	it('turns a same-note heading into a github-slugger anchor', () => {
		expect(
			resolveWikiLink(
				'#Fixes landed (2026-10-27, the answer key is sealed at rest)',
				undefined,
				indices,
				''
			)
		).toEqual({
			kind: 'anchor',
			href: '#fixes-landed-2026-10-27-the-answer-key-is-sealed-at-rest',
			display: 'Fixes landed (2026-10-27, the answer key is sealed at rest)',
		});
	});

	it('anchors a nested same-note heading on its innermost heading', () => {
		expect(resolveWikiLink('#Setup#Install Steps', undefined, indices, '')).toMatchObject({
			kind: 'anchor',
			href: '#install-steps',
		});
	});

	it('returns null for a same-note block reference (no anchor exists)', () => {
		expect(resolveWikiLink('#^abc', undefined, indices, '')).toBeNull();
	});

	it('returns null when the note does not exist, with or without a fragment', () => {
		expect(resolveWikiLink('Missing', undefined, indices, '')).toBeNull();
		expect(resolveWikiLink('Missing#Heading', undefined, indices, '')).toBeNull();
	});

	it('returns null for a bare #', () => {
		expect(resolveWikiLink('#', undefined, indices, '')).toBeNull();
	});
});

describe('splitLinkFragment', () => {
	it('splits the file from the heading it names', () => {
		expect(splitLinkFragment('Notes.md#today')).toEqual({ path: 'Notes.md', heading: 'today' });
	});

	it("slugs Obsidian's encoded heading text and leaves the path encoded", () => {
		expect(splitLinkFragment('My%20Notes.md#Install%20Steps')).toEqual({
			path: 'My%20Notes.md',
			heading: 'install-steps',
		});
	});

	it('keeps an encoded %23 in the file name', () => {
		expect(splitLinkFragment('C%23.md#Today')).toEqual({ path: 'C%23.md', heading: 'today' });
	});

	it('gives no heading for a block id or an empty fragment', () => {
		expect(splitLinkFragment('Notes.md#^abc')).toEqual({ path: 'Notes.md' });
		expect(splitLinkFragment('Notes.md#')).toEqual({ path: 'Notes.md' });
	});

	it('does not throw on a malformed escape', () => {
		expect(splitLinkFragment('Notes.md#100%')?.path).toBe('Notes.md');
	});

	it('returns null when there is nothing to split', () => {
		expect(splitLinkFragment('Notes.md')).toBeNull();
		expect(splitLinkFragment('#today')).toBeNull();
	});
});
