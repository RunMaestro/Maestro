import { useEffect, useRef } from 'react';
import type { EncoreFeatureFlags } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { ensurePianolaAgent } from '../../services/pianolaNavigation';
import { captureException } from '../../utils/sentry';
import { logger } from '../../utils/logger';

/**
 * usePianolaAgent - ensures the single pinned Pianola manager agent exists.
 *
 * Pianola is a real claude-code-backed agent (a Session with isPianola: true)
 * so the user can click it and chat through the existing agent chat system.
 * It is rendered at the very top of the Left Bar and is excluded from the
 * normal session categories (Bookmarks / Groups / Ungrouped).
 *
 * Behavior:
 * - Runs only after sessions have hydrated from disk (gated on sessionsLoaded)
 *   so it cannot race the load and create duplicates.
 * - Creates exactly one Pianola agent when the `pianola` Encore flag is ON and
 *   none exists yet. Never auto-creates while the flag is OFF.
 * - Runs once per launch: an agent the user removes stays gone until they open
 *   Pianola again, which recreates it (`openPianola`).
 */
export function usePianolaAgent(encoreFeatures: EncoreFeatureFlags): void {
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	const ensuredRef = useRef(false);

	// The Pianola agent outlives its flag in the session store. If it is the
	// ACTIVE agent when the flag goes off (or is the one restored at startup with
	// the flag already off), the main panel would keep showing an agent that has
	// no Left Bar row. Move to the first agent the Left Bar is drawing (already
	// scoped to this window), else to any other agent. With no other agent there
	// is nowhere to go, so the selection stays.
	const activeIsHiddenPianola = useSessionStore(
		(s) =>
			!encoreFeatures.pianola &&
			s.sessions.some((session) => session.id === s.activeSessionId && session.isPianola)
	);
	useEffect(() => {
		if (!sessionsLoaded || !activeIsHiddenPianola) return;
		const { sessions, setActiveSessionId } = useSessionStore.getState();
		const next =
			useSidebarNavStore.getState().visibleSessions.find((session) => !session.isPianola) ??
			sessions.find((session) => !session.isPianola);
		if (next) setActiveSessionId(next.id);
	}, [sessionsLoaded, activeIsHiddenPianola]);

	useEffect(() => {
		if (!sessionsLoaded || !encoreFeatures.pianola || ensuredRef.current) return;
		ensuredRef.current = true;
		ensurePianolaAgent().catch((error: unknown) => {
			// Allow a retry on the next render if creation failed unexpectedly.
			ensuredRef.current = false;
			logger.error('Failed to ensure Pianola agent:', undefined, error);
			void captureException(error, { tags: { feature: 'pianola' } });
		});
	}, [sessionsLoaded, encoreFeatures.pianola]);
}
