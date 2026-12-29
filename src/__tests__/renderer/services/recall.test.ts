import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../renderer/services/agentNavigation', () => ({
	jumpToAgent: vi.fn(() => true),
}));
vi.mock('../../../renderer/services/closedTabCommands', () => ({
	runRemoteClosedTabCommand: vi.fn(),
}));
vi.mock('../../../renderer/services/ipcWrapper', () => ({
	ipcCache: { getOrFetch: vi.fn(async () => []) },
}));
vi.mock('../../../renderer/utils/desktopTabSelectionSync', () => ({
	noteDesktopAiTabSelection: vi.fn(),
}));
vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
}));

import { jumpToAgent } from '../../../renderer/services/agentNavigation';
import { runRemoteClosedTabCommand } from '../../../renderer/services/closedTabCommands';
import { noteDesktopAiTabSelection } from '../../../renderer/utils/desktopTabSelectionSync';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import {
	gatherRecallCorpus,
	jumpToRecallHit,
	loadDeferredRecallSessions,
	openRecallTab,
	recallHitDeepLink,
	runRemoteRecallCommand,
} from '../../../renderer/services/recall';
import {
	registerSessionResumer,
	type SessionResumer,
} from '../../../renderer/services/sessionResumer';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { rememberSearch } from '../../../renderer/utils/recentSearches';
import { outputSearchKeyFor } from '../../../renderer/utils/outputSearch';
import { createMockAITab, createMockSession, resetAllStores } from '../../helpers';
import type { LogEntry } from '../../../renderer/types';

function log(id: string, text: string): LogEntry {
	return { id, text, timestamp: Date.now(), source: 'ai' } as LogEntry;
}

function seed() {
	useSessionStore.setState({
		groups: [],
		sessions: [
			createMockSession({
				id: 'other-agent',
				name: 'Other',
				aiTabs: [createMockAITab({ id: 'open-tab', logs: [log('m1', 'the needle is here')] })],
				unifiedClosedTabHistory: [
					{
						type: 'ai',
						unifiedIndex: 1,
						closedAt: Date.now(),
						tab: createMockAITab({ id: 'gone-tab', logs: [log('m2', 'needle in a closed tab')] }),
					},
				],
			}),
		],
	});
}

