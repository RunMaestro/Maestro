import { describe, expect, it } from 'vitest';
import {
	lastSessionMessageId,
	toSessionHistoryMessages,
	type HistoryLog,
} from '../../shared/sessionHistoryMessages';
import { MAX_PERSISTED_SESSION_LOGS } from '../../shared/deferredSessionContent';

const row = (id: string | undefined, timestamp: number, source = 'user'): HistoryLog => ({
	...(id ? { id } : {}),
	source,
	text: id ?? '',
	timestamp,
});

describe('lastSessionMessageId', () => {
	const cases: Array<[string, HistoryLog[]]> = [
		['a short transcript', [row('a', 1), row('b', 2, 'ai')]],
		['a row without an id', [row('a', 1), row(undefined, 2)]],
		[
			'a transcript over the storage cap that ends in a tool row',
			[
				...Array.from({ length: MAX_PERSISTED_SESSION_LOGS }, (_, i) => row(`m${i}`, i)),
				row('tool', 9_999, 'tool'),
			],
		],
	];

	it.each(cases)('is the last id session show lists for %s', (_label, logs) => {
		expect(lastSessionMessageId('tab-1', logs)).toBe(
			toSessionHistoryMessages('tab-1', logs).at(-1)?.id
		);
	});

	it('is null for an empty tab, so no guard can match it', () => {
		expect(lastSessionMessageId('tab-1', [])).toBeNull();
	});
});

describe('toSessionHistoryMessages', () => {
	it('names the computer a message was sent from, and leaves it off when it is not known', () => {
		const [named, unnamed] = toSessionHistoryMessages('tab-1', [
			{ ...row('a', 1), sentFrom: 'laptop.local' },
			{ ...row('b', 2), sentFrom: 7 },
		]);
		expect(named.sentFrom).toBe('laptop.local');
		expect(unnamed).not.toHaveProperty('sentFrom');
	});
});
