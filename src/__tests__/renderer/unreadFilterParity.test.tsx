/**
 * @file unreadFilterParity.test.tsx
 * @description The unread filter must mean the same thing on every surface.
 *
 * The rule used to be written out by hand in the tab strip, in the keyboard
 * filter behind Cmd+1..9, and in the Left Bar. The copies drifted: "Show starred
 * tabs when filtering by unread" never reached the Left Bar, and a tab stuck on a
 * provider outage was drawn but the keyboard counted past it.
 *
 * Two guards. The first draws the real TabBar under every combination of the
 * settings and compares its chips to the keyboard's list. The second reads the
 * source and rejects a new hand-written copy of the rule.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { TabBar } from '../../renderer/components/TabBar';
import {
	buildUnifiedTabs,
	computeQueuedTabIds,
	computeUnreadGroupIds,
	filterUnifiedTabOrderForUnread,
} from '../../renderer/utils/tabHelpers';
import { useRetryStore } from '../../renderer/stores/retryStore';
import { useSettingsStore } from '../../renderer/stores/settingsStore';
import type { Session } from '../../renderer/types';
import { createMockSession } from '../helpers/mockSession';
import { createMockAITab, createMockFileTab } from '../helpers/mockTab';
import { mockTheme } from '../helpers/mockTheme';
import { resetStores } from '../helpers/resetStores';

const browserTab = (id: string) => ({
	id,
	url: 'https://example.com',
	title: id,
	createdAt: 1,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
});

const terminalTab = (id: string) => ({
	id,
	name: id,
	shellType: 'zsh',
	pid: 0,
	cwd: '/tmp',
	createdAt: 1,
	state: 'idle',
});

/** One tab for every reason to survive the filter, and one idle tab of each kind. */
function buildSession(): Session {
	return createMockSession({
		id: 'agent',
		inputMode: 'ai',
		activeTabId: 'active',
		aiTabs: [
			createMockAITab({ id: 'active' }),
			createMockAITab({ id: 'idle' }),
			createMockAITab({ id: 'unread', hasUnread: true }),
			createMockAITab({ id: 'busy', state: 'busy' }),
			createMockAITab({ id: 'draft', inputValue: 'half a thought' }),
			createMockAITab({ id: 'starred', starred: true }),
			createMockAITab({ id: 'queued' }),
			createMockAITab({ id: 'stuck' }),
		],
		filePreviewTabs: [createMockFileTab({ id: 'file' }), createMockFileTab({ id: 'file-active' })],
		activeFileTabId: 'file-active',
		browserTabs: [browserTab('browser'), browserTab('browser-active')],
		activeBrowserTabId: 'browser-active',
		terminalTabs: [terminalTab('term'), terminalTab('term-active')],
		activeTerminalTabId: 'term-active',
		executionQueue: [{ id: 'q1', tabId: 'queued', type: 'message', text: 'next', timestamp: 1 }],
		unifiedTabOrder: [
			...['active', 'idle', 'unread', 'busy', 'draft', 'starred', 'queued', 'stuck'].map((id) => ({
				type: 'ai' as const,
				id,
			})),
			{ type: 'file', id: 'file' },
			{ type: 'file', id: 'file-active' },
			{ type: 'browser', id: 'browser' },
			{ type: 'browser', id: 'browser-active' },
			{ type: 'terminal', id: 'term' },
			{ type: 'terminal', id: 'term-active' },
		],
	} as never);
}

function drawnTabIds(session: Session): string[] {
	const { container } = render(
		<TabBar
			tabs={session.aiTabs}
			activeTabId={session.activeTabId}
			sessionId={session.id}
			inputMode="ai"
			theme={mockTheme}
			onTabSelect={vi.fn()}
			onTabClose={vi.fn()}
			onNewTab={vi.fn()}
			unifiedTabs={buildUnifiedTabs(session)}
			activeFileTabId={session.activeFileTabId}
			onFileTabSelect={vi.fn()}
			onFileTabClose={vi.fn()}
			activeBrowserTabId={session.activeBrowserTabId}
			onBrowserTabSelect={vi.fn()}
			onBrowserTabClose={vi.fn()}
			activeTerminalTabId={session.activeTerminalTabId}
			onTerminalTabSelect={vi.fn()}
			onTerminalTabClose={vi.fn()}
			showUnreadOnly
			unreadGroupIds={computeUnreadGroupIds(session)}
			queuedTabIds={computeQueuedTabIds(session.executionQueue)}
		/>
	);
	return Array.from(container.querySelectorAll('[data-tab-id]')).map(
		(el) => el.getAttribute('data-tab-id')!
	);
}

