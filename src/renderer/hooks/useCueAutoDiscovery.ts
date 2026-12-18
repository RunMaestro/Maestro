import { useEffect, useRef } from 'react';
import type { EncoreFeatureFlags } from '../types';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { selectCueDiscoverySignature } from '../stores/sessionEquality';
import { notifyToast } from '../stores/notificationStore';
import { flushSessionPersistenceNow } from '../services/sessionPersistenceFlush';
import { captureException } from '../utils/sentry';
import { logger } from '../utils/logger';
import { filterLiveAgents } from '../../shared/agentVisibility';

/**
 * useCueAutoDiscovery - auto-discovers .maestro/cue.yaml files for sessions.
 *
 * Integration points:
 * 1. After sessions are restored on app launch, refreshes all sessions
 * 2. When a new session is created, refreshes that session
 * 3. When a session's projectRoot changes (the agent was moved to another
 *    directory), refreshes it against the new root
 * 4. When a session is removed, notifies the engine to clean up
 * 5. When the maestroCue encore feature is toggled on, starts the engine
 * 6. When the maestroCue encore feature is toggled off, stops the engine
 *
 * Session discovery runs only while the encore feature is on: a disabled
 * feature has no footprint, so no cue.yaml is scanned and the Left Bar shows
 * no Cue indicator. Switching it back on rescans every agent (point 5).
 *
 * PERF: Subscribes to a compact id+projectRoot signature (not the full
 * sessions array) so streaming log/token updates do not re-render App.
 * Session objects are read via getState() inside effects at event time.
 */
/** True when the session still exists at the exact projectRoot captured before an awaited save. */
function isSessionStillAtRoot(sessionId: string, root: string): boolean {
	return selectSessionById(sessionId)(useSessionStore.getState())?.projectRoot === root;
}

