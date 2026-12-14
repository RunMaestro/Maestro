/**
 * Mermaid grammar traps outside the flowchart label rules in `mermaidSource.ts`,
 * one per diagram type, each found in real agent output and measured against
 * mermaid 11's own parser.
 *
 * Every repair here follows the rule `mermaidSource.ts` set: rewrite only what
 * the parser would reject (or read wrongly), and leave a diagram that already
 * parses byte-for-byte alone. Each one keeps the author's text: an entity code
 * that mermaid decodes back, quotes the grammar strips, or a line break where
 * the author already wrote a statement separator.
 *
 * ## sankey: a comma inside a CSV field
 *
 * Sankey rows are CSV: `source,target,value`. Agents write counts the way
 * people read them, so a node name carries a thousands separator and the row
 * grows extra fields:
 *
 *   All 5,330 slots,scored 2,581,2581
 *   ---------^ Parse error: Expecting 'NEWLINE', 'EOF', got 'COMMA'
 *
 * The value is always the last field and always a number, so only the split
 * between source and target is unknown. A comma between a digit and exactly
 * three digits is a thousands separator, never a delimiter; when that leaves
 * one candidate, or one candidate whose source names a node another row
 * already uses, the row is rewritten with both names CSV-quoted. Anything
 * still ambiguous is left alone to fail.
 *
 * ## sequenceDiagram: a `;` in text
 *
 * The sequence lexer treats `;` as a line break everywhere, message and note
 * text included, so `Note over S,R: revise; at the limit, escalate` ends the
 * note at `revise` and parses ` at the limit, escalate` as a statement. A `;`
 * whose remainder does not start a statement is replaced with U+037E (GREEK
 * QUESTION MARK), which draws exactly like `;` and which the lexer reads as
 * text. The entity code `#59;` would parse too, but the sequence renderer only
 * decodes an entity that follows a space, so `mount#59;` is drawn as raw
 * placeholder bytes. A `;` that really separates two statements
 * (`A->>B: hi; B->>A: yo`) is kept.
 *
 * ## quadrantChart: brackets in a point name
 *
 * `Vibe Kanban (dead): [0.7, 0.2]` is a lexical error: the unquoted point name
 * accepts words and a little punctuation, not brackets. The quoted form takes
 * anything but a quote, so a name with any other character is quoted.
 *
 * ## erDiagram: a relationship label that is a keyword
 *
 * `NODE ||--o{ EDGE : to` fails because `to`, `one` and `many` are cardinality
 * words in the verbose relationship syntax. A quoted label is plain text.
 *
 * ## flowchart: several style statements on one line
 *
 * `classDef g fill:#1f6f3f,color:#fff; classDef r fill:#8b1e1e` fails at the
 * second `classDef`. `;` is a statement separator, so moving each following
 * `classDef`, `class`, `style`, `linkStyle` or `click` onto its own line keeps
 * the meaning and parses.
 *
 * ## flowchart: a node id that is a keyword
 *
 * `call`, `style`, `class`, `href`, `end`, `subgraph`, `interpolate` and the
 * other statement keywords fail as node ids (`A --> call`, `call --> B`). An
 * id is only ever a handle, so the repair renames that id everywhere it is
 * used as one (`call_`), outside label text and leaving the statements the
 * keyword really opens alone. What the node SHOWS does not change: a bare id
 * is its own label, so a renamed bare node gets its old name as a label.
 *
 * ## flowchart: `linkStyle` past the last link (after a failed parse)
 *
 * `linkStyle 7` on a diagram with seven links (0-6) throws inside mermaid's
 * db (`Cannot set properties of undefined (setting 'style')`) and the whole
 * diagram is lost. Counting links from source is not reliable (`A & B --> C`
 * is two links, chains are several), so this one is repaired after the parse
 * fails: `withoutLinkStyleIndex` drops the highest index and the caller parses
 * again, until the diagram parses or no index is left. See
 * `prepareMermaidSource` in `mermaidSource.ts`.
 */

