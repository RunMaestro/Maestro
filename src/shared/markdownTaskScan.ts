/**
 * Fence-aware scanning primitives for Auto Run documents.
 *
 * These live in `shared/` because BOTH Auto Run engines have to read a document
 * the same way: the desktop engine (`src/renderer/hooks/batch/`) and the CLI
 * engine (`src/cli/services/batch-processor.ts`, which cannot import from the
 * renderer). A playbook that paused at a different task depending on how it was
 * launched would be a genuinely confusing bug, so the walk and the task regexes
 * are defined once, here.
 *
 * The fence bookkeeping is the reason this is a shared function rather than an
 * inlined loop: every scanner (task counting, HITL gates, model hints,
 * human-step detection) must skip fenced code blocks, or a playbook that
 * DOCUMENTS the marker syntax triggers it. Hand-rolled copies of that logic
 * drift apart on the details - closing-fence length, tilde fences, CRLF.
 */

/** An unchecked markdown checkbox: `- [ ] task` (also `*` or `+`). */
export const UNCHECKED_TASK_REGEX = /^[\s]*[-*+]\s*\[\s*\]\s*.+$/;

/** A checked markdown checkbox: `- [x] task` (also `X`, `✓`, `✔`). */
export const CHECKED_TASK_COUNT_REGEX = /^[\s]*[-*+]\s*\[[xX✓✔]\]\s*.+$/;

/** Global form used to rewrite checked boxes back to unchecked (reset-on-completion). */
export const CHECKED_TASK_REGEX = /^(\s*[-*+]\s*)\[[xX✓✔]\]/gm;

/** A run of three or more of ONE fence character. */
const FENCE_RUN = /^(`{3,}|~{3,})/;

/** Leading indentation and any list markers a fence can open behind. */
const LIST_MARKERS = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*/;

/** How many columns wide leading text is, with tab stops every four columns. */
function columnWidth(text: string): number {
	let width = 0;
	for (const char of text) width += char === '\t' ? 4 - (width % 4) : 1;
	return width;
}

/** A backtick fence has no backtick after it: "```a``` b" on one line is inline code. */
function isInlineCodeSpan(text: string, fence: string): boolean {
	return fence[0] === '`' && text.includes('`', fence.length);
}

/**
 * Walk markdown content line by line, skipping fenced code blocks so example
 * snippets inside a playbook never register as real tasks or markers.
 *
 * Return `false` from `visit` to stop early.
 */
export function forEachMarkdownLine(
	content: string,
	visit: (line: string, index: number) => boolean | void
): void {
	const lines = content.replace(/\r\n?/g, '\n').split('\n');
	let inFencedCode = false;
	let fenceChar: '`' | '~' | null = null;
	let openFenceLength = 0;
	/** Where the text of the list item a fence opened in begins; 0 for a fence outside one. */
	let fenceColumn = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		// A line indented less than its list item ends the item, and with it an open fence.
		if (inFencedCode && line.trim() && columnWidth(/^\s*/.exec(line)![0]) < fenceColumn) {
			inFencedCode = false;
		}
		// Only an OPENING fence can follow a list marker (`- ```sh`): inside a block that is content.
		const lead = LIST_MARKERS.exec(line)![0];
		const fenceText = inFencedCode ? line.trimStart() : line.slice(lead.length);
		const fenceMatch = fenceText.match(FENCE_RUN);
		if (fenceMatch) {
			const currentFenceChar = fenceMatch[1][0] as '`' | '~';
			if (!inFencedCode && !isInlineCodeSpan(fenceText, fenceMatch[1])) {
				inFencedCode = true;
				fenceChar = currentFenceChar;
				openFenceLength = fenceMatch[1].length;
				fenceColumn = lead.trim() ? columnWidth(lead) : 0;
				continue;
			}
			// CommonMark: a closing fence carries nothing but trailing whitespace.
			// `~~~text` inside a `~~~` block is content, not the end of the block.
			const closesFence =
				inFencedCode &&
				fenceChar === currentFenceChar &&
				fenceMatch[1].length >= openFenceLength &&
				line.trim() === fenceMatch[1];
			if (closesFence) {
				inFencedCode = false;
				fenceChar = null;
				openFenceLength = 0;
				continue;
			}
		}

		if (inFencedCode) continue;

		if (visit(line, i) === false) return;
	}
}

/** The checkbox at the start of an unchecked task line, with its list marker. */
const UNCHECKED_TASK_PREFIX_REGEX = /^[\s]*[-*+]\s*\[\s*\]\s*/;

