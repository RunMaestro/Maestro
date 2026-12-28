import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SidebarActions } from '../../../../renderer/components/SessionList/SidebarActions';
import { useUIStore } from '../../../../renderer/stores/uiStore';

import { mockTheme } from '../../../helpers/mockTheme';

const defaultShortcuts = {
	toggleSidebar: { keys: ['Cmd', 'B'], label: 'Toggle Sidebar' },
	filterUnreadAgents: { keys: ['Alt', 'u'], label: 'Filter Unread Agents' },
} as any;

function createProps(overrides: Partial<Parameters<typeof SidebarActions>[0]> = {}) {
	return {
		theme: mockTheme,
		leftSidebarOpen: true,
		sidebarWidth: 320,
		hasNoSessions: false,
		shortcuts: defaultShortcuts,
		showUnreadAgentsOnly: false,
		hasUnreadAgents: false,
		addNewSession: vi.fn(),
		toggleShowUnreadAgentsOnly: vi.fn(),
		...overrides,
	};
}

// SidebarActions calls setLeftSidebarOpen via useUIStore.getState() rather than
// taking the setter as a prop, so reset the store between tests.
beforeEach(() => {
	useUIStore.setState({ leftSidebarOpen: true, leftSidebarHidden: false });
});

describe('SidebarActions', () => {
	it('renders collapse button, Feedback icon button, and unread filter when sidebar is open', () => {
		render(<SidebarActions {...createProps({ openFeedback: vi.fn(), createNewGroup: vi.fn() })} />);

		expect(screen.queryByText('New Agent')).toBeNull();
		expect(screen.getByRole('button', { name: /feedback/i })).toBeTruthy();
		expect(screen.getByTestId('sidebar-new-group-btn')).toBeTruthy();
		expect(screen.getByTitle(/Filter unread agents/)).toBeTruthy();
	});

	it('hides Feedback, New Group, and unread filter when sidebar is collapsed', () => {
		render(
			<SidebarActions
				{...createProps({ leftSidebarOpen: false, openFeedback: vi.fn(), createNewGroup: vi.fn() })}
			/>
		);

		expect(screen.queryByRole('button', { name: /feedback/i })).toBeNull();
		expect(screen.queryByTestId('sidebar-new-group-btn')).toBeNull();
		expect(screen.queryByTitle(/Filter unread agents/)).toBeNull();
		expect(screen.queryByTitle(/Showing unread agents only/)).toBeNull();
	});

	it('disables Feedback icon button when openFeedback is undefined', () => {
		render(<SidebarActions {...createProps({ openFeedback: undefined })} />);

		const feedbackBtn = screen.getByRole('button', { name: /feedback/i }) as HTMLButtonElement;
		expect(feedbackBtn.disabled).toBe(true);
	});

	it('calls createNewGroup when New Group icon is clicked', () => {
		const createNewGroup = vi.fn();
		render(<SidebarActions {...createProps({ createNewGroup })} />);

		fireEvent.click(screen.getByTestId('sidebar-new-group-btn'));
		expect(createNewGroup).toHaveBeenCalledOnce();
	});

	it('calls openFeedback when Feedback icon is clicked', () => {
		const openFeedback = vi.fn();
		render(<SidebarActions {...createProps({ openFeedback })} />);

		fireEvent.click(screen.getByRole('button', { name: /feedback/i }));
		expect(openFeedback).toHaveBeenCalledOnce();
	});

	it('collapses the sidebar on collapse-button click', () => {
		useUIStore.setState({ leftSidebarOpen: true, leftSidebarHidden: false });
		render(<SidebarActions {...createProps({ leftSidebarOpen: true })} />);

		const collapseBtn = screen.getByTitle(/Collapse Sidebar/);
		fireEvent.click(collapseBtn);
		expect(useUIStore.getState().leftSidebarOpen).toBe(false);
	});

	it('prevents collapse when no sessions and sidebar is open', () => {
		useUIStore.setState({ leftSidebarOpen: true, leftSidebarHidden: false });
		render(<SidebarActions {...createProps({ hasNoSessions: true, leftSidebarOpen: true })} />);

		const collapseBtn = screen.getByTitle('Add an agent first to collapse sidebar');
		fireEvent.click(collapseBtn);
		// Disabled button - no state change.
		expect(useUIStore.getState().leftSidebarOpen).toBe(true);
	});

	it('expands the sidebar on expand-button click', () => {
		useUIStore.setState({ leftSidebarOpen: false, leftSidebarHidden: false });
		render(<SidebarActions {...createProps({ hasNoSessions: true, leftSidebarOpen: false })} />);

		const expandBtn = screen.getByTitle(/Expand Sidebar/);
		fireEvent.click(expandBtn);
		expect(useUIStore.getState().leftSidebarOpen).toBe(true);
	});

	it('renders unread agents filter button', () => {
		render(<SidebarActions {...createProps()} />);
		expect(screen.getByTitle(/Filter unread agents/)).toBeTruthy();
	});

	it('calls toggleShowUnreadAgentsOnly when unread filter button is clicked', () => {
		const toggleShowUnreadAgentsOnly = vi.fn();
		render(<SidebarActions {...createProps({ toggleShowUnreadAgentsOnly })} />);

		fireEvent.click(screen.getByTitle(/Filter unread agents/));
		expect(toggleShowUnreadAgentsOnly).toHaveBeenCalledOnce();
	});

	it('shows active state when showUnreadAgentsOnly is true', () => {
		render(<SidebarActions {...createProps({ showUnreadAgentsOnly: true })} />);
		expect(screen.getByTitle(/Showing unread agents only/)).toBeTruthy();
	});
});
