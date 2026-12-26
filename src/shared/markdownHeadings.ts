/**
 * Markdown headings: the scan, the slug, and the lookup from one to the other.
 *
 * Slugs come from `github-slugger`, the same slugger `rehype-slug` and the Fast
 * tier's `applyHeadingSlugs` use, so a slug from here matches the `id` on the
 * rendered heading. Renderer and CLI both read headings through this module, so
 * `maestro-cli open-file --heading` finds exactly what a clicked link finds.
 */

import GithubSlugger, { slug } from 'github-slugger';

export interface MarkdownHeading {
	/** Heading depth, 1-6. */
	level: number;
	text: string;
	/** Document-unique slug: repeats get `-1`, `-2`, ... */
	slug: string;
	/** 1-based source line. */
	line: number;
}

/** Every ATX heading in document order, skipping fenced code blocks. */
export function scanMarkdownHeadings(content: string): MarkdownHeading[] {
	const headings: MarkdownHeading[] = [];
	const lines = content.split('\n');
	let inCodeFence = false;
	const slugger = new GithubSlugger();

	for (let i = 0; i < lines.length; i++) {
		if (/^ {0,3}(`{3,}|~{3,})/.test(lines[i])) {
			inCodeFence = !inCodeFence;
			continue;
		}
		if (inCodeFence) continue;

		const match = lines[i].match(/^(#{1,6})\s+(.+)$/);
		if (match) {
			const text = match[2].trim();
			headings.push({ level: match[1].length, text, slug: slugger.slug(text), line: i + 1 });
		}
	}

	return headings;
}

/**
 * Slug for a heading the user or a link NAMED, in any form they may write it:
 * `My Heading`, `## My Heading`, `#my-heading`, or the slug itself. A repeated
 * heading resolves to its first occurrence; pass `my-heading-1` for the next.
 */
export function headingSlug(name: string): string {
	return slug(name.trim().replace(/^#+\s*/, ''));
}

/** 1-based source line of the heading with this slug, or null when there is none. */
export function findHeadingLine(content: string, headingSlugToFind: string): number | null {
	const found = scanMarkdownHeadings(content).find((h) => h.slug === headingSlugToFind);
	return found ? found.line : null;
}
