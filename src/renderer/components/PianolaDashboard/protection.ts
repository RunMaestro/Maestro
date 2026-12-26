/** What keeps a turn that Pianola started from a hard stop, besides reading it right. */

import { resolveHarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { protectionOf, type TurnProtection } from '../../../shared/pianola/turn/tool-guard';
import type { Session } from '../../types';
import { isSessionRemote } from '../../utils/sessionHelpers';

/** Short, for one row of the list. */
export const PROTECTION_WORDS: Record<TurnProtection, string> = {
	asks: 'Asks you before a risky command it recognizes',
	blocks: 'Risky commands it recognizes are refused. Scripts can get past',
	stops: 'Stopped when a risky command starts. A quick one gets through',
	told: 'Only told not to run risky commands. Nothing here can stop one in time',
};

export const protectionOfAgent = (session: Session): TurnProtection =>
	protectionOf({
		toolType: session.toolType,
		ssh: isSessionRemote(session),
		native: resolveHarnessControlMode(session) === 'native',
	});

/** One line about all of them, the weakest first. */
export function describeProtection(sessions: readonly Session[]): string {
	const count = { asks: 0, blocks: 0, stops: 0, told: 0 };
	for (const session of sessions) count[protectionOfAgent(session)] += 1;
	const agents = (n: number): string => (n === 1 ? '1 agent' : `${n} agents`);
	return [
		count.told > 0 &&
			`${agents(count.told)} can only be told. Leave ${count.told === 1 ? 'it' : 'them'} out where that is not enough.`,
		count.stops > 0 &&
			`${agents(count.stops)} ${count.stops === 1 ? 'is' : 'are'} stopped when a risky command starts, but a quick one gets through.`,
		count.blocks > 0 && `At ${agents(count.blocks)} a risky command is refused before it runs.`,
		count.asks > 0 &&
			`${agents(count.asks)} ${count.asks === 1 ? 'asks' : 'ask'} you before a risky command.`,
		// What a rule can recognize is limited, and that holds for all of them.
		count.asks + count.blocks + count.stops > 0 &&
			'That works for commands it recognizes. Programs, scripts and code that hide what they do can get past.',
	]
		.filter(Boolean)
		.join(' ');
}
