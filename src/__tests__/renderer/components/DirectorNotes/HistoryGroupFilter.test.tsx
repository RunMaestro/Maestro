/**
 * The Groups picker beside the Unified History search box: it offers only
 * groups that hold an agent, stays open while several are picked, and shows
 * each one as a pill that can be removed.
 */

import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { HistoryGroupFilter } from '../../../../renderer/components/DirectorNotes/HistoryGroupFilter';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { mockTheme } from '../../../helpers/mockTheme';

function Host({ initial = [] }: { initial?: string[] }) {
	const [groupIds, setGroupIds] = useState<string[]>(initial);
	return (
		<LayerStackProvider>
			<HistoryGroupFilter theme={mockTheme} groupIds={groupIds} onChange={setGroupIds} />
		</LayerStackProvider>
	);
}

const pills = () => screen.queryAllByTestId('history-group-pill').map((pill) => pill.textContent);

describe('HistoryGroupFilter', () => {
	beforeEach(() => {
		useSessionStore.setState({
			groups: [
				{ id: 'g-work', name: 'WORK', emoji: '💼', collapsed: false },
				{ id: 'g-home', name: 'HOME', emoji: '🏠', collapsed: false },
				{ id: 'g-empty', name: 'EMPTY', emoji: '📁', collapsed: false },
			],
			sessions: [
				{ id: 'a', name: 'A', groupId: 'g-work' },
				{ id: 'b', name: 'B', groupId: 'g-home' },
			] as never,
		});
	});

	it('picks several groups without closing, and removes one by its pill', () => {
		render(<Host />);
		fireEvent.click(screen.getByTestId('history-group-filter'));
		const rows = screen.getAllByTestId('history-group-filter-option');
		expect(rows.map((row) => row.textContent)).toEqual(['🏠 HOME1', '💼 WORK1']);

		fireEvent.click(rows[1]);
		fireEvent.click(rows[0]);
		expect(screen.getByTestId('history-group-filter-menu')).toBeInTheDocument();
		expect(pills()).toEqual(['💼 WORK', '🏠 HOME']);

		fireEvent.click(screen.getByLabelText('Remove 💼 WORK'));
		expect(pills()).toEqual(['🏠 HOME']);
	});

	it('drops a chosen group that no longer holds an agent', () => {
		render(<Host initial={['g-work', 'g-gone']} />);
		expect(pills()).toEqual(['💼 WORK']);
	});
});
