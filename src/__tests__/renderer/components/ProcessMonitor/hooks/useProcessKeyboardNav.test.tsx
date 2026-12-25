import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { useProcessKeyboardNav } from '../../../../../renderer/components/ProcessMonitor/hooks/useProcessKeyboardNav';
import type {
	ProcessBand,
	ProcessRow,
	ProcessTableEntry,
} from '../../../../../renderer/components/ProcessMonitor/types';

const row = { id: 'p' } as ProcessRow;
const band: ProcessBand = { id: 'g', label: 'g', rows: [row] };

const openEntries: ProcessTableEntry[] = [
	{ kind: 'band', id: 'g', band, isCollapsed: false },
	{ kind: 'row', id: 'p', row, bandId: 'g' },
];
const foldedEntries: ProcessTableEntry[] = [{ kind: 'band', id: 'g', band, isCollapsed: true }];

const press = (
	key: string,
	overrides: Partial<Parameters<typeof useProcessKeyboardNav>[0]> = {},
	eventOverrides: Partial<React.KeyboardEvent> = {}
) => {
	const input = {
		entries: openEntries,
		selectedId: null as string | null,
		setSelectedId: vi.fn(),
		openDetail: vi.fn(),
		toggleBand: vi.fn(),
		refresh: vi.fn(),
		...overrides,
	};
	const event = {
		key,
		target: document.createElement('div'),
		preventDefault: vi.fn(),
		...eventOverrides,
	} as unknown as React.KeyboardEvent;
	const { result } = renderHook(() => useProcessKeyboardNav(input));
	result.current.onKeyDown(event);
	return { ...input, event };
};

describe('useProcessKeyboardNav', () => {
	it('does nothing on arrows when the table is empty', () => {
		expect(press('ArrowDown', { entries: [] }).setSelectedId).not.toHaveBeenCalled();
	});

	it('ArrowDown and ArrowUp enter the list from its ends', () => {
		expect(press('ArrowDown').setSelectedId).toHaveBeenCalledWith('g');
		expect(press('ArrowUp').setSelectedId).toHaveBeenCalledWith('p');
	});

	it('ArrowDown and ArrowUp step through headings and rows, stopping at the ends', () => {
		expect(press('ArrowDown', { selectedId: 'g' }).setSelectedId).toHaveBeenCalledWith('p');
		expect(press('ArrowUp', { selectedId: 'p' }).setSelectedId).toHaveBeenCalledWith('g');
		expect(press('ArrowDown', { selectedId: 'p' }).setSelectedId).not.toHaveBeenCalled();
	});

	it('ArrowRight unfolds a folded heading, then steps into it', () => {
		const folded = press('ArrowRight', { entries: foldedEntries, selectedId: 'g' });
		expect(folded.toggleBand).toHaveBeenCalledWith('g');
		const open = press('ArrowRight', { selectedId: 'g' });
		expect(open.toggleBand).not.toHaveBeenCalled();
		expect(open.setSelectedId).toHaveBeenCalledWith('p');
	});

	it('ArrowLeft climbs from a row to its heading, then folds it', () => {
		expect(press('ArrowLeft', { selectedId: 'p' }).setSelectedId).toHaveBeenCalledWith('g');
		expect(press('ArrowLeft', { selectedId: 'g' }).toggleBand).toHaveBeenCalledWith('g');
	});

	it.each(['Enter', ' '])('%j opens a row and toggles a heading', (key) => {
		expect(press(key, { selectedId: 'p' }).openDetail).toHaveBeenCalledWith(row);
		expect(press(key, { selectedId: 'g' }).toggleBand).toHaveBeenCalledWith('g');
	});

	it('R refreshes, even with nothing listed', () => {
		expect(press('r', { entries: [] }).refresh).toHaveBeenCalledTimes(1);
		expect(press('R').refresh).toHaveBeenCalledTimes(1);
	});

	it('leaves typing in the filter box alone', () => {
		const target = document.createElement('input');
		const { refresh, event } = press('r', {}, { target });
		expect(refresh).not.toHaveBeenCalled();
		expect(event.preventDefault).not.toHaveBeenCalled();
	});

	it('leaves Enter on a focused button to the button', () => {
		const target = document.createElement('button');
		const { openDetail, event } = press('Enter', { selectedId: 'p' }, { target });
		expect(openDetail).not.toHaveBeenCalled();
		expect(event.preventDefault).not.toHaveBeenCalled();
	});

	it('ignores a key another control already handled, and app shortcuts', () => {
		expect(
			press('ArrowLeft', { selectedId: 'g' }, { defaultPrevented: true }).toggleBand
		).not.toHaveBeenCalled();
		expect(press('r', {}, { metaKey: true }).refresh).not.toHaveBeenCalled();
	});
});
