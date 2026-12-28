import { describe, expect, it } from 'vitest';
import { matchId } from '../../shared/matchId';

const items = [{ id: 'ab' }, { id: 'abc1' }, { id: 'abc2' }, { id: 'xyz' }];
const match = (id: string) => matchId(items, id, (item) => item.id, 'pin');

describe('matchId', () => {
	it('takes an exact id even when it is a prefix of others', () => {
		expect(match('ab')).toEqual({ ok: true, item: items[0] });
	});

	it('takes a prefix only one item has', () => {
		expect(match('x')).toEqual({ ok: true, item: items[3] });
	});

	it('refuses an ambiguous prefix and an unknown id by name', () => {
		expect(match('abc')).toEqual({
			ok: false,
			error: '"abc" matches 2 pins; use more characters',
		});
		expect(match('q')).toEqual({ ok: false, error: 'No pin matches "q"' });
	});
});
