/**
 * Tests for ScrollingText: one line of text that scrolls when it is too long
 * for its box and stays still when it fits.
 *
 * jsdom has no layout, so the widths are stubbed: a copy of the text "wants"
 * 10px per character and the box "has" whatever `available` is.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { ScrollingText } from '../../../../renderer/components/ui/ScrollingText';

let available = 0;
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

beforeEach(() => {
	observers = [];
	globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return this.hasAttribute('data-overflows') ? available : (this.textContent ?? '').length * 10;
	});
});

afterEach(() => {
	globalThis.ResizeObserver = originalResizeObserver;
	vi.restoreAllMocks();
});

function resizeTo(width: number) {
	available = width;
	act(() => {
		[...observers].forEach((fire) => fire());
	});
}

const SHORT = 'Short';
const LONG = 'A title far too long';

const heading = (text: string) => (
	<h2>
		<ScrollingText text={text} />
	</h2>
);
const box = (text: string) => screen.getByTitle(text);

describe('ScrollingText', () => {
	it('holds still, with one copy, when the text fits', () => {
		available = 100;
		render(heading(SHORT));

		expect(box(SHORT)).toHaveAttribute('data-overflows', 'false');
		expect(box(SHORT).textContent).toBe(SHORT);
	});

	it('scrolls two copies when the text overflows, and names the heading once', () => {
		available = 100;
		render(heading(LONG));

		expect(box(LONG)).toHaveAttribute('data-overflows', 'true');
		expect(box(LONG).textContent).toBe(LONG + LONG);
		expect(screen.getByRole('heading', { name: LONG })).toBeInTheDocument();
	});

	it('starts and stops as the box is resized', () => {
		available = 300;
		render(heading(LONG));
		expect(box(LONG)).toHaveAttribute('data-overflows', 'false');

		resizeTo(150);
		expect(box(LONG)).toHaveAttribute('data-overflows', 'true');

		resizeTo(300);
		expect(box(LONG)).toHaveAttribute('data-overflows', 'false');
	});

	it('measures again when the text changes', () => {
		available = 100;
		const { rerender } = render(heading(LONG));
		expect(box(LONG)).toHaveAttribute('data-overflows', 'true');

		rerender(heading(SHORT));
		expect(box(SHORT)).toHaveAttribute('data-overflows', 'false');

		rerender(heading(LONG));
		expect(box(LONG)).toHaveAttribute('data-overflows', 'true');
	});
});
