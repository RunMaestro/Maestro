/**
 * The excerpt's contract: everything it leaves out is named by the original line
 * numbers the retrieve tool reads by, so no line is lost without a trace.
 */
import { describe, expect, it } from 'vitest';
import {
	EXCERPT_DIAGNOSTIC_LINES,
	EXCERPT_LINE_CHARS,
	excerptLines,
} from '../../../../main/local-models/proxy/excerpt';

const numbered = (count: number, at: Record<number, string> = {}): string[] =>
	Array.from({ length: count }, (_, index) => at[index + 1] ?? `row ${index + 1} of the listing`);

/** Rebuild the original from an excerpt, taking each gap from the lines it names. */
function refill(excerpt: string, original: string[]): string[] {
	const lines: string[] = [];
	for (const line of excerpt.split('\n').slice(1)) {
		const gap = /^\[maestro: lines? (\d+)(?:-(\d+))? omitted\]$/.exec(line);
		if (gap) lines.push(...original.slice(Number(gap[1]) - 1, Number(gap[2] ?? gap[1])));
		else if (!line.startsWith('[maestro: the omitted ranges')) lines.push(line);
	}
	return lines;
}

describe('excerptLines', () => {
	it('keeps the start, the end and a diagnostic, and names every gap exactly', () => {
		const original = numbered(1000, { 500: 'Error: disk full' });
		const excerpt = excerptLines(original.join('\n'))!;

		expect(excerpt.split('\n')[0]).toContain('excerpt of 1000 lines');
		expect(excerpt).toContain('\nrow 1 of the listing\n');
		expect(excerpt).toContain('\nrow 1000 of the listing');
		expect(excerpt).toMatch(/-499 omitted\]\nError: disk full\n\[maestro: lines 501-/);
		expect(excerpt.length).toBeLessThan(original.join('\n').length / 3);
		expect(refill(excerpt, original)).toEqual(original);
	});

	it('numbers lines the same with and without a final newline', () => {
		const text = numbered(1000).join('\n');
		expect(excerptLines(`${text}\n`)).toBe(excerptLines(text));
	});

	it('bounds the diagnostics, shows a repeated one once, and counts the rest', () => {
		const at: Record<number, string> = { 300: 'error: same', 301: 'error: same' };
		for (let line = 400; line < 450; line++) at[line] = `error: number ${line}`;
		const original = numbered(1000, at);
		const excerpt = excerptLines(original.join('\n'))!;

		const shown = excerpt.split('\n').filter((line) => line.startsWith('error: '));
		expect(shown).toHaveLength(EXCERPT_DIAGNOSTIC_LINES);
		expect(shown.filter((line) => line === 'error: same')).toHaveLength(1);
		// 52 diagnostic lines, 20 shown.
		expect(excerpt).toContain('hold 32 more lines that mention an error');
		expect(refill(excerpt, original)).toEqual(original);
	});

	it('cuts a long line and says how much, and drops terminal codes', () => {
		const original = numbered(1000, {
			1: `\x1b[31m${'x'.repeat(EXCERPT_LINE_CHARS + 50)}\x1b[0m`,
		});
		expect(excerptLines(original.join('\n'))!.split('\n')[1]).toBe(
			`${'x'.repeat(EXCERPT_LINE_CHARS)} [maestro: 50 more characters on this line]`
		);
	});

	it('has nothing to offer for a text of a few long lines', () => {
		expect(excerptLines('x'.repeat(50_000))).toBeNull();
		expect(excerptLines(['a', 'b', 'c'].map((c) => c.repeat(20_000)).join('\n'))).toBeNull();
	});
});
