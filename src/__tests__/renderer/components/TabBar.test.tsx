import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TabBar } from '../../../renderer/components/TabBar';
import { formatShortcutKeys } from '../../../renderer/utils/shortcutFormatter';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import type { AITab, Theme, FilePreviewTab } from '../../../renderer/types';

import { mockTheme } from '../../helpers/mockTheme';

// Default to desktop (Electron) behavior; individual tests flip this to true to
// exercise the web-desktop branch where the new-browser-tab affordance is hidden.
vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));
// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => ({
	...(await importOriginal()),
	X: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="x-icon" className={className} style={style}>
			X
		</span>
	),
	Plus: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="plus-icon" className={className} style={style}>
			+
		</span>
	),
	Star: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="star-icon" className={className} style={style}>
			★
		</span>
	),
	Copy: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="copy-icon" className={className} style={style}>
			📋
		</span>
	),
	Edit2: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="edit-icon" className={className} style={style}>
			✎
		</span>
	),
	Bell: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="bell-icon" className={className} style={style}>
			🔔
		</span>
	),
	Globe: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="globe-icon" className={className} style={style}>
			🌐
		</span>
	),
	Pencil: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="pencil-icon" className={className} style={style}>
			✏
		</span>
	),
	Search: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="search-icon" className={className} style={style}>
			🔍
		</span>
	),
	GitMerge: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="git-merge-icon" className={className} style={style}>
			⎇
		</span>
	),
	ArrowRightCircle: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="arrow-right-circle-icon" className={className} style={style}>
			→
		</span>
	),
	Minimize2: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="minimize-icon" className={className} style={style}>
			⊟
		</span>
	),
	Download: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="download-icon" className={className} style={style}>
			↓
		</span>
	),
	Clipboard: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="clipboard-icon" className={className} style={style}>
			📎
		</span>
	),
	Share2: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="share2-icon" className={className} style={style}>
			⬆
		</span>
	),
	VenetianMask: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="venetian-mask-icon" className={className} style={style}>
			🎭
		</span>
	),
	Terminal: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="terminal-icon" className={className} style={style}>
			⌨
		</span>
	),
	ChevronsLeft: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="chevrons-left-icon" className={className} style={style}>
			«
		</span>
	),
	ChevronsRight: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="chevrons-right-icon" className={className} style={style}>
			»
		</span>
	),
	ExternalLink: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="external-link-icon" className={className} style={style}>
			↗
		</span>
	),
	FolderOpen: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="folder-open-icon" className={className} style={style}>
			📂
		</span>
	),
	Link: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="link-icon" className={className} style={style}>
			🔗
		</span>
	),
	FileText: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="file-text-icon" className={className} style={style}>
			📄
		</span>
	),
	Mail: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="mail-icon" className={className} style={style}>
			✉
		</span>
	),
	Clock: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="clock-icon" className={className} style={style}>
			🕐
		</span>
	),
	Layers: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="layers-icon" className={className} style={style}>
			▤
		</span>
	),
	MessageSquare: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="message-square-icon" className={className} style={style}>
			💬
		</span>
	),
}));

// Mock react-dom createPortal
vi.mock('react-dom', async () => {
	const actual = await vi.importActual('react-dom');
	return {
		...actual,
		createPortal: (children: React.ReactNode) => children,
	};
});

// Test theme

// Helper to create tabs
function createTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
		state: 'idle',
		name: '',
		starred: false,
		hasUnread: false,
		inputValue: '',
		stagedImages: [],
		...overrides,
	};
}

