import { describe, expect, it } from 'vitest';
import { tileGridColumns } from '../../../../renderer/components/UsageDashboard/tileScale';

describe('tileGridColumns', () => {
	it('keeps empty columns by default, so the agent and group grids hold their tile width', () => {
		expect(tileGridColumns(260, 1)).toBe('repeat(auto-fill, minmax(min(260px, 100%), 1fr))');
	});

	it('collapses empty columns on request, with the same scaled and capped floor', () => {
		expect(tileGridColumns(260, 1.5, { repeat: 'auto-fit' })).toBe(
			'repeat(auto-fit, minmax(min(390px, 100%), 1fr))'
		);
	});
});
