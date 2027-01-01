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
import type { AITab } from '../../../../renderer/types';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';
import type { AITab, Session } from '../../../../renderer/types';
import { getShortcutKeys } from '../../../helpers/shortcutKeys';

const layout = vi.hoisted(() => ({ phone: false }));
vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<object>()),
	usePhoneLayout: () => layout.phone,
}));

function renderHeader(
	name: string,
	options: { tab?: Partial<AITab>; session?: Partial<Session>; contextWindow?: number } = {}
) {
	const tab = createMockAITab({ id: 'tab-name', ...options.tab });
	const session = createMockSession({
		...options.session,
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
				activeTabContextWindow={options.contextWindow ?? 200_000}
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

describe('MainPanelHeader usage of an ACP agent', () => {
	const usageStats = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0,
		contextWindow: 0,
	};
	const chip = () => screen.queryByTestId('header-context-not-reported');

	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it('says that the context use is missing once a turn is over, and only for ACP', () => {
		const tab = { agentSessionId: 'acp-1', state: 'idle' as const, usageStats };
		const acp = { toolType: 'acp' as const };
		const { unmount } = renderHeader('rc', { tab, session: acp, contextWindow: 0 });
		expect(chip()).toHaveTextContent('Context not reported');
		expect(screen.queryByTestId('header-context-widget')).toBeNull();
		unmount();

		for (const options of [
			{ tab: { ...tab, state: 'busy' as const }, session: acp },
			{ tab: { ...tab, agentSessionId: null }, session: acp },
			{ tab, session: { toolType: 'codex' as const } },
		]) {
			const view = renderHeader('rc', { ...options, contextWindow: 0 });
			expect(chip()).toBeNull();
			view.unmount();
		}
	});

	it('shows no zero for tokens and cost in the context details', () => {
		renderHeader('rc', {
			tab: { agentSessionId: 'acp-1', usageStats: { ...usageStats, contextWindow: 1000 } },
			session: { toolType: 'acp' },
			contextWindow: 1000,
		});
		fireEvent.mouseEnter(screen.getByTestId('header-context-widget'));
		// Input, output, cache read, cache write and cost.
		expect(screen.getAllByText('Not reported')).toHaveLength(5);
	});
});

describe('MainPanelHeader context sheet on a phone', () => {
	const { encoreFeatures } = useSettingsStore.getState();

	beforeEach(() => {
		useSettingsStore.setState({ encoreFeatures: { ...encoreFeatures, studio: true } });
		layout.phone = true;
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures });
		layout.phone = false;
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it.each([
		['codex', { inputCacheWriteTokens: 300 }, 1000],
		['claude-code', {}, 700],
	])('shows the input a %s tab reported', (_provider, writes, expected) => {
		const { container } = renderHeader('rc', {
			tab: {
				usageStats: {
					inputTokens: 700,
					outputTokens: 50,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 300,
					...writes,
					totalCostUsd: 0,
					contextWindow: 200_000,
				},
			},
		});
		fireEvent.click(container.querySelector('[data-studio-mobile-context]')!);

		expect(screen.getByText('Input tokens').parentElement?.textContent).toBe(
			`Input tokens${expected.toLocaleString()}`
		);
	});
});
