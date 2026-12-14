import { useState, useEffect, useRef } from 'react';
import type { Session } from '../../types';
import {
	pickTerminalViewSessionSlice,
	type TerminalViewHandle,
	type TerminalViewSessionSlice,
} from '../../components/TerminalView';
import { useSessionStore } from '../../stores/sessionStore';
import { isSpawnInFlight } from '../../services/terminalSpawn';

/**
 * Maximum number of background terminal sessions kept mounted simultaneously.
 * Active, tiled, and live/starting-PTY sessions are never evicted; oldest
 * dormant/exited background sessions are evicted LRU when this cap is exceeded
 * so xterm buffers stay bounded without dropping output from running shells.
 */
export const MAX_MOUNTED_TERMINAL_SESSIONS = 6;

function isSessionTiled(session: Session | undefined): boolean {
	if (!session?.activeGroupId || !session.tabGroups?.length) return false;
	return session.tabGroups.some((g) => g.id === session.activeGroupId);
}

function hasLiveOrStartingPty(session: Session | undefined): boolean {
	if (!session?.terminalTabs?.length) return false;
	return session.terminalTabs.some((tab) => {
		if (tab.state === 'exited') return false;
		const state = tab.state as string;
		return (
			tab.pid > 0 ||
			tab.ptyInitialized === true ||
			state === 'busy' ||
			state === 'running' ||
			state === 'starting' ||
			isSpawnInFlight(session.id, tab.id)
		);
	});
}

/**
 * Compact primitive signature of live session IDs so Zustand never retains old
 * `Session[]` arrays (and their logs / file buffers) inside its previous-slice
 * reference while ignoring streaming updates.
 */
export function selectSessionIdsSignature(state: { sessions: Session[] }): string {
	const sessions = state.sessions;
	if (sessions.length === 0) return '';
	let sig = sessions[0].id;
	for (let i = 1; i < sessions.length; i++) {
		sig += '\0' + sessions[i].id;
	}
	return sig;
}

/**
 * Manages terminal session mounting lifecycle.
 *
 * Tracks which sessions have had their TerminalView mounted so switching
 * away and back doesn't destroy the xterm.js buffer contents. Stores only a
 * narrow `TerminalViewSessionSlice` per mounted session (never full `Session`
 * objects with `fileTree` or `aiTabs[].logs`), enforces an LRU cap on mounted
 * background terminals, and cleans up deleted sessions or closed terminal tabs.
 */