describe('recall service', () => {
	beforeEach(() => {
		resetAllStores();
		vi.clearAllMocks();
	});

	it('jumps to an open tab, seeds the Find bar and requests the log scroll', async () => {
		seed();
		const outcome = await jumpToRecallHit({
			agentId: 'other-agent',
			tabId: 'open-tab',
			logId: 'm1',
			query: 'needle',
		});
		expect(outcome).toEqual({ ok: true, tabId: 'open-tab', reopened: false });
		expect(jumpToAgent).toHaveBeenCalledWith('other-agent', { tabId: 'open-tab' });
		expect(noteDesktopAiTabSelection).toHaveBeenCalledWith('other-agent', 'open-tab');
		const ui = useUIStore.getState();
		expect(ui.pendingLogJump).toEqual({ sessionId: 'other-agent', tabId: 'open-tab', logId: 'm1' });
		const slot = ui.outputSearchByKey[outputSearchKeyFor('other-agent', 'open-tab')];
		expect(slot).toMatchObject({ open: true, query: 'needle' });
		expect(ui.activeFocus).toBe('main');
		expect(runRemoteClosedTabCommand).not.toHaveBeenCalled();
	});

	it('gives a hidden tab its chip when the user opens it', async () => {
		seed();
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => ({ ...t, hidden: true })),
			})),
		}));
		expect(await openRecallTab({ agentId: 'other-agent', tab: 'open-tab' })).toMatchObject({
			ok: true,
			tabId: 'open-tab',
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].hidden).toBe(false);
	});

	it('reopens a closed tab in the background before jumping', async () => {
		seed();
		vi.mocked(runRemoteClosedTabCommand).mockResolvedValue({ success: true, tabId: 'gone-tab' });
		const outcome = await jumpToRecallHit({
			agentId: 'other-agent',
			tabId: 'gone-tab',
			logId: 'm2',
		});
		expect(runRemoteClosedTabCommand).toHaveBeenCalledWith({
			action: 'reopen',
			sessionId: 'other-agent',
			tabId: 'gone-tab',
			background: true,
		});
		expect(outcome).toEqual({ ok: true, tabId: 'gone-tab', reopened: true });
		expect(jumpToAgent).toHaveBeenCalledWith('other-agent', { tabId: 'gone-tab' });
	});

	it('reports an unknown agent or tab instead of navigating', async () => {
		seed();
		expect(await jumpToRecallHit({ agentId: 'nope', tabId: 'x', logId: 'y' })).toMatchObject({
			ok: false,
		});
		expect(await jumpToRecallHit({ agentId: 'other-agent', tabId: 'missing', logId: 'y' })).toEqual(
			{ ok: false, error: 'Tab not found: missing' }
		);
		expect(jumpToAgent).not.toHaveBeenCalled();
	});

	it('builds a maestro:// deep link for a hit', () => {
		expect(recallHitDeepLink({ agentId: 'a', tabId: 't' })).toBe('maestro://session/a/tab/t');
	});

	it('answers CLI commands with no feature flag: Search is built in', async () => {
		seed();
		const result = await runRemoteRecallCommand({ action: 'search', query: 'needle' });
		expect(result.success).toBe(true);
	});

	it('finds tab names History remembers and opens one by resuming its session', async () => {
		seed();
		const listTabNames = vi.fn().mockResolvedValue([
			{
				agentSessionId: 'sess-old',
				name: 'Needle hunt',
				firstTimestamp: 1,
				lastTimestamp: 2,
				entryCount: 3,
				first: [],
				last: [],
			},
		]);
		const prevHistory = window.maestro.history;
		window.maestro.history = { ...prevHistory, listTabNames } as typeof prevHistory;
		const resume = vi.fn(async (agentSessionId: string) => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((session) => ({
					...session,
					aiTabs: [...session.aiTabs, createMockAITab({ id: 'resumed-tab', agentSessionId })],
				})),
			}));
			return true;
		});
		registerSessionResumer(resume as unknown as SessionResumer);
		try {
			const tabsOnly = await runRemoteRecallCommand({
				action: 'search',
				query: 'needle',
				scope: 'tabs',
			});
			expect(tabsOnly.hits).toEqual([]);
			expect(tabsOnly.tabHits).toEqual([
				expect.objectContaining({ tabId: null, agentSessionId: 'sess-old', state: 'history' }),
			]);

			const opened = await runRemoteRecallCommand({
				action: 'openTab',
				agentId: 'other-agent',
				tab: 'sess-old',
			});
			expect(resume).toHaveBeenCalledWith(
				'sess-old',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ targetSessionId: 'other-agent' }
			);
			expect(opened.openedTab).toEqual({
				agentId: 'other-agent',
				tabId: 'resumed-tab',
				via: 'resumed',
			});
			expect(jumpToAgent).toHaveBeenCalledWith('other-agent', { tabId: 'resumed-tab' });
		} finally {
			window.maestro.history = prevHistory;
			registerSessionResumer(null);
		}
	});

	it('opens an open tab in place and reopens a closed one', async () => {
		seed();
		expect(await openRecallTab({ agentId: 'other-agent', tab: 'open-tab' })).toEqual({
			ok: true,
			agentId: 'other-agent',
			tabId: 'open-tab',
			via: 'open',
		});
		vi.mocked(runRemoteClosedTabCommand).mockResolvedValue({ success: true, tabId: 'gone-tab' });
		expect(await openRecallTab({ agentId: 'other-agent', tab: 'gone-tab' })).toMatchObject({
			ok: true,
			via: 'reopened',
		});
		expect(runRemoteClosedTabCommand).toHaveBeenCalledWith({
			action: 'reopen',
			sessionId: 'other-agent',
			tabId: 'gone-tab',
			background: true,
		});
		// Nothing wired to resume a History tab: say so rather than guess.
		expect(await openRecallTab({ agentId: 'other-agent', tab: 'sess-unknown' })).toMatchObject({
			ok: false,
		});
	});

	it('answers a CLI search with wire hits from every agent, closed tabs included', async () => {
		seed();
		const result = await runRemoteRecallCommand({ action: 'search', query: 'needle' });
		expect(result.success).toBe(true);
		expect(result.hits?.map((h) => [h.tabId, h.closed])).toEqual(
			expect.arrayContaining([
				['open-tab', false],
				['gone-tab', true],
			])
		);
		expect(result.hits?.[0].deepLink).toMatch(/^maestro:\/\/session\/other-agent\/tab\//);
	});

	it('applies CLI facet filters, and refuses one that names nothing', async () => {
		seed();
		const narrowed = await runRemoteRecallCommand({
			action: 'search',
			query: 'needle',
			filters: { speaker: { exclude: ['you', 'agent', 'thinking', 'tool', 'error', 'other'] } },
		});
		expect(narrowed).toMatchObject({ success: true, hits: [] });
		const unknown = await runRemoteRecallCommand({
			action: 'search',
			query: 'needle',
			filters: { group: { include: ['No Such Group'] } },
		});
		expect(unknown.success).toBe(false);
		expect(unknown.error).toMatch(/No group matches "No Such Group"/);
	});

	it('hydrates deferred web-desktop transcripts via getDeferredContent without mutating the live store', async () => {
		vi.mocked(isWebDesktop).mockReturnValueOnce(true);
		useSessionStore.setState({
			groups: [],
			sessions: [
				createMockSession({
					id: 'evicted-agent',
					name: 'Evicted',
					aiTabs: [createMockAITab({ id: 'evicted-tab', logs: [] })],
					deferredContent: { tabIds: ['evicted-tab'], commands: true },
				}),
			],
		});
		const getDeferredContent = vi.fn().mockResolvedValue({
			logs: [log('m-old', 'archived needle from dehydrated session')],
		});
		const prevGetDeferredContent = window.maestro.sessions.getDeferredContent;
		window.maestro.sessions.getDeferredContent = getDeferredContent;
		try {
			const hydrated = await loadDeferredRecallSessions();
			expect(getDeferredContent).toHaveBeenCalledWith('evicted-agent', 'evicted-tab', false);
			const corpus = gatherRecallCorpus(hydrated);
			expect(corpus[0]?.tabs[0]?.tab.logs.map((l) => l.id)).toEqual(['m-old']);
			// Live store remains dehydrated.
			expect(useSessionStore.getState().sessions[0]?.aiTabs[0]?.logs).toEqual([]);
		} finally {
			window.maestro.sessions.getDeferredContent = prevGetDeferredContent;
		}
	});

	it('answers `search recent` with the recent searches and tabs, and clears the searches on request', async () => {
		seed();
		rememberSearch('deploy');
		const listed = await runRemoteRecallCommand({ action: 'recent' });
		expect(listed.recentSearches).toEqual(['deploy']);
		expect(listed.recentTabs?.map((t) => [t.tabId, t.state])).toEqual(
			expect.arrayContaining([['gone-tab', 'closed']])
		);
		const cleared = await runRemoteRecallCommand({ action: 'recent', clear: true });
		expect(cleared.recentSearches).toEqual([]);
	});
});