export function useCueAutoDiscovery(encoreFeatures: EncoreFeatureFlags, isLifecycleOwner = true) {
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	const cueDiscoverySignature = useSessionStore(selectCueDiscoverySignature);
	// id → projectRoot so root moves (same id, new cwd) are detected.
	const prevSessionRootsRef = useRef<Map<string, string>>(new Map());
	const prevMaestroCueEnabledRef = useRef<boolean>(encoreFeatures.maestroCue);
	const initialScanDoneRef = useRef(false);
	const lifecycleOwnerRef = useRef(isLifecycleOwner);
	const lifecycleGenerationRef = useRef(0);
	// Serializes in-flight enable/disable IPC calls so rapid toggles
	// (ON → OFF → ON) can't interleave and leave the engine in a state
	// that disagrees with the observed flag value.
	const toggleChainRef = useRef<Promise<void>>(Promise.resolve());

	// Invalidate queued toggle work whenever lifecycle ownership changes or the
	// hook unmounts. A queued callback must re-check this token before IPC work.
	useEffect(() => {
		lifecycleOwnerRef.current = isLifecycleOwner;
		const generation = ++lifecycleGenerationRef.current;
		return () => {
			if (lifecycleGenerationRef.current === generation) {
				lifecycleGenerationRef.current += 1;
				lifecycleOwnerRef.current = false;
			}
		};
	}, [isLifecycleOwner]);

	// Track session additions, removals, and projectRoot moves while Cue is on.
	useEffect(() => {
		if (!isLifecycleOwner || !sessionsLoaded) return;

		// Live agents only: a dormant Pianola (flag off) is never registered.
		const sessions = filterLiveAgents(useSessionStore.getState().sessions, encoreFeatures);
		const currentRoots = new Map(sessions.map((s) => [s.id, s.projectRoot ?? '']));
		const prevRoots = prevSessionRootsRef.current;

		// --- Cue off: no IPC at all ---
		// Record the roots so nothing reads as "new" once Cue comes back on; the
		// enable path in the toggle effect below rescans every agent itself.
		if (!encoreFeatures.maestroCue) {
			initialScanDoneRef.current = true;
			prevSessionRootsRef.current = currentRoots;
			return;
		}

		// --- Initial scan after sessions are loaded ---
		// Defer briefly past first paint and bound concurrency so 40+ agents do not
		// fire a 40-way IPC + filesystem burst during cold startup. Mark
		// `initialScanDoneRef` only when the timer fires so React StrictMode
		// cleanup or a session/flag change within 1200ms reschedules cleanly
		// instead of permanently skipping discovery.
		if (!initialScanDoneRef.current) {
			const generation = lifecycleGenerationRef.current;
			const runScan = async () => {
				const liveSessions = filterLiveAgents(useSessionStore.getState().sessions, encoreFeatures);
				const liveRoots = new Map(liveSessions.map((s) => [s.id, s.projectRoot ?? '']));
				initialScanDoneRef.current = true;
				prevSessionRootsRef.current = liveRoots;
				const targets = liveSessions
					.filter((s) => Boolean(s.projectRoot))
					.map((s) => ({ id: s.id, projectRoot: s.projectRoot! }));
				if (targets.length === 0) return;
				// An agent added or moved just before the scan may not be saved yet (see below).
				await flushSessionPersistenceNow();
				const CONCURRENCY = 4;
				let cursor = 0;
				const worker = async () => {
					while (cursor < targets.length) {
						if (!lifecycleOwnerRef.current || lifecycleGenerationRef.current !== generation) {
							return;
						}
						const target = targets[cursor++];
						// Closed, or moved to another root, while waiting on the save.
						if (!isSessionStillAtRoot(target.id, target.projectRoot)) continue;
						try {
							await window.maestro.cue.refreshSession(target.id, target.projectRoot);
						} catch (err) {
							logger.error('[CueAutoDiscovery] Failed to refresh session:', undefined, err);
						}
					}
				};
				await Promise.all(
					Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker())
				);
			};
			const timer = setTimeout(() => {
				if (!lifecycleOwnerRef.current || lifecycleGenerationRef.current !== generation) return;
				void runScan();
			}, 1200);
			return () => clearTimeout(timer);
		}

		// --- Detect new sessions and projectRoot moves ---
		// Main reads an agent's root from its saved copy, and saves are debounced. Asked any
		// sooner, it does not know a new agent yet (so its cue.yaml stayed unloaded until a
		// restart) and reads a moved one's old directory. One save covers the whole pass.
		let saved: Promise<boolean> | null = null;
		const refreshOnceSaved = async (sessionId: string, root: string) => {
			saved ??= flushSessionPersistenceNow(useSessionStore.getState().sessions);
			await saved;
			// Closed, or moved again, while the save ran: that change has its own pass.
			if (!isSessionStillAtRoot(sessionId, root)) return;
			await window.maestro.cue.refreshSession(sessionId, root);
		};
		for (const session of sessions) {
			const root = session.projectRoot ?? '';
			const prevRoot = prevRoots.get(session.id);

			if (prevRoot === undefined) {
				if (root) {
					refreshOnceSaved(session.id, root).catch((err) =>
						logger.error('[CueAutoDiscovery] Failed to refresh session:', undefined, err)
					);
				}
				continue;
			}

			if (prevRoot === root) continue;

			// Same agent id, different root: clear the old registration then
			// refresh against the new path (or leave cleared if root is empty).
			window.maestro.cue
				.removeSession(session.id)
				.then(async () => {
					if (!root) return;
					return refreshOnceSaved(session.id, root);
				})
				.catch((err) =>
					logger.error('[CueAutoDiscovery] Failed to move session projectRoot:', undefined, err)
				);
		}

		// --- Detect removed sessions ---
		for (const prevId of prevRoots.keys()) {
			if (!currentRoots.has(prevId)) {
				window.maestro.cue
					.removeSession(prevId)
					.catch((err) =>
						logger.error('[CueAutoDiscovery] Failed to remove session:', undefined, err)
					);
			}
		}

		prevSessionRootsRef.current = currentRoots;
	}, [
		cueDiscoverySignature,
		isLifecycleOwner,
		sessionsLoaded,
		encoreFeatures.maestroCue,
		encoreFeatures.pianola,
	]);

	// Track encore feature toggle. Queues enable/disable calls on a single
	// chain so rapid ON/OFF/ON toggles always apply in the order the user
	// triggered them - not in IPC-response order.
	useEffect(() => {
		if (!isLifecycleOwner || !sessionsLoaded) return;

		const wasEnabled = prevMaestroCueEnabledRef.current;
		const isEnabled = encoreFeatures.maestroCue;
		prevMaestroCueEnabledRef.current = isEnabled;

		if (wasEnabled === isEnabled) return;

		const sessionsSnapshot = filterLiveAgents(
			useSessionStore.getState().sessions,
			encoreFeatures
		).filter((session) => !!session.projectRoot);
		const lifecycleGeneration = lifecycleGenerationRef.current;
		const canRun = () =>
			lifecycleOwnerRef.current && lifecycleGenerationRef.current === lifecycleGeneration;

		toggleChainRef.current = toggleChainRef.current.then(async () => {
			if (!canRun()) return;
			if (isEnabled) {
				try {
					if (!canRun()) return;
					await window.maestro.cue.enable();
					await flushSessionPersistenceNow();
					if (!canRun()) return;
					await Promise.all(
						sessionsSnapshot.map((session) =>
							canRun() && isSessionStillAtRoot(session.id, session.projectRoot!)
								? window.maestro.cue
										.refreshSession(session.id, session.projectRoot)
										.catch((err) =>
											logger.error('[CueAutoDiscovery] Failed to refresh session:', undefined, err)
										)
								: Promise.resolve()
						)
					);
				} catch (err) {
					if (!canRun()) return;
					logger.error('[CueAutoDiscovery] Failed to enable Cue:', undefined, err);
					captureException(err, { extra: { action: 'maestro.cue.enable' } });
					notifyToast({
						type: 'error',
						title: 'Cue engine failed to start',
						message:
							err instanceof Error
								? err.message
								: 'Re-toggle Maestro Cue in Settings → Plugins to retry.',
					});
				}
			} else {
				try {
					if (!canRun()) return;
					await window.maestro.cue.disable();
				} catch (err) {
					if (!canRun()) return;
					logger.error('[CueAutoDiscovery] Failed to disable Cue:', undefined, err);
					captureException(err, { extra: { action: 'maestro.cue.disable' } });
					notifyToast({
						type: 'error',
						title: 'Cue engine failed to stop',
						message:
							err instanceof Error
								? err.message
								: 'The engine may still be running. Restart the app if issues persist.',
					});
				}
			}
		});
	}, [encoreFeatures.maestroCue, isLifecycleOwner, sessionsLoaded]);
}
