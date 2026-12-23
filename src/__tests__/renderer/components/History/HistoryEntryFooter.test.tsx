/**
 * Tests for HistoryEntryFooter: the action pills drop to icons when the row is
 * too narrow for their labels, and keep their accessible names when they do.
 *
 * jsdom has no layout, so the row's widths are stubbed: it "wants" 10px per
 * character of its text and "has" whatever `available` is.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { HistoryEntryFooter } from '../../../../renderer/components/History/HistoryEntryFooter';
import type { HistoryEntry } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';

let available = 0;

const isRow = (el: HTMLElement) => el.dataset.testid === 'history-entry-footer';

const entry = {
	id: 'run-1',
	type: 'AUTO',
	timestamp: 0,
	summary: 'Auto Run completed: 4 tasks in 2h 14m',
	projectPath: '/tmp/project',
	elapsedTimeMs: 8_040_000,
	achievementAction: 'openAbout',
} as HistoryEntry;

beforeEach(() => {
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return isRow(this) ? (this.textContent ?? '').length * 10 : 0;
	});
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
		this: HTMLElement
	) {
		return isRow(this) ? available : 0;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('HistoryEntryFooter', () => {
	it('labels the action pill when the row has room', () => {
		available = 1000;
		render(<HistoryEntryFooter entry={entry} theme={mockTheme} onOpenAboutModal={vi.fn()} />);
		expect(screen.getByRole('button', { name: 'View achievements' })).toHaveTextContent(
			'Achievements'
		);
	});

	it('drops the label to an icon that still works when the row is tight', () => {
		available = 60;
		const onOpenAboutModal = vi.fn();
		render(
			<HistoryEntryFooter entry={entry} theme={mockTheme} onOpenAboutModal={onOpenAboutModal} />
		);
		const pill = screen.getByRole('button', { name: 'View achievements' });
		expect(pill.textContent).toBe('');
		fireEvent.click(pill);
		expect(onOpenAboutModal).toHaveBeenCalledTimes(1);
	});

	it('renders nothing when the entry has no metadata', () => {
		const { container } = render(
			<HistoryEntryFooter
				entry={{ ...entry, elapsedTimeMs: undefined, achievementAction: undefined }}
				theme={mockTheme}
			/>
		);
		expect(container).toBeEmptyDOMElement();
	});
});
