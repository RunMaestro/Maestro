/**
 * The turn a chat tab came to rest on, for features that read it once it ends
 * (Auto Drive, the declined-step offer). The rules are the library's.
 */

import {
	readFinishedTurn as readTurn,
	type FinishedTurn as LibFinishedTurn,
} from '../../shared/maestro-lib/turns/finished-turn';
import type { AITab, LogEntry } from '../types';

export type FinishedTurn = LibFinishedTurn<LogEntry>;

/** Read it, or `null` when there is none of the user's to read. */
export const readFinishedTurn = (tab: AITab): FinishedTurn | null => readTurn(tab);
