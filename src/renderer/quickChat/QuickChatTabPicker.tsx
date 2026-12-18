/**
 * QuickChatTabPicker - choose the tab the next Quick Chat message goes to.
 *
 * A chat stays in the tab its first message found. This is how the user moves
 * it: to another of the agent's tabs, to a new tab, to today's or yesterday's
 * daily tab, or back to letting Maestro find one ("Any tab"). The picker opens on the row in effect,
 * and the fixed rows come first, so from Any tab, Cmd+T, Up, Enter starts a new
 * tab without a search.
 */

import { useMemo } from 'react';
import type {
	QuickChatDailyTabRef,
	QuickChatNextTarget,
	QuickChatTabChoice,
	QuickChatTabOption,
} from '../../shared/quickChat';
import { quickChatDailyTabName } from '../../shared/quickChatDaily';
import { QuickChatPicker, type QuickChatPickerItem } from './QuickChatPicker';
import type { Theme } from '../types';

/**
 * Row ids for the fixed rows; a tab's row id is `tab:<id>`, and an earlier
 * day's daily tab (yesterday's) is `daily:<YYYY-MM-DD>`.
 */
const NEW_TAB_ROW = 'new';
const ANY_TAB_ROW = 'auto';
const DAILY_TAB_ROW = 'daily';
const DAILY_DAY_ROW_PREFIX = 'daily:';
const TAB_ROW_PREFIX = 'tab:';

/** The choice a picked row stands for. */
export function tabChoiceFromPickerId(pickerId: string): QuickChatTabChoice {
	if (pickerId === NEW_TAB_ROW) return { kind: 'new' };
	if (pickerId === ANY_TAB_ROW) return { kind: 'auto' };
	if (pickerId === DAILY_TAB_ROW) return { kind: 'daily' };
	if (pickerId.startsWith(DAILY_DAY_ROW_PREFIX)) {
		return { kind: 'daily', day: pickerId.slice(DAILY_DAY_ROW_PREFIX.length) };
	}
	return { kind: 'tab', tabId: pickerId.slice(TAB_ROW_PREFIX.length) };
}

/** The row for where the next message goes now, checked and selected first. */
function currentRowId(
	next: QuickChatNextTarget,
	yesterdayTab: QuickChatDailyTabRef | null
): string {
	if (next.kind === 'tab') return `${TAB_ROW_PREFIX}${next.tabId}`;
	if (next.kind === 'daily') {
		return yesterdayTab && next.name === yesterdayTab.name
			? `${DAILY_DAY_ROW_PREFIX}${yesterdayTab.day}`
			: DAILY_TAB_ROW;
	}
	return next.kind === 'new' ? NEW_TAB_ROW : ANY_TAB_ROW;
}

interface QuickChatTabPickerProps {
	theme: Theme;
	tabs: QuickChatTabOption[];
	next: QuickChatNextTarget;
	/** Yesterday's daily tab, open or closed; its row shows only when there is one. */
	yesterdayTab: QuickChatDailyTabRef | null;
	/** Called with a row id; turn it into a choice with tabChoiceFromPickerId. */
	onPick: (pickerId: string) => void;
	/** Close without picking. */
	onClose: () => void;
}

export function QuickChatTabPicker({
	theme,
	tabs,
	next,
	yesterdayTab,
	onPick,
	onClose,
}: QuickChatTabPickerProps) {
	const items = useMemo<QuickChatPickerItem[]>(
		() => [
			{ id: NEW_TAB_ROW, name: 'New tab', detail: 'Start a fresh conversation' },
			{ id: ANY_TAB_ROW, name: 'Any tab', detail: 'Maestro finds the one that fits' },
			// Read when the picker opens: the day is never watched on a timer.
			{ id: DAILY_TAB_ROW, name: "Today's tab", detail: quickChatDailyTabName(Date.now()) },
			...(yesterdayTab
				? [
						{
							id: `${DAILY_DAY_ROW_PREFIX}${yesterdayTab.day}`,
							name: "Yesterday's tab",
							detail: yesterdayTab.name,
						},
					]
				: []),
			...tabs.map((tab) => ({
				id: `${TAB_ROW_PREFIX}${tab.id}`,
				name: tab.name,
				detail: [tab.inChat ? 'this chat' : '', tab.busy ? 'working' : '']
					.filter(Boolean)
					.join(' - '),
			})),
		],
		[tabs, yesterdayTab]
	);
	return (
		<QuickChatPicker
			theme={theme}
			items={items}
			currentId={currentRowId(next, yesterdayTab)}
			onPick={onPick}
			onClose={onClose}
			placeholder="Send the next message to..."
			listLabel="Tabs"
			emptyText="No tabs"
			noMatchText={(query) => `No tab matches "${query}"`}
			testIdPrefix="quick-chat-tab"
		/>
	);
}
