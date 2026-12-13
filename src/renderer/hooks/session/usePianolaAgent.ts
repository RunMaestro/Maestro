import { useEffect, useRef } from 'react';
import type { EncoreFeatureFlags, Session } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { applyDefaultAgentTokenProxy } from '../../services/agentGateway';
import { useSidebarNavStore } from '../../stores/sidebarNavStore';
import { generateId } from '../../utils/ids';
import { getHomeDirAsync } from '../../utils/homeDir';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../../shared/newAgentRecord';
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
 * - Does NOT call setActiveSessionId: creating Pianola on startup must not
 *   steal focus from the user's active agent.
 * - Guards against double creation with both a useRef "already ensured" flag
 *   and a `prev.some(s => s.isPianola)` check inside the setSessions updater.
 *
 * The Pianola Session mirrors the shape built by createNewSession
 * (useSessionCrud) so it is a valid, fully-formed claude-code agent.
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
		// Wait until sessions are hydrated from disk; otherwise we would race the
		// load and append a duplicate Pianola before the persisted one arrives.
		if (!sessionsLoaded) return;
		// Only ever auto-create while the flag is ON. When OFF, Pianola persists in
		// storage (if previously created) but stays hidden and is not created.
		if (!encoreFeatures.pianola) return;
		// Run once per session lifetime.
		if (ensuredRef.current) return;

		// Bail early if a Pianola agent already exists (covers the persisted case).
		if (useSessionStore.getState().sessions.some((s) => s.isPianola)) {
			ensuredRef.current = true;
			return;
		}

		ensuredRef.current = true;

		// Resolve the default working directory the same way the rest of the
		// renderer does (home dir via IPC), then create the agent. Fall back to a
		// tilde path which the main process expands if the IPC lookup fails.
		const resolveWorkingDir = getHomeDirAsync() ?? Promise.resolve('~');

		void resolveWorkingDir
			.catch(() => '~')
			.then(async (workingDir) => {
				const { setSessions } = useSessionStore.getState();
				let createdId: string | undefined;
				setSessions((prev) => {
					// Re-check inside the updater so two near-simultaneous runs cannot
					// both append a Pianola agent.
					if (prev.some((s) => s.isPianola)) return prev;

					const currentDefaults = useSettingsStore.getState();
					const baseRecord = buildNewAgentRecord(
						{
							id: generateId(),
							name: 'Pianola',
							toolType: 'claude-code',
							cwd: workingDir,
							saveToHistory: currentDefaults.defaultSaveToHistory,
							showThinking: currentDefaults.defaultShowThinking,
						},
						{ generateId }
					);
					createdId = baseRecord.id;

					const pianolaSession: Session = {
						...baseRecord,
						toolType: 'claude-code',
						isGitRepo: false,
						claudeInteractive: newAgentClaudeInteractive('claude-code'),
						isPianola: true,
					};

					return [...prev, pianolaSession];
				});
				if (createdId) await applyDefaultAgentTokenProxy(createdId);
			})
			.catch((error) => {
				// Allow a retry on the next render if creation failed unexpectedly.
				ensuredRef.current = false;
				if (error instanceof Error) {
					logger.error('Failed to ensure Pianola agent:', undefined, error);
				}
				void captureException(error, { tags: { feature: 'pianola' } });
			});
	}, [sessionsLoaded, encoreFeatures.pianola]);
}
