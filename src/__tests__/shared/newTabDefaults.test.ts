import { describe, it, expect } from 'vitest';
import { resolveNewTabDefaults } from '../../shared/newTabDefaults';

describe('resolveNewTabDefaults', () => {
	it('turns History on and Thinking off when neither setting is stored', () => {
		expect(resolveNewTabDefaults({})).toEqual({ saveToHistory: true, showThinking: 'off' });
	});

	it.each([true, false])('honors a stored defaultSaveToHistory of %s', (defaultSaveToHistory) => {
		expect(resolveNewTabDefaults({ defaultSaveToHistory }).saveToHistory).toBe(
			defaultSaveToHistory
		);
	});

	it.each([
		['sticky', 'sticky'],
		['on', 'on'],
		['off', 'off'],
		// Older builds stored a boolean.
		[true, 'on'],
		[false, 'off'],
		['nonsense', 'off'],
	])('maps a stored defaultShowThinking of %s to %s', (defaultShowThinking, expected) => {
		expect(resolveNewTabDefaults({ defaultShowThinking }).showThinking).toBe(expected);
	});
});
