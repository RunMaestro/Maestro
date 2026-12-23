import { describe, it, expect } from 'vitest';
import { normalizeStarTabResult } from '../../shared/starTab';

describe('normalizeStarTabResult', () => {
	it('passes a success through without an error', () => {
		expect(normalizeStarTabResult({ success: true, error: 'ignored' })).toEqual({ success: true });
	});

	it('keeps the renderer reason on a refusal', () => {
		expect(normalizeStarTabResult({ success: false, error: 'no conversation' })).toEqual({
			success: false,
			error: 'no conversation',
		});
	});

	it('never forwards a half-formed answer as success', () => {
		expect(normalizeStarTabResult(true)).toEqual({
			success: false,
			error: 'Invalid star tab response',
		});
		expect(normalizeStarTabResult({ success: 'yes' })).toEqual({
			success: false,
			error: 'Star tab failed',
		});
	});
});