describe('TabBar', () => {
	const mockOnTabSelect = vi.fn();
	const mockOnTabClose = vi.fn();
	const mockOnNewTab = vi.fn();
	const mockOnTabRename = vi.fn();
	const mockOnRequestRename = vi.fn();
	const mockOnTabReorder = vi.fn();
	const mockOnTabStar = vi.fn();
	const mockOnTabMarkUnread = vi.fn();
	const mockOnToggleUnreadFilter = vi.fn();
	const mockOnOpenTabSearch = vi.fn();
	const mockOnBrowserTabSelect = vi.fn();
	const mockOnBrowserTabClose = vi.fn();
	const mockOnNewBrowserTab = vi.fn();

	// Mock timers for hover delays
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		vi.mocked(isWebDesktop).mockReturnValue(false);
		// Mock scrollTo and scrollIntoView
		Element.prototype.scrollTo = vi.fn();
		Element.prototype.scrollIntoView = vi.fn();
		// Mock clipboard
		Object.assign(navigator, {
			clipboard: {
				writeText: vi.fn().mockResolvedValue(undefined),
			},
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('rendering', () => {
		it('renders tabs correctly', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('Tab 1')).toBeInTheDocument();
		});

		it('renders new tab button', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(
				screen.getByTitle(`New tab (${formatShortcutKeys(['Meta', 't'])})`)
			).toBeInTheDocument();
		});

		it('renders unread filter button', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByTitle(/Filter unread tabs/)).toBeInTheDocument();
		});

		it('renders browser tab entries in unified mode and wires select/close handlers', () => {
			render(
				<TabBar
					tabs={[createTab({ id: 'tab-1', name: 'Chat' })]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					unifiedTabs={[
						{ type: 'ai', id: 'tab-1', data: createTab({ id: 'tab-1', name: 'Chat' }) },
						{
							type: 'browser',
							id: 'browser-1',
							data: {
								id: 'browser-1',
								url: 'https://example.com',
								title: 'Example',
								createdAt: 1,
								canGoBack: false,
								canGoForward: false,
								isLoading: false,
							} as any,
						},
					]}
					activeBrowserTabId="browser-1"
					onBrowserTabSelect={mockOnBrowserTabSelect}
					onBrowserTabClose={mockOnBrowserTabClose}
				/>
			);

			fireEvent.click(screen.getByText('Example'));
			expect(mockOnBrowserTabSelect).toHaveBeenCalledWith('browser-1');

			fireEvent.click(screen.getByTitle(/^Close tab/));
			expect(mockOnBrowserTabClose).toHaveBeenCalledWith('browser-1');
		});

		it('renders browser tabs with keyboard affordances and favicon fallback content', () => {
			render(
				<TabBar
					tabs={[createTab({ id: 'tab-1', name: 'Chat' })]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					unifiedTabs={[
						{
							type: 'browser',
							id: 'browser-1',
							data: {
								id: 'browser-1',
								url: 'https://example.com/path',
								title: 'Example',
								createdAt: 1,
								canGoBack: false,
								canGoForward: false,
								isLoading: false,
								favicon: 'https://example.com/favicon.ico',
							} as any,
						},
					]}
					activeBrowserTabId="browser-1"
					onBrowserTabSelect={mockOnBrowserTabSelect}
					onBrowserTabClose={mockOnBrowserTabClose}
				/>
			);

			const browserTab = screen.getByText('Example').closest('[data-tab-id]')!;
			expect(browserTab).toHaveAttribute('role', 'tab');
			expect(browserTab).toHaveAttribute('aria-selected', 'true');
			expect(browserTab.querySelector('img')).toHaveAttribute(
				'src',
				'https://example.com/favicon.ico'
			);

			fireEvent.keyDown(browserTab, { key: 'Enter' });
			expect(mockOnBrowserTabSelect).toHaveBeenCalledWith('browser-1');
		});

		it('shows browser tab hover actions for unified reorder', async () => {
			render(
				<TabBar
					tabs={[createTab({ id: 'tab-1', name: 'Chat' })]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onUnifiedTabReorder={mockOnTabReorder}
					onCloseOtherTabs={vi.fn()}
					onCloseTabsLeft={vi.fn()}
					onCloseTabsRight={vi.fn()}
					unifiedTabs={[
						{ type: 'ai', id: 'tab-1', data: createTab({ id: 'tab-1', name: 'Chat' }) },
						{
							type: 'browser',
							id: 'browser-1',
							data: {
								id: 'browser-1',
								url: 'https://example.com',
								title: 'Example',
								createdAt: 1,
								canGoBack: false,
								canGoForward: false,
								isLoading: false,
							} as any,
						},
					]}
					activeBrowserTabId="browser-1"
					onBrowserTabSelect={mockOnBrowserTabSelect}
					onBrowserTabClose={mockOnBrowserTabClose}
				/>
			);

			const browserTab = screen.getByText('Example').closest('[data-tab-id]')!;

			await act(async () => {
				fireEvent.mouseEnter(browserTab);
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Move to First Position'));
			expect(mockOnTabReorder).toHaveBeenCalledWith('browser-1', 'tab-1');
		});

		it('shows a browser entry in the new-tab popover', async () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onNewBrowserTab={mockOnNewBrowserTab}
					onNewTerminalTab={vi.fn()}
				/>
			);

			fireEvent.click(screen.getByTitle('New tab…'));
			expect(screen.getByText('New Browser')).toBeInTheDocument();

			fireEvent.click(screen.getByText('New Browser'));
			expect(mockOnNewBrowserTab).toHaveBeenCalled();
		});

		it('hides the browser entry in the new-tab popover in web-desktop', () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);

			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onNewBrowserTab={mockOnNewBrowserTab}
					onNewTerminalTab={vi.fn()}
				/>
			);

			fireEvent.click(screen.getByTitle('New tab…'));

			// Browser tab creation is gated off in the browser bundle...
			expect(screen.queryByText('New Browser')).not.toBeInTheDocument();
			// ...but the other creation entries still render.
			expect(screen.getByText('New AI Chat')).toBeInTheDocument();
			expect(screen.getByText('New Terminal')).toBeInTheDocument();
		});

		it('renders search popover button when onOpenTabSearch provided', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onOpenTabSearch={mockOnOpenTabSearch}
				/>
			);

			expect(screen.getByTitle(/^Search…/)).toBeInTheDocument();
		});

		it('does not render search popover button when onOpenTabSearch not provided', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.queryByTitle(/^Search…/)).not.toBeInTheDocument();
		});
	});

	describe('getTabDisplayName', () => {
		it('displays tab name when provided', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'My Custom Tab' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('My Custom Tab')).toBeInTheDocument();
		});

		it('displays first UUID octet when no name but agentSessionId exists', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: 'abcd1234-5678-9abc-def0-123456789012',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('ABCD1234')).toBeInTheDocument();
		});

		it('displays tab UUID marker when no name and no agentSessionId', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: undefined,
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// No name or agentSessionId yet - shows "New Session"
			expect(screen.getByText('New Session')).toBeInTheDocument();
		});

		it('shows "New Session" until the tab has its own agentSessionId, even when sessionAgentSessionId is set', () => {
			// Regression: previously every freshly-created OpenCode tab inherited the
			// most recent sibling tab's session id (all tabs displayed "SES_2387").
			// A tab without its own agentSessionId must show "New Session" regardless
			// of session-level state or awaiting flags - the title is strictly per-tab.
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: undefined,
					awaitingSessionId: true,
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					sessionAgentSessionId="ses_4d585107dffeO9bO3HvMdvLYyC"
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('New Session')).toBeInTheDocument();
		});

		it('prefers tab.agentSessionId over sessionAgentSessionId when both are set', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: 'tab1abc-1111-2222-3333-444444444444',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					sessionAgentSessionId="050bb5f5-aaaa-bbbb-cccc-dddddddddddd"
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('TAB1ABC')).toBeInTheDocument();
		});
	});

	describe('tab selection', () => {
		it('calls onTabSelect when tab is clicked', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			fireEvent.click(screen.getByText('Tab 2'));
			expect(mockOnTabSelect).toHaveBeenCalledWith('tab-2');
		});

		it('applies active styles to active tab', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const activeTab = screen.getByText('Tab 1').closest('[data-tab-id]');
			expect(activeTab).toHaveStyle({ backgroundColor: mockTheme.colors.bgMain });
		});
	});

	describe('tab close', () => {
		it('calls onTabClose when close button is clicked', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const closeButton = screen.getByTitle(/^Close tab/);
			fireEvent.click(closeButton);
			expect(mockOnTabClose).toHaveBeenCalledWith('tab-1');
		});

		it('calls onTabClose on middle-click', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseDown(tab, { button: 1 });
			expect(mockOnTabClose).toHaveBeenCalledWith('tab-1');
		});

		it('does not close on left-click mouseDown', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseDown(tab, { button: 0 });
			expect(mockOnTabClose).not.toHaveBeenCalled();
		});
	});

	describe('new tab', () => {
		it('calls onNewTab when new tab button is clicked', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			fireEvent.click(screen.getByTitle(`New tab (${formatShortcutKeys(['Meta', 't'])})`));
			expect(mockOnNewTab).toHaveBeenCalled();
		});
	});

	describe('tab indicators', () => {
		it('shows busy indicator when tab is busy', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1', state: 'busy' })];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// A static halo, not a looping pulse: one infinite animation per busy tab
			// kept the renderer drawing every frame while the user was idle.
			const busyDot = container.querySelector('.w-2.h-2.rounded-full.shrink-0') as HTMLElement;
			expect(busyDot).toBeInTheDocument();
			expect(busyDot).toHaveStyle({ backgroundColor: mockTheme.colors.warning });
			expect(busyDot.className).not.toMatch(/animate-/);
			expect(busyDot.style.boxShadow).toBeTruthy();
		});

		it('shows unread indicator for inactive tab with unread messages', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', hasUnread: true }),
			];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const unreadDot = container.querySelector('[title="New messages"]');
			expect(unreadDot).toBeInTheDocument();
			expect(unreadDot).toHaveStyle({ backgroundColor: mockTheme.colors.error });
		});

		it('shows unread indicator for active tab (when manually marked)', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1', hasUnread: true })];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Unread indicator should show immediately even on active tab
			// This allows users to mark a tab as unread and see the indicator right away
			const unreadDot = container.querySelector('[title="New messages"]');
			expect(unreadDot).toBeInTheDocument();
			expect(unreadDot).toHaveStyle({ backgroundColor: mockTheme.colors.error });
		});

		it('does not show unread indicator for busy tab', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', hasUnread: true, state: 'busy' }),
			];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(container.querySelector('[title="New messages"]')).not.toBeInTheDocument();
		});

		it('shows star indicator for starred tabs', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1', starred: true })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByTestId('star-icon')).toBeInTheDocument();
		});

		it('shows draft indicator for tabs with unsent input', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1', inputValue: 'draft message' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// The pencil icon component is rendered with testid
			expect(screen.getByTestId('pencil-icon')).toBeInTheDocument();
		});

		it('shows draft indicator for tabs with staged images', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1', stagedImages: ['image.png'] })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// The pencil icon component is rendered with testid
			expect(screen.getByTestId('pencil-icon')).toBeInTheDocument();
		});

		it('shows shortcut hints for first 9 tabs', () => {
			const tabs = Array.from({ length: 10 }, (_, i) =>
				createTab({ id: `tab-${i}`, name: `Tab ${i + 1}` })
			);

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-0"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Should show 1-9 but not 10
			for (let i = 1; i <= 9; i++) {
				expect(screen.getByText(String(i))).toBeInTheDocument();
			}
			expect(screen.queryByText('10')).not.toBeInTheDocument();
		});

		it('hides shortcut hints when showUnreadOnly is true', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={true}
				/>
			);

			expect(screen.queryByText('1')).not.toBeInTheDocument();
		});

		it('shows shortcut hints on file tabs in unified tab order', () => {
			const aiTab = createTab({ id: 'ai-1', name: 'AI Tab' });
			const fileTab: FilePreviewTab = {
				id: 'file-1',
				path: '/path/to/test.ts',
				name: 'test',
				extension: '.ts',
				content: '',
				scrollTop: 0,
				searchQuery: '',
				editMode: false,
				editContent: undefined,
				createdAt: Date.now(),
				lastModified: Date.now(),
			};
			const unifiedTabs = [
				{ type: 'ai' as const, id: 'ai-1', data: aiTab },
				{ type: 'file' as const, id: 'file-1', data: fileTab },
				{ type: 'ai' as const, id: 'ai-2', data: createTab({ id: 'ai-2', name: 'AI Tab 2' }) },
			];

			render(
				<TabBar
					tabs={[aiTab, unifiedTabs[2].data as AITab]}
					activeTabId="ai-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					unifiedTabs={unifiedTabs}
					activeFileTabId={null}
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
				/>
			);

			// AI tab at index 0 should show "1"
			expect(screen.getByText('1')).toBeInTheDocument();
			// File tab at index 1 should show "2"
			expect(screen.getByText('2')).toBeInTheDocument();
			// Last tab should show "0" (Cmd+0 shortcut)
			expect(screen.getByText('0')).toBeInTheDocument();
		});

		it('shows 0 badge on last tab (Cmd+0 shortcut)', () => {
			const tabs = Array.from({ length: 3 }, (_, i) =>
				createTab({ id: `tab-${i}`, name: `Tab ${i + 1}` })
			);

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-0"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// First two tabs show 1, 2
			expect(screen.getByText('1')).toBeInTheDocument();
			expect(screen.getByText('2')).toBeInTheDocument();
			// Last tab shows 0 instead of 3
			expect(screen.getByText('0')).toBeInTheDocument();
			expect(screen.queryByText('3')).not.toBeInTheDocument();
		});
	});

	describe('unread filter', () => {
		it('toggles unread filter when button clicked (uncontrolled)', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', hasUnread: true }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Initially both tabs visible
			expect(screen.getByText('Tab 1')).toBeInTheDocument();
			expect(screen.getByText('Tab 2')).toBeInTheDocument();

			// Toggle filter
			fireEvent.click(screen.getByTitle(/Filter unread tabs/));

			// Now only unread and active tab visible
			expect(screen.getByText('Tab 1')).toBeInTheDocument(); // Active
			expect(screen.getByText('Tab 2')).toBeInTheDocument(); // Unread
		});

		it('calls onToggleUnreadFilter when provided (controlled)', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onToggleUnreadFilter={mockOnToggleUnreadFilter}
				/>
			);

			fireEvent.click(screen.getByTitle(/Filter unread tabs/));
			expect(mockOnToggleUnreadFilter).toHaveBeenCalled();
		});

		it('shows empty state when filter is on but no unread tabs', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2" // Different from tab-1
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={true}
				/>
			);

			expect(screen.getByText('No unread or draft tabs')).toBeInTheDocument();
		});

		it('includes tabs with drafts in filtered view', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Draft Tab', inputValue: 'draft' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-3" // Not in the list
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={true}
				/>
			);

			// Only draft tab should be visible
			expect(screen.queryByText('Tab 1')).not.toBeInTheDocument();
			expect(screen.getByText('Draft Tab')).toBeInTheDocument();
		});

		it('updates filter button title based on state', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			const { rerender } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={false}
				/>
			);

			expect(
				screen.getByTitle(`Filter unread tabs (${formatShortcutKeys(['Meta', 'u'])})`)
			).toBeInTheDocument();

			rerender(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={true}
				/>
			);

			expect(
				screen.getByTitle(`Showing unread only (${formatShortcutKeys(['Meta', 'u'])})`)
			).toBeInTheDocument();
		});
	});

	describe('tab search', () => {
		it('opens search popover and calls onOpenTabSearch when Search Tabs clicked', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onOpenTabSearch={mockOnOpenTabSearch}
				/>
			);

			// Click the search button to open the popover
			fireEvent.click(screen.getByTitle(/^Search…/));
			// Click "Search Tabs" in the popover
			fireEvent.click(screen.getByText('Search Tabs'));
			expect(mockOnOpenTabSearch).toHaveBeenCalled();
		});

		it('opens search popover and calls onOpenOutputSearch when the this-tab entry is clicked', () => {
			const mockOnOpenOutputSearch = vi.fn();
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onOpenTabSearch={mockOnOpenTabSearch}
					onOpenOutputSearch={mockOnOpenOutputSearch}
				/>
			);

			// Click the search button to open the popover
			fireEvent.click(screen.getByTitle(/^Search…/));
			// Click the this-tab message search entry in the popover
			fireEvent.click(screen.getByText('Search Messages (this tab)'));
			expect(mockOnOpenOutputSearch).toHaveBeenCalled();
		});

		it('calls onOpenCrossTabSearch when the all-tabs entry is clicked', () => {
			const mockOnOpenCrossTabSearch = vi.fn();
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onOpenTabSearch={mockOnOpenTabSearch}
					onOpenCrossTabSearch={mockOnOpenCrossTabSearch}
				/>
			);

			fireEvent.click(screen.getByTitle(/^Search…/));
			fireEvent.click(screen.getByText("Search Messages (this agent's tabs)"));
			expect(mockOnOpenCrossTabSearch).toHaveBeenCalled();
		});

		it('hides the all-tabs entry when no handler is supplied', () => {
			render(
				<TabBar
					tabs={[createTab()]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onOpenTabSearch={mockOnOpenTabSearch}
				/>
			);

			fireEvent.click(screen.getByTitle(/^Search…/));
			expect(screen.queryByText("Search Messages (this agent's tabs)")).not.toBeInTheDocument();
		});
	});

	describe('drag and drop', () => {
		it('handles drag start', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			const dataTransfer = {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('tab-1'),
			};

			fireEvent.dragStart(tab, { dataTransfer });

			expect(dataTransfer.effectAllowed).toBe('move');
			expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'tab-1');
		});

		it('handles drag over', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab2 = screen.getByText('Tab 2').closest('[data-tab-id]')!;
			const dataTransfer = {
				dropEffect: '',
			};

			const event = fireEvent.dragOver(tab2, { dataTransfer });
			expect(dataTransfer.dropEffect).toBe('move');
		});

		it('handles drop and reorders tabs', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab1 = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			const tab2 = screen.getByText('Tab 2').closest('[data-tab-id]')!;

			// Start dragging tab-1
			fireEvent.dragStart(tab1, {
				dataTransfer: {
					effectAllowed: '',
					setData: vi.fn(),
					getData: vi.fn().mockReturnValue('tab-1'),
				},
			});

			// Drop on tab-2
			fireEvent.drop(tab2, {
				dataTransfer: {
					getData: vi.fn().mockReturnValue('tab-1'),
				},
			});

			expect(mockOnTabReorder).toHaveBeenCalledWith(0, 1);
		});

		it('does not reorder when dropping on same tab', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;

			fireEvent.drop(tab, {
				dataTransfer: {
					getData: vi.fn().mockReturnValue('tab-1'),
				},
			});

			expect(mockOnTabReorder).not.toHaveBeenCalled();
		});

		it('handles drag end', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;

			// Start drag to set draggingTabId
			fireEvent.dragStart(tab, {
				dataTransfer: {
					effectAllowed: '',
					setData: vi.fn(),
				},
			});

			// Drag end should reset state
			fireEvent.dragEnd(tab);

			// Tab should no longer have opacity-50 class (dragging state)
			expect(tab).not.toHaveClass('opacity-50');
		});

		it('clears a stuck drag highlight when the dragged tab leaves the strip without a dragend', () => {
			// Repro for the "dimmed tab after break-apart" bug: dragging a chip into a
			// tiled group unmounts it before the browser fires `dragend`, so
			// draggingTabId stays pinned. When the tab returns (break-apart) it must not
			// render at opacity-50.
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			const { rerender } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			// Start dragging tab-1 (sets draggingTabId) but never fire dragEnd - the
			// chip's DOM node vanishes when it joins the group.
			const draggedTab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.dragStart(draggedTab, {
				dataTransfer: { effectAllowed: '', setData: vi.fn() },
			});

			// Tab-1 leaves the strip (joined a tiled group).
			rerender(
				<TabBar
					tabs={[createTab({ id: 'tab-2', name: 'Tab 2' })]}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			// Tab-1 comes back (group broken apart).
			rerender(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const restoredTab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			expect(restoredTab).not.toHaveClass('opacity-50');
		});
	});

	describe('hover overlay', () => {
		it('shows overlay after hover delay for tabs with agentSessionId', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
					onRequestRename={mockOnRequestRename}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			// Overlay not visible yet
			expect(screen.queryByText('Copy Session ID')).not.toBeInTheDocument();

			// Advance timers past the 400ms delay
			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Now overlay should be visible
			expect(screen.getByText('Copy Session ID')).toBeInTheDocument();
			expect(screen.getByText('Star Session')).toBeInTheDocument();
			expect(screen.getByText('Rename Tab')).toBeInTheDocument();
		});

		it('does not show overlay for single tab without agentSessionId or logs', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: undefined,
					logs: [],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('New Session').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(500);
			});

			expect(screen.queryByText('Copy Session ID')).not.toBeInTheDocument();
		});

		it('closes overlay on mouse leave', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;

			// Open overlay
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});
			expect(screen.getByText('Copy Session ID')).toBeInTheDocument();

			// Leave tab
			fireEvent.mouseLeave(tab);

			// Wait for close delay
			act(() => {
				vi.advanceTimersByTime(150);
			});

			expect(screen.queryByText('Copy Session ID')).not.toBeInTheDocument();
		});

		it('keeps overlay open when mouse enters overlay', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;

			// Open overlay
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			const overlay = screen.getByText('Copy Session ID').closest('.fixed')!;

			// Leave tab but enter overlay
			fireEvent.mouseLeave(tab);
			fireEvent.mouseEnter(overlay);

			// Wait past close delay
			act(() => {
				vi.advanceTimersByTime(200);
			});

			// Overlay should still be visible
			expect(screen.getByText('Copy Session ID')).toBeInTheDocument();
		});

		it('closes overlay when mouse leaves overlay', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;

			// Open overlay
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			const overlay = screen.getByText('Copy Session ID').closest('.fixed')!;

			// Leave tab but enter overlay (to keep it open)
			fireEvent.mouseLeave(tab);
			fireEvent.mouseEnter(overlay);

			// Verify overlay is still visible
			expect(screen.getByText('Copy Session ID')).toBeInTheDocument();

			// Now leave the overlay
			fireEvent.mouseLeave(overlay);

			// Overlay should close immediately
			expect(screen.queryByText('Copy Session ID')).not.toBeInTheDocument();
		});

		it('prevents click event propagation on overlay', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;

			// Open overlay
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			const overlay = screen.getByText('Copy Session ID').closest('.fixed')!;

			// Click on overlay should not propagate
			fireEvent.click(overlay);

			// Overlay should still be open (event was stopped)
			expect(screen.getByText('Copy Session ID')).toBeInTheDocument();
		});

		it('copies session ID to clipboard', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-xyz789',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Copy Session ID'));

			expect(navigator.clipboard.writeText).toHaveBeenCalledWith('abc123-xyz789');
			expect(screen.getByText('Copied!')).toBeInTheDocument();

			// Reset after delay
			act(() => {
				vi.advanceTimersByTime(1600);
			});
			expect(screen.queryByText('Copied!')).not.toBeInTheDocument();
		});

		it('copies deep link to clipboard when Copy Deep Link clicked', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-xyz789',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					sessionId="session-42"
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Copy Deep Link'));

			expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
				'maestro://session/session-42/tab/tab-1'
			);
			expect(screen.getByText('Copied!')).toBeInTheDocument();

			act(() => {
				vi.advanceTimersByTime(1600);
			});
			expect(screen.queryByText('Copied!')).not.toBeInTheDocument();
		});

		it('does not show Copy Deep Link when sessionId not provided', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.queryByText('Copy Deep Link')).not.toBeInTheDocument();
		});

		it('calls onTabStar when star button clicked', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
					starred: false,
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Star Session'));
			expect(mockOnTabStar).toHaveBeenCalledWith('tab-1', true);
		});

		it('shows "Unstar Session" for starred tabs', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
					starred: true,
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabStar={mockOnTabStar}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByText('Unstar Session')).toBeInTheDocument();
		});

		it('calls onRequestRename when rename clicked', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onRequestRename={mockOnRequestRename}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Rename Tab'));
			expect(mockOnRequestRename).toHaveBeenCalledWith('tab-1');
		});

		it('calls onTabMarkUnread when Mark as Unread clicked', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabMarkUnread={mockOnTabMarkUnread}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Mark as Unread'));
			expect(mockOnTabMarkUnread).toHaveBeenCalledWith('tab-1');
		});

		it('displays session name in overlay header', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'My Session Name',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('My Session Name').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Session name appears in overlay header
			const overlayNames = screen.getAllByText('My Session Name');
			expect(overlayNames.length).toBeGreaterThan(1); // Tab name + overlay header
		});

		it('displays session ID in overlay header', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: 'full-session-id-12345',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('FULL').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);
			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByText('full-session-id-12345')).toBeInTheDocument();
		});
	});

	describe('separators', () => {
		it('shows separators between inactive tabs', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
				createTab({ id: 'tab-3', name: 'Tab 3' }),
			];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Separators between inactive tabs (tab-2 and tab-3)
			const separators = container.querySelectorAll('.w-px');
			expect(separators.length).toBeGreaterThan(0);
		});

		it('does not show separator next to active tab', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// No separator when active tab is involved
			const separators = container.querySelectorAll('.w-px');
			// Separator should not appear before tab-2 (which is active)
			expect(separators.length).toBe(0);
		});
	});

	describe('scroll behavior', () => {
		it('scrolls active tab into view when activeTabId changes', async () => {
			// Mock requestAnimationFrame
			const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
				cb(0);
				return 0;
			});

			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			const { rerender, container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Get the tab bar container (the scrollable element)
			const tabBarContainer = container.querySelector('.overflow-x-auto') as HTMLElement;
			expect(tabBarContainer).toBeTruthy();

			// Change active tab
			rerender(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// The scroll behavior uses getBoundingClientRect which returns 0s in JSDOM,
			// so we just verify the effect runs without error (container and tab element exist)
			const activeTab = container.querySelector('[data-tab-id="tab-2"]');
			expect(activeTab).toBeTruthy();

			rafSpy.mockRestore();
		});

		it('scrolls active tab into view when showUnreadOnly filter is toggled off', async () => {
			// Mock requestAnimationFrame
			const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
				cb(0);
				return 0;
			});

			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', hasUnread: true }),
				createTab({ id: 'tab-3', name: 'Tab 3' }),
			];

			const { rerender, container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-3"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={true}
				/>
			);

			// Toggle filter off - this should trigger scroll to active tab
			rerender(
				<TabBar
					tabs={tabs}
					activeTabId="tab-3"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					showUnreadOnly={false}
				/>
			);

			// The scroll behavior uses getBoundingClientRect which returns 0s in JSDOM,
			// so we just verify the effect runs without error (container and tab element exist)
			const activeTab = container.querySelector('[data-tab-id="tab-3"]');
			expect(activeTab).toBeTruthy();

			rafSpy.mockRestore();
		});

		it('scrolls file tab into view when activeFileTabId changes', async () => {
			// Mock requestAnimationFrame
			const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
				cb(0);
				return 0;
			});

			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];
			const fileTab: FilePreviewTab = {
				id: 'file-1',
				path: '/path/to/file.ts',
				name: 'file',
				extension: '.ts',
			};
			const unifiedTabs = [
				{ id: 'tab-1', type: 'ai' as const, data: tabs[0] },
				{ id: 'file-1', type: 'file' as const, data: fileTab },
			];

			const { rerender, container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					unifiedTabs={unifiedTabs}
					activeFileTabId={null}
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
				/>
			);

			// Select the file tab - this should trigger scroll to file tab
			rerender(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					unifiedTabs={unifiedTabs}
					activeFileTabId="file-1"
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
				/>
			);

			// The scroll behavior uses getBoundingClientRect which returns 0s in JSDOM,
			// so we just verify the effect runs without error (container and tab element exist)
			const activeFileTab = container.querySelector('[data-tab-id="file-1"]');
			expect(activeFileTab).toBeTruthy();

			rafSpy.mockRestore();
		});

		it('scrolls active tab into view when its name changes (e.g., after auto-generation)', async () => {
			// Mock requestAnimationFrame
			const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
				cb(0);
				return 0;
			});

			const tabs = [
				createTab({ id: 'tab-1', name: null }), // Tab without name initially
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			const { rerender, container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Simulate the active tab's name being updated (e.g., auto-generated name)
			// This should trigger a scroll to ensure the now-wider tab is still visible
			const updatedTabs = [
				createTab({ id: 'tab-1', name: 'A Much Longer Auto-Generated Tab Name' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			rerender(
				<TabBar
					tabs={updatedTabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// The scroll behavior uses getBoundingClientRect which returns 0s in JSDOM,
			// so we just verify the effect runs without error and the tab renders with new name
			const activeTab = container.querySelector('[data-tab-id="tab-1"]');
			expect(activeTab).toBeTruthy();
			expect(screen.getByText('A Much Longer Auto-Generated Tab Name')).toBeTruthy();

			rafSpy.mockRestore();
		});

		it('renders sticky elements with refs for scroll-into-view calculations', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tabBarContainer = container.querySelector('.overflow-x-auto') as HTMLElement;
			expect(tabBarContainer).toBeTruthy();

			// Verify sticky left element (search/filter buttons) exists
			const stickyLeft = tabBarContainer.querySelector('.sticky.left-0');
			expect(stickyLeft).toBeTruthy();

			// Verify the new tab button container exists (sticky right when overflowing)
			// It contains the "+" button
			const plusButton = tabBarContainer.querySelector('button[title*="New tab"]');
			expect(plusButton).toBeTruthy();
			expect(plusButton?.parentElement).toBeTruthy();
		});
	});

	describe('styling', () => {
		it('applies theme colors correctly', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1' })];

			const { container } = render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tabBar = container.firstChild as HTMLElement;
			expect(tabBar).toHaveStyle({ backgroundColor: mockTheme.colors.bgSidebar });
			expect(tabBar).toHaveStyle({ borderColor: mockTheme.colors.border });
		});

		it('applies hover effect on inactive tabs', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const inactiveTab = screen.getByText('Tab 2').closest('[data-tab-id]')! as HTMLElement;

			// Before hover - check inline style is not hover state
			const initialBgColor = inactiveTab.style.backgroundColor;
			expect(initialBgColor).not.toBe('rgba(255, 255, 255, 0.08)');

			// Hover
			fireEvent.mouseEnter(inactiveTab);
			expect(inactiveTab.style.backgroundColor).toBe('rgba(255, 255, 255, 0.08)');

			// Leave
			fireEvent.mouseLeave(inactiveTab);

			// After the timeout the state is set
			act(() => {
				vi.advanceTimersByTime(150);
			});

			// Background color should no longer be hover state
			expect(inactiveTab.style.backgroundColor).not.toBe('rgba(255, 255, 255, 0.08)');
		});

		it('does not set title attribute on tabs (removed for cleaner UX)', () => {
			// Tab title tooltips were intentionally removed to streamline the tab interaction feel
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'My Tab',
					agentSessionId: 'session-123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('My Tab').closest('[data-tab-id]')!;
			expect(tab).not.toHaveAttribute('title');
		});
	});

	describe('edge cases', () => {
		it('handles empty tabs array', () => {
			render(
				<TabBar
					tabs={[]}
					activeTabId="nonexistent"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Should still render the new tab button
			expect(
				screen.getByTitle(`New tab (${formatShortcutKeys(['Meta', 't'])})`)
			).toBeInTheDocument();
		});

		it('handles special characters in tab names', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '<script>alert("xss")</script>',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Text should be escaped, not executed
			expect(screen.getByText('<script>alert("xss")</script>')).toBeInTheDocument();
		});

		it('handles unicode in tab names', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '🎵 Music Tab 日本語',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('🎵 Music Tab 日本語')).toBeInTheDocument();
		});

		it('shows full tab names without truncation or a width cap', () => {
			const longName = 'This is a very long tab name that should be truncated';
			const tabs = [
				createTab({ id: 'tab-1', name: 'Active Tab' }),
				createTab({ id: 'tab-2', name: longName }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Tabs never compress: the full title renders, no truncation and no width
			// cap. The bar scrolls when there are too many tabs to fit.
			const inactiveTabName = screen.getByText(longName);
			expect(inactiveTabName).toHaveClass('whitespace-nowrap');
			expect(inactiveTabName).not.toHaveClass('truncate');
			expect(inactiveTabName).not.toHaveClass('max-w-[120px]');

			// Active tab behaves identically - full name, no truncation
			const activeTabName = screen.getByText('Active Tab');
			expect(activeTabName).toHaveClass('whitespace-nowrap');
			expect(activeTabName).not.toHaveClass('truncate');
		});

		it('shows full browser tab titles without truncation or a width cap', () => {
			const longTitle = 'A very very very long browser tab title that should be truncated';
			const otherLongTitle =
				'Another extremely long browser tab title that should also be truncated';
			render(
				<TabBar
					tabs={[createTab({ id: 'tab-1', name: 'Chat' })]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					unifiedTabs={[
						{
							type: 'browser',
							id: 'browser-1',
							data: {
								id: 'browser-1',
								url: 'https://example.com',
								title: longTitle,
								createdAt: 1,
								canGoBack: false,
								canGoForward: false,
								isLoading: false,
							} as any,
						},
						{
							type: 'browser',
							id: 'browser-2',
							data: {
								id: 'browser-2',
								url: 'https://example.org',
								title: otherLongTitle,
								createdAt: 2,
								canGoBack: false,
								canGoForward: false,
								isLoading: false,
							} as any,
						},
					]}
					activeBrowserTabId="browser-1"
					onBrowserTabSelect={mockOnBrowserTabSelect}
					onBrowserTabClose={mockOnBrowserTabClose}
				/>
			);

			// Active browser tab: full title, no truncation, no width cap
			const activeTitle = screen.getByText(longTitle);
			expect(activeTitle).toHaveClass('whitespace-nowrap');
			expect(activeTitle).not.toHaveClass('truncate');
			expect(activeTitle).not.toHaveClass('max-w-[180px]');

			// Inactive browser tab: behaves identically
			const inactiveTitle = screen.getByText(otherLongTitle);
			expect(inactiveTitle).toHaveClass('whitespace-nowrap');
			expect(inactiveTitle).not.toHaveClass('truncate');
			expect(inactiveTitle).not.toHaveClass('max-w-[140px]');
		});

		it('handles many tabs', () => {
			const tabs = Array.from({ length: 50 }, (_, i) =>
				createTab({ id: `tab-${i}`, name: `Tab ${i + 1}` })
			);

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-0"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.getByText('Tab 1')).toBeInTheDocument();
			expect(screen.getByText('Tab 50')).toBeInTheDocument();
		});

		it('handles whitespace-only inputValue (no draft indicator)', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					inputValue: '   ', // whitespace only
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.queryByTitle('Has draft message')).not.toBeInTheDocument();
		});

		it('handles empty stagedImages array (no draft indicator)', () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					stagedImages: [],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			expect(screen.queryByTitle('Has draft message')).not.toBeInTheDocument();
		});

		it('handles rapid tab selection', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1' }),
				createTab({ id: 'tab-2', name: 'Tab 2' }),
				createTab({ id: 'tab-3', name: 'Tab 3' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			fireEvent.click(screen.getByText('Tab 2'));
			fireEvent.click(screen.getByText('Tab 3'));
			fireEvent.click(screen.getByText('Tab 1'));

			expect(mockOnTabSelect).toHaveBeenCalledTimes(3);
			expect(mockOnTabSelect).toHaveBeenNthCalledWith(1, 'tab-2');
			expect(mockOnTabSelect).toHaveBeenNthCalledWith(2, 'tab-3');
			expect(mockOnTabSelect).toHaveBeenNthCalledWith(3, 'tab-1');
		});
	});

	describe('overflow detection', () => {
		it('makes new tab button sticky when tabs overflow', () => {
			// Mock scrollWidth > clientWidth
			const originalRef = React.useRef;
			vi.spyOn(React, 'useRef').mockImplementation((initial) => {
				const ref = originalRef(initial);
				if (ref.current === null) {
					Object.defineProperty(ref, 'current', {
						get: () => ({
							scrollWidth: 1000,
							clientWidth: 500,
							querySelector: vi.fn().mockReturnValue({
								offsetLeft: 100,
								offsetWidth: 80,
								scrollIntoView: vi.fn(),
							}),
							scrollTo: vi.fn(),
						}),
						set: () => {},
					});
				}
				return ref;
			});

			const tabs = Array.from({ length: 20 }, (_, i) =>
				createTab({ id: `tab-${i}`, name: `Tab ${i + 1}` })
			);

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-0"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			// Wait for overflow check
			act(() => {
				vi.advanceTimersByTime(100);
			});

			vi.restoreAllMocks();
		});
	});

	describe('tab hover overlay menu (tab move operations)', () => {
		it('shows "Move to First Position" for non-first tabs', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
				createTab({ id: 'tab-3', name: 'Tab 3', agentSessionId: 'session-3' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 2').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByText('Move to First Position')).toBeInTheDocument();
			expect(screen.getByText('Move to Last Position')).toBeInTheDocument();
		});

		it('hides "Move to First Position" when hovering first tab', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Move to First Position is hidden on first tab
			expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
			// Move to Last Position is shown
			expect(screen.getByText('Move to Last Position')).toBeInTheDocument();
		});

		it('hides "Move to Last Position" when hovering last tab', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 2').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Move to Last Position is hidden on last tab
			expect(screen.queryByText('Move to Last Position')).not.toBeInTheDocument();
			// Move to First Position is shown
			expect(screen.getByText('Move to First Position')).toBeInTheDocument();
		});

		it('hides both move options when only one tab exists', () => {
			const tabs = [createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' })];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Both move options are hidden when only one tab exists
			expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
			expect(screen.queryByText('Move to Last Position')).not.toBeInTheDocument();
		});

		it('calls onTabReorder when "Move to First Position" is clicked', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
				createTab({ id: 'tab-3', name: 'Tab 3', agentSessionId: 'session-3' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 3').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Move to First Position'));

			// Should reorder from index 2 to index 0
			expect(mockOnTabReorder).toHaveBeenCalledWith(2, 0);
		});

		it('calls onTabReorder when "Move to Last Position" is clicked', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
				createTab({ id: 'tab-3', name: 'Tab 3', agentSessionId: 'session-3' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-2"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			fireEvent.click(screen.getByText('Move to Last Position'));

			// Should reorder from index 0 to index 2
			expect(mockOnTabReorder).toHaveBeenCalledWith(0, 2);
		});

		it('does not show move options when onTabReorder is not provided', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					// onTabReorder not provided
				/>
			);

			const tab = screen.getByText('Tab 2').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Move options should not be shown without onTabReorder
			expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
			expect(screen.queryByText('Move to Last Position')).not.toBeInTheDocument();
		});

		it('closes overlay menu after move action', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 2').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByText('Move to First Position')).toBeInTheDocument();

			fireEvent.click(screen.getByText('Move to First Position'));

			// Overlay should be closed after clicking Move
			expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
		});

		it('renders ChevronsLeft icon for Move to First Position', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 2').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByTestId('chevrons-left-icon')).toBeInTheDocument();
		});

		it('renders ChevronsRight icon for Move to Last Position', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByTestId('chevrons-right-icon')).toBeInTheDocument();
		});

		it('handles overlay menu on different tabs with proper move options', () => {
			const tabs = [
				createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'session-1' }),
				createTab({ id: 'tab-2', name: 'Tab 2', agentSessionId: 'session-2' }),
				createTab({ id: 'tab-3', name: 'Tab 3', agentSessionId: 'session-3' }),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			// Open overlay menu on Tab 1 (first tab)
			const tab1 = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab1);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Move to First Position is hidden on first tab
			expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
			// Move to Last Position is shown on first tab
			expect(screen.getByText('Move to Last Position')).toBeInTheDocument();

			// Close menu by hovering away
			fireEvent.mouseLeave(tab1);

			// Open overlay menu on Tab 3 (last tab)
			const tab3 = screen.getByText('Tab 3').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab3);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Move to Last Position is hidden on last tab
			expect(screen.queryByText('Move to Last Position')).not.toBeInTheDocument();
			// Move to First Position is shown on last tab
			expect(screen.getByText('Move to First Position')).toBeInTheDocument();
		});

		it('overlay menu works with many tabs', () => {
			const tabs = Array.from({ length: 20 }, (_, i) =>
				createTab({ id: `tab-${i}`, name: `Tab ${i + 1}`, agentSessionId: `session-${i}` })
			);

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-10"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onTabReorder={mockOnTabReorder}
				/>
			);

			const tab = screen.getByText('Tab 11').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Middle tab should show both move options
			expect(screen.getByText('Move to First Position')).toBeInTheDocument();
			expect(screen.getByText('Move to Last Position')).toBeInTheDocument();
		});
	});

	describe('Send to Agent', () => {
		const mockOnSendToAgent = vi.fn();

		beforeEach(() => {
			mockOnSendToAgent.mockClear();
		});

		it('shows Send to Agent button in hover overlay when onSendToAgent is provided', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onSendToAgent={mockOnSendToAgent}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			// Advance timers past the 400ms delay
			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Send to Agent button should be visible
			expect(screen.getByText('Context: Send to Agent')).toBeInTheDocument();
		});

		it('does not show Send to Agent button when onSendToAgent is not provided', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Send to Agent button should NOT be visible
			expect(screen.queryByText('Context: Send to Agent')).not.toBeInTheDocument();
		});

		it('does not show Send to Agent button for tabs without logs', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: '',
					agentSessionId: undefined,
					logs: [],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onSendToAgent={mockOnSendToAgent}
				/>
			);

			const tab = screen.getByText('New Session').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(500);
			});

			// No overlay or Send to Agent for tabs without logs
			expect(screen.queryByText('Context: Send to Agent')).not.toBeInTheDocument();
		});

		it('shows Send to Agent button for tabs with logs but no agentSessionId', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Compacted Tab',
					agentSessionId: undefined,
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
				createTab({
					id: 'tab-2',
					name: 'Tab 2',
					agentSessionId: 'abc123',
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onSendToAgent={mockOnSendToAgent}
				/>
			);

			const tab = screen.getByText('Compacted Tab').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByText('Context: Send to Agent')).toBeInTheDocument();
		});

		it('calls onSendToAgent with tab id when Send to Agent button is clicked', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onSendToAgent={mockOnSendToAgent}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			const sendToAgentButton = screen.getByText('Context: Send to Agent');
			fireEvent.click(sendToAgentButton);

			expect(mockOnSendToAgent).toHaveBeenCalledWith('tab-1');
			expect(mockOnSendToAgent).toHaveBeenCalledTimes(1);
		});

		it('closes overlay after clicking Send to Agent', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onSendToAgent={mockOnSendToAgent}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// Click Send to Agent
			const sendToAgentButton = screen.getByText('Context: Send to Agent');
			fireEvent.click(sendToAgentButton);

			// Overlay should be closed
			expect(screen.queryByText('Context: Send to Agent')).not.toBeInTheDocument();
		});

		it('renders ArrowRightCircle icon for Send to Agent button', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onSendToAgent={mockOnSendToAgent}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			// The ArrowRightCircle icon should be present
			expect(screen.getByTestId('arrow-right-circle-icon')).toBeInTheDocument();
		});
	});

	describe('Preview Continuity', () => {
		const mockOnPreviewContinuity = vi.fn();
		const mockOnSummarizeAndContinue = vi.fn();
		const mockOnMergeWith = vi.fn();
		const mockOnSendToAgent = vi.fn();
		const entry = (id: string) => ({
			id,
			timestamp: Date.now(),
			source: 'user' as const,
			text: `Entry ${id}`,
		});

		beforeEach(() => {
			mockOnPreviewContinuity.mockClear();
			mockOnSummarizeAndContinue.mockClear();
			mockOnMergeWith.mockClear();
			mockOnSendToAgent.mockClear();
		});

		function openMenu(tabs: ReturnType<typeof createTab>[], name: string, withHandlers = true) {
			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					{...(withHandlers
						? {
								onPreviewContinuity: mockOnPreviewContinuity,
								onSummarizeAndContinue: mockOnSummarizeAndContinue,
								onMergeWith: mockOnMergeWith,
								onSendToAgent: mockOnSendToAgent,
							}
						: {})}
				/>
			);
			fireEvent.mouseEnter(screen.getByText(name).closest('[data-tab-id]')!);
			act(() => {
				vi.advanceTimersByTime(450);
			});
		}

		it('shows Context: Preview Continuity for a tab with entries when the handler is provided', () => {
			openMenu([createTab({ id: 'tab-1', name: 'Tab 1', logs: [entry('1')] })], 'Tab 1');
			expect(screen.getByText('Context: Preview Continuity')).toBeInTheDocument();
		});

		it('is hidden when the handler is not provided', () => {
			openMenu(
				[createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'abc', logs: [entry('1')] })],
				'Tab 1',
				false
			);
			expect(screen.queryByText('Context: Preview Continuity')).not.toBeInTheDocument();
		});

		it('is hidden for a tab with no entries: there is nothing to read', () => {
			openMenu(
				[createTab({ id: 'tab-1', name: 'Tab 1', agentSessionId: 'abc', logs: [] })],
				'Tab 1'
			);
			expect(screen.queryByText('Context: Preview Continuity')).not.toBeInTheDocument();
		});

		it('does not use the compaction gate: one entry is enough, and Compact stays hidden', () => {
			openMenu([createTab({ id: 'tab-1', name: 'Tab 1', logs: [entry('1')] })], 'Tab 1');
			expect(screen.getByText('Context: Preview Continuity')).toBeInTheDocument();
			expect(screen.queryByText('Context: Compact')).not.toBeInTheDocument();
		});

		it('sits beside Context: Compact, before Merge Into and Send to Agent', () => {
			openMenu(
				[
					createTab({
						id: 'tab-1',
						name: 'Tab 1',
						logs: [entry('1'), entry('2'), entry('3'), entry('4'), entry('5')],
					}),
				],
				'Tab 1'
			);
			const labels = [
				'Context: Compact',
				'Context: Preview Continuity',
				'Context: Merge Into',
				'Context: Send to Agent',
			];
			const position = (label: string) => {
				const node = screen.getByText(label);
				return Array.from(document.querySelectorAll('button')).indexOf(
					node.closest('button') as HTMLButtonElement
				);
			};
			const order = labels.map(position);
			expect(order.every((index) => index >= 0)).toBe(true);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			// Adjacent in the menu: nothing sits between Compact and Preview Continuity.
			expect(order[1] - order[0]).toBe(1);
		});

		it('calls onPreviewContinuity with the tab id and nothing else, then closes the menu', () => {
			openMenu(
				[createTab({ id: 'tab-1', name: 'Tab 1', logs: [entry('1'), entry('2')] })],
				'Tab 1'
			);
			fireEvent.click(screen.getByText('Context: Preview Continuity'));

			expect(mockOnPreviewContinuity).toHaveBeenCalledTimes(1);
			expect(mockOnPreviewContinuity).toHaveBeenCalledWith('tab-1');
			// A read-only preview triggers no compaction, merge or transfer.
			expect(mockOnSummarizeAndContinue).not.toHaveBeenCalled();
			expect(mockOnMergeWith).not.toHaveBeenCalled();
			expect(mockOnSendToAgent).not.toHaveBeenCalled();
			expect(screen.queryByText('Context: Preview Continuity')).not.toBeInTheDocument();
		});

		it('previews the tab the menu was opened on, not the active one', () => {
			render(
				<TabBar
					tabs={[
						createTab({ id: 'tab-1', name: 'Tab 1', logs: [entry('1')] }),
						createTab({ id: 'tab-2', name: 'Tab 2', logs: [entry('2')] }),
					]}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPreviewContinuity={mockOnPreviewContinuity}
				/>
			);
			fireEvent.mouseEnter(screen.getByText('Tab 2').closest('[data-tab-id]')!);
			act(() => {
				vi.advanceTimersByTime(450);
			});
			fireEvent.click(screen.getByText('Context: Preview Continuity'));

			expect(mockOnPreviewContinuity).toHaveBeenCalledWith('tab-2');
			// Opening the preview does not select the tab.
			expect(mockOnTabSelect).not.toHaveBeenCalled();
		});
	});

	describe('Publish as GitHub Gist', () => {
		const mockOnPublishGist = vi.fn();

		beforeEach(() => {
			mockOnPublishGist.mockClear();
		});

		it('shows Publish as GitHub Gist button when onPublishGist and ghCliAvailable are provided and tab has logs', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPublishGist={mockOnPublishGist}
					ghCliAvailable={true}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByText('Context: Publish as GitHub Gist')).toBeInTheDocument();
		});

		it('does not show Publish as GitHub Gist button when ghCliAvailable is false', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPublishGist={mockOnPublishGist}
					ghCliAvailable={false}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.queryByText('Context: Publish as GitHub Gist')).not.toBeInTheDocument();
		});

		it('does not show Publish as GitHub Gist button when tab has no logs', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPublishGist={mockOnPublishGist}
					ghCliAvailable={true}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.queryByText('Context: Publish as GitHub Gist')).not.toBeInTheDocument();
		});

		it('calls onPublishGist with tab id when clicked', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPublishGist={mockOnPublishGist}
					ghCliAvailable={true}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			const publishGistButton = screen.getByText('Context: Publish as GitHub Gist');
			fireEvent.click(publishGistButton);

			expect(mockOnPublishGist).toHaveBeenCalledWith('tab-1');
			expect(mockOnPublishGist).toHaveBeenCalledTimes(1);
		});

		it('closes overlay after clicking Publish as GitHub Gist', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPublishGist={mockOnPublishGist}
					ghCliAvailable={true}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			const publishGistButton = screen.getByText('Context: Publish as GitHub Gist');
			fireEvent.click(publishGistButton);

			expect(screen.queryByText('Context: Publish as GitHub Gist')).not.toBeInTheDocument();
		});

		it('renders Share2 icon for Publish as GitHub Gist button', async () => {
			const tabs = [
				createTab({
					id: 'tab-1',
					name: 'Tab 1',
					agentSessionId: 'abc123-def456',
					logs: [{ id: '1', timestamp: Date.now(), source: 'user', text: 'Hello' }],
				}),
			];

			render(
				<TabBar
					tabs={tabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={mockOnTabSelect}
					onTabClose={mockOnTabClose}
					onNewTab={mockOnNewTab}
					onPublishGist={mockOnPublishGist}
					ghCliAvailable={true}
				/>
			);

			const tab = screen.getByText('Tab 1').closest('[data-tab-id]')!;
			fireEvent.mouseEnter(tab);

			act(() => {
				vi.advanceTimersByTime(450);
			});

			expect(screen.getByTestId('share2-icon')).toBeInTheDocument();
		});
	});
});

