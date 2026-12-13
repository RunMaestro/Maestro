/**
 * JsonlViewer's table view on the shared DataGrid: every line shown (no
 * display cap), sort through the header, null and nested values dimmed, and a
 * row opening in the record view with its full nested JSON.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import {
	JsonlViewer,
	jsonlGridCell,
	jsonlRecordFields,
	sortJsonlLines,
} from '../../../renderer/components/JsonlViewer';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';

const clipboardMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../renderer/utils/clipboard', () => ({ safeClipboardWrite: clipboardMock }));

// Render every row: jsdom has no layout, so the real virtualizer draws none.
vi.mock('@tanstack/react-virtual', () => ({
	useVirtualizer: (opts: { count: number; estimateSize: () => number }) => {
		const items = Array.from({ length: opts.count }, (_, index) => ({
			index,
			key: index,
			start: index * opts.estimateSize(),
			size: opts.estimateSize(),
		}));
		return {
			getTotalSize: () => opts.count * opts.estimateSize(),
			getVirtualItems: () => items,
		};
	},
}));

function renderViewer(content: string) {
	return render(
		<LayerStackProvider>
			<JsonlViewer content={content} theme={mockTheme} />
		</LayerStackProvider>
	);
}

const lines = [
	{ name: 'beta', size: 20, meta: { tags: ['x'] } },
	{ name: 'alpha', size: 3, meta: null },
	{ name: 'gamma', size: 100, meta: { tags: [] } },
]
	.map((line) => JSON.stringify(line))
	.join('\n');

/** Gutter labels (file line numbers) in the order the grid draws the rows. */
function gutterOrder(): string[] {
	return screen
		.getAllByTestId(/^jsonl-row-\d+$/)
		.map((row) => (row.children[0] as HTMLElement).textContent ?? '');
}

