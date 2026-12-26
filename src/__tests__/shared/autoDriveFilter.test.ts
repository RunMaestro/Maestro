import { describe, expect, it } from 'vitest';
import {
	AUTO_DRIVE_FILTER_MAX_PATTERNS,
	autoDriveFilterKeyText,
	describeAutoDriveFilterState,
	formatAutoDriveFilterInput,
	readAutoDriveFilter,
} from '../../shared/autoDriveFilter';
import { COST_FILTER, PR_FILTER } from '../helpers/autoDriveFilterFixture';

const problemsOf = (value: unknown) => {
	const reading = readAutoDriveFilter(value);
	return reading.ok ? [] : reading.problems;
};

describe('readAutoDriveFilter', () => {
	it('compiles a filter that passes its own examples', () => {
		const reading = readAutoDriveFilter(PR_FILTER);
		expect(reading.ok && reading.patterns.map(({ id }) => id)).toEqual([
			'pull-request',
			'pull-url',
		]);
	});

	it('refuses a filter that misses a reply it must catch, and names the reply', () => {
		const match = [...PR_FILTER.match, 'It is ready for review.'];
		expect(problemsOf({ ...PR_FILTER, match })).toEqual([
			expect.stringContaining('It is ready for review.'),
		]);
	});

	it('refuses a filter that catches a reply it must not, and names the pattern', () => {
		const patterns = [
			...PR_FILTER.patterns,
			{ id: 'any-done', when: 'always', regex: '\\bdone\\b' },
		];
		expect(problemsOf({ ...PR_FILTER, patterns })).toEqual([
			expect.stringMatching(/"any-done".*button is blue/),
		]);
	});

	it('refuses a filter that skips a question it must let through', () => {
		const match = [...COST_FILTER.match, 'Is a bill of four euros fine?'];
		expect(problemsOf({ ...COST_FILTER, match })).toEqual([
			expect.stringMatching(/no "asked" pattern.*four euros/),
		]);
	});

	it('says why a question in the skip list is read when nothing narrows questions', () => {
		const skip = [...PR_FILTER.skip, 'Shall I rename it?'];
		expect(problemsOf({ ...PR_FILTER, skip })).toEqual([
			expect.stringMatching(/every question is read.*rename it/),
		]);
	});

	it('takes no patterns at all: the instructions cover any question and nothing else', () => {
		const filter = { ...PR_FILTER, patterns: [], match: Array(4).fill('Shall I go on?') };
		expect(readAutoDriveFilter(filter)).toMatchObject({ ok: true, patterns: [] });
		expect(describeAutoDriveFilterState({ writing: false, filter })).toContain('Every question');
	});

	it('refuses "always" patterns that catch any plain report', () => {
		const patterns = [
			...PR_FILTER.patterns,
			{ id: 'filler', when: 'always', regex: '\\b(?:is|was)\\b' },
		];
		const skip = ['It works.', 'All 12 tests pass.', 'Committed as 4f2a91c.', 'Two rows match.'];
		expect(problemsOf({ ...PR_FILTER, patterns, skip })[0]).toMatch(/too wide/);
	});

	it('refuses a pattern that could hang before it runs it', () => {
		const patterns = [{ id: 'slow', when: 'always', regex: '(\\w+\\s?)+$' }];
		expect(problemsOf({ ...PR_FILTER, patterns })).toEqual([
			expect.stringMatching(/"slow" was refused/),
		]);
	});

	it.each([
		['not an object', 'text'],
		['no pattern list', { ...PR_FILTER, patterns: undefined }],
		[
			'too many patterns',
			{
				...PR_FILTER,
				patterns: Array(AUTO_DRIVE_FILTER_MAX_PATTERNS + 1).fill(PR_FILTER.patterns[0]),
			},
		],
		['too few examples', { ...PR_FILTER, skip: ['One.'] }],
		['an example that is not text', { ...PR_FILTER, match: [...PR_FILTER.match, 7] }],
		['a pattern with no regex', { ...PR_FILTER, patterns: [{ id: 'x', when: 'always' }] }],
		['a pattern with no when', { ...PR_FILTER, patterns: [{ id: 'x', regex: 'pr' }] }],
	])('refuses %s', (_name, value) => {
		expect(problemsOf(value).length).toBeGreaterThan(0);
	});

	it('makes every id a plain word, because ids are logged', () => {
		const patterns = [
			{ id: 'Pull Request!\nsecret', when: 'always', regex: PR_FILTER.patterns[0].regex },
			{ id: 4, when: 'always', regex: PR_FILTER.patterns[1].regex },
		];
		const reading = readAutoDriveFilter({ ...PR_FILTER, patterns });
		expect(reading.ok && reading.filter.patterns.map(({ id }) => id)).toEqual([
			'pull-request-secret',
			'pattern-2',
		]);
	});
});

describe('the filter prompt and state', () => {
	it('gives another key to any change but the space around the text', () => {
		expect(autoDriveFilterKeyText(' Say yes. ')).toBe(autoDriveFilterKeyText('Say yes.'));
		expect(autoDriveFilterKeyText('Say yes!')).not.toBe(autoDriveFilterKeyText('Say yes.'));
	});

	it('shows a refused answer and its problems to the next try', () => {
		const input = formatAutoDriveFilterInput('Say yes.', { answer: '{}', problems: ['Too few.'] });
		expect(input).toContain('<refused>\n{}\n</refused>');
		expect(input).toContain('- Too few.');
		expect(formatAutoDriveFilterInput('Say yes.')).not.toContain('refused');
	});

	it('says when a filter skips nothing', () => {
		const done = { id: 'done', when: 'always' as const, regex: '\\b(?:done|finished)\\b' };
		const filter = {
			patterns: [done],
			match: ['Done.', 'It is done.', 'I finished it.', 'Finished.'],
			skip: ['Half of it works.', 'It needs a key.', 'The build broke.', 'Two files are left.'],
		};
		expect(describeAutoDriveFilterState({ writing: false, filter })).toContain('no reply');
		expect(describeAutoDriveFilterState({ writing: false, filter: PR_FILTER })).not.toContain(
			'no reply'
		);
	});

	it('says when a filter skips questions about something else', () => {
		const inUse = describeAutoDriveFilterState({ writing: false, filter: COST_FILTER });
		expect(inUse).toContain('question that matches no pattern is skipped');
	});

	it('says that the filter in use stays while another is written', () => {
		expect(describeAutoDriveFilterState({ writing: true, filter: PR_FILTER })).toContain('stays');
		expect(describeAutoDriveFilterState({ writing: true })).toContain(
			'every reply does if the instructions act on finished work'
		);
		expect(describeAutoDriveFilterState({ writing: false, problem: 'It broke.' })).toContain(
			'It broke.'
		);
	});
});
