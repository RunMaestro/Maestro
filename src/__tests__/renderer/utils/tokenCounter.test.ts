import { describe, expect, it } from 'vitest';
import {
	countTokens,
	estimateTokens,
	formatTokenCount,
} from '../../../renderer/utils/tokenCounter';

describe('tokenCounter', () => {
	it('falls back to estimateTokens when Web Workers are unavailable', async () => {
		expect(await countTokens('hello')).toBe(estimateTokens('hello'));
		expect(await countTokens('12345678')).toBe(2);
	});

	it('keeps the lightweight estimate and display helpers synchronous', () => {
		expect(estimateTokens('12345678')).toBe(2);
		expect(formatTokenCount(1_500)).toBe('1.5k');
	});
});