/** An ATX heading: where a task's own lines stop. */
const HEADING_REGEX = /^\s{0,3}#{1,6}\s/;

/** An HTML comment, markers included. A task's text is what a person wrote for the agent. */
const HTML_COMMENT_REGEX = /<!--[^]*?-->/g;

/**
 * The text of the next unchecked tasks, in document order: each task's line
 * without its checkbox, plus the lines under it up to the next task (checked or
 * not) or heading. HTML comments are dropped, so a `MAESTRO:MODEL` marker or a
 * gate is never part of what a task says.
 *
 * It is what model routing reads for an Auto Run task. The dispatch prompt is
 * the playbook's instructions followed by the whole document, the same words
 * for every task, so routing it would judge the boilerplate and not the work.
 * `limit` is how many tasks the dispatch covers: one in task mode, the size of
 * the segment in document mode.
 */
export function nextUncheckedTaskTexts(content: string, limit = 1): string[] {
	const tasks: string[][] = [];
	let current: string[] | null = null;

	forEachMarkdownLine(content, (line) => {
		const unchecked = UNCHECKED_TASK_REGEX.test(line);
		if (unchecked || CHECKED_TASK_COUNT_REGEX.test(line) || HEADING_REGEX.test(line)) {
			current = null;
			if (!unchecked) return;
			if (tasks.length >= limit) return false;
			current = [line.replace(UNCHECKED_TASK_PREFIX_REGEX, '')];
			tasks.push(current);
			return;
		}
		current?.push(line);
	});

	return tasks
		.map((lines) =>
			lines
				.join('\n')
				.replace(HTML_COMMENT_REGEX, '')
				// A comment that ended a line leaves the space that was before it.
				.replace(/[ \t]+$/gm, '')
				.trim()
		)
		.filter((text) => text !== '');
}

/**
 * What model routing reads for one Auto Run dispatch: the tasks the dispatch
 * will work, in order. `taskCount` is how many that is (one in task mode, the
 * segment under one setting in document mode; absent means every task left).
 * Empty when the document has no unchecked task.
 */
export function autoRunRoutingPrompt(content: string, taskCount?: number): string {
	return nextUncheckedTaskTexts(content, taskCount ?? Number.POSITIVE_INFINITY).join('\n\n');
}

export interface MarkdownTaskCounts {
	checked: number;
	unchecked: number;
	total: number;
}

/**
 * Count markdown checkbox tasks while ignoring fenced code blocks.
 *
 * Lives here rather than in the desktop engine's `batchUtils` because the CLI
 * engine needs the same counts to detect a stalled document, and a stall
 * heuristic that counted tasks differently from the desktop would trip at a
 * different time on the same playbook.
 */
export function countMarkdownTasks(content: string): MarkdownTaskCounts {
	let checked = 0;
	let unchecked = 0;

	forEachMarkdownLine(content, (line) => {
		if (CHECKED_TASK_COUNT_REGEX.test(line)) {
			checked++;
		} else if (UNCHECKED_TASK_REGEX.test(line)) {
			unchecked++;
		}
	});

	return { checked, unchecked, total: checked + unchecked };
}

/**
 * Untick every checked task (reset-on-completion, Reset Tasks). Fenced code is
 * left as written, and so are the line endings.
 */
export function uncheckAllTasks(content: string): string {
	// Odd entries are the line breaks, so line `i` of the walk is entry `2 * i`.
	const parts = content.split(/(\r\n?|\n)/);
	forEachMarkdownLine(content, (line, index) => {
		parts[index * 2] = line.replace(CHECKED_TASK_REGEX, '$1[ ]');
	});
	return parts.join('');
}

const UNCHECKED_TASK_PARTS = /^(\s*[-*+]\s*)\[\s*\](\s*)(.+)$/;

/**
 * The text of every unchecked task, in document order, fenced code skipped:
 * `- [ ] Publish the changelog` gives `Publish the changelog`. Matches exactly
 * the lines `countMarkdownTasks()` counts as unchecked.
 */
export function listUncheckedTaskTexts(content: string): string[] {
	const texts: string[] = [];
	forEachMarkdownLine(content, (line) => {
		if (CHECKED_TASK_COUNT_REGEX.test(line) || !UNCHECKED_TASK_REGEX.test(line)) return;
		const text = UNCHECKED_TASK_PARTS.exec(line)?.[3]?.trim();
		if (text) texts.push(text);
	});
	return texts;
}

const ATX_HEADING = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;

/**
 * The document's title as its author wrote it: the first `# Heading`, else the
 * first heading of any level, fenced code skipped. Markdown inside the heading
 * is left as written. `undefined` when the document has no heading.
 */
