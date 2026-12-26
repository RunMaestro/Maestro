import type { LogEntry } from '../types';
import { runningTurnMessageIndex } from '../../shared/maestro-lib/agents/rules';
import { TURN_CANCELED_NOTE } from '../../shared/maestro-lib/store/transcript';
import { generateId } from './ids';

/**
 * `logs` ending on the line that says the person stopped the turn. A Stop pressed in a browser
 * writes it there at once, and the window that owns the transcript writes it when the turn's
 * process exits, so its id comes from the turn's message: both copies are one row once they sync.
 */
export function withCanceledNote(logs: LogEntry[]): LogEntry[] {
	const message = logs[runningTurnMessageIndex(logs)];
	const id = message ? `turn-canceled-${message.id}` : generateId();
	return [
		...logs.filter((log) => log.id !== id),
		{ id, timestamp: Date.now(), source: 'system', text: TURN_CANCELED_NOTE },
	];
}
