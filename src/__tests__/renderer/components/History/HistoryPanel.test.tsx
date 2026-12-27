import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoryFilterToggle } from '../../../../renderer/components/History/HistoryFilterToggle';
import { getPillColor } from '../../../../renderer/components/History/historyConstants';
import {
	HistoryPanel,
	type HistoryPanelHandle,
} from '../../../../renderer/components/HistoryPanel';
import { usePeerMirrorStore } from '../../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { HistoryEntry } from '../../../../renderer/types';
import {
	AA_CONTRAST,
	contrastRatio,
	cssColorToHex,
	hexToRgb,
} from '../../../../shared/colorContrast';
import { ALL_HISTORY_ENTRY_TYPES } from '../../../../shared/history';
import { THEMES } from '../../../../shared/themes';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../../shared/maestro-lib/client/peer-mirror';
import { resetStores } from '../../../helpers';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';

describe('History type filters', () => {
	afterEach(cleanup);

	it('keeps every entry type readable on its own fill even over a selected row', () => {
		for (const theme of Object.values(THEMES)) {
			for (const type of ALL_HISTORY_ENTRY_TYPES) {
				const { bg, text } = getPillColor(type, theme);
				const label = `${theme.id} ${type}`;
				// contrastRatio treats unparseable colors as passing, including alpha hex.
				expect(hexToRgb(bg), label).not.toBeNull();
				expect(hexToRgb(text), label).not.toBeNull();
				expect(contrastRatio(text, bg), label).toBeGreaterThanOrEqual(AA_CONTRAST);
			}
		}
	});

	it('reports an excluded type as unpressed and lets the user restore it', () => {
		const onToggleFilter = vi.fn();
		const props = { theme: mockTheme, onToggleFilter };
		const { getByRole, rerender } = render(
			<HistoryFilterToggle {...props} activeFilters={new Set(['USER'])} />
		);
		fireEvent.click(getByRole('button', { name: 'AGENT', pressed: false }));
		expect(onToggleFilter).toHaveBeenCalledWith('AGENT');
		rerender(<HistoryFilterToggle {...props} activeFilters={new Set(['USER', 'AGENT'])} />);
		expect(getByRole('button', { name: 'AGENT', pressed: true })).toBeEnabled();
	});
});

