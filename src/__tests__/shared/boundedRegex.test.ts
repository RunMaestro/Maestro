import { describe, expect, it } from 'vitest';
import {
	BOUNDED_REGEX_MAX_LENGTH,
	BOUNDED_REGEX_MAX_STEPS,
	compileBoundedRegex,
} from '../../shared/boundedRegex';

const problemOf = (source: string) => {
	const result = compileBoundedRegex(source);
	return result.ok ? null : result.problem;
};

describe('compileBoundedRegex', () => {
	it.each([
		'\\$ ?\\d',
		'\\b(?:pr|pull request)s?\\b',
		'\\bopen(?:ed|ing)?\\b[^.\\n]{0,40}\\b(?:pr|pull request)\\b',
		'\\b(?:\\w{1,12} ){0,2}done\\b',
		'[\\]()*+]x',
		'\\p{L}{2,10} fertig',
		'a{3}?b',
	])('accepts %s', (source) => {
		expect(problemOf(source)).toBeNull();
	});

	it('ignores case', () => {
		const result = compileBoundedRegex('merged');
		expect(result.ok && result.pattern.test('MERGED')).toBe(true);
	});

	it.each([
		// Exponential, then polynomial: each hangs a backtracking engine.
		['(a+)+$', 'no limit'],
		['(?:a|a)*b', 'no limit'],
		['\\w*\\d{2,}', 'no limit'],
		// The same shapes with every repeat bounded are still far too slow.
		['(?:a{0,20}){0,20}b', 'too many steps'],
		['(?:a|a){30}b', 'too many steps'],
		['[^.]{0,200}[^.]{0,200}x', 'too many steps'],
		['(?:a{100}){300}', 'too many steps'],
		['(?=a)b', 'lookaround'],
		['(?<!a)b', 'lookaround'],
		['(?<word>a)b', 'named group'],
		['(a)\\1', 'backreference'],
		['x?', 'empty text'],
		['', 'empty'],
	])('refuses %s', (source, reason) => {
		expect(problemOf(source)).toContain(reason);
	});

	it.each([
		['archer\\s*:', '"archer\\s*"'],
		['done{2,}!', '"done{2,}"'],
	])('quotes the repeat with no limit in %s', (source, spot) => {
		expect(problemOf(source)).toContain(spot);
	});

	it('refuses what does not compile, with the reason', () => {
		expect(problemOf('(?:a')).toMatch(/Invalid regular expression/);
		expect(problemOf('[z-a]')).toMatch(/Invalid regular expression/);
	});

	it('refuses a pattern that is too long', () => {
		expect(problemOf('a'.repeat(BOUNDED_REGEX_MAX_LENGTH + 1))).toContain('longer than');
	});

	it('counts steps exactly at the limit', () => {
		expect(problemOf(`a{${BOUNDED_REGEX_MAX_STEPS}}`)).toBeNull();
		expect(problemOf(`a{${BOUNDED_REGEX_MAX_STEPS + 1}}`)).toContain('too many steps');
	});
});
