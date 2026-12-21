/**
 * Bump a lifetime activity counter from wherever the action happens.
 *
 * The callers are delegation choke points (a consult send, a dispatch, a group
 * chat moderator turn, a Cue run start) in modules that otherwise know nothing
 * about the stats DB. So this module imports nothing heavy: startup registers
 * the sink that writes the count (`wireActivityCounters()` in
 * `activity-counter-sink.ts`), and until then, or in a test, a bump does
 * nothing.
 *
 * Counting is a side note to each action, so this never throws: a failing
 * sink is logged at debug level and the action goes on.
 */

import { logger } from '../utils/logger';
import type { ActivityCounter } from '../../shared/activityCounters';

type ActivityCounterSink = (counter: ActivityCounter) => void;

let sink: ActivityCounterSink | null = null;

/** Register (or, with null, remove) the function that persists a bump. */
export function setActivityCounterSink(next: ActivityCounterSink | null): void {
	sink = next;
}

/** Add one to a lifetime activity counter. Never throws. */
export function recordActivityCounter(counter: ActivityCounter): void {
	if (!sink) return;
	try {
		sink(counter);
	} catch (error) {
		logger.debug(`Skipped activity counter ${counter}`, '[StatsDB]', {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
