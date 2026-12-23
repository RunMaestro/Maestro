import { describe, it, expect } from 'vitest';
import { normalizeReorderTabResult } from '../../shared/reorderTab';

describe('normalizeReorderTabResult', () => {
	it('passes a full success through', () => {
		expect(normalizeReorderTabResult({ success: true, fromIndex: 1, toIndex: 4 })).toEqual({
			success: true,
			fromIndex: 1,
			toIndex: 4,
		});
	});

	it('keeps the renderer reason on a refusal', () => {
		expect(normalizeReorderTabResult({ success: false, error: 'Tab not found: t' })).toEqual({
			success: false,
			error: 'Tab not found: t',
		});
	});

	it('never forwards a half-formed answer as success', () => {
		expect(normalizeReorderTabResult(true).success).toBe(false);
		expect(normalizeReorderTabResult({ success: true })).toEqual({
			success: false,
			error: 'Move tab failed',
		});
	});
});
