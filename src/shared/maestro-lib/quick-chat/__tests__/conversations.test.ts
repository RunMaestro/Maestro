import { describe, expect, it } from 'vitest';

import type { ClosedTabSummary } from '../../../closedTabCommands';
import { QUICK_CHAT_ROUTE_LOOKBACK_DAYS } from '../../../quickChatRouting';
import type { HistoryEntry } from '../../../types';
import type { TranslatableSession } from '../../translation/session';
import {
	conversationsFromClosedTabs,
	conversationsFromHistory,
	reopenableTabs,
	type ReopenableTab,
} from '../conversations';

const agent: TranslatableSession = { id: 'agent', toolType: 'claude-code', aiTabs: [] };

const turn = (summary: string, patch: Partial<HistoryEntry> = {}): HistoryEntry => ({
	id: summary,
	type: 'USER',
	timestamp: 1000,
	summary,
	agentSessionId: '8535e0e3-aaaa',
	sessionId: 'agent',
	projectPath: '/project',
	...patch,
});

describe('conversationsFromHistory', () => {
	it('makes one conversation of the turns of a provider session', () => {
		const found = conversationsFromHistory(agent, [
			turn('Filed the return', { timestamp: 3000 }),
			turn('  ', { timestamp: 2000, sessionName: 'Taxes' }),
			turn('Asked about deductions', { sessionName: 'An older name' }),
		]);
		expect(found).toEqual([
			{
				provider: 'claude-code',
				agentSessionId: '8535e0e3-aaaa',
				ownerAgentId: 'agent',
				nativeSessionBinding: undefined,
				name: 'Taxes',
				text: 'Filed the return\nAsked about deductions',
				lastActiveAt: 3000,
			},
		]);
	});

	it('keeps the newest six summaries', () => {
		const [found] = conversationsFromHistory(
			agent,
			Array.from({ length: 8 }, (_, index) => turn(`turn ${index}`))
		);
		expect(found.text.split('\n')).toEqual([0, 1, 2, 3, 4, 5].map((index) => `turn ${index}`));
	});

	it("does not take an unnamed tab's session id label for a name", () => {
		const [found] = conversationsFromHistory(agent, [turn('Hello', { sessionName: '8535E0E3' })]);
		expect(found.name).toBeNull();
	});

	it('keeps one session id apart when another agent, or another account, recorded it', () => {
		const unknown = { version: 1, state: 'unknown', reason: 'legacy' } as const;
		const found = conversationsFromHistory(agent, [
			turn('mine'),
			turn('theirs', { sessionId: 'another-agent' }),
			turn('bound', { nativeSessionBinding: unknown }),
		]);
		expect(found.map(({ text }) => text)).toEqual(['mine', 'theirs', 'bound']);
	});

	it('leaves out turns with no session, and sessions with nothing to continue them', () => {
		const translated: TranslatableSession = {
			...agent,
			providerTranslationHistoryMappings: [
				{ tabId: 'history:untranslated', destinationSessionId: undefined },
			] as unknown as TranslatableSession['providerTranslationHistoryMappings'],
		};
		const found = conversationsFromHistory(translated, [
			turn('no session', { agentSessionId: undefined }),
			turn('no counterpart', { agentSessionId: 'untranslated' }),
			turn('kept'),
		]);
		expect(found.map(({ text }) => text)).toEqual(['kept']);
	});
});

const NOW = 100 * 24 * 60 * 60 * 1000;
const WINDOW = QUICK_CHAT_ROUTE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

const closed = (patch: Partial<ClosedTabSummary> = {}): ClosedTabSummary => ({
	index: 0,
	type: 'ai',
	label: 'Taxes',
	tabId: 'host-tab',
	closedAt: NOW,
	agentSessionId: 's-taxes',
	...patch,
});

describe('reopenableTabs', () => {
	it.each<[string, Partial<ClosedTabSummary>, boolean]>([
		['closed as the window opens', { closedAt: NOW - WINDOW }, true],
		['closed before the window', { closedAt: NOW - WINDOW - 1 }, false],
		['with no provider session', { agentSessionId: undefined }, false],
		['that is not an AI tab', { type: 'file' }, false],
	])('a tab %s: %3$s', (_name, patch, kept) => {
		expect(reopenableTabs([closed(patch)], NOW)).toHaveLength(kept ? 1 : 0);
	});
});

describe('conversationsFromClosedTabs', () => {
	const tab = closed() as ReopenableTab;

	it('describes each tab by the History of its session', () => {
		const [found] = conversationsFromClosedTabs(
			'codex',
			[tab],
			[
				turn('Filed the return', { agentSessionId: 's-taxes', timestamp: NOW + 5 }),
				turn('Another conversation', { agentSessionId: 's-build' }),
			]
		);
		expect(found).toEqual({
			provider: 'codex',
			agentSessionId: 's-taxes',
			name: 'Taxes',
			text: 'Filed the return',
			lastActiveAt: NOW + 5,
			hostTabId: 'host-tab',
		});
	});

	it('offers a tab with no History by its name, and two tabs of one session apart', () => {
		const unnamed: ReopenableTab = { ...tab, tabId: 'second', label: 'S' };
		const found = conversationsFromClosedTabs('codex', [tab, unnamed], []);
		expect(found.map(({ hostTabId, name, text }) => [hostTabId, name, text])).toEqual([
			['host-tab', 'Taxes', ''],
			['second', null, ''],
		]);
	});
});
