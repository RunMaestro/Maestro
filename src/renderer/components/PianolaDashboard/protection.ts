/** What holds a step that cannot be undone, in a turn that Pianola started, besides reading it right. */

import { resolveHarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { protectionOf, type TurnProtection } from '../../../shared/pianola/turn/tool-guard';
import type { Session } from '../../types';
import { isSessionRemote } from '../../utils/sessionHelpers';

/** Short, for one row of the list. */
export const PROTECTION_WORDS: Record<TurnProtection, string> = {
	blocks: 'A step that cannot be undone is refused, unless your words cover it',
	stops: 'Its turn is ended at a step that cannot be undone. A quick one gets through',
	told: 'Only told what your words cover. Nothing here can hold a step in time',
};

export const protectionOfAgent = (session: Session): TurnProtection =>
	protectionOf({
		toolType: session.toolType,
		ssh: isSessionRemote(session),
		native: resolveHarnessControlMode(session) === 'native',
	});

/** One line about all of them, the weakest first. */
export function describeProtection(sessions: readonly Session[]): string {
	const count = { blocks: 0, stops: 0, told: 0 };
	for (const session of sessions) count[protectionOfAgent(session)] += 1;
	const agents = (n: number): string => (n === 1 ? '1 agent' : `${n} agents`);
	return [
		count.blocks + count.stops > 0 &&
			'A step that cannot be undone, and that they do not cover, is held as well.',
		count.told > 0 &&
			`${agents(count.told)} can only be told. Leave ${count.told === 1 ? 'it' : 'them'} out where that is not enough.`,
		count.stops > 0 &&
			`${agents(count.stops)} ${count.stops === 1 ? 'has its' : 'have their'} turn ended when such a step starts, but a quick one gets through.`,
		count.blocks > 0 &&
			`${agents(count.blocks)} ${count.blocks === 1 ? 'has' : 'have'} it refused before it runs, and ${count.blocks === 1 ? 'goes' : 'go'} on with the rest.`,
		// What a rule can recognize is limited, and that holds for all of them.
		count.blocks + count.stops > 0 &&
			'This works for steps that Maestro recognizes for certain. Everything else goes through, also a script that hides what it does.',
	]
		.filter(Boolean)
		.join(' ');
}
