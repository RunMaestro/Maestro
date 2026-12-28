import { describe, it, expect } from 'vitest';
import { normalizeOpenSurfaceResult } from '../../shared/uiSurfaces';

describe('normalizeOpenSurfaceResult', () => {
	it('keeps a success and a stated failure', () => {
		expect(normalizeOpenSurfaceResult({ success: true })).toEqual({ success: true });
		expect(normalizeOpenSurfaceResult({ success: false, error: 'off' })).toEqual({
			success: false,
			error: 'off',
		});
	});

	it.each([undefined, null, true, {}, { success: 'yes' }])(
		'reads a malformed reply (%s) as a failure',
		(raw) => {
			const result = normalizeOpenSurfaceResult(raw);
			expect(result.success).toBe(false);
			expect(result.error).toBeTruthy();
		}
	);
});
