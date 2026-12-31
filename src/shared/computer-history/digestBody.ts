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
 * provenance line (a daily digest says `From N digest(s).`), and ends with a
 * `### Sources` list of the digests it was written from (`formatDigestSources()`
 * in `./digestFormat`). The header and the sources are bookkeeping: the window
 * is already known from the file name, and the provenance line names the same
 * writer on every file.
 * Search matches the SUMMARY only, or every digest would match the model's name.
 */

import { collapseWhitespace, escapeRegExp } from '../stringUtils';
import { DIGEST_SECTIONS, DIGEST_TITLE_PLACEHOLDER } from './digestFormat';

/** A digest body split into its header and the writer's answer. */
export interface DigestBodyParts {
	/** The `Segment: ...` / `From ...` provenance line, without markdown, or null. */
	provenance: string | null;
	/** The writer's answer: markdown, untrusted. */
	summary: string;
	/** The source digests of a roll-up or a daily digest (store-relative paths), in time order. */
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

/**
 * A writer's answer without the output template it pasted above its digest.
 * An answer with no template comes back unchanged. Null when no titled digest
 * follows the template: the rest is then the prompt itself, captured screen
 * text included, and must not be written.
 */
export function stripEchoedDigestFormat(answer: string): string | null {
	const lines = answer.replace(/\r\n/g, '\n').split('\n');
	const echoAt = lines.map((line) => line.trim()).lastIndexOf(DIGEST_TITLE_PLACEHOLDER);
	if (echoAt === -1) return answer;
	const titleAt = lines.findIndex((line, i) => i > echoAt && TITLE_LINE_RE.test(line.trim()));
	return titleAt === -1 ? null : lines.slice(titleAt).join('\n');
}

/** One top-level bullet of a digest summary, with its continuation lines. */
interface DigestBullet {
	/** The `### ` heading the bullet sits under, or null above the first heading. */
	section: string | null;
	/** The `- ` line first, then any indented lines that continue it. */
	lines: string[];
}

type DigestLine = { text: string } | { bullet: DigestBullet };

const HEADING_RE = /^###\s+(.+?)\s*$/;
const TOP_BULLET_RE = /^[-*+] /;
const THREAD_NAME_RE = /^[-*+] \*\*(.+?)\*\*/;

/** A digest summary as lines, with each top-level bullet grouped under its section. */
function parseDigestLines(summary: string): DigestLine[] {
	const out: DigestLine[] = [];
	let section: string | null = null;
	let open: DigestBullet | null = null;
	for (const line of summary.replace(/\r\n/g, '\n').split('\n')) {
		const heading = HEADING_RE.exec(line);
		if (heading) {
			section = heading[1];
			open = null;
		} else if (TOP_BULLET_RE.test(line)) {
			open = { section, lines: [line] };
			out.push({ bullet: open });
			continue;
		} else if (open && line.trim() !== '' && /^\s/.test(line)) {
			open.lines.push(line);
			continue;
		} else {
			open = null;
		}
		out.push({ text: line });
	}
	return out;
}

/** The summary again, without the bullets `keep` refuses. */
function joinDigestLines(lines: DigestLine[], keep: (bullet: DigestBullet) => boolean): string {
	return lines
		.flatMap((line) => ('text' in line ? [line.text] : keep(line.bullet) ? line.bullet.lines : []))
		.join('\n');
}

function digestBullets(lines: DigestLine[]): DigestBullet[] {
	return lines.flatMap((line) => ('bullet' in line ? [line.bullet] : []));
}

function inSection(bullet: DigestBullet, heading: string): boolean {
	return bullet.section?.trim().toLowerCase() === heading.toLowerCase();
}

function normalizedBullet(bullet: DigestBullet): string {
	return collapseWhitespace(bullet.lines[0]).toLowerCase();
}

/** The "- None seen." an empty Open items section holds: a placeholder, not content. */
function isPlaceholder(bullet: DigestBullet): boolean {
	return normalizedBullet(bullet).slice(2) === 'none seen.';
}

/** A thread bullet's bold name as written, or null for a bullet without one. */
function threadLabel(bullet: DigestBullet): string | null {
	const name = THREAD_NAME_RE.exec(bullet.lines[0])?.[1].replace(/:\s*$/, '');
	return name ? collapseWhitespace(name) : null;
}

/** The same name, lower-cased for comparison. */
function threadName(bullet: DigestBullet): string | null {
	return threadLabel(bullet)?.toLowerCase() ?? null;
}

/** One thread of work, as a digest names it. */
export interface DigestThread {
	name: string;
	/** What was done: inline markdown, untrusted. Empty when the bullet is a bare name. */
	text: string;
}

/** A bullet's text on one line, without its marker. */
function bulletText(bullet: DigestBullet): string {
	return collapseWhitespace(bullet.lines.join(' ').replace(TOP_BULLET_RE, ''));
}

/**
 * The named threads of a digest summary, in order. The "Other" bullet the
 * format asks for (short unrelated moments) names no work and is left out, as
 * is a bullet with no bold name.
 */
export function digestThreads(summary: string): DigestThread[] {
	return digestBullets(parseDigestLines(summary))
		.filter((b) => inSection(b, DIGEST_SECTIONS.threads))
		.flatMap((b) => {
			const name = threadLabel(b);
			if (!name || name.toLowerCase() === 'other') return [];
			const text = bulletText(b)
				.replace(/^\*\*.+?\*\*/, '')
				.replace(/^\s*:\s*/, '');
			return [{ name, text: text.trim() }];
		});
}

/** The open items of a digest summary (inline markdown, untrusted), without the placeholder. */
export function digestOpenItems(summary: string): string[] {
	return digestBullets(parseDigestLines(summary))
		.filter((b) => inSection(b, DIGEST_SECTIONS.open) && !isPlaceholder(b))
		.map(bulletText)
		.filter(Boolean);
}

/** Share of a digest's bullets found word for word in the previous digest that marks a copy. */
const REPEAT_BULLET_SHARE = 0.6;

function normalizedBullets(details: string, section?: string): string[] {
	return digestBullets(parseDigestLines(details))
		.filter((b) => !isPlaceholder(b) && (section === undefined || inSection(b, section)))
		.map(normalizedBullet);
}

/** Whether at least REPEAT_BULLET_SHARE of `next` (two bullets or more) is in `previous`. */
function mostlyCopied(previous: string[], next: string[]): boolean {
	if (next.length < 2) return false;
	const seen = new Set(previous);
	return next.filter((bullet) => seen.has(bullet)).length / next.length >= REPEAT_BULLET_SHARE;
}

/**
 * Whether a new digest restates the previous one instead of describing its
 * own window. A small model handed the previous digest "for continuity" on a
 * window with little activity copies it: the same lead sentence, the same
 * bullets. Thread names and titles may repeat when the work continues, so
 * those alone are not a copy. The thread bullets are also checked on their
 * own, so new Open items and Context bullets cannot dilute a copied Threads
 * section under the share. Both arguments are summaries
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
	if (mostlyCopied(normalizedBullets(prev.details), normalizedBullets(next.details))) return true;
	const threads = DIGEST_SECTIONS.threads;
	return mostlyCopied(
		normalizedBullets(prev.details, threads),
		normalizedBullets(next.details, threads)
	);
}

/** Words too common to show that a thread's subject appears in a window. */
const SUPPORT_STOP_WORDS = new Set(
	'the this that these those and for with from into onto about after before other person user users their they his her its was were has have had are not but all any each more most some such than then also via per one two new old own same'.split(
		' '
	)
);
const SUPPORT_TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}._@/-]*[\p{L}\p{N}]/gu;