const ON_OFF = [false, true];
const COMBINATIONS = ON_OFF.flatMap((starred) =>
	ON_OFF.flatMap((files) =>
		ON_OFF.flatMap((browsers) =>
			ON_OFF.map((terminals) => ({ starred, files, browsers, terminals }))
		)
	)
);

describe('unread filter: the keyboard walks the tabs the strip draws', () => {
	beforeEach(() => {
		resetStores(useRetryStore, useSettingsStore);
		useRetryStore.setState({
			outages: { o1: { sessionId: 'agent', tabId: 'stuck', status: 'active' } },
		} as never);
	});

	it.each(COMBINATIONS)(
		'starred=$starred files=$files browsers=$browsers terminals=$terminals',
		({ starred, files, browsers, terminals }) => {
			useSettingsStore.setState({
				showStarredInUnreadFilter: starred,
				showFilePreviewsInUnreadFilter: files,
				showBrowserTabsInUnreadFilter: browsers,
				showTerminalTabsInUnreadFilter: terminals,
			});
			const session = buildSession();

			const keyboard = filterUnifiedTabOrderForUnread(session, session.unifiedTabOrder!).map(
				(ref) => ref.id
			);

			expect(keyboard).toEqual([
				'active',
				'unread',
				'busy',
				'draft',
				...(starred ? ['starred'] : []),
				'queued',
				'stuck',
				...(files ? ['file'] : []),
				'file-active',
				...(browsers ? ['browser'] : []),
				'browser-active',
				...(terminals ? ['term'] : []),
				'term-active',
			]);
			expect(drawnTabIds(session)).toEqual(keyboard);
		}
	);

	it('keeps a tiled group whose only reason to show is a stuck tab', () => {
		const session = {
			...buildSession(),
			tabGroups: [
				{
					id: 'group',
					name: 'Group',
					layout: { kind: 'leaf', id: 'pane', tab: { type: 'ai', id: 'stuck' } },
				},
			],
		} as never as Session;

		expect(computeUnreadGroupIds(session)).toEqual(new Set(['group']));
	});
});

describe('unread filter: the rule is written once', () => {
	const rendererDir = path.join(__dirname, '../../renderer');

	/** The only files that may decide what these settings mean. */
	const RULE_OWNERS = ['utils/sidebarMembership.ts', 'utils/tabHelpers/index.ts'];

	/** A `show...InUnreadFilter` setting combined with a condition by hand. */
	const HAND_WRITTEN_RULE =
		/show\w+InUnreadFilter\s*(?:&&|\|\|)|(?:&&|\|\|)\s*!?\s*(?:\w+\.)*show\w+InUnreadFilter/;

	it('no other renderer file combines an unread filter setting with a condition', () => {
		const offenders = (readdirSync(rendererDir, { recursive: true }) as string[])
			.map((file) => file.split(path.sep).join('/'))
			.filter((file) => /\.tsx?$/.test(file) && !RULE_OWNERS.includes(file))
			.filter((file) =>
				HAND_WRITTEN_RULE.test(readFileSync(path.join(rendererDir, file), 'utf-8'))
			);

		expect(
			offenders,
			'Call aiTabPassesUnreadFilter / nonAiTabPassesUnreadFilter (utils/tabHelpers) or starredSectionPassesUnreadFilter (utils/sidebarMembership) instead of repeating the rule'
		).toEqual([]);
	});

	it('recognizes the hand-written rule it is guarding against', () => {
		expect(HAND_WRITTEN_RULE.test('(showStarredInUnreadFilter && t.starred) ||')).toBe(true);
		expect(HAND_WRITTEN_RULE.test('return settings.showFilePreviewsInUnreadFilter || active')).toBe(
			true
		);
		expect(HAND_WRITTEN_RULE.test('fn({ showUnreadAgentsOnly, showStarredInUnreadFilter })')).toBe(
			false
		);
	});
});
