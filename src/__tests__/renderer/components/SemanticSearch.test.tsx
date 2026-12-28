/**
 * Tests for the pieces semantic search surfaces draw: the mode toggle, the
 * search row that fits it beside a field, and the score-plus-snippet line under
 * a hit.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

import {
	SemanticMatchLine,
	SemanticSearchRow,
	SemanticSearchToggle,
} from '../../../renderer/components/SemanticSearch';
import { mockTheme } from '../../helpers/mockTheme';

describe('SemanticSearchToggle', () => {
	it('reports its state and toggles on click', () => {
		const onToggle = vi.fn();
		const { rerender } = render(
			<SemanticSearchToggle theme={mockTheme} active={false} onToggle={onToggle} />
		);
		const button = screen.getByRole('button', { name: 'Semantic search' });
		expect(button).toHaveAttribute('aria-pressed', 'false');
		expect(button).toHaveTextContent('Semantic');

		fireEvent.click(button);
		expect(onToggle).toHaveBeenCalledTimes(1);

		rerender(<SemanticSearchToggle theme={mockTheme} active onToggle={onToggle} />);
		expect(screen.getByRole('button', { name: 'Semantic search' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
	});

	it('draws the icon alone in its narrow form, keeping its accessible name', () => {
		render(
			<SemanticSearchToggle theme={mockTheme} active={false} onToggle={() => {}} variant="icon" />
		);
		const button = screen.getByRole('button', { name: 'Semantic search' });
		expect(button).not.toHaveTextContent('Semantic');
	});
});

describe('SemanticSearchRow', () => {
	// jsdom has no layout: the row "wants" 300px with the label drawn and 240px
	// without it, and "has" whatever `available` is.
	let available = 0;
	let resize: () => void = () => {};
	const originalResizeObserver = globalThis.ResizeObserver;

	const toggle = () => screen.queryByRole('button', { name: 'Semantic search' });
	const isRow = (el: HTMLElement) =>
		el === screen.queryByRole('textbox')?.parentElement?.parentElement;

	beforeEach(() => {
		globalThis.ResizeObserver = class {
			constructor(callback: () => void) {
				resize = callback;
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
		vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
			this: HTMLElement
		) {
			if (!isRow(this)) return 0;
			return this.textContent?.includes('Semantic') ? 300 : 240;
		});
		vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
			this: HTMLElement
		) {
			return isRow(this) ? available : 0;
		});
	});

	afterEach(() => {
		globalThis.ResizeObserver = originalResizeObserver;
		vi.restoreAllMocks();
	});

	const row = (ready: boolean) => (
		<SemanticSearchRow theme={mockTheme} ready={ready} active={false} onToggle={() => {}}>
			<input />
		</SemanticSearchRow>
	);

	it('drops the label when the row is too narrow and restores it when it fits again', () => {
		available = 280;
		render(row(true));
		expect(toggle()).not.toHaveTextContent('Semantic');

		available = 300;
		act(() => resize());
		expect(toggle()).toHaveTextContent('Semantic');
	});

	it('measures the label when the model becomes ready in an open row', () => {
		available = 280;
		const { rerender } = render(row(false));
		expect(toggle()).toBeNull();
		const field = screen.getByRole('textbox');

		rerender(row(true));
		expect(toggle()).not.toHaveTextContent('Semantic');
		// The field is the same element, so the user keeps focus and caret.
		expect(screen.getByRole('textbox')).toBe(field);
	});
});

describe('SemanticMatchLine', () => {
	it('shows the score as a percentage and the snippet', () => {
		render(
			<SemanticMatchLine
				theme={mockTheme}
				score={0.874}
				snippet="The token refresh raced the logout."
				query="why did login break"
			/>
		);
		expect(screen.getByText('87%')).toBeInTheDocument();
		expect(screen.getByText('The token refresh raced the logout.')).toBeInTheDocument();
	});

	it('highlights the query words the snippet happens to hold', () => {
		const { container } = render(
			<SemanticMatchLine
				theme={mockTheme}
				score={0.5}
				snippet="The login token expired."
				query="login is broken"
			/>
		);
		// "is" is too short to be a term; "broken" does not occur.
		expect(Array.from(container.querySelectorAll('mark')).map((m) => m.textContent)).toEqual([
			'login',
		]);
	});

	it('draws no badge without a score', () => {
		const { container } = render(
			<SemanticMatchLine theme={mockTheme} snippet="Some text." query="q" />
		);
		expect(container.textContent).toBe('Some text.');
	});
});
