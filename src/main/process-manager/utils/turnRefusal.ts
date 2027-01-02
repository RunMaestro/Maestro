import type { EventEmitter } from 'events';
import { REFUSAL_LOG_CONTEXT, type TurnRefusal } from '../../../shared/modelRefusal';
import { generateUUID } from '../../../shared/uuid';
import { logger } from '../../utils/logger';
import type { ManagedProcess } from '../types';

/**
 * Report a refused turn. StdoutHandler calls this for a line that arrived whole,
 * ExitHandler for the last line of a stream that ended without a newline and for
 * a turn that never wrote its ending.
 *
 * `turn-refused` fires for every refusal, so all of them are counted.
 * `model-refusal` fires only for one the renderer can act on: not one the
 * provider's fallback already answered, and not after a Stop, like the errors.
 */
export function emitTurnRefusal(
	emitter: EventEmitter,
	sessionId: string,
	managedProcess: ManagedProcess,
	turn: TurnRefusal,
	options: { turnEnded: boolean }
): void {
	const { toolType } = managedProcess;
	const refusal = { ...turn.refusal, eventId: generateUUID() };
	if (!managedProcess.interrupted) {
		// Every refusal, side-stepped or not: what to search the System Logs for.
		logger.info(
			turn.recovered ? 'Model refused, and its fallback answered' : 'Model refused the turn',
			REFUSAL_LOG_CONTEXT,
			{ sessionId, toolType, ...refusal }
		);
	}
	emitter.emit('turn-refused', sessionId, toolType, { ...turn, refusal }, managedProcess.startTime);
	// Ahead of `model-refusal`: a side-step takes the notice out with the refused exchange.
	if (turn.notice && !managedProcess.interrupted) {
		emitter.emit('stderr', sessionId, `${turn.notice}\n`);
	}
	if (options.turnEnded && !turn.recovered && !managedProcess.interrupted) {
		emitter.emit('model-refusal', sessionId, refusal);
	}
}
