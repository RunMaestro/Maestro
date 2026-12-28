/** The part of a note an embed shows. */

import { describe, expect, it } from 'vitest';
import { extractNoteSection } from '../../../shared/obsidian/noteSection';
import { parseWikiReference } from '../../../shared/wikiReference';

const NOTE = [
	'---',
	'status: open',
	'---',
	'# Plan',
	'intro',
	'## Goals',
	'ship it',
	'### Later',
	'rest',
	'```',
	'## not a heading',
	'```',
	'## Notes',
	'para one',
	'line two ^p1',
	'',
	'- item',
	'  - child ^c1',
	'    - grandchild',
	'  - sibling',
	'',
	'| a |',
	'| - |',
	'| 1 |',
	'',
	'^table',
].join('\n');

const section = (reference: string, note = NOTE) =>
	extractNoteSection(note, parseWikiReference(reference));

describe('extractNoteSection', () => {
	it('shows a whole note without its frontmatter', () => {
		expect(section('Note')).toBe(NOTE.split('\n').slice(3).join('\n'));
	});

	it('shows a heading down to the next one of the same or a higher level', () => {
		expect(section('Note#Goals')).toBe(
			'## Goals\nship it\n### Later\nrest\n```\n## not a heading\n```'
		);
		expect(section('Note#Plan#goals#later')).toMatch(/^### Later\nrest/);
	});

	it('is null for a heading the note, or the named parent, does not have', () => {
		expect(section('Note#Missing')).toBeNull();
		expect(section('Note#not a heading')).toBeNull();
		expect(section('Note#Notes#Goals')).toBeNull();
	});

	it('shows the block an id marks, without the id', () => {
		expect(section('Note#^p1')).toBe('para one\nline two');
		expect(section('Note#^P1')).toBe('para one\nline two');
		expect(section('Note#^nope')).toBeNull();
	});

	it('shows a list item with the items nested in it, and not its siblings', () => {
		expect(section('Note#^c1')).toBe('- child\n  - grandchild');
	});

	it('shows the block above an id that stands alone', () => {
		expect(section('Note#^table')).toBe('| a |\n| - |\n| 1 |');
	});

	it('reads a note with Windows line endings', () => {
		expect(section('Note#^p1', NOTE.replace(/\n/g, '\r\n'))).toBe('para one\nline two');
	});
});
