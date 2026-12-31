/**
 * The SQLite object rail's one-line rows: a tag every object of a section
 * carries is said once in the section header, a row badges only its own, and
 * the count, size, and owner columns keep their test ids.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

import { SqliteObjectRail } from '../../../../renderer/components/SqliteViewer/SqliteObjectRail';
import { formatSqliteRowCount } from '../../../../shared/sqlite/objects';
import type { SqliteObjectStats, SqliteObjectSummary } from '../../../../shared/sqlite/types';
import { installLocalStorageMock } from '../../../helpers/mockLocalStorage';
import { mockTheme } from '../../../helpers/mockTheme';

function object(overrides: Partial<SqliteObjectSummary>): SqliteObjectSummary {
	return {
		name: 'users',
		kind: 'table',
		tableName: 'users',
		internal: false,
		countable: true,
		hasStorage: true,
		...overrides,
	};
}

function stats(name: string, rowCount: number, sizeBytes: number): SqliteObjectStats {
	return { name, rowCount, rowCountCapped: false, sizeBytes };
}

function renderRail(objects: SqliteObjectSummary[], measured: SqliteObjectStats[] = []) {
	const onSelect = vi.fn();
	render(
		<SqliteObjectRail
			list={{ objects, sizesAvailable: true }}
			stats={new Map(measured.map((entry) => [entry.name, entry]))}
			selectedName={objects[0]?.name ?? null}
			onSelect={onSelect}
			showInternal={false}
			onToggleInternal={() => {}}
			theme={mockTheme}
		/>
	);
	return { onSelect };
}

describe('SqliteObjectRail', () => {
	beforeEach(() => {
		installLocalStorageMock();
	});

	it('restores the width the user dragged it to, and a double-click resets it', () => {
		localStorage.setItem('sqlite-object-rail-width', '420');
		renderRail([object({ name: 'a' })]);
		const rail = screen.getByTestId('sqlite-object-rail');
		expect(rail).toHaveStyle({ width: '420px' });

		fireEvent.doubleClick(screen.getByTestId('sqlite-object-rail-resize'));
		expect(rail).toHaveStyle({ width: '280px' });
		expect(localStorage.getItem('sqlite-object-rail-width')).toBeNull();
	});

	it('says a tag every table shares once, in the section header, and badges the rest per row', () => {
		renderRail([
			object({ name: 'a', strict: true }),
			object({ name: 'b', strict: true, withoutRowid: true }),
		]);
		const shared = screen.getByTestId('sqlite-rail-shared-tags-table');
		expect(shared).toHaveTextContent('strict');
		expect(within(screen.getByTestId('sqlite-rail-object-a')).queryByText('strict')).toBeNull();
		const b = screen.getByTestId('sqlite-rail-object-b');
		expect(within(b).getByText('without rowid')).toBeInTheDocument();
		expect(within(b).queryByText('strict')).toBeNull();
	});

	it('keeps per-row tags when the section does not share them', () => {
		renderRail([object({ name: 'a', strict: true }), object({ name: 'b' })]);
		expect(screen.queryByTestId('sqlite-rail-shared-tags-table')).toBeNull();
		expect(
			within(screen.getByTestId('sqlite-rail-object-a')).getByText('strict')
		).toBeInTheDocument();
	});

	it('puts name, size, and count on one row, and an index its owner', () => {
		renderRail(
			[
				object({ name: 'orders' }),
				object({ name: 'by_email', kind: 'index', tableName: 'orders', countable: false }),
			],
			[stats('orders', 1204, 8192), stats('by_email', 0, 4096)]
		);
		// Digit grouping follows the locale, so the expected text comes from the formatter.
		expect(screen.getByTestId('sqlite-rail-rows-orders')).toHaveTextContent(
			formatSqliteRowCount(stats('orders', 1204, 8192))!
		);
		expect(screen.getByTestId('sqlite-rail-size-orders')).toHaveTextContent('8');
		const index = screen.getByTestId('sqlite-rail-object-by_email');
		expect(within(index).getByText('on orders')).toBeInTheDocument();
		expect(screen.queryByTestId('sqlite-rail-rows-by_email')).toBeNull();
	});

	it('moves the selection with the arrow keys', () => {
		const { onSelect } = renderRail([object({ name: 'a' }), object({ name: 'b' })]);
		fireEvent.keyDown(screen.getByTestId('sqlite-rail-object-a'), { key: 'ArrowDown' });
		expect(onSelect).toHaveBeenCalledWith('b');
	});
});