describe('FileTab overlay menu', () => {
	const aiTab = createTab({ id: 'tab-1', name: 'AI Tab 1', agentSessionId: 'sess-1' });
	const defaultTabs: AITab[] = [aiTab];

	const fileTab: FilePreviewTab = {
		id: 'file-tab-1',
		path: '/path/to/document.md',
		name: 'document',
		extension: '.md',
		content: '# Test Document\n\nThis is test content.',
		scrollTop: 0,
		searchQuery: '',
		editMode: false,
		editContent: undefined,
		createdAt: Date.now(),
		lastModified: Date.now(),
	};

	const unifiedTabs = [
		{ type: 'ai' as const, id: 'tab-1', data: aiTab },
		{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
	];

	it('shows file overlay menu on hover after delay', async () => {
		vi.useFakeTimers();

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');
		expect(fileTabElement).toBeInTheDocument();

		// Hover over the file tab
		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
		});

		// Overlay should not be visible immediately
		expect(screen.queryByText('Copy File Path')).not.toBeInTheDocument();

		// Wait for the delay
		await act(async () => {
			vi.advanceTimersByTime(450);
		});

		// Overlay should now be visible with file-specific actions
		expect(screen.getByText('Copy File Path')).toBeInTheDocument();
		expect(screen.getByText('Copy File Name')).toBeInTheDocument();
		expect(screen.getByText('Open in Default App')).toBeInTheDocument();
		expect(screen.getByText(/Reveal in (Finder|Explorer|File Manager)/)).toBeInTheDocument();

		vi.useRealTimers();
	});

	it('shows file-specific actions in overlay menu', async () => {
		vi.useFakeTimers();

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show file-specific actions (these are unique to file tabs)
		expect(screen.getByText('Copy File Path')).toBeInTheDocument();
		expect(screen.getByText('Open in Default App')).toBeInTheDocument();
		expect(screen.getByText(/Reveal in (Finder|Explorer|File Manager)/)).toBeInTheDocument();

		vi.useRealTimers();
	});

	it('copies file path to clipboard when clicking Copy File Path', async () => {
		vi.useFakeTimers();
		const mockWriteText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText: mockWriteText },
			writable: true,
		});

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		const copyPathButton = screen.getByText('Copy File Path');
		await act(async () => {
			fireEvent.click(copyPathButton);
		});

		expect(mockWriteText).toHaveBeenCalledWith('/path/to/document.md');
		expect(screen.getByText('Copied!')).toBeInTheDocument();

		vi.useRealTimers();
	});

	it('copies filename with extension when clicking Copy File Name', async () => {
		vi.useFakeTimers();
		const mockWriteText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText: mockWriteText },
			writable: true,
		});

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		const copyNameButton = screen.getByText('Copy File Name');
		await act(async () => {
			fireEvent.click(copyNameButton);
		});

		expect(mockWriteText).toHaveBeenCalledWith('document.md');

		vi.useRealTimers();
	});

	it('calls openPath when clicking Open in Default App', async () => {
		vi.useFakeTimers();
		const mockOpenPath = vi.fn().mockResolvedValue(undefined);
		window.maestro = {
			...window.maestro,
			shell: {
				...window.maestro.shell,
				openPath: mockOpenPath,
			},
		} as typeof window.maestro;

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		const openButton = screen.getByText('Open in Default App');
		await act(async () => {
			fireEvent.click(openButton);
		});

		expect(mockOpenPath).toHaveBeenCalledWith('/path/to/document.md');

		vi.useRealTimers();
	});

	it('calls showItemInFolder when clicking Reveal in Finder/Explorer', async () => {
		vi.useFakeTimers();
		const mockShowItemInFolder = vi.fn().mockResolvedValue(undefined);
		window.maestro = {
			...window.maestro,
			shell: {
				...window.maestro.shell,
				showItemInFolder: mockShowItemInFolder,
			},
		} as typeof window.maestro;

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		const revealButton = screen.getByText(/Reveal in (Finder|Explorer|File Manager)/);
		await act(async () => {
			fireEvent.click(revealButton);
		});

		expect(mockShowItemInFolder).toHaveBeenCalledWith('/path/to/document.md');

		vi.useRealTimers();
	});

	it('reveals the fetched copy of a file tab on an SSH remote', async () => {
		vi.useFakeTimers();
		const mockShowItemInFolder = vi.fn().mockResolvedValue(undefined);
		const downloadRemoteFile = vi
			.fn()
			.mockResolvedValue({ success: true, path: '/tmp/maestro-remote-downloads/k/document.md' });
		window.maestro = {
			...window.maestro,
			shell: { ...window.maestro.shell, showItemInFolder: mockShowItemInFolder },
			fs: { ...window.maestro.fs, downloadRemoteFile },
		} as typeof window.maestro;

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				sshRemoteId="r1"
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		await act(async () => {
			fireEvent.click(screen.getByText(/Reveal in (Finder|Explorer|File Manager)/));
		});

		expect(downloadRemoteFile).toHaveBeenCalledWith('/path/to/document.md', 'r1');
		expect(mockShowItemInFolder).toHaveBeenCalledWith(
			'/tmp/maestro-remote-downloads/k/document.md'
		);

		vi.useRealTimers();
	});

	it('hides path actions on an unsaved Untitled file tab (MAESTRO-17Q)', async () => {
		vi.useFakeTimers();
		const mockOpenPath = vi.fn().mockResolvedValue(undefined);
		window.maestro = {
			...window.maestro,
			shell: {
				...window.maestro.shell,
				openPath: mockOpenPath,
			},
		} as typeof window.maestro;

		const untitledTab: FilePreviewTab = {
			...fileTab,
			id: 'file-tab-untitled',
			path: '',
			name: 'Untitled',
			extension: '',
			content: '',
			editMode: true,
		};

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={[
					{ type: 'ai' as const, id: 'tab-1', data: aiTab },
					{ type: 'file' as const, id: 'file-tab-untitled', data: untitledTab },
				]}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen
			.getByText('Untitled')
			.closest('[data-tab-id="file-tab-untitled"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// The menu is open (Copy File Name has no path to need), but nothing that
		// would hand an empty path to the OS is offered.
		expect(screen.getByText('Copy File Name')).toBeInTheDocument();
		expect(screen.queryByText('Open in Default App')).not.toBeInTheDocument();
		expect(screen.queryByText('Copy File Path')).not.toBeInTheDocument();
		expect(screen.queryByText(/Reveal in (Finder|Explorer|File Manager)/)).not.toBeInTheDocument();
		expect(mockOpenPath).not.toHaveBeenCalled();

		vi.useRealTimers();
	});

	it('shows Close Tab action and calls onFileTabClose when clicked', async () => {
		vi.useFakeTimers();
		const mockFileTabClose = vi.fn();

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={mockFileTabClose}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Get all "Close Tab" buttons - find the one in the file tab overlay
		// The overlay buttons are in a div with specific styling
		const closeTabButtons = screen.getAllByText('Close Tab');
		// The file tab's Close Tab button is in a standalone button (not the one with "X" icon prefix from AI tab overlay)
		const closeButton = closeTabButtons.find((btn) =>
			btn.closest('.shadow-xl')?.textContent?.includes('Copy File Path')
		);
		expect(closeButton).toBeTruthy();

		await act(async () => {
			fireEvent.click(closeButton!);
		});

		expect(mockFileTabClose).toHaveBeenCalledWith('file-tab-1');

		vi.useRealTimers();
	});

	it('shows Close Other Tabs action and calls handler when clicked', async () => {
		vi.useFakeTimers();
		const mockCloseOtherTabs = vi.fn();

		// Create multiple tabs to test Close Other Tabs
		const fileTab2: FilePreviewTab = {
			id: 'file-tab-2',
			path: '/path/to/other.ts',
			name: 'other',
			extension: '.ts',
			content: 'const y = 2;',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const multiFileUnifiedTabs = [
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
			{ type: 'file' as const, id: 'file-tab-2', data: fileTab2 },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={multiFileUnifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onCloseOtherTabs={mockCloseOtherTabs}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Close Other Tabs option
		const closeOtherButtons = screen.getAllByText('Close Other Tabs');
		// Find the one in the file tab overlay (has Copy File Path action)
		const closeOtherButton = closeOtherButtons.find((btn) =>
			btn.closest('.shadow-xl')?.textContent?.includes('Copy File Path')
		);
		expect(closeOtherButton).toBeTruthy();

		await act(async () => {
			fireEvent.click(closeOtherButton!);
		});

		expect(mockCloseOtherTabs).toHaveBeenCalled();

		vi.useRealTimers();
	});

	it('disables Close Other Tabs when only one tab exists', async () => {
		vi.useFakeTimers();
		const mockCloseOtherTabs = vi.fn();

		// Single tab only
		const singleTabUnified = [{ type: 'file' as const, id: 'file-tab-1', data: fileTab }];

		render(
			<TabBar
				tabs={[]}
				activeTabId=""
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={singleTabUnified}
				activeFileTabId="file-tab-1"
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onCloseOtherTabs={mockCloseOtherTabs}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Close Other Tabs but disabled
		const closeOtherButton = screen.getByText('Close Other Tabs');
		expect(closeOtherButton).toBeInTheDocument();
		expect(closeOtherButton.closest('button')).toHaveAttribute('disabled');

		vi.useRealTimers();
	});

	it('shows Close Tabs to Left action and calls handler when clicked', async () => {
		vi.useFakeTimers();
		const mockCloseTabsLeft = vi.fn();

		// Create multiple tabs - file tab in the middle
		const fileTab2: FilePreviewTab = {
			id: 'file-tab-2',
			path: '/path/to/other.ts',
			name: 'other',
			extension: '.ts',
			content: 'const y = 2;',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		// File tab is at index 1 (has tabs to the left)
		const multiTabsUnified = [
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
			{ type: 'file' as const, id: 'file-tab-2', data: fileTab2 },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={multiTabsUnified}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onCloseTabsLeft={mockCloseTabsLeft}
			/>
		);

		// Hover over the middle tab (file-tab-1 at index 1)
		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Close Tabs to Left option
		const closeLeftButtons = screen.getAllByText('Close Tabs to Left');
		const closeLeftButton = closeLeftButtons.find((btn) =>
			btn.closest('.shadow-xl')?.textContent?.includes('Copy File Path')
		);
		expect(closeLeftButton).toBeTruthy();

		await act(async () => {
			fireEvent.click(closeLeftButton!);
		});

		expect(mockCloseTabsLeft).toHaveBeenCalled();

		vi.useRealTimers();
	});

	it('disables Close Tabs to Left for first tab', async () => {
		vi.useFakeTimers();
		const mockCloseTabsLeft = vi.fn();

		// File tab is first
		const fileFirstUnified = [
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={fileFirstUnified}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onCloseTabsLeft={mockCloseTabsLeft}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Close Tabs to Left but disabled (first tab)
		const closeLeftButton = screen.getByText('Close Tabs to Left');
		expect(closeLeftButton).toBeInTheDocument();
		expect(closeLeftButton.closest('button')).toHaveAttribute('disabled');

		vi.useRealTimers();
	});

	it('shows Close Tabs to Right action and calls handler when clicked', async () => {
		vi.useFakeTimers();
		const mockCloseTabsRight = vi.fn();

		// Create multiple tabs - file tab in the middle
		const fileTab2: FilePreviewTab = {
			id: 'file-tab-2',
			path: '/path/to/other.ts',
			name: 'other',
			extension: '.ts',
			content: 'const y = 2;',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		// File tab is at index 1 (has tabs to the right)
		const multiTabsUnified = [
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
			{ type: 'file' as const, id: 'file-tab-2', data: fileTab2 },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={multiTabsUnified}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onCloseTabsRight={mockCloseTabsRight}
			/>
		);

		// Hover over the middle tab (file-tab-1 at index 1)
		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Close Tabs to Right option
		const closeRightButtons = screen.getAllByText('Close Tabs to Right');
		const closeRightButton = closeRightButtons.find((btn) =>
			btn.closest('.shadow-xl')?.textContent?.includes('Copy File Path')
		);
		expect(closeRightButton).toBeTruthy();

		await act(async () => {
			fireEvent.click(closeRightButton!);
		});

		expect(mockCloseTabsRight).toHaveBeenCalled();

		vi.useRealTimers();
	});

	it('disables Close Tabs to Right for last tab', async () => {
		vi.useFakeTimers();
		const mockCloseTabsRight = vi.fn();

		// File tab is last
		const fileLastUnified = [
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={fileLastUnified}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onCloseTabsRight={mockCloseTabsRight}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Close Tabs to Right but disabled (last tab)
		const closeRightButton = screen.getByText('Close Tabs to Right');
		expect(closeRightButton).toBeInTheDocument();
		expect(closeRightButton.closest('button')).toHaveAttribute('disabled');

		vi.useRealTimers();
	});

	it('shows Move to First Position for non-first file tabs', async () => {
		vi.useFakeTimers();
		const mockUnifiedReorder = vi.fn();

		// Put file tab in second position
		const unifiedTabsWithFileSecond = [
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabsWithFileSecond}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onUnifiedTabReorder={mockUnifiedReorder}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should show Move to First Position
		expect(screen.getByText('Move to First Position')).toBeInTheDocument();

		vi.useRealTimers();
	});

	it('hides Move to First Position for first file tab', async () => {
		vi.useFakeTimers();
		const mockUnifiedReorder = vi.fn();

		// Put file tab in first position
		const unifiedTabsWithFileFirst = [
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
			{ type: 'ai' as const, id: 'tab-1', data: aiTab },
		];

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabsWithFileFirst}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
				onUnifiedTabReorder={mockUnifiedReorder}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		// Should NOT show Move to First Position
		expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();

		vi.useRealTimers();
	});

	it('closes overlay when mouse leaves', async () => {
		vi.useFakeTimers();

		render(
			<TabBar
				tabs={defaultTabs}
				activeTabId="tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={vi.fn()}
				onFileTabClose={vi.fn()}
			/>
		);

		const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');

		// Hover to open overlay
		await act(async () => {
			fireEvent.mouseEnter(fileTabElement!);
			vi.advanceTimersByTime(450);
		});

		expect(screen.getByText('Copy File Path')).toBeInTheDocument();

		// Mouse leave from tab
		await act(async () => {
			fireEvent.mouseLeave(fileTabElement!);
			vi.advanceTimersByTime(150); // Wait for close delay
		});

		// Overlay should be closed
		expect(screen.queryByText('Copy File Path')).not.toBeInTheDocument();

		vi.useRealTimers();
	});

	// Gist publishing from a file tab - the file need not be the active tab, so
	// the menu is the only surface that can reach it without opening it first.
	describe('Publish as GitHub Gist', () => {
		const openFileTabOverlay = async () => {
			const fileTabElement = screen.getByText('document').closest('[data-tab-id="file-tab-1"]');
			await act(async () => {
				fireEvent.mouseEnter(fileTabElement!);
				vi.advanceTimersByTime(450);
			});
		};

		it('offers the entry for a text file when the gh CLI is available', async () => {
			vi.useFakeTimers();

			render(
				<TabBar
					tabs={defaultTabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={vi.fn()}
					onTabClose={vi.fn()}
					onNewTab={vi.fn()}
					unifiedTabs={unifiedTabs}
					activeFileTabId={null}
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
					onPublishFileGist={vi.fn()}
					ghCliAvailable
				/>
			);

			await openFileTabOverlay();

			expect(screen.getByText('Publish as GitHub Gist')).toBeInTheDocument();

			vi.useRealTimers();
		});

		it('hides the entry when the gh CLI is unavailable', async () => {
			vi.useFakeTimers();

			render(
				<TabBar
					tabs={defaultTabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={vi.fn()}
					onTabClose={vi.fn()}
					onNewTab={vi.fn()}
					unifiedTabs={unifiedTabs}
					activeFileTabId={null}
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
					onPublishFileGist={vi.fn()}
					ghCliAvailable={false}
				/>
			);

			await openFileTabOverlay();

			expect(screen.queryByText('Publish as GitHub Gist')).not.toBeInTheDocument();

			vi.useRealTimers();
		});

		// A gist body is plain text, so a binary tab must not offer the action.
		it('hides the entry for a file a gist cannot carry', async () => {
			vi.useFakeTimers();

			const binaryTab: FilePreviewTab = {
				...fileTab,
				path: '/path/to/document.wasm',
				extension: '.wasm',
			};

			render(
				<TabBar
					tabs={defaultTabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={vi.fn()}
					onTabClose={vi.fn()}
					onNewTab={vi.fn()}
					unifiedTabs={[
						{ type: 'ai' as const, id: 'tab-1', data: aiTab },
						{ type: 'file' as const, id: 'file-tab-1', data: binaryTab },
					]}
					activeFileTabId={null}
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
					onPublishFileGist={vi.fn()}
					ghCliAvailable
				/>
			);

			await openFileTabOverlay();

			expect(screen.getByText('Copy File Path')).toBeInTheDocument();
			expect(screen.queryByText('Publish as GitHub Gist')).not.toBeInTheDocument();

			vi.useRealTimers();
		});

		it('calls onPublishFileGist with the tab id and closes the overlay', async () => {
			vi.useFakeTimers();
			const onPublishFileGist = vi.fn();

			render(
				<TabBar
					tabs={defaultTabs}
					activeTabId="tab-1"
					theme={mockTheme}
					onTabSelect={vi.fn()}
					onTabClose={vi.fn()}
					onNewTab={vi.fn()}
					unifiedTabs={unifiedTabs}
					activeFileTabId={null}
					onFileTabSelect={vi.fn()}
					onFileTabClose={vi.fn()}
					onPublishFileGist={onPublishFileGist}
					ghCliAvailable
				/>
			);

			await openFileTabOverlay();

			await act(async () => {
				fireEvent.click(screen.getByText('Publish as GitHub Gist'));
			});

			expect(onPublishFileGist).toHaveBeenCalledWith('file-tab-1');
			expect(screen.queryByText('Copy File Path')).not.toBeInTheDocument();

			vi.useRealTimers();
		});
	});
});

describe('Unified tabs drag and drop', () => {
	const mockOnUnifiedTabReorder = vi.fn();
	const mockOnTabReorder = vi.fn();
	const mockOnFileTabSelect = vi.fn();
	const mockOnFileTabClose = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		Element.prototype.scrollTo = vi.fn();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const aiTab1 = createTab({ id: 'ai-tab-1', name: 'AI Tab 1', agentSessionId: 'sess-1' });
	const aiTab2 = createTab({ id: 'ai-tab-2', name: 'AI Tab 2', agentSessionId: 'sess-2' });
	const aiTabs: AITab[] = [aiTab1, aiTab2];

	const fileTab1: FilePreviewTab = {
		id: 'file-tab-1',
		path: '/path/to/file1.ts',
		name: 'file1',
		extension: '.ts',
		content: 'const x = 1;',
		scrollTop: 0,
		searchQuery: '',
		editMode: false,
		editContent: undefined,
		createdAt: Date.now(),
		lastModified: Date.now(),
	};

	const fileTab2: FilePreviewTab = {
		id: 'file-tab-2',
		path: '/path/to/file2.md',
		name: 'file2',
		extension: '.md',
		content: '# File 2',
		scrollTop: 0,
		searchQuery: '',
		editMode: false,
		editContent: undefined,
		createdAt: Date.now() + 1,
		lastModified: Date.now() + 1,
	};

	// Unified tabs: AI, File, AI, File
	const unifiedTabs = [
		{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab1 },
		{ type: 'file' as const, id: 'file-tab-1', data: fileTab1 },
		{ type: 'ai' as const, id: 'ai-tab-2', data: aiTab2 },
		{ type: 'file' as const, id: 'file-tab-2', data: fileTab2 },
	];

	it('drags AI tab to file tab position and calls onUnifiedTabReorder', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onTabReorder={mockOnTabReorder}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const aiTabElement = screen.getByText('AI Tab 1').closest('[data-tab-id]')!;
		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		// Start dragging ai-tab-1
		fireEvent.dragStart(aiTabElement, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('ai-tab-1'),
			},
		});

		// Drop on file-tab-1
		fireEvent.drop(fileTabElement, {
			dataTransfer: {
				getData: vi.fn().mockReturnValue('ai-tab-1'),
			},
		});

		// Both ends are tab ids, never strip positions
		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('ai-tab-1', 'file-tab-1');
		// Should NOT call legacy onTabReorder since unified is available
		expect(mockOnTabReorder).not.toHaveBeenCalled();
	});

	it('drags file tab to AI tab position and calls onUnifiedTabReorder', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onTabReorder={mockOnTabReorder}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;
		const aiTabElement = screen.getByText('AI Tab 2').closest('[data-tab-id]')!;

		// Start dragging file-tab-1 (index 1)
		fireEvent.dragStart(fileTabElement, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('file-tab-1'),
			},
		});

		// Drop on ai-tab-2 (index 2)
		fireEvent.drop(aiTabElement, {
			dataTransfer: {
				getData: vi.fn().mockReturnValue('file-tab-1'),
			},
		});

		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('file-tab-1', 'ai-tab-2');
	});

	it('drags file tab to another file tab position', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onTabReorder={mockOnTabReorder}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const fileTab1Element = screen.getByText('file1').closest('[data-tab-id]')!;
		const fileTab2Element = screen.getByText('file2').closest('[data-tab-id]')!;

		// Start dragging file-tab-1 (index 1)
		fireEvent.dragStart(fileTab1Element, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('file-tab-1'),
			},
		});

		// Drop on file-tab-2 (index 3)
		fireEvent.drop(fileTab2Element, {
			dataTransfer: {
				getData: vi.fn().mockReturnValue('file-tab-1'),
			},
		});

		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('file-tab-1', 'file-tab-2');
	});

	it('does not reorder when dropping on the same tab', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		// Drop on same tab
		fireEvent.drop(fileTabElement, {
			dataTransfer: {
				getData: vi.fn().mockReturnValue('file-tab-1'),
			},
		});

		expect(mockOnUnifiedTabReorder).not.toHaveBeenCalled();
	});

	it('sets drag over visual feedback on target tab', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const aiTabElement = screen.getByText('AI Tab 1').closest('[data-tab-id]')!;
		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		// Start dragging AI tab
		fireEvent.dragStart(aiTabElement, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('ai-tab-1'),
			},
		});

		// Drag over file tab
		fireEvent.dragOver(fileTabElement, {
			dataTransfer: {
				dropEffect: '',
			},
		});

		// File tab should have ring visual
		expect(fileTabElement).toHaveClass('ring-2');
	});

	it('uses legacy onTabReorder when unifiedTabs is not provided', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onTabReorder={mockOnTabReorder}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				// No unifiedTabs provided - should fall back to legacy behavior
			/>
		);

		const tab1 = screen.getByText('AI Tab 1').closest('[data-tab-id]')!;
		const tab2 = screen.getByText('AI Tab 2').closest('[data-tab-id]')!;

		// Start dragging tab-1
		fireEvent.dragStart(tab1, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('ai-tab-1'),
			},
		});

		// Drop on tab-2
		fireEvent.drop(tab2, {
			dataTransfer: {
				getData: vi.fn().mockReturnValue('ai-tab-1'),
			},
		});

		// Should use legacy onTabReorder
		expect(mockOnTabReorder).toHaveBeenCalledWith(0, 1);
		// Should NOT call onUnifiedTabReorder
		expect(mockOnUnifiedTabReorder).not.toHaveBeenCalled();
	});

	it('shows Move to First/Last for file tabs when not at edges', async () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Hover over file1 (index 1, not first or last)
		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement);
			vi.advanceTimersByTime(450);
		});

		// Should show both move options
		expect(screen.getByText('Move to First Position')).toBeInTheDocument();
		expect(screen.getByText('Move to Last Position')).toBeInTheDocument();
	});

	it('hides Move to First for first tab', async () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Hover over AI Tab 1 (index 0, first tab)
		const aiTabElement = screen.getByText('AI Tab 1').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(aiTabElement);
			vi.advanceTimersByTime(450);
		});

		// Move to First should be hidden (not just disabled)
		expect(screen.queryByText('Move to First Position')).not.toBeInTheDocument();
		// Move to Last should be visible
		expect(screen.getByText('Move to Last Position')).toBeInTheDocument();
	});

	it('hides Move to Last for last tab', async () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Hover over file2 (index 3, last tab)
		const fileTabElement = screen.getByText('file2').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement);
			vi.advanceTimersByTime(450);
		});

		// Move to First should be visible
		expect(screen.getByText('Move to First Position')).toBeInTheDocument();
		// Move to Last should be hidden (not just disabled)
		expect(screen.queryByText('Move to Last Position')).not.toBeInTheDocument();
	});

	it('calls onUnifiedTabReorder when Move to First is clicked on file tab', async () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Hover over file1 (index 1)
		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement);
			vi.advanceTimersByTime(450);
		});

		// Click Move to First
		const moveButton = screen.getByText('Move to First Position');
		fireEvent.click(moveButton);

		// Dropped on the first chip: lands in its slot
		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('file-tab-1', 'ai-tab-1');
	});

	it('calls onUnifiedTabReorder when Move to Last is clicked on file tab', async () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Hover over file1 (index 1)
		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(fileTabElement);
			vi.advanceTimersByTime(450);
		});

		// Click Move to Last
		const moveButton = screen.getByText('Move to Last Position');
		fireEvent.click(moveButton);

		// Dropped on the last chip: lands just past it
		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('file-tab-1', 'file-tab-2');
	});

	it('middle-click closes file tab', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		// Middle-click on file tab
		fireEvent.mouseDown(fileTabElement, { button: 1 });

		expect(mockOnFileTabClose).toHaveBeenCalledWith('file-tab-1');
	});

	it('left-click does NOT close file tab', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		// Left-click on file tab (button: 0)
		fireEvent.mouseDown(fileTabElement, { button: 0 });

		// Should NOT close the tab
		expect(mockOnFileTabClose).not.toHaveBeenCalled();
	});

	it('right-click does NOT close file tab', () => {
		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const fileTabElement = screen.getByText('file1').closest('[data-tab-id]')!;

		// Right-click on file tab (button: 2)
		fireEvent.mouseDown(fileTabElement, { button: 2 });

		// Should NOT close the tab
		expect(mockOnFileTabClose).not.toHaveBeenCalled();
	});

	it('middle-click on AI tab still works in unified mode', () => {
		const mockOnAiTabClose = vi.fn();

		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={mockOnAiTabClose}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const aiTabElement = screen.getByText('AI Tab 1').closest('[data-tab-id]')!;

		// Middle-click on AI tab
		fireEvent.mouseDown(aiTabElement, { button: 1 });

		// Should call the AI tab close handler, not file tab close handler
		expect(mockOnAiTabClose).toHaveBeenCalledWith('ai-tab-1');
		expect(mockOnFileTabClose).not.toHaveBeenCalled();
	});

	it('calls onUnifiedTabReorder when Move to First is clicked on terminal tab', async () => {
		const terminalTab1 = {
			id: 'term-1',
			name: null,
			shellType: 'zsh',
			pid: 100,
			cwd: '/test',
			createdAt: Date.now(),
			state: 'idle' as const,
		};
		const terminalTab2 = {
			id: 'term-2',
			name: null,
			shellType: 'zsh',
			pid: 200,
			cwd: '/test',
			createdAt: Date.now() + 1,
			state: 'idle' as const,
		};

		const unifiedTabsWithTerminal = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab1 },
			{ type: 'terminal' as const, id: 'term-1', data: terminalTab1 },
			{ type: 'terminal' as const, id: 'term-2', data: terminalTab2 },
		];

		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabsWithTerminal}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onTerminalTabSelect={vi.fn()}
				onTerminalTabClose={vi.fn()}
			/>
		);

		// Hover over term-2 (index 2 - last tab, so Move to First should show)
		const termTabElement = screen.getByText('Terminal 2').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(termTabElement);
			vi.advanceTimersByTime(450);
		});

		// Click Move to First
		const moveButton = screen.getByText('Move to First Position');
		fireEvent.click(moveButton);

		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('term-2', 'ai-tab-1');
	});

	it('calls onUnifiedTabReorder when Move to Last is clicked on terminal tab', async () => {
		const terminalTab1 = {
			id: 'term-1',
			name: null,
			shellType: 'zsh',
			pid: 100,
			cwd: '/test',
			createdAt: Date.now(),
			state: 'idle' as const,
		};
		const terminalTab2 = {
			id: 'term-2',
			name: null,
			shellType: 'zsh',
			pid: 200,
			cwd: '/test',
			createdAt: Date.now() + 1,
			state: 'idle' as const,
		};

		const unifiedTabsWithTerminal = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab1 },
			{ type: 'terminal' as const, id: 'term-1', data: terminalTab1 },
			{ type: 'terminal' as const, id: 'term-2', data: terminalTab2 },
		];

		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				unifiedTabs={unifiedTabsWithTerminal}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onTerminalTabSelect={vi.fn()}
				onTerminalTabClose={vi.fn()}
			/>
		);

		// Hover over term-1 (index 1 - middle tab, so both should show)
		const termTabElement = screen.getByText('Terminal 1').closest('[data-tab-id]')!;

		await act(async () => {
			fireEvent.mouseEnter(termTabElement);
			vi.advanceTimersByTime(450);
		});

		// Click Move to Last
		const moveButton = screen.getByText('Move to Last Position');
		fireEvent.click(moveButton);

		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('term-1', 'term-2');
	});

	// Regression: when the user clicks back to an AI tab and then opens a 2nd
	// terminal, addTerminalTab inserts the new terminal directly after the AI
	// tab - which places it visually to the LEFT of the existing terminal.
	// "Terminal N" labels must follow creation order so the older terminal
	// stays "Terminal 1" and the new one becomes "Terminal 2".
	it('numbers terminal tabs by creation order, not visual position', () => {
		const olderTerminal = {
			id: 'term-older',
			name: null,
			shellType: 'zsh',
			pid: 100,
			cwd: '/test',
			createdAt: 1000,
			state: 'idle' as const,
		};
		const newerTerminal = {
			id: 'term-newer',
			name: null,
			shellType: 'zsh',
			pid: 200,
			cwd: '/test',
			createdAt: 2000,
			state: 'idle' as const,
		};

		// Newer terminal sits BEFORE the older terminal in visual order
		// (mirrors what addTerminalTab produces when an AI tab is active).
		const unifiedTabsReversed = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab1 },
			{ type: 'terminal' as const, id: 'term-newer', data: newerTerminal },
			{ type: 'terminal' as const, id: 'term-older', data: olderTerminal },
		];

		render(
			<TabBar
				tabs={aiTabs}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabsReversed}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onTerminalTabSelect={vi.fn()}
				onTerminalTabClose={vi.fn()}
			/>
		);

		expect(screen.getByText('Terminal 1').closest('[data-tab-id]')).toHaveAttribute(
			'data-tab-id',
			'term-older'
		);
		expect(screen.getByText('Terminal 2').closest('[data-tab-id]')).toHaveAttribute(
			'data-tab-id',
			'term-newer'
		);
	});
});

