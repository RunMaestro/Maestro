/**
 * The row anchor a scrolled-up transcript is restored from. An absolute
 * scrollTop lands in a different part of the conversation once rows remount at
 * their `content-visibility` estimate; the anchor names the row instead.
 */
import { describe, it, expect } from 'vitest';
import {
	alignToTranscriptScrollAnchor,
	captureTranscriptScrollAnchor,
	isTranscriptScrollAnchor,
} from '../../../../renderer/components/TerminalOutput/utils/transcriptScrollAnchor';

const VIEWPORT_TOP = 100;

/** A scroll box over stacked rows: each row's box follows from the heights above it. */
function fakeTranscript(rows: Array<{ id: string; height: number }>) {
	const container = {
		scrollTop: 0,
		getBoundingClientRect: () => ({ top: VIEWPORT_TOP }),
		querySelectorAll: () => elements,
	};
	const elements = rows.map((row, index) => ({
		row,
		getAttribute: (name: string) => (name === 'data-log-id' ? row.id : null),
		getBoundingClientRect: () => {
			const above = rows.slice(0, index).reduce((sum, r) => sum + r.height, 0);
			const top = VIEWPORT_TOP + above - container.scrollTop;
			return { top, bottom: top + row.height, height: row.height };
		},
	}));
	return container as unknown as HTMLElement & { scrollTop: number };
}

describe('captureTranscriptScrollAnchor', () => {
	it('names the first row reaching the viewport top and how far into it the view is', () => {
		const container = fakeTranscript([
			{ id: 'a', height: 300 },
			{ id: 'b', height: 2000 },
			{ id: 'c', height: 80 },
		]);
		container.scrollTop = 1100;
		expect(captureTranscriptScrollAnchor(container)).toEqual({ logId: 'b', offset: 800 });
	});

	it('skips rows folded to zero height', () => {
		const container = fakeTranscript([
			{ id: 'a', height: 200 },
			{ id: 'folded', height: 0 },
			{ id: 'b', height: 200 },
		]);
		container.scrollTop = 200;
		expect(captureTranscriptScrollAnchor(container)).toEqual({ logId: 'b', offset: 0 });
	});

	it('returns undefined when no row is mounted', () => {
		expect(captureTranscriptScrollAnchor(fakeTranscript([]))).toBeUndefined();
	});
});

describe('alignToTranscriptScrollAnchor', () => {
	it('reports a row that is not mounted, so the caller falls back to the offset', () => {
		const container = fakeTranscript([{ id: 'a', height: 500 }]);
		expect(alignToTranscriptScrollAnchor(container, { logId: 'gone', offset: 10 })).toBe('missing');
		expect(container.scrollTop).toBe(0);
	});

	it('lands the saved offset into the row however tall the rows above it are now', () => {
		// The rows above remounted at a 120px estimate; the anchor still lands.
		const rows = [
			{ id: 'a', height: 120 },
			{ id: 'b', height: 120 },
			{ id: 'target', height: 2000 },
		];
		const container = fakeTranscript(rows);
		expect(alignToTranscriptScrollAnchor(container, { logId: 'target', offset: 900 })).toBe(
			'reached'
		);
		expect(container.scrollTop).toBe(240 + 900);
	});

	it('parks a row still at its estimate inside the viewport until it is drawn', () => {
		const rows = [
			{ id: 'a', height: 120 },
			{ id: 'target', height: 120 },
		];
		const container = fakeTranscript(rows);
		const anchor = { logId: 'target', offset: 1500 };
		expect(alignToTranscriptScrollAnchor(container, anchor)).toBe('pending');
		// Row top 119px above the viewport: its last pixel row stays on screen.
		expect(container.scrollTop).toBe(120 + 119);

		// Drawn at its real height, the next pass lands the full offset.
		rows[1].height = 2400;
		expect(alignToTranscriptScrollAnchor(container, anchor)).toBe('reached');
		expect(container.scrollTop).toBe(120 + 1500);
	});
});

describe('isTranscriptScrollAnchor', () => {
	it('accepts a row id with a non-negative offset only', () => {
		expect(isTranscriptScrollAnchor({ logId: 'x', offset: 0 })).toBe(true);
		expect(isTranscriptScrollAnchor({ logId: '', offset: 0 })).toBe(false);
		expect(isTranscriptScrollAnchor({ logId: 'x', offset: -1 })).toBe(false);
		expect(isTranscriptScrollAnchor({ logId: 'x', offset: Number.NaN })).toBe(false);
		expect(isTranscriptScrollAnchor({ logId: 'x' })).toBe(false);
		expect(isTranscriptScrollAnchor(null)).toBe(false);
	});
});
