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
	recallHitDeepLink,
	runRemoteRecallCommand,
} from '../../../renderer/services/recall';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { outputSearchKeyFor } from '../../../renderer/utils/outputSearch';
import { createMockAITab, createMockSession, resetAllStores } from '../../helpers';
import type { LogEntry } from '../../../renderer/types';

function log(id: string, text: string): LogEntry {
	return { id, text, timestamp: Date.now(), source: 'ai' } as LogEntry;
}

function seed(recall: boolean) {
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, recall } }));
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
		seed(true);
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

	it('reopens a closed tab in the background before jumping', async () => {
		seed(true);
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
		seed(true);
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

	it('refuses CLI commands while Recall is off', async () => {
		seed(false);
		const result = await runRemoteRecallCommand({ action: 'search', query: 'needle' });
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/Recall is off/);
	});

	it('answers a CLI search with wire hits from every agent, closed tabs included', async () => {
		seed(true);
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
		seed(true);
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

	it('hydrates deferred web-desktop transcripts for Recall without mutating the live store', async () => {
		vi.mocked(isWebDesktop).mockReturnValueOnce(true);
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, recall: true } }));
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
		const getAll = vi.fn().mockResolvedValue([
			createMockSession({
				id: 'evicted-agent',
				name: 'Evicted',
				aiTabs: [
					createMockAITab({
						id: 'evicted-tab',
						logs: [log('m-old', 'archived needle from dehydrated session')],
					}),
				],
			}),
		]);
		const prevGetAll = window.maestro.sessions.getAll;
		window.maestro.sessions.getAll = getAll;
		try {
			const hydrated = await loadDeferredRecallSessions();
			expect(getAll).toHaveBeenCalledTimes(1);
			const corpus = gatherRecallCorpus(hydrated);
			expect(corpus[0]?.tabs[0]?.tab.logs.map((l) => l.id)).toEqual(['m-old']);
			// Live store remains dehydrated.
			expect(useSessionStore.getState().sessions[0]?.aiTabs[0]?.logs).toEqual([]);
		} finally {
			window.maestro.sessions.getAll = prevGetAll;
		}
	});
});