describe('Unified active tab styling consistency', () => {
	const mockOnTabSelect = vi.fn();
	const mockOnTabClose = vi.fn();
	const mockOnNewTab = vi.fn();
	const mockOnFileTabSelect = vi.fn();
	const mockOnFileTabClose = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('applies same active styling to both AI tabs and file tabs', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/test/example.tsx',
			name: 'example',
			extension: '.tsx',
			content: 'const Example = () => {};',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		// Test 1: Active AI tab styling
		const { rerender } = render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const activeAiTab = screen.getByText('AI Tab').closest('[data-tab-id]')!;
		expect(activeAiTab).toHaveStyle({ backgroundColor: mockTheme.colors.bgMain });
		expect(activeAiTab).toHaveStyle({ borderTopLeftRadius: '6px' });
		expect(activeAiTab).toHaveStyle({ borderTopRightRadius: '6px' });
		expect(activeAiTab).toHaveStyle({ marginBottom: '-1px' });
		expect(activeAiTab).toHaveStyle({ zIndex: '1' });

		// Test 2: Active file tab styling - switch active tab
		rerender(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-1"
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const activeFileTab = screen.getByText('example').closest('[data-tab-id]')!;
		// File tabs should have the same active styling as AI tabs
		expect(activeFileTab).toHaveStyle({ backgroundColor: mockTheme.colors.bgMain });
		expect(activeFileTab).toHaveStyle({ borderTopLeftRadius: '6px' });
		expect(activeFileTab).toHaveStyle({ borderTopRightRadius: '6px' });
		expect(activeFileTab).toHaveStyle({ marginBottom: '-1px' });
		expect(activeFileTab).toHaveStyle({ zIndex: '1' });
	});

	it('applies same inactive styling to both AI tabs and file tabs', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/test/example.tsx',
			name: 'example',
			extension: '.tsx',
			content: 'const Example = () => {};',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		// Render with AI tab active (file tab inactive)
		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const inactiveFileTab = screen.getByText('example').closest('[data-tab-id]') as HTMLElement;
		// Inactive file tab should NOT have the active background color (bright background)
		// It may be transparent or empty depending on how JSDOM handles it
		const bgColor = inactiveFileTab.style.backgroundColor;
		expect(bgColor === 'transparent' || bgColor === '').toBe(true);
		expect(inactiveFileTab).toHaveStyle({ marginBottom: '0' });
		expect(inactiveFileTab).toHaveStyle({ zIndex: '0' });
	});

	it('file tab displays extension badge with file extension text', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/test/example.tsx',
			name: 'example',
			extension: '.tsx',
			content: 'const Example = () => {};',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-1"
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// File tab should show extension badge (uppercase, without leading dot)
		const extensionBadge = screen.getByText('TSX');
		expect(extensionBadge).toBeInTheDocument();
		// Verify it has the uppercase and small badge styling
		expect(extensionBadge.className).toContain('uppercase');
	});
});

