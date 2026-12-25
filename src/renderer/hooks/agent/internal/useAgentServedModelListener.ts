/**
 * useAgentServedModelListener - registers `window.maestro.process.onServedModel`
 *
 * The provider names the model a turn runs on when the turn starts (Claude
 * Code's `init`, the Codex thread). A turn sent on Auto records it on its stamp
 * (`recordAutoServedModel`), so its pill reads back the model that answered,
 * not `default` or the alias that was asked for. Turns not sent on Auto are
 * left alone.
 */

import { useEffect } from 'react';
import { useSessionStore, updateAiTab } from '../../../stores/sessionStore';
import { parseSessionId } from '../../../utils/sessionIdParser';
import { recordAutoServedModel } from '../../../utils/providerTabSessions';
import { useOwnedSessionGate } from './useOwnedSessionGate';

export function useAgentServedModelListener(): void {
	const ownedGate = useOwnedSessionGate();
	useEffect(() => {
		const unsubscribe = window.maestro.process.onServedModel?.((sessionId, model) => {
			// Window scoping: ignore agents this window doesn't own (broadcast events).
			if (!ownedGate.current?.(sessionId)) return;
			const { baseSessionId, tabId } = parseSessionId(sessionId);
			if (!tabId) return;
			const tab = useSessionStore
				.getState()
				.sessions.find((session) => session.id === baseSessionId)
				?.aiTabs.find((candidate) => candidate.id === tabId);
			// Perf: no write unless the stamp would change.
			if (!tab || recordAutoServedModel(tab, model) === tab) return;
			updateAiTab(baseSessionId, tabId, (current) => recordAutoServedModel(current, model));
		});
		return () => unsubscribe?.();
	}, [ownedGate]);
}
