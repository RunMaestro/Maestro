/**
 * Which agents the Left Bar and the command palette offer Export Agent for.
 */

import type { Session } from '../types';
import { isStationPointer } from '../../shared/maestro-lib/agents/lift-pointer';

/** Whether the local row is eligible for bundling. */
export function canExportAgent(
	session: Pick<Session, 'toolType' | 'isPianola' | 'liftedTo'>
): boolean {
	return (
		session.toolType !== 'terminal' && !session.isPianola && !isStationPointer(session.liftedTo)
	);
}