describe('File tab content and SSH support', () => {
	const mockOnTabSelect = vi.fn();
	const mockOnTabClose = vi.fn();
	const mockOnNewTab = vi.fn();
	const mockOnFileTabSelect = vi.fn();
	const mockOnFileTabClose = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('file tab stores content field', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileContent = '# Test Content\n\nThis is the file content stored on the tab.';
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/test/readme.md',
			name: 'readme',
			extension: '.md',
			content: fileContent, // Content is stored on the tab
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-1"
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Verify the file tab renders (content is used by MainPanel, not TabBar)
		expect(screen.getByText('readme')).toBeInTheDocument();
		// Verify the content is stored on the tab data
		expect(fileTab.content).toBe(fileContent);
	});

	it('file tab supports SSH remote ID', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/remote/project/src/main.ts',
			name: 'main',
			extension: '.ts',
			content: 'export const main = () => {}',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
			sshRemoteId: 'ssh-remote-123', // SSH remote ID for re-fetching
			isLoading: false,
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-1"
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Verify the file tab renders
		expect(screen.getByText('main')).toBeInTheDocument();
		// Verify SSH remote ID is stored
		expect(fileTab.sshRemoteId).toBe('ssh-remote-123');
		expect(fileTab.isLoading).toBe(false);
	});

	it('file tab can be in loading state for SSH files', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/remote/project/loading.ts',
			name: 'loading',
			extension: '.ts',
			content: '', // Empty while loading
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: 0, // Not yet loaded
			sshRemoteId: 'ssh-remote-456',
			isLoading: true, // Currently loading content
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-1"
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Tab still renders while loading
		expect(screen.getByText('loading')).toBeInTheDocument();
		// Verify loading state
		expect(fileTab.isLoading).toBe(true);
		expect(fileTab.content).toBe('');
	});

	it('file tab editContent takes precedence over content when set', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const originalContent = 'Original file content';
		const editedContent = 'Edited content not yet saved';
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/test/edited.md',
			name: 'edited',
			extension: '.md',
			content: originalContent,
			scrollTop: 100,
			searchQuery: 'search',
			editMode: true,
			editContent: editedContent, // Has unsaved edits
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: 'file-tab-1', data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-1"
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Tab renders
		expect(screen.getByText('edited')).toBeInTheDocument();
		// Verify both content fields exist (MainPanel uses editContent ?? content)
		expect(fileTab.content).toBe(originalContent);
		expect(fileTab.editContent).toBe(editedContent);
		expect(fileTab.editMode).toBe(true);
	});
});

