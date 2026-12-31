/**
 * Tells a scroll-only change of the agent tree apart from a change to real data.
 *
 * The sessions store is one file, so any save rewrites all of it: tens of
 * megabytes on a profile with a lot of history. A scroll offset is not worth
 * that on its own. `useDebouncedPersistence` asks here before it arms a save and
 * again when it picks the agents to write, so the offset rides along with the next
 * real change to its agent instead (issue #2520).
 */

import type { AITab, FilePreviewTab, Session } from '../types';

type FieldCheck<T> = { [K in keyof T]?: (prev: T[K], next: T[K]) => boolean };

const always = () => true;

/**
 * True when every field that differs between `prev` and `next` has a check that
 * accepts the difference. A field with no check is real data, so the walk stops
 * at the first one: a streaming turn costs a few comparisons.
 */
function differsOnlyBy<T extends object>(prev: T, next: T, checks: FieldCheck<T>): boolean {
	if (prev === next) return true;
	const accepts = (key: keyof T) =>
		Object.is(prev[key], next[key]) || (checks[key]?.(prev[key], next[key]) ?? false);
	for (const key in next) if (!accepts(key)) return false;
	for (const key in prev) if (!(key in next) && !accepts(key)) return false;
	return true;
}

/** Lift a check to a list. A list that grew, shrank, or appeared is real data. */
function eachDiffersOnlyBy<T extends object>(checks: FieldCheck<T>) {
	return (prev: T[] | undefined, next: T[] | undefined): boolean =>
		!!prev &&
		!!next &&
		prev.length === next.length &&
		next.every((item, index) => differsOnlyBy(prev[index], item, checks));
}

type NavigationEntry = NonNullable<FilePreviewTab['navigationHistory']>[number];

const areSessionsScrollOnly = eachDiffersOnlyBy<Session>({
	terminalScrollTop: always,
	fileExplorerScrollPos: always,
	aiTabs: eachDiffersOnlyBy<AITab>({ scrollTop: always, isAtBottom: always }),
	filePreviewTabs: eachDiffersOnlyBy<FilePreviewTab>({
		scrollTop: always,
		navigationHistory: eachDiffersOnlyBy<NavigationEntry>({ scrollTop: always }),
	}),
});

/**
 * True when `next` holds the same agents, tabs, and data as `prev`, and only
 * scroll positions moved. An agent or tab that was added, removed, or reordered
 * has a different `id` at its index, so it counts as real data.
 */
export function isScrollOnlyChange(prev: Session[], next: Session[]): boolean {
	return areSessionsScrollOnly(prev, next);
}
