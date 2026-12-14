/**
 * The bound the canvas layout gets for the Document Graph's neighbor depth.
 *
 * `0` means "All", so it must become a finite bound no document can sit
 * beyond, never a small default that silently draws All as two levels.
 */

import { describe, expect, it } from 'vitest';
import {
	canvasMaxDepth,
	NEIGHBOR_DEPTH_ALL,
	NEIGHBOR_DEPTH_MAX,
} from '../../../../renderer/components/DocumentGraph/neighborDepth';

describe('canvasMaxDepth', () => {
	it('passes a numbered depth through', () => {
		expect(canvasMaxDepth(1, 40)).toBe(1);
		expect(canvasMaxDepth(NEIGHBOR_DEPTH_MAX, 40)).toBe(NEIGHBOR_DEPTH_MAX);
	});

	it('turns All into a finite bound no document can sit beyond', () => {
		// Was `depth || 2`, which drew All as two levels.
		expect(canvasMaxDepth(NEIGHBOR_DEPTH_ALL, 40)).toBe(40);
		expect(Number.isFinite(canvasMaxDepth(NEIGHBOR_DEPTH_ALL, 40))).toBe(true);
	});

	it('never returns zero for an empty graph', () => {
		expect(canvasMaxDepth(NEIGHBOR_DEPTH_ALL, 0)).toBe(1);
	});
});
