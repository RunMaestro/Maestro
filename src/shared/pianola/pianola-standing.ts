/**
 * What Pianola may do right now, by the word the owner gave last. PURE.
 *
 * "Only watch" and "Pause everything" are promises about every message, whatever wrote it:
 * a saved rule, a judge, a finished turn, a task of a plan. So they are asked here, by
 * everything that sends, and not once per kind of message.
 */

import { everythingTarget, watchLists } from './pianola-everything';
import type { PianolaScopeCandidate } from './pianola-scope';
import type { PianolaSupervisedTarget } from './storage';

export const ONLY_WATCHES = 'Pianola only watches here, so it sends nothing';

type Standing = Pick<PianolaScopeCandidate, 'drive' | 'onlyWatch' | 'selection'>;

/**
 * Whether the owner told Pianola to only watch these agents. A list from before there was
 * a choice says neither, and keeps answering where a rule or a judge of its own allows it.
 */
export const onlyWatches = ({ drive, onlyWatch, selection }: Standing): boolean =>
	drive !== true && (onlyWatch === true || selection.mode === 'everything');

/** Why everything that works through no list of its own holds back, or null when it goes on. */
export function holdsBack(
	targets: readonly PianolaSupervisedTarget[]
): 'only-watch' | 'paused' | null {
	const everything = everythingTarget(targets);
	const lists = everything?.selection ? [everything] : watchLists(targets);
	const of = (list: (typeof lists)[number]): boolean =>
		onlyWatches({ ...list, selection: list.selection! });
	const running = lists.filter((list) => list.enabled);
	if (running.length > 0) return running.every(of) ? 'only-watch' : null;
	// A paused list from before the choice stops only itself, as it always did.
	return lists.some((list) => list.drive === true || of(list)) ? 'paused' : null;
}
