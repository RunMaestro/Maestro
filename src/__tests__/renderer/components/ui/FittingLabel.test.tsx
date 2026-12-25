/**
 * Tests for FittingLabel: a button label that never wraps and swaps to its
 * short form when the full label would not fit on one line.
 *
 * jsdom has no layout, so the measured row's widths are stubbed: the row
 * "wants" 10px per character of its text and "has" whatever `available` is.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { FittingLabel } from '../../../../renderer/components/ui/FittingLabel';

let available = 0;
let pxPerChar = 10;
let observers: Array<() => void> = [];

class FakeResizeObserver {
	private fire: () => void;
	constructor(callback: () => void) {
		this.fire = () => callback();
	}
	observe() {
		observers.push(this.fire);
	}
	disconnect() {
		observers = observers.filter((fire) => fire !== this.fire);
	}
}

const originalResizeObserver = globalThis.ResizeObserver;

function isMeasuredRow(el: HTMLElement) {
	return el.hasAttribute('data-label-fits');
}

beforeEach(() => {
	observers = [];
	pxPerChar = 10;
	globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return isMeasuredRow(this) ? (this.textContent ?? '').length * pxPerChar : 0;
	});
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return isMeasuredRow(this) ? available : 0;
	});
});

afterEach(() => {
	globalThis.ResizeObserver = originalResizeObserver;
	document.documentElement.style.fontSize = '';
	vi.restoreAllMocks();
});

function resizeTo(width: number) {
	available = width;
	act(() => {
		observers.forEach((fire) => fire());
	});
}

describe('FittingLabel', () => {
	it('shows the full label when it fits on one line', () => {
		available = 300; // "Join Global Leaderboard" wants 230
		render(<FittingLabel label="Join Global Leaderboard" shortLabel="Leaderboard" />);

		expect(screen.getByText('Join Global Leaderboard')).toBeInTheDocument();
		expect(screen.queryByText('Leaderboard')).not.toBeInTheDocument();
	});

	it('shows the short label instead of wrapping when the full label overflows', () => {
		available = 150;
		render(<FittingLabel label="Join Global Leaderboard" shortLabel="Leaderboard" />);

		expect(screen.getByText('Leaderboard')).toBeInTheDocument();
		expect(screen.queryByText('Join Global Leaderboard')).not.toBeInTheDocument();
	});

	it('restores the full label once the row is wide enough again', () => {
		available = 150;
		render(<FittingLabel label="Join Global Leaderboard" shortLabel="Leaderboard" />);
		expect(screen.getByText('Leaderboard')).toBeInTheDocument();

		// Still narrower than the 230 the full label was measured to need.
		resizeTo(229);
		expect(screen.getByText('Leaderboard')).toBeInTheDocument();

		resizeTo(230);
		expect(screen.getByText('Join Global Leaderboard')).toBeInTheDocument();
	});

	it('measures the full label again when the font size changes', () => {
		available = 200;
		render(<FittingLabel label="Join Global Leaderboard" shortLabel="Leaderboard" />);
		expect(screen.getByText('Leaderboard')).toBeInTheDocument();

		// The full label now wants 184, so the remembered 230 no longer applies.
		pxPerChar = 8;
		document.documentElement.style.fontSize = '12px';
		resizeTo(200);
		expect(screen.getByText('Join Global Leaderboard')).toBeInTheDocument();
	});

	it('lays the label out on one line and keeps the icon', () => {
		available = 300;
		render(
			<FittingLabel
				label="Join Global Leaderboard"
				shortLabel="Leaderboard"
				icon={<svg data-testid="trophy" />}
			/>
		);

		const row = screen.getByText('Join Global Leaderboard').parentElement!;
		expect(row.className).toContain('whitespace-nowrap');
		expect(row.className).toContain('overflow-hidden');
		expect(row).toContainElement(screen.getByTestId('trophy'));
	});
});
