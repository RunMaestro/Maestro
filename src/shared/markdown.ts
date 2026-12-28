/**
 * Markdown helpers safe to use from both main and renderer.
 *
 * Kept dependency-free (no DOMPurify, no React) so this module can be imported
 * from main-process code paths like Cue history recording.
 */

// A table row is a line wrapped in pipes (| col | col |); a separator is a
// pipe/dash/colon-only line (|---|:--:|). Shared by stripMarkdown(), which
// drops both, and flattenMarkdownTables(), which keeps the rows' cell text, so
// the two cannot disagree about what a table is.
const TABLE_ROW_LINE = /^[ \t]*\|.*\|[ \t]*$/gm;
const TABLE_SEPARATOR_LINE = /^[ \t]*(?=.*\|)[ \t:|-]*-{2,}[ \t:|-]*$/gm;

/**
 * Rewrite markdown table grids as plain text: each row becomes its cells
 * joined with ` · `, and separator rows are dropped. An escaped `\|` is a
 * literal pipe inside a cell, not a boundary, and comes out as `|`.
 *
 * For a preview that would otherwise be left with nothing: stripMarkdown()
 * drops tables outright because raw `| col | col |` pipes render as garbage in
 * list views, which is right beside prose and wrong when the table IS the
 * whole answer.
 *
 * Most callers want `stripMarkdown(text, { tables: 'flatten' })`, which runs
 * this at the step where tables are otherwise dropped. By then code fences,
 * inline code and emphasis are unwrapped, so a row wrapped in any of them
 * starts with a pipe and is found; on raw text such a row is missed.
 */
export const flattenMarkdownTables = (text: string): string =>
	text.replace(TABLE_SEPARATOR_LINE, '').replace(TABLE_ROW_LINE, (row) =>
		row
			.split(/(?<!\\)\|/)
			.map((cell) => cell.replace(/\\\|/g, '|').trim())
			.filter(Boolean)
			.join(' · ')
	);

export interface StripMarkdownOptions {
	/**
	 * What happens to table grids. `'drop'` (the default) removes them, which
	 * is right for a list row where a table sits beside prose. `'flatten'`
	 * keeps their cell text via {@link flattenMarkdownTables}, for a preview
	 * whose whole answer may be a table.
	 */
	tables?: 'drop' | 'flatten';
	/**
	 * What happens to raw HTML tags and comments outside code. `'keep'` (the
	 * default) leaves them. `'strip'` replaces each with a space and keeps the
	 * text between them, for a snippet of a message that embeds inline SVG or
	 * HTML. Callers that strip should collapse whitespace afterwards.
	 */
	htmlTags?: 'keep' | 'strip';
}

// An HTML comment, or an opening, closing or self-closing tag. The name must
// start with a letter, so prose like `a < b` or `<-` is left alone.
const HTML_TAG = /<!--[\s\S]*?-->|<\/?[a-zA-Z][\w:-]*(?:\s[^<>]*)?\/?>/g;

/**
 * Strip markdown formatting to plain text.
 *
 * Removes code blocks, inline code, bold/italic, headers, blockquotes,
 * horizontal rules, links, images, strikethrough, tables, and normalizes
 * lists. Table grids in particular must never reach list/preview views (e.g.
 * the History list) where raw `| col | col |` pipes render as garbage, so they
 * are dropped unless `options.tables` asks for their cell text instead.
 */
export const stripMarkdown = (text: string, options: StripMarkdownOptions = {}): string => {
	// Shield fenced code blocks and inline code spans while stripping emphasis so
	// literal underscores/asterisks inside code (e.g. `some_value_name`) stay intact.
	// Restore their unwrapped contents before table handling so tables inside
	// code spans/fences are still recognized as pipe rows.
	const protectedCode: string[] = [];
	const stash = (inner: string): string => {
		const idx = protectedCode.length;
		protectedCode.push(inner);
		return `\u0000CODE_${idx}\u0000`;
	};

	const shielded = text
		// Remove code blocks (```...```) - keep the inner code content
		.replace(/```[\s\S]*?```/g, (match) => {
			const lines = match.split('\n');
			return stash(lines.slice(1, -1).join('\n'));
		})
		// Remove inline code backticks
		.replace(/`([^`]+)`/g, (_match, inner: string) => stash(inner));

	// Tags are removed while code is shielded, so `<div>` inside a code span or
	// fence survives as the literal text the author meant.
	const detagged = options.htmlTags === 'strip' ? shielded.replace(HTML_TAG, ' ') : shielded;

	const unwrapped = detagged
		// Remove bold/italic (___text___, __text__, _text_, ***text***, **text**, *text*).
		// Evaluate underscore emphasis boundaries BEFORE stripping asterisks so
		// adjacent runs like `**bold**_italic_` and `_italic_**bold**` unwrap cleanly
		// while intraword underscores (`foo_bar_baz`) stay literal.
		.replace(/(?<!\w)___(.+?)___(?!\w)/g, '$1')
		.replace(/(?<!\w)__(.+?)__(?!\w)/g, '$1')
		.replace(/(?<!\w)_(.+?)_(?!\w)/g, '$1')
		.replace(/\*\*\*(.+?)\*\*\*/g, '$1')
		.replace(/\*\*(.+?)\*\*/g, '$1')
		.replace(/\*(.+?)\*/g, '$1')
		// Restore unwrapped code contents before line/table normalization
		.replace(/\u0000CODE_(\d+)\u0000/g, (_match, idx: string) => protectedCode[Number(idx)] ?? '')
		// Remove headers (# text)
		.replace(/^#{1,6}\s+/gm, '')
		// Remove blockquotes (> text)
		.replace(/^>\s*/gm, '')
		// Remove horizontal rules
		.replace(/^[-*_]{3,}\s*$/gm, '---')
		// Remove link formatting [text](url) -> text
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		// Remove image formatting ![alt](url) -> alt
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
		// Remove strikethrough
		.replace(/~~(.+?)~~/g, '$1');

	// Markdown table rows and separators. Runs before any caller collapses
	// whitespace, so line anchoring works on multi-line output, and after
	// everything above, so a row that was wrapped in a fence, inline code or
	// emphasis now starts with a pipe like any other.
	const tablesHandled =
		options.tables === 'flatten'
			? flattenMarkdownTables(unwrapped)
			: unwrapped.replace(TABLE_ROW_LINE, '').replace(TABLE_SEPARATOR_LINE, '');

	return (
		tablesHandled
			// Collapse inline pipe-cell runs (3+ pipes) that survive whitespace
			// flattening - covers already-stored summaries where a table was
			// joined onto one line, e.g. "Summary: | Step | Result | |---|---| |".
			// Requires 3+ pipes so prose like "a | b" is left untouched.
			.replace(/(?:[ \t]*\|[^|\n]*){2,}\|/g, ' ')
			// Clean up bullet points - convert to simple dashes
			.replace(/^[\s]*[-*+]\s+/gm, '- ')
			// Clean up numbered lists - keep the numbers
			.replace(/^[\s]*(\d+)\.\s+/gm, '$1. ')
	);
};