describe('History panel navigation', () => {
	const originalMaestro = window.maestro;

	afterEach(() => {
		cleanup();
		window.maestro = originalMaestro;
		resetStores(usePeerMirrorStore, useSessionStore, useSettingsStore);
	});

	it('keeps the action to clear an empty time range readable and reloads all time', async () => {
		const session = createMockSession();
		const source = {
			getPage: vi.fn(async () => ({ entries: [], total: 0, hasMore: false })),
			getGraphData: async () => ({ buckets: [], earliestTimestamp: 0, latestTimestamp: 0 }),
			getOffsetForTimestamp: async () => 0,
			subscribe: () => () => {},
		};
		const get = vi
			.spyOn(window.maestro.settings, 'get')
			.mockImplementation(async (key) =>
				key === `historyGraphLookback:${session.id}` ? 24 : undefined
			);
		try {
			const panel = (theme: typeof mockTheme) => (
				<HistoryPanel session={session} theme={theme} source={source} />
			);
			const view = render(panel(mockTheme));
			const action = await view.findByRole('button', { name: 'Show all time' });
			for (const theme of Object.values(THEMES)) {
				view.rerender(panel(theme));
				const color = cssColorToHex(getComputedStyle(action).color);
				expect(color, theme.id).not.toBeNull();
				expect(contrastRatio(color!, theme.colors.bgSidebar), theme.id).toBeGreaterThanOrEqual(
					AA_CONTRAST
				);
			}
			await act(async () => fireEvent.click(action));
			expect(source.getPage).toHaveBeenLastCalledWith(
				expect.objectContaining({ lookbackHours: null })
			);
			expect(action).not.toBeInTheDocument();
		} finally {
			get.mockRestore();
		}
	});

	it.each([
		{ scenario: 'the panel closes', nextSelection: 'closed' },
		{ scenario: 'another retained tab is selected', nextSelection: 'other' },
		{ scenario: 'the same retained tab is selected again', nextSelection: 'same' },
	])('keeps focus consistent when $scenario', async ({ nextSelection }) => {
		const remoteId = 'r-build';
		const agentId = 'host-agent';
		const entries: HistoryEntry[] = ['a', 'b'].map((id, index) => ({
			id,
			type: 'USER',
			timestamp: Date.now() - index,
			summary: `History ${id}`,
			projectPath: '/project',
			sessionId: agentId,
			agentSessionId: `native-${id}`,
		}));
		const station = createMockSession({
			id: 'station-row',
			toolType: 'claude-code',
			liftedTo: { peer: 'build', agentId, at: 1, stationRemoteId: remoteId },
			activeTabId: 'original',
			aiTabs: [createMockAITab({ id: 'original' })],
			unifiedClosedTabHistory: entries.map((entry, index) => ({
				type: 'ai',
				tab: createMockAITab({
					id: `tab-${entry.id}`,
					agentSessionId: entry.agentSessionId,
					inputValue: `Draft ${entry.id}`,
				}),
				closedAt: entry.timestamp,
				unifiedIndex: index + 1,
			})),
		});
		const { peer } = replacePeerAgents(
			createMirroredPeer({ remoteId, peerId: 'build', name: 'Build' }),
			[{ id: agentId, name: 'Builder', toolType: 'claude-code', aiTabs: [{ id: 'original' }] }],
			[],
			1
		);
		useSettingsStore.setState({ federationHostedAgents: true });
		useSessionStore.setState({ sessions: [station], activeSessionId: station.id });
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);

		const reply = Promise.withResolvers<unknown>();
		let hostReopenedA = false;
		const dispatch = vi.fn(async (_address, _agent, action) => {
			if (action.kind === 'closed-tabs') {
				return {
					ok: true,
					result: {
						kind: 'closed-tabs',
						closedTabs: entries
							.filter((entry) => !(entry.id === 'a' && hostReopenedA))
							.map((entry) => ({
								tabId: `tab-${entry.id}`,
								type: 'ai',
								agentSessionId: entry.agentSessionId,
								closedAt: entry.timestamp,
							})),
					},
				};
			}
			if (action.tabId === 'tab-a') {
				hostReopenedA = true;
				return reply.promise;
			}
			return { ok: true, result: { kind: 'reopen-tab', tabId: 'tab-b' } };
		});
		window.maestro = {
			...window.maestro,
			federation: {
				act: dispatch,
				historyPage: vi.fn(async () => ({ entries, total: entries.length, hasMore: false })),
				historyGraph: vi.fn(async () => ({
					buckets: [],
					earliestTimestamp: 0,
					latestTimestamp: 0,
				})),
			},
		} as typeof window.maestro;
		const ref = createRef<HistoryPanelHandle>();
		const localResume = vi.fn();
		const view = render(
			<HistoryPanel
				ref={ref}
				session={station}
				theme={mockTheme}
				onOpenSessionAsTab={localResume}
			/>
		);
		await act(async () => {});
		act(() => ref.current?.focus());
		const list = document.activeElement!;
		await act(async () => {
			fireEvent.keyDown(list, { key: 'Enter', ctrlKey: true });
		});
		expect(dispatch).toHaveBeenLastCalledWith({ remoteId }, agentId, {
			kind: 'reopen-tab',
			tabId: 'tab-a',
		});

		const current = () => useSessionStore.getState().sessions[0];
		let focusedTab = 'original';
		if (nextSelection === 'closed') {
			view.rerender(<div>Files</div>);
		} else if (nextSelection === 'other') {
			fireEvent.keyDown(list, { key: 'ArrowDown' });
			await act(async () => fireEvent.keyDown(list, { key: 'Enter', ctrlKey: true }));
			expect(dispatch).toHaveBeenLastCalledWith({ remoteId }, agentId, {
				kind: 'reopen-tab',
				tabId: 'tab-b',
			});
			focusedTab = 'tab-b';
			expect(current().activeTabId).toBe(focusedTab);
		} else {
			await act(async () => fireEvent.keyDown(list, { key: 'Enter', ctrlKey: true }));
			expect(current().activeTabId).toBe('original');
			focusedTab = 'tab-a';
		}
		await act(async () => {
			reply.resolve({ ok: true, result: { kind: 'reopen-tab', tabId: 'tab-a' } });
		});
		expect(useSessionStore.getState().activeSessionId).toBe(station.id);
		expect(current().activeTabId).toBe(focusedTab);
		expect(
			dispatch.mock.calls.filter(
				([, , action]) => action.kind === 'reopen-tab' && action.tabId === 'tab-a'
			)
		).toHaveLength(1);
		expect(current().aiTabs).toContainEqual(
			expect.objectContaining({ id: 'tab-a', inputValue: 'Draft a' })
		);
		expect(localResume).not.toHaveBeenCalled();
	});
});
