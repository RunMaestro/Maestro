import { describe, expect, it, vi } from 'vitest';
import { memoizeByIdentity } from '../../shared/memoizeByIdentity';

describe('memoizeByIdentity', () => {
	it('computes once per object and again for its replacement', () => {
		const compute = vi.fn((tab: { name: string }) => tab.name);
		const label = memoizeByIdentity(compute);
		const tab = { name: 'one' };

		expect(label(tab)).toBe('one');
		expect(label(tab)).toBe('one');
		expect(compute).toHaveBeenCalledTimes(1);

		expect(label({ ...tab, name: 'two' })).toBe('two');
		expect(compute).toHaveBeenCalledTimes(2);
	});

	it('recomputes only when a named input changes, not when the argument that holds it does', () => {
		const compute = vi.fn(
			(tab: { id: string }, agent: { model: string; name: string }) => `${tab.id}:${agent.model}`
		);
		const describeTab = memoizeByIdentity(compute, (agent) => [agent.model]);
		const tab = { id: 't1' };

		expect(describeTab(tab, { model: 'opus', name: 'a' })).toBe('t1:opus');
		expect(describeTab(tab, { model: 'opus', name: 'b' })).toBe('t1:opus');
		expect(compute).toHaveBeenCalledTimes(1);

		expect(describeTab(tab, { model: 'sonnet', name: 'b' })).toBe('t1:sonnet');
		expect(compute).toHaveBeenCalledTimes(2);
	});

	it('treats NaN as unchanged and -0 as different from 0', () => {
		const compute = vi.fn((_key: object, value: number) => value);
		const echo = memoizeByIdentity(compute, (value) => [value]);
		const key = {};

		echo(key, Number.NaN);
		echo(key, Number.NaN);
		expect(compute).toHaveBeenCalledTimes(1);

		echo(key, 0);
		echo(key, -0);
		expect(compute).toHaveBeenCalledTimes(3);
	});
});