/** Indexes of the body lines: everything after the diagram keyword line. */
function bodyLines(lines: string[], diagramLine: number): number[] {
	const out: number[] = [];
	for (let i = diagramLine + 1; i < lines.length; i++) out.push(i);
	return out;
}

const isCommentOrBlank = (line: string) => {
	const t = line.trim();
	return !t || t.startsWith('%%');
};

// ---------------------------------------------------------------------------
// sankey
// ---------------------------------------------------------------------------

const SANKEY_VALUE = /^\s*-?\d+(?:\.\d+)?\s*$/;
/** `5` `,` `330 slots`: the comma inside a number written with separators. */
const THOUSANDS_SPLIT = (left: string, right: string) =>
	/\d$/.test(left) && /^\d{3}(?!\d)/.test(right);

function csvQuote(field: string): string {
	return `"${field.trim().replace(/"/g, '""')}"`;
}

/** Source and target names on rows that already parse, for tie-breaking. */
function knownSankeyNames(lines: string[], rows: number[]): Set<string> {
	const names = new Set<string>();
	for (const i of rows) {
		const line = lines[i];
		if (line.includes('"')) continue;
		const fields = line.split(',');
		if (fields.length === 3 && SANKEY_VALUE.test(fields[2])) {
			names.add(fields[0].trim());
			names.add(fields[1].trim());
		}
	}
	return names;
}

/** Rewrite sankey rows whose names carry commas, quoting both names. */
export function repairSankeyRows(lines: string[], diagramLine: number): string[] {
	const rows = bodyLines(lines, diagramLine).filter((i) => !isCommentOrBlank(lines[i]));
	const out = [...lines];
	const known = knownSankeyNames(lines, rows);

	for (const i of rows) {
		const line = lines[i];
		if (line.includes('"')) continue;
		const fields = line.split(',');
		if (fields.length <= 3) continue;
		const value = fields[fields.length - 1];
		if (!SANKEY_VALUE.test(value)) continue;

		const names = fields.slice(0, -1);
		const candidates: number[] = [];
		for (let k = 1; k < names.length; k++) {
			if (!THOUSANDS_SPLIT(names[k - 1], names[k])) candidates.push(k);
		}
		let split = candidates.length === 1 ? candidates[0] : -1;
		if (split === -1 && candidates.length > 1) {
			const matching = candidates.filter((k) => known.has(names.slice(0, k).join(',').trim()));
			if (matching.length === 1) split = matching[0];
		}
		if (split === -1) continue;

		const source = names.slice(0, split).join(',');
		const target = names.slice(split).join(',');
		const indent = /^\s*/.exec(line)?.[0] ?? '';
		out[i] = `${indent}${csvQuote(source)},${csvQuote(target)},${value.trim()}`;
		known.add(source.trim());
		known.add(target.trim());
	}
	return out;
}

// ---------------------------------------------------------------------------
// sequenceDiagram
// ---------------------------------------------------------------------------

const SEQUENCE_STATEMENT =
	/^\s*(?:participant|actor|note|loop|alt|else|opt|par|and|critical|option|break|end|rect|activate|deactivate|autonumber|create|destroy|box|title|links?|properties|details)\b/i;