// Extension badge styling tests for visual polish across themes
describe('Extension badge styling across themes', () => {
	const mockOnTabSelect = vi.fn();
	const mockOnTabClose = vi.fn();
	const mockOnNewTab = vi.fn();
	const mockOnFileTabSelect = vi.fn();
	const mockOnFileTabClose = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		Element.prototype.scrollTo = vi.fn();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// Light theme for testing contrast
	const lightTheme: Theme = {
		id: 'github-light',
		name: 'GitHub Light',
		mode: 'light',
		colors: {
			bgMain: '#ffffff',
			bgSidebar: '#f6f8fa',
			bgActivity: '#eff2f5',
			textMain: '#24292f',
			textDim: '#57606a',
			accent: '#0969da',
			border: '#d0d7de',
			error: '#cf222e',
			success: '#1a7f37',
			warning: '#9a6700',
		},
	};

	// Dark theme for comparison
	const darkTheme: Theme = {
		id: 'dracula',
		name: 'Dracula',
		mode: 'dark',
		colors: {
			bgMain: '#282a36',
			bgSidebar: '#21222c',
			bgActivity: '#343746',
			textMain: '#f8f8f2',
			textDim: '#6272a4',
			accent: '#bd93f9',
			border: '#44475a',
			error: '#ff5555',
			success: '#50fa7b',
			warning: '#ffb86c',
		},
	};

	const createFileTab = (extension: string): FilePreviewTab => ({
		id: `file-tab-${extension}`,
		path: `/test/file${extension}`,
		name: 'file',
		extension: extension,
		content: 'test content',
		scrollTop: 0,
		searchQuery: '',
		editMode: false,
		editContent: undefined,
		createdAt: Date.now(),
		lastModified: Date.now(),
	});

	it('renders extension badges for TypeScript files with appropriate styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.ts');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Extension badge should be rendered
		const badge = screen.getByText('TS');
		expect(badge).toBeInTheDocument();
		// Badge should have blue-ish background for TypeScript
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(59, 130, 246, 0.3)' });
	});

	it('renders extension badges for TypeScript files with light theme appropriate styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.tsx');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={lightTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// Extension badge should be rendered with light theme colors
		const badge = screen.getByText('TSX');
		expect(badge).toBeInTheDocument();
		// Badge should have darker blue for better contrast on light backgrounds
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(37, 99, 235, 0.15)' });
	});

	it('renders extension badges for Markdown files with dark theme styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.md');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('MD');
		expect(badge).toBeInTheDocument();
		// Green tones for Markdown/Docs
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(34, 197, 94, 0.3)' });
	});

	it('renders extension badges for JSON files with dark theme styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.json');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('JSON');
		expect(badge).toBeInTheDocument();
		// Yellow tones for JSON/Config
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(234, 179, 8, 0.3)' });
	});

	it('renders extension badges for CSS files with dark theme styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.css');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('CSS');
		expect(badge).toBeInTheDocument();
		// Purple tones for CSS/Styles
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(168, 85, 247, 0.3)' });
	});

	it('renders extension badges for HTML files with dark theme styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.html');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('HTML');
		expect(badge).toBeInTheDocument();
		// Orange tones for HTML/Templates
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(249, 115, 22, 0.3)' });
	});

	it('renders extension badges for Python files with dark theme styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.py');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('PY');
		expect(badge).toBeInTheDocument();
		// Teal/cyan tones for Python
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(20, 184, 166, 0.3)' });
	});

	it('renders extension badges for Rust files with dark theme styling', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.rs');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('RS');
		expect(badge).toBeInTheDocument();
		// Rust/red-orange tones for Rust
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(239, 68, 68, 0.3)' });
	});

	it('renders extension badges for unknown files using theme border color', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.xyz');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		const badge = screen.getByText('XYZ');
		expect(badge).toBeInTheDocument();
		// Unknown extensions use accent-derived color for visibility
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(189, 147, 249, 0.3)' });
	});

	it('lets inactive file tab names grow to fit, truncating only when crowded', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab: FilePreviewTab = {
			id: 'file-tab-1',
			path: '/test/very-long-filename-that-should-be-truncated.ts',
			name: 'very-long-filename-that-should-be-truncated',
			extension: '.ts',
			content: 'test',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now(),
			lastModified: Date.now(),
		};

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1" // AI tab active, file tab inactive
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
			/>
		);

		// File tab name span shows the full name, no truncation and no width cap
		const fileNameSpan = screen.getByText('very-long-filename-that-should-be-truncated');
		expect(fileNameSpan).toHaveClass('whitespace-nowrap');
		expect(fileNameSpan).not.toHaveClass('truncate');
		expect(fileNameSpan).not.toHaveClass('max-w-[120px]');
	});
});

