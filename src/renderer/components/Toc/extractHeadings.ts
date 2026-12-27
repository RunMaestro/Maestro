/**
 * Markdown heading extraction for the table of contents.
 *
 * Lives in the shared TOC library because every surface that renders markdown
 * and offers a jump list needs the same entries: File Preview and Director's
 * Notes today. The scan and its slugs live in `src/shared/markdownHeadings.ts`,
 * so these slugs match the `id`s on the rendered headings.
 */

import { scanMarkdownHeadings } from '../../../shared/markdownHeadings';
import type { TocEntry } from './types';

/** Extract headings from markdown content for a table of contents. */
export const extractHeadings = (content: string): TocEntry[] =>
	scanMarkdownHeadings(content).map(({ level, text, slug }) => ({ level, text, slug }));