const SEQUENCE_MESSAGE = /^\s*[^\s:;]+\s*(?:<<)?-{1,2}(?:>>|>|x|\))/;
/** An entity code already in the text (`#35;`, `#quot;`, `&amp;`): its `;` is not a separator. */
const ENTITY_BEFORE = /(?:#\w+|&#?\w+)$/;

/** U+037E: looks like `;`, lexes as text. See the module comment. */
const SEQUENCE_SEMICOLON_LOOKALIKE = '\u037e';

/** Replace a `;` that would split sequence text with a lookalike the lexer reads as text. */
export function escapeSequenceSemicolons(lines: string[], diagramLine: number): string[] {
	const out = [...lines];
	for (const i of bodyLines(lines, diagramLine)) {
		const line = lines[i];
		if (!line.includes(';') || line.trim().startsWith('%%')) continue;
		let rebuilt = '';
		for (let c = 0; c < line.length; c++) {
			const char = line[c];
			if (char !== ';') {
				rebuilt += char;
				continue;
			}
			const rest = line.slice(c + 1);
			const separatesStatements =
				!rest.trim() || SEQUENCE_STATEMENT.test(rest) || SEQUENCE_MESSAGE.test(rest);
			rebuilt +=
				separatesStatements || ENTITY_BEFORE.test(rebuilt) ? ';' : SEQUENCE_SEMICOLON_LOOKALIKE;
		}
		out[i] = rebuilt;
	}
	return out;
}

// ---------------------------------------------------------------------------
// quadrantChart
// ---------------------------------------------------------------------------

const QUADRANT_POINT = /^(\s*)([^"\n:]+?)(\s*(?::::[\w-]+)?\s*:\s*\[)/;
const QUADRANT_KEYWORD = /^\s*(?:title|x-axis|y-axis|quadrant-[1-4]|classDef|accTitle|accDescr)\b/i;
/** What an unquoted point name may carry without a lexical error. */
const QUADRANT_SAFE_NAME = /^[\p{L}\p{N}_ \t.,&'+-]+$/u;

/** Quote a quadrant point name the unquoted form cannot carry. */
export function quoteQuadrantPointNames(lines: string[], diagramLine: number): string[] {
	const out = [...lines];
	for (const i of bodyLines(lines, diagramLine)) {
		const line = lines[i];
		if (isCommentOrBlank(line) || QUADRANT_KEYWORD.test(line)) continue;
		const match = QUADRANT_POINT.exec(line);
		if (!match || QUADRANT_SAFE_NAME.test(match[2])) continue;
		const [whole, indent, name, rest] = match;
		out[i] = `${indent}"${name.trim()}"${rest}${line.slice(whole.length)}`;
	}
	return out;
}

// ---------------------------------------------------------------------------
// erDiagram
// ---------------------------------------------------------------------------

const ER_RELATIONSHIP_LABEL =
	/^(\s*\S+\s+[|}o]{1,2}(?:--|\.\.)[|{o]{1,2}\s+\S+\s*:\s*)([^\s"]+)(\s*)$/;
/** Single words the verbose cardinality syntax owns, measured against mermaid 11. */
const ER_LABEL_KEYWORDS = new Set(['to', 'one', 'many']);

/** Quote an ER relationship label that is a cardinality keyword. */
export function quoteErKeywordLabels(lines: string[], diagramLine: number): string[] {
	const out = [...lines];
	for (const i of bodyLines(lines, diagramLine)) {
		const match = ER_RELATIONSHIP_LABEL.exec(lines[i]);
		if (!match || !ER_LABEL_KEYWORDS.has(match[2].toLowerCase())) continue;
		out[i] = `${match[1]}"${match[2]}"${match[3]}`;
	}
	return out;
}

// ---------------------------------------------------------------------------
// flowchart: joined style statements
// ---------------------------------------------------------------------------

const STYLE_STATEMENT = /^\s*(?:classDef|class|style|linkStyle)\b/;
const JOINED_STYLE_STATEMENT = /;[ \t]*(?=(?:classDef|class|style|linkStyle|click)\b)/;

/** Move each style statement that follows a `;` onto its own line. */
export function splitJoinedStyleStatements(lines: string[], diagramLine: number): string[] {
	const out: string[] = lines.slice(0, diagramLine + 1);
	for (const i of bodyLines(lines, diagramLine)) {
		const line = lines[i];
		if (!STYLE_STATEMENT.test(line) || !JOINED_STYLE_STATEMENT.test(line)) {
			out.push(line);
			continue;
		}
		const indent = /^\s*/.exec(line)?.[0] ?? '';
		out.push(
			...line.split(JOINED_STYLE_STATEMENT).map((part, n) => (n === 0 ? part : indent + part))
		);
	}
	return out;
}

// ---------------------------------------------------------------------------
// flowchart: keyword node ids
// ---------------------------------------------------------------------------

/**
 * Keywords that fail as a flowchart node id, measured against mermaid 11.
 * `default` and `direction` parse fine and are not here; `click` fails only
 * after an arrow, which the same detection covers.
 */
const KEYWORD_IDS = [
	'call',
	'class',
	'classDef',
	'click',
	'end',
	'flowchart',
	'graph',
	'href',
	'interpolate',
	'linkStyle',
	'style',
	'subgraph',
];
const KEYWORD_ID = new RegExp(`(?<![\\w])(${KEYWORD_IDS.join('|')})(?![\\w])`, 'g');

/** Statement lines whose keyword slots are not ids, left untouched. */
const UNTOUCHED_STATEMENT = /^\s*(?:click|classDef|linkStyle|subgraph|%%)/;
/** `style <id> ...` and `class <id>,<id> <name>`: only the id list is renamed. */
const ID_LIST_STATEMENT = /^(\s*(?:style|class)\s+)([^\s]+)(.*)$/;

/** Character ranges of a flowchart line outside label text (quotes, brackets, pipes, comments). */
function codeRanges(line: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	let depth = 0;
	let inQuote = false;
	let inPipe = false;
	let start = 0;
	for (let c = 0; c < line.length; c++) {
		const char = line[c];
		if (inQuote) {
			if (char === '"') {
				inQuote = false;
				if (!inPipe && depth === 0) start = c + 1;
			}
			continue;
		}
		if (inPipe) {
			if (char === '|') {
				inPipe = false;
				start = c + 1;
			}
			continue;
		}
		if (char === '"') {
			if (depth === 0) ranges.push([start, c]);
			inQuote = true;
		} else if (depth === 0 && char === '%' && line[c + 1] === '%') {
			ranges.push([start, c]);
			return ranges;
		} else if (depth === 0 && char === '|') {
			ranges.push([start, c]);
			inPipe = true;
		} else if (char === '[' || char === '(' || char === '{') {
			if (depth === 0) ranges.push([start, c]);
			depth++;
		} else if (depth > 0 && (char === ']' || char === ')' || char === '}')) {
			depth--;
			if (depth === 0) start = c + 1;
		}
	}
	if (!inQuote && !inPipe && depth === 0) ranges.push([start, line.length]);
	return ranges;
}

/** What may follow a node id at the start of a statement: a link, `&`, a shape, or a class. */
const AFTER_LEADING_ID = /^(?:[-=.<~&]|[[({>]|@\{|:::)/;
/** The link token a line ends with (`-->`, `---`, `-.->`, `==>`, `--o`, `-.`), if any. */
const TRAILING_LINK = /<?[-.=]{2,}[>ox]?$/;
/**
 * The OPENER of an inline-labelled link (`A -- text --> B`, `-. text .->`,
 * `== text ==>`): a word after it is label text, not a link target.
 */
const INLINE_LABEL_OPENER = /^<?(?:--|-\.|==)$/;
/** A shape opener glued to an id: the node carries its own label there. */
const SHAPE_AFTER = /^(?:[[({>]|@\{)/;

/** True when the keyword at `index` sits where only a node id can. */
function isIdPosition(line: string, index: number, word: string): boolean {
	const before = line.slice(0, index);
	const after = line.slice(index + word.length);
	// Glued to an id-continuing `-` (`on-call`, `call-x`): part of a longer id.
	if (/\w-$/.test(before) || /^-\w/.test(after)) return false;
	const prev = before.trimEnd();
	if (!prev) return AFTER_LEADING_ID.test(after.trimStart());
	// After `&`, or after a closed pipe label: a link target.
	if (/[&|]$/.test(prev)) return true;
	const link = TRAILING_LINK.exec(prev)?.[0];
	return link !== undefined && !INLINE_LABEL_OPENER.test(link);
}

/** Each keyword-id occurrence in id position on a line, with where it sits. */
function keywordIdsOn(line: string): Array<{ word: string; index: number }> {
	if (UNTOUCHED_STATEMENT.test(line)) return [];
	const found: Array<{ word: string; index: number }> = [];
	for (const [from, to] of codeRanges(line)) {
		for (const match of line.slice(from, to).matchAll(KEYWORD_ID)) {
			const index = from + (match.index ?? 0);
			if (isIdPosition(line, index, match[1])) found.push({ word: match[1], index });
		}
	}
	return found;
}

/**
 * Rename keyword node ids everywhere they are used as ids. A node that is only
 * ever written bare shows its id as its label, so its first occurrence gets
 * the author's word as an explicit label; a node given a shape anywhere keeps
 * the label it was given.
 */
export function renameKeywordNodeIds(lines: string[], diagramLine: number): string[] {
	const body = bodyLines(lines, diagramLine);
	const renamed = new Set<string>();
	const shaped = new Set<string>();
	for (const i of body) {
		for (const { word, index } of keywordIdsOn(lines[i])) {
			renamed.add(word);
			if (SHAPE_AFTER.test(lines[i].slice(index + word.length))) shaped.add(word);
		}
	}
	if (renamed.size === 0) return lines;

	const all = lines.join('\n');
	const target = new Map<string, string>();
	for (const word of renamed) {
		let next = `${word}_`;
		while (new RegExp(`(?<![\\w])${next}(?![\\w])`).test(all)) next += '_';
		target.set(word, next);
	}

	const labelled = new Set<string>(shaped);
	const out = [...lines];
	for (const i of body) {
		const line = lines[i];
		const idList = ID_LIST_STATEMENT.exec(line);
		if (idList && !/^[-=.&]/.test(idList[2])) {
			const ids = idList[2]
				.split(',')
				.map((id) => target.get(id) ?? id)
				.join(',');
			out[i] = idList[1] + ids + idList[3];
			continue;
		}
		const hits = keywordIdsOn(line);
		if (hits.length === 0) continue;
		let rebuilt = '';
		let cursor = 0;
		for (const { word, index } of hits) {
			rebuilt += line.slice(cursor, index);
			const replacement = target.get(word) ?? word;
			if (labelled.has(word)) {
				rebuilt += replacement;
			} else {
				rebuilt += `${replacement}["${word}"]`;
				labelled.add(word);
			}
			cursor = index + word.length;
		}
		out[i] = rebuilt + line.slice(cursor);
	}
	return out;
}

// ---------------------------------------------------------------------------
// flowchart: linkStyle past the last link (post-parse recovery)
// ---------------------------------------------------------------------------

const LINK_STYLE_LINE = /^(\s*linkStyle\s+)([\d\s,]+?)(\s+[^\d\s,].*)?$/;

/** True for the error mermaid throws when a `linkStyle` index names no link. */
export function isLinkStyleIndexError(message: string): boolean {
	return /setting 'style'/.test(message);
}

/** The highest index any `linkStyle` statement names, or null when none does. */
export function highestLinkStyleIndex(source: string): number | null {
	let highest: number | null = null;
	for (const line of source.split('\n')) {
		const match = LINK_STYLE_LINE.exec(line);
		if (!match) continue;
		for (const part of match[2].split(',')) {
			const index = Number.parseInt(part.trim(), 10);
			if (Number.isFinite(index) && (highest === null || index > highest)) highest = index;
		}
	}
	return highest;
}

/** `source` with `index` removed from every `linkStyle`; a statement left with no index is dropped. */
export function withoutLinkStyleIndex(source: string, index: number): string {
	const out: string[] = [];
	for (const line of source.split('\n')) {
		const match = LINK_STYLE_LINE.exec(line);
		if (!match) {
			out.push(line);
			continue;
		}
		const kept = match[2]
			.split(',')
			.map((part) => part.trim())
			.filter((part) => part && Number.parseInt(part, 10) !== index);
		if (kept.length > 0) out.push(`${match[1]}${kept.join(',')}${match[3] ?? ''}`);
	}
	return out.join('\n');
}