export function useTerminalMounting(activeSession: Session | null) {
	// Map of sessionId -> TerminalViewHandle for each mounted terminal session.
	// Using a Map instead of a single ref so we can keep terminals alive for all sessions,
	// not just the currently active one.
	const terminalViewRefs = useRef<Map<string, TerminalViewHandle>>(new Map());

	// Tracks which sessions have had their TerminalView mounted (by session ID)
	// in LRU order (oldest first, most recently active last).
	// Stores ONLY the narrow TerminalViewSessionSlice so switching away never
	// retains stale `fileTree` or `aiTabs[].logs` snapshots in RAM.
	const mountedTerminalSessionsRef = useRef<Map<string, TerminalViewSessionSlice>>(new Map());
	const [mountedTerminalSessionIds, setMountedTerminalSessionIds] = useState<string[]>([]);

	const [terminalSearchOpen, setTerminalSearchOpen] = useState(false);

	// Narrow primitive subscription: only re-renders when sessions are added,
	// removed, or reordered (never on streaming content updates and never
	// retaining old `Session[]` payloads in Zustand's previous-slice reference).
	// Used to clean up deleted sessions from mountedTerminalSessionIds.
	const sessionIdsSignature = useSessionStore(selectSessionIdsSignature);

	// Add session to the mounted set when it becomes active and has terminal tabs.
	// Refresh its narrow slice and LRU recency when terminal-relevant fields change.
	// Remove it when its terminal tabs are all closed.
	// Deliberately omits streaming fields (aiTabs, aiLogs, usageStats, fileTree) so
	// AI output streaming never re-runs this effect.
	useEffect(() => {
		if (!activeSession) return;
		const mountedMap = mountedTerminalSessionsRef.current;
		const hasTerminalTabs = (activeSession.terminalTabs?.length ?? 0) > 0;

		if (hasTerminalTabs) {
			const slice = pickTerminalViewSessionSlice(activeSession);
			// Refresh LRU position (delete + set moves key to the end of Map iteration order).
			mountedMap.delete(activeSession.id);
			mountedMap.set(activeSession.id, slice);

			// Enforce LRU cap by evicting oldest dormant/exited background sessions while
			// skipping the active session, tiled sessions, and any session with a live
			// or starting PTY so unmounting TerminalView never drops live shell output.
			const evictedIds = new Set<string>();
			if (mountedMap.size > MAX_MOUNTED_TERMINAL_SESSIONS) {
				const sessionsById = new Map(useSessionStore.getState().sessions.map((s) => [s.id, s]));
				for (const candidateId of mountedMap.keys()) {
					if (mountedMap.size <= MAX_MOUNTED_TERMINAL_SESSIONS) break;
					if (candidateId === activeSession.id) continue;
					const liveSession = sessionsById.get(candidateId);
					if (isSessionTiled(liveSession) || hasLiveOrStartingPty(liveSession)) continue;
					mountedMap.delete(candidateId);
					terminalViewRefs.current.delete(candidateId);
					evictedIds.add(candidateId);
				}
			}

			setMountedTerminalSessionIds((prev) => {
				const hasCurrent = prev.includes(activeSession.id);
				if (hasCurrent && evictedIds.size === 0) return prev;
				const next = evictedIds.size > 0 ? prev.filter((id) => !evictedIds.has(id)) : prev.slice();
				if (!hasCurrent) {
					next.push(activeSession.id);
				}
				return next;
			});
		} else if (mountedMap.has(activeSession.id)) {
			// Last terminal tab was closed - remove from mounted set.
			mountedMap.delete(activeSession.id);
			terminalViewRefs.current.delete(activeSession.id);
			setMountedTerminalSessionIds((prev) => prev.filter((id) => id !== activeSession.id));
		}
	}, [
		activeSession?.id,
		activeSession?.cwd,
		activeSession?.remoteCwd,
		activeSession?.shellCwd,
		activeSession?.fullPath,
		activeSession?.projectRoot,
		activeSession?.toolType,
		activeSession?.inputMode,
		activeSession?.terminalTabs,
		activeSession?.activeTerminalTabId,
		activeSession?.sshRemoteId,
		activeSession?.sessionSshRemoteConfig,
		activeSession?.customEnvVars,
	]);

	// Evict sessions that were deleted entirely from the store.
	useEffect(() => {
		const liveIds = new Set(useSessionStore.getState().sessions.map((s) => s.id));
		setMountedTerminalSessionIds((prev) => {
			const filtered = prev.filter((id) => liveIds.has(id));
			if (filtered.length !== prev.length) {
				// Also clean up the snapshot and handle refs.
				prev
					.filter((id) => !liveIds.has(id))
					.forEach((id) => {
						mountedTerminalSessionsRef.current.delete(id);
						terminalViewRefs.current.delete(id);
					});
				return filtered;
			}
			return prev; // Same reference -> no re-render
		});
	}, [sessionIdsSignature]);

	// Close terminal search when switching away from terminal mode
	useEffect(() => {
		if (activeSession?.inputMode !== 'terminal') {
			setTerminalSearchOpen(false);
		}
	}, [activeSession?.inputMode]);

	return {
		terminalViewRefs,
		mountedTerminalSessionIds,
		mountedTerminalSessionsRef,
		terminalSearchOpen,
		setTerminalSearchOpen,
	};
}