describe('File tab extension badge colorblind mode', () => {
	const mockOnTabSelect = vi.fn();
	const mockOnTabClose = vi.fn();
	const mockOnNewTab = vi.fn();
	const mockOnFileTabSelect = vi.fn();
	const mockOnFileTabClose = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
	});

	// Light theme for testing contrast
	const lightTheme: Theme = {
		id: 'github-light',
		name: 'GitHub Light',
		mode: 'light',
		colors: {
			bgMain: '#ffffff',
			bgSidebar: '#f6f8fa',
			bgActivity: '#eff2f5',
			textMain: '#24292f',
			textDim: '#57606a',
			accent: '#0969da',
			border: '#d0d7de',
			error: '#cf222e',
			success: '#1a7f37',
			warning: '#9a6700',
		},
	};

	// Dark theme for comparison
	const darkTheme: Theme = {
		id: 'dracula',
		name: 'Dracula',
		mode: 'dark',
		colors: {
			bgMain: '#282a36',
			bgSidebar: '#21222c',
			bgActivity: '#343746',
			textMain: '#f8f8f2',
			textDim: '#6272a4',
			accent: '#bd93f9',
			border: '#44475a',
			error: '#ff5555',
			success: '#50fa7b',
			warning: '#ffb86c',
		},
	};

	const createTab = (overrides: Partial<AITab> = {}): AITab => ({
		id: 'test-tab',
		name: '',
		agentSessionId: 'abc12345-def6-7890',
		logs: [],
		...overrides,
	});

	const createFileTab = (extension: string): FilePreviewTab => ({
		id: `file-tab-${extension}`,
		path: `/test/example${extension}`,
		name: 'example',
		extension: extension,
		content: 'test content',
		scrollTop: 0,
		searchQuery: '',
		editMode: false,
		editContent: undefined,
		createdAt: Date.now(),
		lastModified: Date.now(),
	});

	it('renders colorblind-safe colors for TypeScript files in dark mode', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.ts');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('TS');
		expect(badge).toBeInTheDocument();
		// Strong Blue (#0077BB) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(0, 119, 187, 0.35)' });
	});

	it('renders colorblind-safe colors for TypeScript files in light mode', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.tsx');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={lightTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('TSX');
		expect(badge).toBeInTheDocument();
		// Strong Blue (#0077BB) lighter for light theme
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(0, 119, 187, 0.18)' });
	});

	it('renders colorblind-safe colors for Markdown files (teal)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.md');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('MD');
		expect(badge).toBeInTheDocument();
		// Teal (#009988) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(0, 153, 136, 0.35)' });
	});

	it('renders colorblind-safe colors for JSON/Config files (orange)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.json');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('JSON');
		expect(badge).toBeInTheDocument();
		// Orange (#EE7733) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(238, 119, 51, 0.35)' });
	});

	it('renders colorblind-safe colors for CSS files (purple)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.css');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('CSS');
		expect(badge).toBeInTheDocument();
		// Purple (#AA4499) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(170, 68, 153, 0.35)' });
	});

	it('renders colorblind-safe colors for HTML files (vermillion)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.html');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('HTML');
		expect(badge).toBeInTheDocument();
		// Vermillion (#CC3311) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(204, 51, 17, 0.35)' });
	});

	it('renders colorblind-safe colors for Python files (cyan)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.py');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('PY');
		expect(badge).toBeInTheDocument();
		// Cyan (#33BBEE) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(51, 187, 238, 0.35)' });
	});

	it('renders colorblind-safe colors for Rust files (magenta)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.rs');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('RS');
		expect(badge).toBeInTheDocument();
		// Magenta (#EE3377) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(238, 51, 119, 0.35)' });
	});

	it('renders colorblind-safe colors for Go files (blue-green)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.go');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('GO');
		expect(badge).toBeInTheDocument();
		// Blue-Green (#44AA99) from Wong's colorblind-safe palette
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(68, 170, 153, 0.35)' });
	});

	it('renders colorblind-safe colors for Shell scripts (gray)', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.sh');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('SH');
		expect(badge).toBeInTheDocument();
		// Gray for shell scripts (distinguishable by luminance)
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(150, 150, 150, 0.35)' });
	});

	it('falls back to theme colors for unknown extensions in colorblind mode', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab' });
		const fileTab = createFileTab('.xyz');

		const unifiedTabs = [
			{ type: 'ai' as const, id: 'ai-tab-1', data: aiTab },
			{ type: 'file' as const, id: fileTab.id, data: fileTab },
		];

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={darkTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				colorBlindMode={true}
			/>
		);

		const badge = screen.getByText('XYZ');
		expect(badge).toBeInTheDocument();
		// Colorblind mode also uses accent-derived fallback for unknown extensions
		expect(badge).toHaveStyle({ backgroundColor: 'rgba(189, 147, 249, 0.3)' });
	});
});

