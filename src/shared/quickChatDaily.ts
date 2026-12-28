/**
 * Quick Chat's "Daily tab" mode: one tab per local calendar day, named
 * `Quick Chat YYYY-MM-DD`. It is hidden until the user keeps or opens it, and
 * it is never deleted when a chat ends.
 *
 * The day changes only when a message is sent, never on a timer. A message sent
 * on a new day while the chat is still in yesterday's tab is the one decision
 * point (see {@link decideDailyRollover}):
 * - yesterday's tab has been quiet for {@link QUICK_CHAT_DAILY_IDLE_ROLLOVER_MS}
 *   or longer: that conversation is over, so the message starts today's tab;
 * - otherwise the conversation may still be going: the window asks, and keeping
 *   on in yesterday's tab is the default, so Enter never cuts a dialog off.
 *
 * Pure: no store, no clock. The engine passes `now` in.
 */

import { addLocalDays, toLocalYmd } from './localDay';

/** The name every daily tab starts with, before its date. */
export const QUICK_CHAT_DAILY_TAB_PREFIX = 'Quick Chat ';

/**
 * How long yesterday's daily tab must be quiet before a new day's message
 * starts today's tab without asking. Fixed on purpose: not a setting.
 */
export const QUICK_CHAT_DAILY_IDLE_ROLLOVER_MS = 60 * 60 * 1000;

const DAILY_NAME = /^Quick Chat (\d{4}-\d{2}-\d{2})$/;

/** The local calendar day of `now` as `YYYY-MM-DD`. */
export function quickChatDay(now: number | Date): string {
	return toLocalYmd(now);
}

/** The local calendar day before the one `now` falls on, as `YYYY-MM-DD`. */
export function quickChatYesterday(now: number | Date): string {
	return addLocalDays(quickChatDay(now), -1);
}

/** The daily tab's name for a local day (`YYYY-MM-DD`). */
export function quickChatDailyTabNameForDay(day: string): string {
	return `${QUICK_CHAT_DAILY_TAB_PREFIX}${day}`;
}

/** The daily tab's name for the local day `now` falls on. */
export function quickChatDailyTabName(now: number | Date): string {
	return quickChatDailyTabNameForDay(quickChatDay(now));
}

/** The `YYYY-MM-DD` a daily tab's name carries, or null for any other name. */
export function parseQuickChatDailyTabDay(name: string | null | undefined): string | null {
	const match = name ? DAILY_NAME.exec(name.trim()) : null;
	return match ? match[1] : null;
}

/**
 * Whether a tab is a daily tab Quick Chat made: its marker and its name. Such a
 * tab may be `hidden` like an ephemeral one, but it outlives the chat, because
 * every chat of its day goes back to it.
 */
export function isQuickChatDailyTab(tab: { quickChat?: boolean; name?: string | null }): boolean {
	return tab.quickChat === true && parseQuickChatDailyTabDay(tab.name) !== null;
}

/**
 * Whether a daily tab's day is over: older than yesterday, the last day the
 * window offers to go back to.
 */
export function isPastQuickChatDailyTab(
	tab: { quickChat?: boolean; name?: string | null },
	now: number | Date
): boolean {
	const day = isQuickChatDailyTab(tab) ? parseQuickChatDailyTabDay(tab.name) : null;
	return day !== null && day < quickChatYesterday(now);
}

export interface DailyRolloverInput {
	/** Name of the tab the chat is in. */
	tabName: string | null | undefined;
	/** When that tab last had activity (its newest message), ms epoch; null when it has none. */
	lastActivityAt: number | null;
	/** Whether a reply is running in that tab right now. */
	busy: boolean;
	/** The local day (`YYYY-MM-DD`) the user already answered the question for, if any. */
	answeredDay: string | null;
	now: number;
}

/**
 * What a message sent now does about the day:
 * - `stay`: the chat's tab is today's, is not a daily tab, or the user already
 *   chose for today. The message follows the chat.
 * - `roll`: a new day and yesterday's tab is quiet. The message goes to today's tab.
 * - `ask`: a new day and yesterday's conversation may still be going. The window
 *   offers both; a message sent without choosing stays in yesterday's tab.
 */
export type DailyRolloverDecision = 'stay' | 'roll' | 'ask';

export function decideDailyRollover(input: DailyRolloverInput): DailyRolloverDecision {
	const tabDay = parseQuickChatDailyTabDay(input.tabName);
	if (!tabDay) return 'stay';
	const today = quickChatDay(input.now);
	if (tabDay === today || input.answeredDay === today) return 'stay';
	if (input.busy) return 'ask';
	if (input.lastActivityAt === null) return 'roll';
	return input.now - input.lastActivityAt >= QUICK_CHAT_DAILY_IDLE_ROLLOVER_MS ? 'roll' : 'ask';
}
