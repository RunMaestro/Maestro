import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	useKeyboardNavigation,
	type UseKeyboardNavigationDeps,
} from '../../../../renderer/hooks/keyboard/useKeyboardNavigation';
import { useSidebarNavStore } from '../../../../renderer/stores/sidebarNavStore';
import { createMockSession } from '../../../helpers/mockSession';
import { resetStores } from '../../../helpers/resetStores';

const thread = createMockSession({ id: 'thread', sessionKind: 'conversation' });
const setCollapsed = vi.fn(() => true);

function LeftBar() {
	const [selectedSidebarIndex, setSelectedSidebarIndex] = useState(0);
	const { handleSidebarNavigation } = useKeyboardNavigation({
		selectedSidebarIndex,
		setSelectedSidebarIndex,
		sidebarExtraSelection: null,
		setSidebarExtraSelection: vi.fn(),
		activeSessionId: 'thread',
		setActiveSessionId: vi.fn(),
		activeFocus: 'sidebar',
		setActiveFocus: vi.fn(),
		groups: [],
		setGroups: vi.fn(),
		bookmarksCollapsed: false,
		setBookmarksCollapsed: vi.fn(),
		inputRef: useRef(null),
		terminalOutputRef: useRef(null),
		starredSectionCollapsed: false,
		setStarredSectionCollapsed: vi.fn(),
		groupChats: [],
		handleOpenGroupChat: vi.fn(),
		groupChatsExpanded: true,
		setGroupChatsExpanded: vi.fn(),
		groupChatSortAlphabetical: false,
		showUnreadAgentsOnly: false,
		ungroupedCollapsed: false,
		setUngroupedCollapsed: vi.fn(),
	} as UseKeyboardNavigationDeps);
	return (
		<div
			data-testid="bar"
			data-cursor={selectedSidebarIndex}
			tabIndex={0}
			onKeyDown={(e) => handleSidebarNavigation(e.nativeEvent)}
		>
			<button id="project">billing</button>
			<button id="new-thread">New thread in billing</button>
		</div>
	);
}

describe('arrow keys over a project of threads', () => {
	beforeEach(() => {
		resetStores(useSidebarNavStore);
		setCollapsed.mockClear();
		useSidebarNavStore.setState({
			navSessions: [thread],
			sortedSessions: [thread],
			navIndexMap: new Map([['thread', 0]]),
			navigationSections: [
				{
					id: 'header',
					rows: [],
					controlIds: ['project', 'new-thread'],
					collapsed: false,
					setCollapsed,
				},
				{
					id: 'rows',
					parentSectionId: 'header',
					rows: [{ type: 'session', id: 'thread', navKey: 'thread' }],
					collapsed: false,
					setCollapsed,
					headerControlId: 'project',
				},
			],
		});
	});

	it('reaches the "+" and the header from a thread', () => {
		render(<LeftBar />);
		fireEvent.keyDown(screen.getByTestId('bar'), { key: 'ArrowUp' });
		expect(screen.getByText('New thread in billing')).toHaveFocus();
		fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
		expect(screen.getByText('billing')).toHaveFocus();
	});

	it('collapses the project from a thread and leaves the cursor on its header', () => {
		render(<LeftBar />);
		fireEvent.keyDown(screen.getByTestId('bar'), { key: 'ArrowLeft' });
		expect(setCollapsed).toHaveBeenCalledWith(true);
		expect(screen.getByText('billing')).toHaveFocus();
	});
});
