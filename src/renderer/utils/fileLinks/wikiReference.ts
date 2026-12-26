/**
 * The target of an Obsidian-style `[[wiki link]]`, and of a markdown link
 * that points into a note (`[text](Note.md#heading)`).
 *
 * Obsidian treats `#` as the start of a fragment: `[[Note#Heading]]` links to
 * a heading inside Note, `[[Note#H1#H2]]` to H2 nested under H1,
 * `[[Note#^id]]` to a block, and `[[#Heading]]` to a heading in the same note.
 * The file matcher knows only file names, so the fragment must come off before
 * the lookup. Left on, the whole reference fails to resolve and the link
 * renders as raw `[[...]]` text.
 *
 * Shared by the Rich tier (`remarkFileLinks`), the Fast tier
 * (`markdownItAdapter`) and the Document Graph (`markdownLinkParser`), so a
 * reference resolves the same way on every surface.
 */

import { safeDecodeURIComponent } from '../../../shared/stringUtils';
import { headingSlug } from '../../../shared/markdownHeadings';
import { findClosestMatch, type FileTreeIndices } from './matcher';

export interface WikiReference {
	/** The note part (`Note`, `Folder/Note`), or `''` for a same-note link. */
	target: string;
	/** Heading path, outermost first: `[[Note#H1#H2]]` gives `['H1', 'H2']`. */
	headings: string[];
	/** Block id from `[[Note#^id]]`, without the caret. */
	blockId?: string;
}

/** Split a wiki-link reference (the part before any `|alias`) into its note and fragment. */
export function parseWikiReference(reference: string): WikiReference {
	const hashIndex = reference.indexOf('#');
	if (hashIndex === -1) return { target: reference.trim(), headings: [] };

	const target = reference.slice(0, hashIndex).trim();
	const segments = reference
		.slice(hashIndex + 1)
		.split('#')
		.map((segment) => segment.trim())
		.filter(Boolean);

	const last = segments[segments.length - 1];
	if (last?.startsWith('^')) {
		const blockId = last.slice(1).trim();
		return { target, headings: segments.slice(0, -1), ...(blockId ? { blockId } : {}) };
	}
	return { target, headings: segments };
}

/** Whether the reference points inside a note rather than at the note itself. */
export function hasWikiFragment(ref: WikiReference): boolean {
	return ref.headings.length > 0 || ref.blockId !== undefined;
}

/**
 * The label Obsidian shows for an un-aliased reference with a fragment:
 * `Note > Heading`, `Note > H1 > H2`, `Note > ^id`, or just `Heading` for a
 * same-note link.
 */
export function wikiReferenceLabel(ref: WikiReference): string {
	const parts = [ref.target, ...ref.headings];
	if (ref.blockId) parts.push(`^${ref.blockId}`);
	return parts.filter(Boolean).join(' > ');
}

/** Where a resolved wiki link goes: a file in the tree, or an anchor in this document. */
export type ResolvedWikiLink =
	| {
			kind: 'file';
			path: string;
			display: string;
			/** Slug of the heading to land on. Absent for a block id, which has no anchor. */
			heading?: string;
	  }
	| { kind: 'anchor'; href: string; display: string };

/**
 * Resolve the inside of a `[[...]]` link against the file tree.
 *
 * The reference is tried exactly as written first, so a file whose name
 * really contains `#` (`C#.md`) keeps resolving. Only when that fails does
 * the fragment come off. A same-note heading link becomes an in-page
 * `#slug` anchor, slugged by `github-slugger` like every heading id the
 * previews render (`rehype-slug`, `applyHeadingSlugs`).
 *
 * Returns null when nothing matches, so the caller leaves the text alone.
 */
export function resolveWikiLink(
	reference: string,
	alias: string | undefined,
	indices: FileTreeIndices,
	cwd: string
): ResolvedWikiLink | null {
	const literal = findClosestMatch(reference, indices, cwd);
	if (literal) return { kind: 'file', path: literal, display: alias || reference };

	const parsed = parseWikiReference(reference);
	const display = alias || (hasWikiFragment(parsed) ? wikiReferenceLabel(parsed) : parsed.target);

	// Block ids have no anchor in the rendered document; only headings do. With
	// both (`#Heading#^id`), the enclosing heading is the closest we can land.
	const lastHeading = parsed.headings[parsed.headings.length - 1];
	const heading = lastHeading ? headingSlug(lastHeading) : '';

	if (!parsed.target) {
		return heading ? { kind: 'anchor', href: `#${heading}`, display } : null;
	}
	if (parsed.target === reference) return null;

	const path = findClosestMatch(parsed.target, indices, cwd);
	return path ? { kind: 'file', path, display, ...(heading ? { heading } : {}) } : null;
}

/** A markdown link destination split at its `#fragment`. */
export interface SplitLink {
	path: string;
	/** Slug of the heading the fragment names. Absent for an empty or block fragment. */
	heading?: string;
}

/**
 * Split a markdown link destination (`Note.md#my-heading`) into the file and
 * the heading inside it. Returns null when there is no fragment to remove or
 * nothing before it, so callers only retry a lookup when the retry can differ.
 *
 * Pass the href still percent-encoded: an encoded `%23` belongs to the file
 * name. `path` comes back encoded; `heading` is decoded and slugged, so both
 * the GitHub form (`#my-heading`) and Obsidian's (`#My%20Heading`) match the
 * id on the rendered heading.
 */
export function splitLinkFragment(href: string): SplitLink | null {
	const hashIndex = href.indexOf('#');
	if (hashIndex <= 0) return null;
	const { headings } = parseWikiReference(safeDecodeURIComponent(href.slice(hashIndex)));
	const heading = headings.length > 0 ? headingSlug(headings[headings.length - 1]) : '';
	return { path: href.slice(0, hashIndex), ...(heading ? { heading } : {}) };
}
