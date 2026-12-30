/**
 * useModelRefusalListener - registers `window.maestro.process.onModelRefusal`
 *
 * A turn ended with the model refusing it. With automatic refusal side-stepping
 * on, the retry engine takes it from here (`scheduleRefusalSideStep`); otherwise
 * the refusal stays in the transcript as the provider wrote it.
 *
 * A one-shot effect, so only the desktop renderer that owns the agent acts. Only
 * a chat tab's turn qualifies: a turn with no tab is side-stepped in the main process
 * (`refusal-hold.ts`).
 */

import { useEffect } from 'react';

import { followRefusalModelWindow } from '../../../services/refusalModelWindow';
import { scheduleRefusalSideStep } from '../../../stores/retryStore';
import { parseSessionId } from '../../../utils/sessionIdParser';
import { useOwnedProcessEvent } from './useOwnedSessionGate';

export function useModelRefusalListener(): void {
	// A refusal is handled at once, so the Refusal model's window is read ahead.
	useEffect(followRefusalModelWindow, []);
	useOwnedProcessEvent(
		'onModelRefusal',
		(sessionId, refusal) => {
			const { baseSessionId, tabId, type } = parseSessionId(sessionId);
			if (!tabId || type !== 'ai-tab') return;
			scheduleRefusalSideStep(baseSessionId, tabId, refusal);
		},
		{ sideEffectOnly: true }
	);
}
