/**
 * The Auto Run card's bottom row is one line at every width: it gives up words
 * in a fixed order and never a control. Layout is faked (jsdom has none): a row
 * wants 10px per character plus 20px per icon.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AutoRunCardActions } from '../../../../renderer/components/AutoRun/AutoRunCardActions';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import type { BatchRunState } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';

let available = 0;

beforeEach(() => {
	const isRow = (el: HTMLElement) => el.classList.contains('overflow-hidden');
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		if (!isRow(this)) return 0;
		return (this.textContent ?? '').length * 10 + this.querySelectorAll('svg').length * 20;
	});
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return isRow(this) ? available : 0;
	});
});

afterEach(() => vi.restoreAllMocks());

function show(width: number, run: Partial<BatchRunState> = { goalMode: true }) {
	available = width;
	return render(
		<AutoRunCardActions
			theme={mockTheme}
			batchState={{ ...DEFAULT_BATCH_STATE, isRunning: true, ...run }}
			bufferedActivity={0}
			autoFollowEnabled={false}
			onAutoFollowChange={vi.fn()}
			errorPaused={false}
			onOpenPlaybook={vi.fn()}
			onOpenThoughts={vi.fn()}
			onOpenHistory={vi.fn()}
			onStop={vi.fn()}
		/>
	);
}

describe('AutoRunCardActions', () => {
	it.each([
		['every word', 450, 'PlaybookView ThoughtsView HistoryStop'],
		['no "View"', 400, 'PlaybookThoughtsHistoryStop'],
		['a Playbook icon', 280, 'ThoughtsHistoryStop'],
		['icons for all three', 150, 'Stop'],
		['icons only', 90, ''],
	])('shows %s at %ipx, and keeps every control', (_label, width, text) => {
		const { container } = show(width);
		expect(container.textContent).toBe(text);
		for (const name of [/playbook/i, /thoughts/i, /history/i, /stop/i]) {
			expect(screen.getByRole('button', { name })).toBeInTheDocument();
		}
	});

	it('shortens the follow toggle and the loop badge only after the links are icons', () => {
		const run = { goalMode: false, loopEnabled: true, loopIteration: 0, maxLoops: 3 };
		const { container, unmount } = show(450, run);
		expect(container.textContent).toBe('Follow active taskLoop 1 of 3Stop');
		unmount();
		expect(show(300, run).container.textContent).toBe('Follow1/3Stop');
	});
});