/** The words of a text that say what it is about: lower-cased, three characters or more, no filler. */
export function subjectWords(text: string): Set<string> {
	return new Set(
		(text.match(SUPPORT_TOKEN_RE) ?? [])
			.map((word) => word.toLowerCase())
			.filter((word) => word.length >= 3 && !SUPPORT_STOP_WORDS.has(word))
	);
}

/** A name nothing else is called: `PedTome`, `SEC590`, `runmaestro.ai`, `@golub`. */
const IDENTIFIER_RE = /\p{Ll}\p{Lu}|\p{L}{2}\d|[\p{L}\p{N}]{2}\.\p{L}{2}|@\p{L}/u;
/** A short acronym (`SSH`, `API`): as likely a page's vocabulary as this thread's subject. */
const ACRONYM_RE = /^\p{Lu}{2,4}$/u;

/** The words of a thread bullet that can tie it to a window, lower-cased. */
interface ThreadSubject {
	/** Every word below: the thread name's words plus the names in its text. */
	words: string[];
	/** Identifiers in the name or the text (IDENTIFIER_RE). */
	identifiers: string[];
	/** Words that point at this thread alone: the identifiers, and the text's proper names. */
	names: string[];
	/** Neighboring words of the thread name ("shirt order"). */
	phrases: string[];
}

