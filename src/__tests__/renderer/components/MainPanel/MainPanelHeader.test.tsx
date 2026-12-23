// @vitest-environment jsdom
/**
 * Layout regression for the Main Panel header's agent name.
 *
 * The name span once carried `min-w-[6rem]` plus `sm:`/`xl:` max-width caps.
 * The floor padded a short name ("rc") out to 96px and left a wide gap before
 * the LOCAL / branch pills; the caps cut a long name that had room to spare.
 * jsdom does no layout, so the guard is the class list: the span must size to
 * its own text and leave clamping to flex (`truncate`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { MainPanelHeader } from '../../../../renderer/components/MainPanel/MainPanelHeader';
import { GitStatusProvider } from '../../../../renderer/contexts/GitStatusContext';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../../renderer/stores/uiStore';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';
import { getShortcutKeys } from '../../../helpers/shortcutKeys';

function renderHeader(name: string) {
	const tab = createMockAITab({ id: 'tab-name' });
	const session = createMockSession({
		id: 'sess-name',
		name,
		inputMode: 'ai',
		aiTabs: [tab],
		activeTabId: tab.id,
	});
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

	return render(
		<GitStatusProvider sessions={[]} activeSessionId={session.id}>
			<MainPanelHeader
				activeSession={session}
				activeTab={tab}
				theme={mockTheme}
				gitInfo={null}
				activeTabContextWindow={200_000}
				activeTabContextTokens={0}
				activeTabContextUsage={0}
				isCurrentSessionAutoMode={false}
				isCurrentSessionStopping={false}
				currentSessionBatchState={null}
				isWorktreeChild={false}
				activeFileTabId={null}
				refreshGitStatus={vi.fn(async () => {})}
				handleViewGitDiff={vi.fn(async () => {})}
				getContextColor={() => mockTheme.colors.accent}
				setAgentSessionsOpen={vi.fn()}
				setMemoryViewerOpen={vi.fn()}
				setActiveAgentSessionId={vi.fn()}
				hasCapability={() => true}
			/>
		</GitStatusProvider>
	);
}

describe('MainPanelHeader agent name', () => {
	let prevShowAgentName: boolean;

	beforeEach(() => {
		prevShowAgentName = useSettingsStore.getState().showAgentName;
		useSettingsStore.setState({ showAgentName: true });
	});

	afterEach(() => {
		useSettingsStore.setState({ showAgentName: prevShowAgentName });
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it('sizes a short name to its own text: no width floor, no hard cap', () => {
		const { container } = renderHeader('rc');
		const name = container.querySelector('.header-session-name') as HTMLElement;

		expect(name).not.toBeNull();
		expect(name.textContent).toBe('rc');
		// `truncate` lets flex shrink the name when the pills need the room.
		expect(name.classList.contains('truncate')).toBe(true);
		const widthClasses = [...name.classList].filter((c) => /(^|:)(min|max)-w-/.test(c));
		expect(widthClasses).toEqual([]);
	});
});

describe('MainPanelHeader button shortcuts', () => {
	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it.each([
		['Agent Sessions', 'agentSessions'],
		['Show right panel', 'toggleRightPanel'],
	])('draws the %s shortcut as key caps on hover and drops it on click', (name, shortcutId) => {
		useUIStore.setState({ rightPanelOpen: false });
		renderHeader('rc');
		const button = screen.getByLabelText(name);
		expect(button).not.toHaveAttribute('title');

		fireEvent.mouseEnter(button.parentElement!);
		const tooltip = screen.getByRole('tooltip');
		expect(tooltip).toHaveTextContent(name);
		const { keys } = useSettingsStore.getState().shortcuts[shortcutId];
		expect(getShortcutKeys(keys, tooltip).querySelectorAll('kbd')).toHaveLength(keys.length);

		fireEvent.click(button);
		expect(screen.queryByRole('tooltip')).toBeNull();
	});
});
