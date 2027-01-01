import { describe, expect, it } from 'vitest';
import {
	matchesQueueFilter,
	queueFilterNameIndices,
	queueFilterPreview,
} from '../../shared/queueFilter';
import { splitFilterTerms } from '../../shared/stringUtils';

const matches = (fields: Parameters<typeof matchesQueueFilter>[0], query: string) =>
	matchesQueueFilter(fields, splitFilterTerms(query));

describe('matchesQueueFilter', () => {
	it('matches everything for a blank query', () => {
		expect(matches({ text: 'anything' }, '   ')).toBe(true);
	});

	it('does not match scattered letters in message text', () => {
		const text = "he's welcome to release it. whether or not he does or doesn't take our comments.";
		expect(matches({ text }, 'theme')).toBe(false);
		expect(matches({ text }, 'RELEASE')).toBe(true);
	});

	it('matches agent and tab names fuzzily', () => {
		expect(matches({ tabName: 'Maestro Module 2 Tutorial' }, 'mmt')).toBe(true);
		expect(matches({ agentName: 'Pedsidian' }, 'pdsn')).toBe(true);
	});

	it('needs every word, each from any field', () => {
		const item = { agentName: 'Maestro', text: 'Merge the PR' };
		expect(matches(item, 'maestro merge')).toBe(true);
		expect(matches(item, 'maestro deploy')).toBe(false);
	});

	it('matches a queued command by name, arguments and description', () => {
		const item = { command: '/maestro-prs', commandArgs: '--all', commandDescription: 'Open PRs' };
		expect(matches(item, 'maestro-prs')).toBe(true);
		expect(matches(item, '--all')).toBe(true);
		expect(matches(item, 'open')).toBe(true);
	});
});

describe('queueFilterNameIndices', () => {
	it('marks a literal run before scattered letters', () => {
		expect([...queueFilterNameIndices('a cab', ['cab'])]).toEqual([2, 3, 4]);
	});

	it('marks nothing for a word the name does not hold', () => {
		expect(queueFilterNameIndices('Maestro', ['zzz']).size).toBe(0);
	});
});

describe('queueFilterPreview', () => {
	const deep = `${'filler words '.repeat(60)}the needle is here`;

	it('leaves the text alone when the hit is already on the card', () => {
		const text = `needle ${deep}`;
		expect(queueFilterPreview(text, ['needle'])).toBe(text);
		expect(queueFilterPreview(deep, [])).toBe(deep);
	});

	it('moves to a hit the card would clip', () => {
		const preview = queueFilterPreview(deep, ['needle']);
		expect(preview.indexOf('needle')).toBeGreaterThan(0);
		expect(preview.indexOf('needle')).toBeLessThan(50);
		expect(preview.endsWith('the needle is here')).toBe(true);
	});
});