/**
 * The words of a thread bullet that name its subject: every word of the
 * thread name, and in the text the proper names (capitalized past a
 * sentence's first word) and identifiers (a digit, dot, `@`, or slash), three
 * characters or more. A thread name is in title case, so its capitals say
 * nothing about which of its words are names.
 */
function threadSubject(bullet: DigestBullet): ThreadSubject {
	const words = new Set<string>();
	const identifiers = new Set<string>();
	const names = new Set<string>();
	const phrases: string[] = [];
	const add = (word: string): boolean => {
		const lower = word.toLowerCase();
		if (word.length < 3 || SUPPORT_STOP_WORDS.has(lower)) return false;
		words.add(lower);
		if (IDENTIFIER_RE.test(word)) {
			identifiers.add(lower);
			names.add(lower);
		}
		return true;
	};
	let before: string | null = null;
	for (const word of THREAD_NAME_RE.exec(bullet.lines[0])?.[1].match(SUPPORT_TOKEN_RE) ?? []) {
		const added = add(word);
		if (added && before) phrases.push(`${before} ${word}`.toLowerCase());
		before = added ? word : null;
	}
	const text = bullet.lines.join(' ').replace(THREAD_NAME_RE, '').replace(/[*`]/g, '');
	for (const sentence of text.split(/(?<=[.!?;:])\s+/)) {
		const found = sentence.match(SUPPORT_TOKEN_RE) ?? [];
		found.forEach((word, i) => {
			const named = /[\d.@/]/.test(word) || (i > 0 && /^\p{Lu}/u.test(word));
			if (named && add(word) && !ACRONYM_RE.test(word)) names.add(word.toLowerCase());
		});
	}
	return { words: [...words], identifiers: [...identifiers], names: [...names], phrases };
}

/**
 * Whether a window (its text, lower case) shows a thread's subject. Any of
 * its words is enough, unless the thread names something by an identifier:
 * then the window must hold that identifier, another proper name from the
 * text, or two neighboring words of the thread name side by side. Otherwise
 * "Remote Server Connection Troubleshooting" about PedTome is kept alive by a
 * documentation page that says "remote".
 */
function windowShowsThread(haystack: string, bullet: DigestBullet): boolean {
	const { words, identifiers, names, phrases } = threadSubject(bullet);
	if (words.length === 0) return true;
	return mentionsAnyWord(haystack, identifiers.length > 0 ? [...names, ...phrases] : words);
}

/**
 * Whether any of `tokens` is a word of `haystack` (both lower case), its
 * plural or possessive included. Part of a longer word is not a mention:
 * "era" is not in "several", nor "intel" in "intelligence".
 */
function mentionsAnyWord(haystack: string, tokens: string[]): boolean {
	const words = tokens.map(escapeRegExp).join('|');
	return new RegExp(
		`(?<![\\p{L}\\p{N}])(?:${words})(?:['\u2019]?s|es)?(?![\\p{L}\\p{N}])`,
		'u'
	).test(haystack);
}

/** What `pruneCarriedThreads` kept and dropped. */
export interface PrunedDigest {
	/** The summary without the dropped threads. */
	summary: string;
	/** The first line of each dropped thread bullet. */
	dropped: string[];
	/** Thread bullets left after the drop. */
	threadsLeft: number;
}

/**
 * Drop the threads a digest carried over from the previous one with nothing
 * in its own window behind them. A writer handed the previous digest keeps
 * its threads alive under the same names ("Continued troubleshooting...",
 * or "No activity.") after the work has stopped. A thread is dropped only
 * when its name is one the previous digest used (never "Other") and
 * `windowText`, the window's recorded text, titles, URLs, labels, and app
 * names, does not show its subject (windowShowsThread). A thread whose name
 * is new is the writer's own reading of this window and is left alone.
 */
export function pruneCarriedThreads(
	previousSummary: string,
	nextSummary: string,
	windowText: string
): PrunedDigest {
	const threads = DIGEST_SECTIONS.threads;
	const previousNames = new Set(
		digestBullets(parseDigestLines(previousSummary))
			.filter((b) => inSection(b, threads))
			.map(threadName)
			.filter((name): name is string => name !== null && name !== 'other')
	);
	const haystack = windowText.toLowerCase();
	const lines = parseDigestLines(nextSummary);
	const dropped: string[] = [];
	let threadsLeft = 0;
	const summary = joinDigestLines(lines, (bullet) => {
		if (!inSection(bullet, threads) || isPlaceholder(bullet)) return true;
		const name = threadName(bullet);
		if (name && previousNames.has(name) && !windowShowsThread(haystack, bullet)) {
			dropped.push(bullet.lines[0]);
			return false;
		}
		threadsLeft++;
		return true;
	});
	return { summary, dropped, threadsLeft };
}

/** Bullets each of Open items and Context to keep holds on to while a cap trims Threads. */
const CAP_SECTION_FLOOR = 2;

/**
 * Hold a digest to `max` bullets. Writers overrun the limit the prompt sets,
 * most of all in roll-ups. Threads are kept first, then Open items, then
 * Context to keep, but each of the last two keeps up to CAP_SECTION_FLOOR
 * bullets so no section is emptied by the cap. Within a section the first
 * bullets are kept. "- None seen." is not counted and never dropped; a
 * bullet under any other heading, or above the first, counts as a thread.
 */
export function capDigestBullets(
	summary: string,
	max: number
): { summary: string; dropped: number } {
	const lines = parseDigestLines(summary);
	const groupOf = (bullet: DigestBullet): 'threads' | 'open' | 'context' =>
		inSection(bullet, DIGEST_SECTIONS.open)
			? 'open'
			: inSection(bullet, DIGEST_SECTIONS.context)
				? 'context'
				: 'threads';
	const counts = { threads: 0, open: 0, context: 0 };
	const counted = digestBullets(lines).filter((b) => !isPlaceholder(b));
	for (const bullet of counted) counts[groupOf(bullet)]++;
	if (counted.length <= max) return { summary, dropped: 0 };
	const reserve = (n: number) => Math.min(n, CAP_SECTION_FLOOR);
	const keep = { threads: 0, open: 0, context: 0 };
	keep.threads = Math.max(
		0,
		Math.min(counts.threads, max - reserve(counts.open) - reserve(counts.context))
	);
	keep.open = Math.max(0, Math.min(counts.open, max - keep.threads - reserve(counts.context)));
	keep.context = Math.max(0, Math.min(counts.context, max - keep.threads - keep.open));
	const used = { threads: 0, open: 0, context: 0 };
	const out = joinDigestLines(lines, (bullet) => {
		if (isPlaceholder(bullet)) return true;
		const group = groupOf(bullet);
		return ++used[group] <= keep[group];
	});
	return { summary: out, dropped: counted.length - (keep.threads + keep.open + keep.context) };
}