describe('Performance: Many file tabs (10+)', () => {
	const mockOnTabSelect = vi.fn();
	const mockOnTabClose = vi.fn();
	const mockOnNewTab = vi.fn();
	const mockOnFileTabSelect = vi.fn();
	const mockOnFileTabClose = vi.fn();
	const mockOnUnifiedTabReorder = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		Element.prototype.scrollTo = vi.fn();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// Helper to create many file tabs
	const createManyFileTabs = (count: number): FilePreviewTab[] =>
		Array.from({ length: count }, (_, i) => ({
			id: `file-tab-${i}`,
			path: `/path/to/files/file-${i}.ts`,
			name: `file-${i}`,
			extension: '.ts',
			content: `// Content for file ${i}\nconst x${i} = ${i};`,
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now() + i,
			lastModified: Date.now() + i,
		}));

	// Helper to create unified tabs from file tabs
	const createUnifiedTabsFromFiles = (
		fileTabs: FilePreviewTab[],
		aiTab: AITab
	): Array<{ type: 'ai' | 'file'; id: string; data: AITab | FilePreviewTab }> => [
		{ type: 'ai' as const, id: aiTab.id, data: aiTab },
		...fileTabs.map((ft) => ({ type: 'file' as const, id: ft.id, data: ft })),
	];

	it('renders 15 file tabs without performance issues', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab', agentSessionId: 'sess-1' });
		const fileTabs = createManyFileTabs(15);
		const unifiedTabs = createUnifiedTabsFromFiles(fileTabs, aiTab);

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		// All 15 file tabs should be rendered
		expect(screen.getByText('file-0')).toBeInTheDocument();
		expect(screen.getByText('file-7')).toBeInTheDocument();
		expect(screen.getByText('file-14')).toBeInTheDocument();

		// All extension badges should be present (uppercase, no leading dot)
		const tsBadges = screen.getAllByText('TS');
		expect(tsBadges.length).toBe(15);
	});

	it('renders 30 file tabs with mixed AI tabs', () => {
		const aiTab1 = createTab({ id: 'ai-tab-1', name: 'AI Tab 1', agentSessionId: 'sess-1' });
		const aiTab2 = createTab({ id: 'ai-tab-2', name: 'AI Tab 2', agentSessionId: 'sess-2' });
		const fileTabs = createManyFileTabs(30);

		// Interleave AI tabs with file tabs
		const unifiedTabs = [
			{ type: 'ai' as const, id: aiTab1.id, data: aiTab1 },
			...fileTabs.slice(0, 15).map((ft) => ({ type: 'file' as const, id: ft.id, data: ft })),
			{ type: 'ai' as const, id: aiTab2.id, data: aiTab2 },
			...fileTabs.slice(15).map((ft) => ({ type: 'file' as const, id: ft.id, data: ft })),
		];

		render(
			<TabBar
				tabs={[aiTab1, aiTab2]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		// AI tabs should be present
		expect(screen.getByText('AI Tab 1')).toBeInTheDocument();
		expect(screen.getByText('AI Tab 2')).toBeInTheDocument();

		// File tabs from both groups should be present
		expect(screen.getByText('file-0')).toBeInTheDocument();
		expect(screen.getByText('file-14')).toBeInTheDocument();
		expect(screen.getByText('file-15')).toBeInTheDocument();
		expect(screen.getByText('file-29')).toBeInTheDocument();
	});

	it('selects file tab correctly among many tabs', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab', agentSessionId: 'sess-1' });
		const fileTabs = createManyFileTabs(20);
		const unifiedTabs = createUnifiedTabsFromFiles(fileTabs, aiTab);

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		// Click on file-10
		const fileTab10 = screen.getByText('file-10').closest('[data-tab-id]')!;
		fireEvent.click(fileTab10);

		expect(mockOnFileTabSelect).toHaveBeenCalledWith('file-tab-10');
	});

	it('closes file tab correctly among many tabs', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab', agentSessionId: 'sess-1' });
		const fileTabs = createManyFileTabs(20);
		const unifiedTabs = createUnifiedTabsFromFiles(fileTabs, aiTab);

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-5" // Make file-5 active to show close button
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		// The close button should be visible on the active file tab
		const fileTab5 = screen.getByText('file-5').closest('[data-tab-id]')!;
		const closeButton = fileTab5.querySelector('button[title^="Close tab"]');
		expect(closeButton).toBeInTheDocument();

		fireEvent.click(closeButton!);
		expect(mockOnFileTabClose).toHaveBeenCalledWith('file-tab-5');
	});

	it('supports drag and drop reorder with many file tabs', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab', agentSessionId: 'sess-1' });
		const fileTabs = createManyFileTabs(15);
		const unifiedTabs = createUnifiedTabsFromFiles(fileTabs, aiTab);

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		const fileTab2 = screen.getByText('file-2').closest('[data-tab-id]')!;
		const fileTab10 = screen.getByText('file-10').closest('[data-tab-id]')!;

		// Start dragging file-tab-2
		fireEvent.dragStart(fileTab2, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('file-tab-2'),
			},
		});

		// Drop on file-tab-10
		fireEvent.drop(fileTab10, {
			dataTransfer: {
				getData: vi.fn().mockReturnValue('file-tab-2'),
			},
		});

		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('file-tab-2', 'file-tab-10');
	});

	it('renders file tabs with different extensions correctly', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab', agentSessionId: 'sess-1' });
		const extensions = [
			'.ts',
			'.tsx',
			'.js',
			'.json',
			'.md',
			'.css',
			'.html',
			'.py',
			'.rs',
			'.go',
			'.sh',
		];
		const fileTabs: FilePreviewTab[] = extensions.map((ext, i) => ({
			id: `file-tab-${i}`,
			path: `/path/to/files/file-${i}${ext}`,
			name: `file-${i}`,
			extension: ext,
			content: `// Content`,
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			editContent: undefined,
			createdAt: Date.now() + i,
			lastModified: Date.now() + i,
		}));

		const unifiedTabs = createUnifiedTabsFromFiles(fileTabs, aiTab);

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId={null}
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		// All extension badges should be rendered (uppercase, no leading dot)
		extensions.forEach((ext) => {
			// Strip leading dot and convert to uppercase (e.g., '.ts' -> 'TS')
			const badgeText = ext.replace(/^\./, '').toUpperCase();
			expect(screen.getByText(badgeText)).toBeInTheDocument();
		});
	});

	it('maintains active tab styling among many tabs', () => {
		const aiTab = createTab({ id: 'ai-tab-1', name: 'AI Tab', agentSessionId: 'sess-1' });
		const fileTabs = createManyFileTabs(20);
		const unifiedTabs = createUnifiedTabsFromFiles(fileTabs, aiTab);

		render(
			<TabBar
				tabs={[aiTab]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={mockOnTabSelect}
				onTabClose={mockOnTabClose}
				onNewTab={mockOnNewTab}
				unifiedTabs={unifiedTabs}
				activeFileTabId="file-tab-10" // file-10 is active
				onFileTabSelect={mockOnFileTabSelect}
				onFileTabClose={mockOnFileTabClose}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
			/>
		);

		// Active file tab should have main background color (non-transparent)
		const activeFileTab = screen.getByText('file-10').closest('[data-tab-id]')!;
		expect(activeFileTab).toHaveStyle({ backgroundColor: mockTheme.colors.bgMain });

		// Active file tab should also have the bottom margin adjustment (active styling)
		expect(activeFileTab).toHaveStyle({ marginBottom: '-1px' });

		// Inactive file tab should NOT have the active margin adjustment
		const inactiveFileTab = screen.getByText('file-5').closest('[data-tab-id]')!;
		expect(inactiveFileTab).toHaveStyle({ marginBottom: '0' });
	});
});

// A tiled group is ONE unified tab, so its chip must drag and reorder exactly like
// an AI / file / terminal / browser chip. It previously rendered with no drag props
// at all, so a group was the only tab type the user could not move in the strip.
describe('Group tab chip drag and drop', () => {
	const mockOnUnifiedTabReorder = vi.fn();
	const mockOnGroupSelect = vi.fn();
	const mockOnGroupRename = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		Element.prototype.scrollTo = vi.fn();
	});

	const aiTabA = createTab({ id: 'ai-tab-1', name: 'AI Tab 1' });
	const aiTabB = createTab({ id: 'ai-tab-2', name: 'AI Tab 2' });

	const group = {
		id: 'group-1',
		name: 'Group: Terminal 1',
		focusedPaneId: 'leaf-1',
		createdAt: Date.now(),
		layout: {
			kind: 'split' as const,
			id: 'split-1',
			direction: 'row' as const,
			sizes: [0.5, 0.5],
			children: [
				{ kind: 'leaf' as const, id: 'leaf-1', tab: { type: 'terminal' as const, id: 'term-1' } },
				{ kind: 'leaf' as const, id: 'leaf-2', tab: { type: 'ai' as const, id: 'ai-hidden' } },
			],
		},
	};

	// Order: AI Tab 1, <group>, AI Tab 2
	const unifiedTabs = [
		{ type: 'ai' as const, id: 'ai-tab-1', data: aiTabA },
		{ type: 'group' as const, id: 'group-1', data: group },
		{ type: 'ai' as const, id: 'ai-tab-2', data: aiTabB },
	];

	function renderWithGroup() {
		return render(
			<TabBar
				tabs={[aiTabA, aiTabB]}
				activeTabId="ai-tab-1"
				theme={mockTheme}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				unifiedTabs={unifiedTabs as never}
				onUnifiedTabReorder={mockOnUnifiedTabReorder}
				onGroupSelect={mockOnGroupSelect}
				onGroupRename={mockOnGroupRename}
			/>
		);
	}

	// Query by id, not by label text: the inline rename flow swaps the name span
	// for an <input>, so a text lookup would stop resolving mid-test.
	function groupChip() {
		return document.querySelector('[data-tab-id="group-1"]')!;
	}

	it('marks the group chip draggable', () => {
		renderWithGroup();

		expect(groupChip()).toHaveAttribute('draggable', 'true');
	});

	it('keeps chips draggable for a mouse but not under a finger, on any device', () => {
		// The gate used to be the PRIMARY pointer, so an iPad with a trackpad could
		// not reorder and a touchscreen laptop let a held finger start a drag.
		renderWithGroup();
		const aiChip = document.querySelector('[data-tab-id="ai-tab-1"]')!;
		expect(aiChip).toHaveAttribute('draggable', 'true');

		fireEvent.pointerDown(aiChip, { pointerType: 'touch' });
		expect(aiChip).toHaveAttribute('draggable', 'false');

		fireEvent.pointerDown(aiChip, { pointerType: 'mouse' });
		expect(aiChip).toHaveAttribute('draggable', 'true');
	});

	it('sets the group id as the drag payload on drag start', () => {
		renderWithGroup();

		const dataTransfer = {
			effectAllowed: '',
			setData: vi.fn(),
			getData: vi.fn().mockReturnValue('group-1'),
		};
		fireEvent.dragStart(groupChip(), { dataTransfer });

		expect(dataTransfer.effectAllowed).toBe('move');
		expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'group-1');
	});

	it('does NOT write a tile payload for a group (a group cannot nest in a group)', () => {
		renderWithGroup();

		const dataTransfer = {
			effectAllowed: '',
			setData: vi.fn(),
			getData: vi.fn().mockReturnValue('group-1'),
		};
		fireEvent.dragStart(groupChip(), { dataTransfer });

		// text/plain (reorder) is the ONLY format written for a group.
		expect(dataTransfer.setData).toHaveBeenCalledTimes(1);
		expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'group-1');
	});

	it('reorders the group when dropped on another tab chip', () => {
		renderWithGroup();

		const targetTab = screen.getByText('AI Tab 2').closest('[data-tab-id]')!;

		fireEvent.dragStart(groupChip(), {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('group-1'),
			},
		});
		fireEvent.drop(targetTab, {
			dataTransfer: { getData: vi.fn().mockReturnValue('group-1') },
		});

		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('group-1', 'ai-tab-2');
	});

	it('accepts another tab dropped onto the group chip and reorders it', () => {
		renderWithGroup();

		const sourceTab = screen.getByText('AI Tab 1').closest('[data-tab-id]')!;

		fireEvent.dragStart(sourceTab, {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('ai-tab-1'),
			},
		});
		fireEvent.drop(groupChip(), {
			dataTransfer: { getData: vi.fn().mockReturnValue('ai-tab-1') },
		});

		// ai-tab-1 moves to the group's slot
		expect(mockOnUnifiedTabReorder).toHaveBeenCalledWith('ai-tab-1', 'group-1');
	});

	it('sets dropEffect on drag over so the chip is a valid drop target', () => {
		renderWithGroup();

		const dataTransfer = { dropEffect: '' };
		fireEvent.dragOver(groupChip(), { dataTransfer });

		expect(dataTransfer.dropEffect).toBe('move');
	});

	it('does not reorder when the group is dropped on itself', () => {
		renderWithGroup();

		fireEvent.dragStart(groupChip(), {
			dataTransfer: {
				effectAllowed: '',
				setData: vi.fn(),
				getData: vi.fn().mockReturnValue('group-1'),
			},
		});
		fireEvent.drop(groupChip(), {
			dataTransfer: { getData: vi.fn().mockReturnValue('group-1') },
		});

		expect(mockOnUnifiedTabReorder).not.toHaveBeenCalled();
	});

	it('suppresses dragging while the chip is being renamed inline', () => {
		renderWithGroup();

		// Double-click opens the inline rename input; a native drag would otherwise
		// hijack text selection inside it.
		fireEvent.doubleClick(groupChip());

		expect(groupChip()).toHaveAttribute('draggable', 'false');
	});
});
