/**
 * Computer History - the parts of a digest file (pure, renderer-safe).
 *
 * The scheduler writes every digest as a fixed header followed by the
 * writer's answer (`src/main/computer-history/digests.ts`):
 *
 *     # 15-minute digest <startIso> - <endIso>
 *
 *     Segment: `segments/...` (N events). Written by <writer>.
 *
 *     <summary markdown>
 *
 * A 6-hour roll-up has the same shape with a `From N 15-minute digest(s).`
 * provenance line, and ends with a `### Sources` list of the digests it was
 * written from (`formatDigestSources()` in `./digestFormat`). The header and
 * the sources are bookkeeping: the window is already known from
 * the file name, and the provenance line names the same writer on every file.
 * Search matches the SUMMARY only, or every digest would match the model's name.
 */

import { collapseWhitespace } from '../stringUtils';

/** A digest body split into its header and the writer's answer. */
export interface DigestBodyParts {
	/** The `Segment: ...` / `From ...` provenance line, without markdown, or null. */
	provenance: string | null;
	/** The writer's answer: markdown, untrusted. */
	summary: string;
	/** A roll-up's source digests (store-relative paths), in time order. */
	sources: string[];
}

const PROVENANCE_RE = /^(Segment:|From \d+ )/;
const SOURCES_HEADING = '### Sources';
const SOURCE_LINE_RE = /^- `([^`]+)`$/;

/**
 * Cut the scheduler-written `### Sources` footer off a summary. Only a last
 * section whose every line is a source path counts, so a writer that uses the
 * same heading for its own text keeps it.
 */
function splitSources(summary: string): { summary: string; sources: string[] } {
	const lines = summary.split('\n');
	const at = lines.lastIndexOf(SOURCES_HEADING);
	if (at === -1) return { summary, sources: [] };
	const sources: string[] = [];
	for (const line of lines.slice(at + 1)) {
		if (line.trim() === '') continue;
		const match = SOURCE_LINE_RE.exec(line.trim());
		if (!match) return { summary, sources: [] };
		sources.push(match[1]);
	}
	return { summary: lines.slice(0, at).join('\n').trim(), sources };
}

/** Split a digest file's text. Text that lacks the header comes back whole. */
export function splitDigestBody(body: string): DigestBodyParts {
	const lines = body.replace(/\r\n/g, '\n').split('\n');
	let i = 0;
	const skipBlank = () => {
		while (i < lines.length && lines[i].trim() === '') i++;
	};
	skipBlank();
	if (i < lines.length && /^# .*digest|^# .*roll-up/i.test(lines[i])) {
		i++;
		skipBlank();
	} else {
		return { provenance: null, summary: body.trim(), sources: [] };
	}
	let provenance: string | null = null;
	if (i < lines.length && PROVENANCE_RE.test(lines[i])) {
		provenance = lines[i].replace(/`/g, '').trim();
		i++;
	}
	return { provenance, ...splitSources(lines.slice(i).join('\n').trim()) };
}

/** A digest summary split into what a timeline row shows up front and what it folds. */
export interface DigestSummaryParts {
	/** The `**title**` line the format asks for, without the asterisks, or null. */
	title: string | null;
	/** The one-sentence paragraph after the title, or null. */
	lead: string | null;
	/** Everything after the lead (Threads, Open items, Context to keep): markdown, untrusted. */
	details: string;
}

const TITLE_LINE_RE = /^\*\*(.+?)\*\*$/;

/**
 * Split a digest summary (`splitDigestBody().summary`) into its title, lead
 * sentence, and the sections below them (`digestFormatInstructions()` is the
 * shape). A summary whose first line is not a bold title comes back whole as
 * `details`, so a writer that ignored the format still shows everything.
 */
export function splitDigestSummary(summary: string): DigestSummaryParts {
	const paragraphs = summary
		.replace(/\r\n/g, '\n')
		.trim()
		.split(/\n\s*\n/);
	const title = TITLE_LINE_RE.exec(paragraphs[0]?.trim() ?? '')?.[1].trim();
	if (!title) return { title: null, lead: null, details: summary.trim() };
	const next = paragraphs[1]?.trim() ?? '';
	const hasLead = next !== '' && !/^(#|[-*+] |\d+\. )/.test(next);
	return {
		title,
		lead: hasLead ? next.replace(/\s*\n\s*/g, ' ') : null,
		details: paragraphs
			.slice(hasLead ? 2 : 1)
			.join('\n\n')
			.trim(),
	};
}

/** Share of a digest's bullets found word for word in the previous digest that marks a copy. */
const REPEAT_BULLET_SHARE = 0.6;

function normalizedBullets(details: string): string[] {
	return details
		.split('\n')
		.map((line) => collapseWhitespace(line).toLowerCase())
		.filter((line) => /^[-*+] /.test(line) && line.slice(2) !== 'none seen.');
}

/**
 * Whether a new digest restates the previous one instead of describing its
 * own window. A small model handed the previous digest "for continuity" on a
 * window with little activity copies it: the same lead sentence, the same
 * bullets. Thread names and titles may repeat when the work continues, so
 * those alone are not a copy. Both arguments are summaries
 * (`splitDigestBody().summary`), not whole files.
 */
export function digestRepeatsPrevious(previousSummary: string, nextSummary: string): boolean {
	const prev = splitDigestSummary(previousSummary);
	const next = splitDigestSummary(nextSummary);
	if (prev.lead && next.lead) {
		if (
			collapseWhitespace(prev.lead).toLowerCase() === collapseWhitespace(next.lead).toLowerCase()
		) {
			return true;
		}
	}
	const nextBullets = normalizedBullets(next.details);
	if (nextBullets.length < 2) return false;
	const previous = new Set(normalizedBullets(prev.details));
	const copied = nextBullets.filter((bullet) => previous.has(bullet)).length;
	return copied / nextBullets.length >= REPEAT_BULLET_SHARE;
}
