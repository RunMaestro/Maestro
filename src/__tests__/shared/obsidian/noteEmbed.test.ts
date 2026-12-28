/** Which lines are note embeds. Both preview tiers ask this one matcher. */

import { describe, expect, it } from 'vitest';
import { matchNoteEmbedLine, parseNoteEmbed } from '../../../shared/obsidian/noteEmbed';

describe('matchNoteEmbedLine', () => {
	it.each([
		['![[Note]]', 'Note'],
		['  ![[Folder/Note#A heading|Shown]]  ', 'Folder/Note#A heading|Shown'],
		['![[#^block]]', '#^block'],
		['![[report.pdf]]', 'report.pdf'],
	])('takes %s', (line, inner) => {
		expect(matchNoteEmbedLine(line)).toBe(inner);
	});

	it.each(['[[Note]]', 'see ![[Note]]', '![[Note]] ![[Other]]', '![[ ]]', '![[|alias]]'])(
		'leaves %s',
		(line) => {
			expect(matchNoteEmbedLine(line)).toBeNull();
		}
	);

	it.each(['![[photo.png]]', '![[photo.JPG|300]]', '![[talk.mp3]]', '![[clip.mp4]]'])(
		'leaves the image or media embed %s to its own renderer',
		(line) => {
			expect(matchNoteEmbedLine(line)).toBeNull();
		}
	);
});

it('splits the alias from the reference', () => {
	expect(parseNoteEmbed('Note#H | Shown ')).toEqual({ reference: 'Note#H', alias: 'Shown' });
	expect(parseNoteEmbed('Note|')).toEqual({ reference: 'Note' });
});
