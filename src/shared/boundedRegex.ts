/**
 * Compile a regular expression Maestro did not write, so that it cannot hang.
 *
 * A backtracking engine can take exponential time on a short pattern, and a
 * timer cannot stop it: the scan holds the thread. So the pattern is read before
 * it is compiled, and refused unless the most steps it can take from one start
 * position is a small, known number. That count is an upper bound on any input,
 * not a guess from a sample.
 *
 * What it costs the author: every repeat needs a limit (`{0,40}`, never `*` or
 * `+`), and there are no lookarounds and no backreferences, whose cost this count
 * does not cover.
 *
 * Pure. The caller owns what the pattern is for.
 */

/** Most characters one pattern may have. */
export const BOUNDED_REGEX_MAX_LENGTH = 400;

/**
 * Most steps a pattern may take from one start position. An 8,000-character text
 * has 8,000 starts, so this keeps the worst text a hostile pattern could meet
 * under about a second, and an ordinary one far under a millisecond.
 */
export const BOUNDED_REGEX_MAX_STEPS = 20_000;

export type BoundedRegexResult = { ok: true; pattern: RegExp } | { ok: false; problem: string };

/** What matching a piece can cost, from one start position. */
interface Cost {
	/** Steps taken, trying everything. */
	steps: number;
	/** Ways it can match, each of which the rest of the pattern is tried after. */
	ways: number;
}

class PatternProblem extends Error {}

/** Groups in groups past this are nobody's word filter, and would deepen the reader's own stack. */
const MAX_GROUP_DEPTH = 10;

/** Counts past the limit are all the same answer. Keeps the arithmetic finite. */
const clamp = (value: number) => Math.min(value, BOUNDED_REGEX_MAX_STEPS + 1);

/** Reads a pattern of the `u` grammar. Syntax itself is the engine's to check. */
class CostReader {
	private at = 0;

	constructor(private readonly source: string) {}

	read(): Cost {
		const cost = this.alternatives(0);
		if (this.at < this.source.length) throw new PatternProblem('it has an unmatched ")"');
		return cost;
	}

	private alternatives(depth: number): Cost {
		if (depth > MAX_GROUP_DEPTH) throw new PatternProblem('its groups are nested too deeply');
		const total = this.sequence(depth);
		while (this.source[this.at] === '|') {
			this.at++;
			const next = this.sequence(depth);
			total.steps = clamp(total.steps + next.steps);
			total.ways = clamp(total.ways + next.ways);
		}
		return total;
	}

	private sequence(depth: number): Cost {
		const total: Cost = { steps: 0, ways: 1 };
		while (this.at < this.source.length && !'|)'.includes(this.source[this.at])) {
			const piece = this.repeat(this.atom(depth));
			// Each way the text so far can match tries this piece again.
			total.steps = clamp(total.steps + total.ways * piece.steps);
			total.ways = clamp(total.ways * piece.ways);
		}
		return total;
	}

	private atom(depth: number): Cost {
		const char = this.source[this.at++];
		if (char === '(') {
			if (this.source[this.at] === '?') {
				if (this.source[this.at + 1] !== ':') {
					throw new PatternProblem(
						'it uses a lookaround or a named group; only (?:...) is allowed'
					);
				}
				this.at += 2;
			}
			const cost = this.alternatives(depth + 1);
			if (this.source[this.at++] !== ')') throw new PatternProblem('it has an unclosed "("');
			return cost;
		}
		if (char === '\\') {
			const escaped = this.source[this.at++];
			if (/[1-9k]/.test(escaped ?? '')) throw new PatternProblem('it uses a backreference');
			// `\p{...}` and `\u{...}`: the braces are part of the escape, not a repeat.
			if (/[pPu]/.test(escaped ?? '') && this.source[this.at] === '{') {
				while (this.at < this.source.length && this.source[this.at++] !== '}');
			}
		} else if (char === '[') {
			while (this.at < this.source.length && this.source[this.at] !== ']') {
				this.at += this.source[this.at] === '\\' ? 2 : 1;
			}
			this.at++;
		}
		return { steps: 1, ways: 1 };
	}

	private repeat(piece: Cost): Cost {
		const char = this.source[this.at];
		let min: number;
		let max: number;
		if (char === '?') {
			[min, max] = [0, 1];
			this.at++;
		} else if (char === '{') {
			const range = /^\{(\d{1,6})(,(\d{0,6}))?\}/.exec(this.source.slice(this.at, this.at + 20));
			if (!range) throw new PatternProblem('it has a "{" that is not a repeat');
			min = Number(range[1]);
			max = range[2] === undefined ? min : range[3] ? Number(range[3]) : Infinity;
			this.at += range[0].length;
		} else if (char === '*' || char === '+') {
			max = Infinity;
			min = 0;
		} else {
			return piece;
		}
		if (max === Infinity) {
			// Quoted, because a model shown only the rule leaves the same `\s*` in its next try.
			const end = char === '{' ? this.at : this.at + 1;
			const spot = this.source.slice(Math.max(0, end - 12), end);
			throw new PatternProblem(
				`it has a repeat with no limit at the end of "${spot}"; write {0,40} in place of * or +`
			);
		}
		if (this.source[this.at] === '?') this.at++; // Lazy: the same ways, in another order.

		const total: Cost = { steps: 0, ways: min === 0 ? 1 : 0 };
		let ways = 1;
		for (let count = 1; count <= max && total.steps <= BOUNDED_REGEX_MAX_STEPS; count++) {
			total.steps = clamp(total.steps + ways * piece.steps);
			ways = clamp(ways * piece.ways);
			if (count >= min) total.ways = clamp(total.ways + ways);
		}
		return total;
	}
}

/**
 * Compile `source` case-insensitively, or say why it is refused. The problem
 * reads after "the pattern was refused: ", for a person or for the model that
 * wrote it.
 */
export function compileBoundedRegex(source: string): BoundedRegexResult {
	if (!source) return { ok: false, problem: 'it is empty' };
	if (source.length > BOUNDED_REGEX_MAX_LENGTH) {
		return { ok: false, problem: `it is longer than ${BOUNDED_REGEX_MAX_LENGTH} characters` };
	}
	let pattern: RegExp;
	try {
		pattern = new RegExp(source, 'iu');
	} catch (error) {
		return { ok: false, problem: error instanceof Error ? error.message : String(error) };
	}
	try {
		if (new CostReader(source).read().steps > BOUNDED_REGEX_MAX_STEPS) {
			return {
				ok: false,
				problem:
					'it can take too many steps; split it into simple patterns with at most one {0,40} gap each',
			};
		}
	} catch (error) {
		if (error instanceof PatternProblem) return { ok: false, problem: error.message };
		throw error;
	}
	if (pattern.test('')) return { ok: false, problem: 'it matches empty text, so it matches all' };
	return { ok: true, pattern };
}