describe('JsonlViewer table view', () => {
	beforeEach(() => clipboardMock.mockClear());

	it('draws tabular lines on the shared grid, numbers right-aligned', () => {
		renderViewer(lines);
		expect(screen.getByTestId('jsonl-grid')).toHaveAttribute('data-preview-scroller');
		expect(screen.getByTestId('jsonl-view-mode-table')).toHaveAttribute('aria-checked', 'true');
		expect(gutterOrder()).toEqual(['1', '2', '3']);
		const sizeCell = screen.getByTestId('jsonl-row-0').children[2] as HTMLElement;
		expect(sizeCell).toHaveTextContent('20');
		expect(sizeCell.style.justifyContent).toBe('flex-end');
	});

	it('sorts through the header: ascending, descending, then file order', () => {
		renderViewer(lines);
		const header = screen.getByTestId('jsonl-header-size');
		fireEvent.click(header);
		expect(gutterOrder()).toEqual(['2', '1', '3']);
		fireEvent.click(header);
		expect(gutterOrder()).toEqual(['3', '1', '2']);
		fireEvent.click(header);
		expect(gutterOrder()).toEqual(['1', '2', '3']);
	});

	it('shows every line in the table, past the tree view cap', () => {
		const many = Array.from({ length: 650 }, (_, i) =>
			JSON.stringify({ id: i, v: `row ${i}` })
		).join('\n');
		renderViewer(many);
		expect(screen.getAllByTestId(/^jsonl-row-\d+$/)).toHaveLength(650);
		expect(screen.queryByText(/Showing 500 of/)).not.toBeInTheDocument();

		fireEvent.click(screen.getByTestId('jsonl-view-mode-tree'));
		expect(screen.getByText(/Showing 500 of/)).toBeInTheDocument();
	});

	it('opens a row in the record view with its nested JSON in full', () => {
		renderViewer(lines);
		fireEvent.doubleClick(screen.getByTestId('jsonl-row-0'));
		const modal = screen.getByTestId('jsonl-row-detail-modal');
		const fields = within(modal).getByTestId('jsonl-row-detail-fields');
		expect(fields.textContent).toContain(JSON.stringify({ tags: ['x'] }, null, 2));

		fireEvent.click(within(modal).getByTestId('jsonl-row-detail-copy-json'));
		expect(clipboardMock).toHaveBeenCalledWith(
			JSON.stringify({ name: 'beta', size: 20, meta: { tags: ['x'] } }, null, 2)
		);
	});

	it('keeps the open record when the rows reorder, and closes it when a filter drops it', () => {
		vi.useFakeTimers();
		try {
			const view = renderViewer(lines);
			fireEvent.doubleClick(screen.getByTestId('jsonl-row-0'));
			fireEvent.click(screen.getByTestId('jsonl-header-size'));
			// alpha now draws first; the record view still shows beta.
			expect(gutterOrder()[0]).toBe('2');
			const fields = screen.getByTestId('jsonl-row-detail-fields');
			expect(fields.textContent).toContain('beta');

			view.rerender(
				<LayerStackProvider>
					<JsonlViewer content={lines} theme={mockTheme} searchQuery="gamma" />
				</LayerStackProvider>
			);
			act(() => vi.advanceTimersByTime(500));
			expect(gutterOrder()).toEqual(['3']);
			expect(screen.queryByTestId('jsonl-row-detail-modal')).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it('leaves a cell blank when a line only inherits the column key', () => {
		renderViewer(
			[
				{ constructor: 'a', id: 1 },
				{ constructor: 'b', id: 2 },
				{ constructor: 'c', id: 3 },
				{ id: 4 },
			]
				.map((line) => JSON.stringify(line))
				.join('\n')
		);
		expect(screen.getByTestId('jsonl-header-constructor')).toBeInTheDocument();
		// Gutter (line 4), id, then constructor: blank, not the inherited function.
		const cells = Array.from(screen.getByTestId('jsonl-row-3').children);
		expect(cells.map((cell) => cell.textContent)).toEqual(['4', '4', '']);
	});

	it('keeps Table disabled, and shows the tree, when lines lack shared structure', () => {
		renderViewer(['1', '"two"', '[3]'].join('\n'));
		expect(screen.getByTestId('jsonl-view-mode-table')).toBeDisabled();
		expect(screen.getByTestId('jsonl-view-mode-tree')).toHaveAttribute('aria-checked', 'true');
		expect(screen.queryByTestId('jsonl-grid')).not.toBeInTheDocument();
	});
});

describe('JsonlViewer table helpers', () => {
	it('dims null and nested cells and leaves a missing key blank', () => {
		expect(jsonlGridCell(undefined)).toEqual({ text: '' });
		expect(jsonlGridCell(null)).toEqual({ text: 'null', placeholder: true });
		expect(jsonlGridCell({ a: 1 })).toEqual({ text: '{"a":1}', placeholder: true });
		expect(jsonlGridCell(0)).toEqual({ text: '0' });
		expect(jsonlGridCell(false)).toEqual({ text: 'false' });
	});

	it('lists every key of a record, and a non-object line as one value', () => {
		expect(jsonlRecordFields({ a: null, b: [1] })).toEqual([
			{ key: 'a', value: 'null', placeholder: true },
			{ key: 'b', value: '[\n  1\n]' },
		]);
		expect(jsonlRecordFields(42)).toEqual([{ key: 'value', value: '42' }]);
	});

	it('sorts numbers numerically and puts missing values last both ways', () => {
		const rows = [{ data: { n: 10 } }, { data: { n: 9 } }, { data: {} }, { data: { n: 100 } }];
		const asc = sortJsonlLines(rows, { column: 'n', direction: 'asc' });
		expect(asc.map((row) => (row.data as { n?: number }).n)).toEqual([9, 10, 100, undefined]);
		const desc = sortJsonlLines(rows, { column: 'n', direction: 'desc' });
		expect(desc.map((row) => (row.data as { n?: number }).n)).toEqual([100, 10, 9, undefined]);
		expect(sortJsonlLines(rows, null)).toBe(rows);
	});
});
