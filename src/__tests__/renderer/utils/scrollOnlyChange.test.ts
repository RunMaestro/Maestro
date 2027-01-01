import { describe, expect, it } from 'vitest';
import type { AITab, FilePreviewTab, Session } from '../../../renderer/types';
import { isScrollOnlyChange } from '../../../renderer/utils/scrollOnlyChange';

const tab = { id: 't1', logs: [], scrollTop: 0, hasUnread: true } as unknown as AITab;
const fileTab = {
	id: 'f1',
	content: 'text',
	scrollTop: 0,
	navigationHistory: [{ path: '/a', name: 'a', scrollTop: 0 }],
} as unknown as FilePreviewTab;
const agent = { id: 's1', name: 'A', aiTabs: [tab], filePreviewTabs: [fileTab] } as Session;
const other = { ...agent, id: 's2' } as Session;

const withTab = (updates: Partial<AITab>) => [{ ...agent, aiTabs: [{ ...tab, ...updates }] }];
const withFileTab = (updates: Partial<FilePreviewTab>) => [
	{ ...agent, filePreviewTabs: [{ ...fileTab, ...updates }] },
];

describe('isScrollOnlyChange', () => {
	it.each([
		['an AI tab scrolled', withTab({ scrollTop: 9 })],
		['an AI tab left the bottom', withTab({ scrollTop: 9, isAtBottom: false })],
		['the shell scrolled', [{ ...agent, terminalScrollTop: 9 }]],
		['the Files panel scrolled', [{ ...agent, fileExplorerScrollPos: 9 }]],
		[
			'a file preview scrolled',
			withFileTab({
				scrollTop: 9,
				navigationHistory: [{ path: '/a', name: 'a', scrollTop: 9 }],
			}),
		],
	])('accepts: %s', (_label, next) => {
		expect(isScrollOnlyChange([agent], next)).toBe(true);
	});

	it.each([
		['a log arrived with the scroll', withTab({ scrollTop: 9, logs: [] })],
		['reaching the bottom cleared unread', withTab({ isAtBottom: true, hasUnread: false })],
		['an agent field changed', [{ ...agent, name: 'B' }]],
		['a tab was added', [{ ...agent, aiTabs: [tab, { ...tab, id: 't2' }] }]],
		['a tab was replaced', withTab({ id: 't2' })],
		['a file was edited', withFileTab({ scrollTop: 9, editContent: 'draft' })],
		[
			'a file preview navigated',
			withFileTab({ navigationHistory: [{ path: '/b', name: 'b', scrollTop: 0 }] }),
		],
		['an agent was added', [agent, other]],
		['an agent was removed', []],
	])('rejects: %s', (_label, next) => {
		expect(isScrollOnlyChange([agent], next)).toBe(false);
	});

	it('rejects a removed field and a reorder', () => {
		const { name: _name, ...unnamed } = agent;
		expect(isScrollOnlyChange([agent], [unnamed as Session])).toBe(false);
		expect(isScrollOnlyChange([agent, other], [other, agent])).toBe(false);
	});
});