export function firstMarkdownHeading(content: string): string | undefined {
	let first: string | undefined;
	let topLevel: string | undefined;
	forEachMarkdownLine(content, (line) => {
		const match = ATX_HEADING.exec(line);
		if (!match) return;
		const text = match[2].trim();
		if (!text) return;
		first ??= text;
		if (match[1].length === 1) {
			topLevel = text;
			return false;
		}
	});
	return topLevel ?? first;
}

// Same markers as CHECKED_TASK_COUNT_REGEX above (x, X, U+2713, U+2714).
const CHECKED_TASK_PARTS = /^(\s*[-*+]\s*)\[[xX\u2713\u2714]\](\s*)(.*)$/;

export interface FailedTurnCheckboxRestore {
	/** The document with the boxes this turn ticked unticked again. */
	content: string;
	/** Boxes put back to unchecked. */
	restored: number;
	/** Boxes ticked during the turn that no task at dispatch could be matched to. */
	unmatched: number;
}

/**
 * Untick the boxes a FAILED or cancelled turn ticked before it ended.
 *
 * A Grok turn can tick a box and then end on a rate limit, an auth refusal, a
 * stop or a watchdog kill; the tick is the agent's preamble, not a finished
 * task. Only the boxes that were unchecked at dispatch and are checked now are
 * touched: everything else in `after` (the agent's notes, edits the operator
 * made during the turn) stays as it is. A checked line matches its dispatch
 * task exactly or by prefix, since agents append a note when they tick a box.
 *
 * Shared because both Auto Run engines call it on a failed Grok task turn: the
 * desktop engine (`useDocumentProcessor`) and the shared task/document engine
 * (`maestro-lib/autorun/run-playbook.ts`, behind `maestro-cli playbook`, the
 * library runtime and `maestro-cli host`).
 */
export function restoreTasksCheckedByFailedTurn(
	before: string,
	after: string
): FailedTurnCheckboxRestore {
	const take = (pool: Map<string, number>, body: string): boolean => {
		const left = pool.get(body) ?? 0;
		if (left <= 0) return false;
		pool.set(body, left - 1);
		return true;
	};
	const add = (pool: Map<string, number>, body: string) =>
		pool.set(body, (pool.get(body) ?? 0) + 1);
	const longestPrefixKey = (pool: Map<string, number>, body: string): string | undefined => {
		let best: string | undefined;
		for (const [key, left] of pool) {
			if (left > 0 && body.startsWith(key) && (best === undefined || key.length > best.length)) {
				best = key;
			}
		}
		return best;
	};

	const uncheckedAtDispatch = new Map<string, number>();
	const checkedAtDispatch = new Map<string, number>();
	forEachMarkdownLine(before, (line) => {
		const unchecked = UNCHECKED_TASK_PARTS.exec(line);
		if (unchecked) add(uncheckedAtDispatch, unchecked[3].trim());
		const checked = CHECKED_TASK_PARTS.exec(line);
		if (checked) add(checkedAtDispatch, checked[3].trim());
	});

	// Pass 1: lines checked at dispatch and still identical are not this turn's.
	const ticked: Array<{ index: number; prefix: string; gap: string; rest: string }> = [];
	forEachMarkdownLine(after, (line, index) => {
		const checked = CHECKED_TASK_PARTS.exec(line);
		if (!checked) return;
		if (take(checkedAtDispatch, checked[3].trim())) return;
		ticked.push({ index, prefix: checked[1], gap: checked[2], rest: checked[3] });
	});

	const lines = after.replace(/\r\n?/g, '\n').split('\n');
	let restored = 0;
	let unmatched = 0;
	for (const entry of ticked) {
		const body = entry.rest.trim();
		let isTurnTick = take(uncheckedAtDispatch, body);
		if (!isTurnTick) {
			// An already-checked line the agent annotated is not a new tick.
			const annotatedKey = longestPrefixKey(checkedAtDispatch, body);
			if (annotatedKey !== undefined) {
				take(checkedAtDispatch, annotatedKey);
				continue;
			}
			const key = longestPrefixKey(uncheckedAtDispatch, body);
			isTurnTick = key !== undefined && take(uncheckedAtDispatch, key);
		}
		if (isTurnTick) {
			lines[entry.index] = `${entry.prefix}[ ]${entry.gap}${entry.rest}`;
			restored++;
		} else {
			unmatched++;
		}
	}

	if (restored === 0) return { content: after, restored, unmatched };
	const newline = after.includes('\r\n') ? '\r\n' : '\n';
	return { content: lines.join(newline), restored, unmatched };
}
