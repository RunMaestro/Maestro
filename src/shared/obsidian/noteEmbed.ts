/**
 * Obsidian note embeds: `![[Note]]`, `![[Note#Heading]]`, and `![[Note#^block]]` alone on a line.
 *
 * Both preview tiers turn such a line into a code fence of {@link NOTE_EMBED_LANGUAGE} that holds the text
 * between the brackets, and one React component (`NoteEmbed`) draws it. An embed inside a sentence stays a
 * link. An image, audio, or video embed is not a note embed and keeps its own path.
 */

import { IMAGE_FILE_EXTENSIONS, getFileExtension } from '../fileCategories';
import { getMediaKind } from '../mediaTypes';

/** The fence language both tiers emit. Word characters only: the code block renderer reads no more. */
export const NOTE_EMBED_LANGUAGE = 'noteembed';

const EMBED_LINE = /^!\[\[([^\]|]+(?:\|[^\]]*)?)\]\]$/;

export interface NoteEmbedSource {
	/** What the embed names: `Note`, `Folder/Note#Heading`, `#^block`. */
	reference: string;
	/** Text after the pipe. */
	alias?: string;
}

/** Split the text between an embed's brackets. */
export function parseNoteEmbed(inner: string): NoteEmbedSource {
	const pipe = inner.indexOf('|');
	if (pipe < 0) return { reference: inner.trim() };
	const alias = inner.slice(pipe + 1).trim();
	return { reference: inner.slice(0, pipe).trim(), ...(alias ? { alias } : {}) };
}

/** The text between the brackets when `line` is a note embed and nothing else, or null. */
export function matchNoteEmbedLine(line: string): string | null {
	const inner = EMBED_LINE.exec(line.trim())?.[1];
	if (!inner) return null;
	const { reference } = parseNoteEmbed(inner);
	if (!reference) return null;
	const isImage = IMAGE_FILE_EXTENSIONS.has(getFileExtension(reference));
	return isImage || getMediaKind(reference) ? null : inner.trim();
}

/** Whether any line of `content` may hold a note embed. */
export function hasNoteEmbedSyntax(content: string): boolean {
	return content.includes('![[');
}
