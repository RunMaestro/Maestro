/**
 * The inside of an Obsidian `[[wiki link]]` or `![[embed]]`, split into the note it
 * names and the place inside that note. Resolving the note to a file belongs to the
 * caller: `resolveWikiLink()` against the preview's file tree, `VaultIndex.resolveLink()`
 * against a vault.
 */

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
