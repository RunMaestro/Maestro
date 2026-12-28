/**
 * Tell this desktop's other windows and its Federation clients that a message was accepted for a
 * tab (`process:user-input`). A turn's output already travels through the process events, but its
 * message is this window's own state: without the broadcast a web-desktop peer or a client of this
 * host sees it only when the answer comes back. A headless host emits the same `user` turn event.
 */

import type { LogEntry } from '../types';
import { getInputBroadcastOriginId } from '../utils/ids';
import { logger } from '../utils/logger';

export function broadcastUserInput(
	payload: {
		sessionId: string;
		tabId: string | undefined;
		inputMode: 'ai' | 'terminal';
		entry: LogEntry & { source: 'user' };
	},
	errorLabel: string
): void {
	window.maestro.process
		.broadcastUserInput({
			originId: getInputBroadcastOriginId(),
			...payload,
		})
		.catch((error) => {
			logger.error(errorLabel, undefined, error);
		});
}
