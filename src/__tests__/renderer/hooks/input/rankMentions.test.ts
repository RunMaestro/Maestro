import { describe, expect, it } from 'vitest';
import {
	rankMentions,
	type MentionPickerItem,
} from '../../../../renderer/hooks/input/useMentionPicker';

const file = (fullPath: string, score: number) =>
	({
		kind: 'file',
		value: `@${fullPath} `,
		displayText: fullPath.split('/').pop()!,
		fullPath,
		score,
	}) as MentionPickerItem;
const agent = (displayText: string, score: number) =>
	({ kind: 'agent', value: `@${displayText} `, displayText, score }) as MentionPickerItem;
const names = (items: MentionPickerItem[]) => items.map((item) => item.displayText);

describe('rankMentions', () => {
	it('puts names that start with the text first, then whole words, whatever the fuzzy score', () => {
		const items = [
			agent('Spread the load', 90),
			agent('Please read this', 10),
			file('docs/README.md', 5),
			agent('Remove expired ads', 99),
		];
		expect(names(rankMentions(items, 'read'))).toEqual([
			'README.md',
			'Please read this',
			'Spread the load',
		]);
	});

	it('finds a name by the token it inserts', () => {
		const reviewBot = { ...agent('Review Bot', 50), value: '@Review-Bot ' } as MentionPickerItem;
		expect(names(rankMentions([reviewBot], 'review-bot'))).toEqual(['Review Bot']);
	});

	it('falls back to loose paths, never to loose titles', () => {
		const items = [agent('Audit log retention', 80), file('src/deep/deliver.test.ts', 40)];
		expect(names(rankMentions(items, 'ddt'))).toEqual(['deliver.test.ts']);
	});
});
