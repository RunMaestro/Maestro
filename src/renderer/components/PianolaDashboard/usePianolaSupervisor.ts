/**
 * Pianola supervisor (watch) state for the dashboard.
 *
 * The desktop supervisor maintains scope workers and single-chat watches in the
 * shared registry. This hook adds the session-store subscription, the polled
 * `supervisor.list()` fetch, and the add/remove/toggle actions. Every channel
 * rejects with 'PianolaDisabled' when the Encore flag is off, which we treat as
 * "nothing watched".
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Session } from '../../types';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import type {
	PianolaSupervisorHealth,
	PianolaSupervisedState,
} from '../../../main/pianola/pianola-supervisor';
import type { PianolaSupervisorSnapshot } from '../../../main/ipc/handlers/pianola';
import type {
	PianolaReaderSetting,
	PianolaReaderTestResult,
} from '../../../main/pianola/pianola-turn-reader';
import type { PianolaSweepResult } from '../../../main/pianola/pianola-driver-host';
import type { PianolaJudgeState } from '../../../shared/pianola/judge-answers';
import { notifyToast } from '../../stores/notificationStore';
import { captureException } from '../../utils/sentry';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { describeFailure } from './failure';
import { publishWatching } from './usePianolaFeed';

/** A currently-watched agent, with live daemon health when a child is running. */
export interface WatchedAgentRow {
	/** Supervisor target id, for setEnabled/remove. */
	targetId: string;
	agentId: string;
	agentName: string;
	tabId?: string;
	migratedToScopeId?: string;
	enabled: boolean;
	/** Live child state, when the daemon currently has one for this target. */
	state?: PianolaSupervisedState;
	lastError?: string;
}

/** Short id fallback for an agent whose session is no longer loaded. */
function shortId(id: string): string {
	return id.slice(0, 6);
}

/**
 * Pure derivation of the single-chat watches from live sessions + the supervisor
 * snapshot, enriched with agent names and live health. Whole-agent watching is
 * projected in `watch.ts`.
 */
export function deriveWatchState(
	sessions: readonly Session[],
	targets: readonly PianolaSupervisedTarget[],
	health: readonly PianolaSupervisorHealth[]
): { watched: WatchedAgentRow[] } {
	const nameById = new Map(sessions.map((s) => [s.id, s.name] as const));
	const healthById = new Map(health.map((h) => [h.id, h] as const));

	const watchTargets = targets.filter(
		(t) => t.kind === 'watch' && typeof t.agentId === 'string' && t.agentId.length > 0
	);
	const watched: WatchedAgentRow[] = watchTargets.map((t) => {
		const agentId = t.agentId as string;
		const h = healthById.get(t.id);
		return {
			targetId: t.id,
			agentId,
			agentName: nameById.get(agentId) ?? shortId(agentId),
			tabId: t.tabId,
			migratedToScopeId: t.migratedToScopeId,
			enabled: t.enabled,
			...(h ? { state: h.state } : {}),
			...(h?.lastError ? { lastError: h.lastError } : {}),
		};
	});

	return { watched };
}

const POLL_MS = 4000;

export interface SaveRefusal {
	reason: string;
	/** Watches that stand in the way and would have to stop first. */
	blockedBy: string[];
}

export interface PianolaSupervisorState {
	/** False until the registry has been read once, so "nothing watched" is never a guess. */
	loaded: boolean;
	/** The last read failed; the rest of the state is the last good one. */
	error: string | null;
	targets: PianolaSupervisedTarget[];
	health: PianolaSupervisorHealth[];
	checkpoints: PianolaSupervisorSnapshot['checkpoints'];
	/** The host accepts this window's choice of agents. */
	canConfigure: boolean;
	/** Lists approved before the current rules; their planned tasks wait for a new approval. */
	rulesChangedFor: string[];
	/** The rules those approvals were given for. Null when no copy was kept. */
	approvedRules: PianolaSupervisorSnapshot['approvedRules'];
	/** Whether questions no rule fits may be judged. */
	judge: PianolaJudgeState;
	setJudgeAnswers: (allowed: boolean) => Promise<void>;
	/** The model that reads finished turns, by name. */
	reader: PianolaSupervisorSnapshot['reader'];
	setReader: (setting: PianolaReaderSetting) => Promise<void>;
	/** Run a tool-less health probe against the currently saved turn reader. */
	testReader?: () => Promise<PianolaReaderTestResult>;
	/** Immediately sweep pre-existing idle waiting chats across active driving scopes. */
	sweepWaiting?: () => Promise<PianolaSweepResult>;
	/** Resolves to null when saved. */
	saveScope: (target: Partial<PianolaSupervisedTarget>) => Promise<SaveRefusal | null>;
	watched: WatchedAgentRow[];
	autoWatchNewAgents: boolean;
	setAutoWatchNewAgents: (enabled: boolean) => Promise<void>;
	watch: (agentId: string, tabId: string) => Promise<void>;
	unwatch: (targetId: string) => Promise<void>;
	setEnabled: (targetId: string, enabled: boolean) => Promise<void>;
	/** Keep the watched agents going, or only watch them. */
	setDrive: (drive: boolean) => Promise<SaveRefusal | null>;
	leaveOut: (subject: { agentId: string } | { groupId: string }, out: boolean) => Promise<void>;
	refresh: () => void;
}

const NOTHING_WATCHED: PianolaSupervisorSnapshot = {
	targets: [],
	health: [],
	checkpoints: [],
	canConfigure: false,
	rulesChangedFor: [],
	approvedRules: {},
	judge: { allowed: true, everywhere: false, projects: [] },
	reader: { name: null, setting: { mode: 'strong' } },
};

/** True when an IPC rejection is the gated 'PianolaDisabled' error (feature off). */
function isPianolaDisabled(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return message.includes('PianolaDisabled');
}

/**
 * Live watch state. Subscribes to the session store and polls the supervisor
 * registry; the mutators write through `window.maestro.pianola.supervisor` and
 * apply the returned snapshot immediately so the UI updates without waiting for
 * the next poll.
 */
export function usePianolaSupervisor(): PianolaSupervisorState {
	const sessions = useSessionStore((s) => s.sessions);
	const [loaded, setLoaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [snapshot, setSnapshot] = useState<PianolaSupervisorSnapshot>(NOTHING_WATCHED);
	const {
		targets,
		health,
		checkpoints,
		canConfigure,
		rulesChangedFor,
		approvedRules,
		judge,
		reader,
	} = snapshot;
	const autoWatchNewAgents = useSettingsStore((s) => s.pianolaAutoWatchNewAgents);
	const saveAutoWatchNewAgents = useSettingsStore((s) => s.setPianolaAutoWatchNewAgents);
	const setAutoWatchNewAgents = useCallback(
		async (enabled: boolean): Promise<void> => {
			try {
				await saveAutoWatchNewAgents(enabled);
			} catch (error) {
				notifyToast({
					color: 'red',
					title: 'Pianola setting failed',
					message: 'Could not save automatic watching.',
				});
				captureException(error, {
					tags: { feature: 'pianola' },
					extra: { action: 'save auto-watch setting' },
				});
			}
		},
		[saveAutoWatchNewAgents]
	);
	// Mutations (add/remove/setEnabled) are authoritative: each bumps this epoch
	// before and after its IPC call and always applies its returned snapshot. A
	// poll captures the epoch when it starts and applies only if it is unchanged
	// on resolve, so a poll overlapping a mutation can never clobber the newer
	// mutation result with a stale snapshot.
	const mutationEpochRef = useRef(0);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const load = useCallback(async () => {
		const epoch = mutationEpochRef.current;
		try {
			const snap = await window.maestro.pianola.supervisor.list();
			if (mountedRef.current) {
				setLoaded(true);
				setError(null);
				if (mutationEpochRef.current === epoch) {
					setSnapshot(snap);
					publishWatching(snap);
				}
			}
		} catch (err) {
			if (!mountedRef.current) return;
			setLoaded(true);
			// Feature turned off -> clear stale watched rows (nothing is watched when
			// Pianola is disabled). A transient IPC error keeps the last snapshot so
			// the list does not flicker; a mutation during the poll wins (epoch moved).
			if (!isPianolaDisabled(err)) {
				setError(ipcErrorMessage(err));
				publishWatching({ error: ipcErrorMessage(err) });
			} else if (mutationEpochRef.current === epoch) setSnapshot(NOTHING_WATCHED);
		}
	}, []);

	useEffect(() => {
		void load();
		const id = setInterval(() => void load(), POLL_MS);
		return () => clearInterval(id);
	}, [load]);

	/** Resolves to null on success. */
	const mutate = useCallback(
		async (
			op: Promise<PianolaSupervisorSnapshot>,
			action: string,
			silent = false
		): Promise<SaveRefusal | null> => {
			mutationEpochRef.current += 1; // invalidate polls issued before this mutation
			try {
				const snap = await op;
				mutationEpochRef.current += 1; // invalidate polls issued during this mutation
				if (mountedRef.current) setSnapshot(snap);
				publishWatching(snap);
				if (snap.migration?.status !== 'NeedsConfiguration') return null;
				const reason = snap.migration.reason ?? 'The selection was not saved.';
				if (!silent)
					notifyToast({ color: 'red', title: 'Pianola needs configuration', message: reason });
				return { reason, blockedBy: snap.migration.watchIds };
			} catch (err) {
				mutationEpochRef.current += 1;
				const failure = err instanceof Error ? err : new Error(String(err));
				// A watch toggle is a recoverable user action: surface the failure and,
				// for unexpected errors, report it - then resolve rather than reject so a
				// fire-and-forget click never becomes an unhandled rejection.
				if (!silent)
					notifyToast({
						color: 'red',
						title: 'Pianola watch action failed',
						message: describeFailure(`Could not ${action}`, ipcErrorMessage(failure)).message,
					});
				if (!isPianolaDisabled(failure))
					captureException(failure, { tags: { feature: 'pianola' }, extra: { action } });
				return { reason: ipcErrorMessage(failure), blockedBy: [] };
			}
		},
		[]
	);

	const watch = useCallback(
		async (agentId: string, tabId: string) => {
			await mutate(
				window.maestro.pianola.supervisor.add({ kind: 'watch', agentId, tabId, enabled: true }),
				'start watching the agent'
			);
		},
		[mutate]
	);
	const unwatch = useCallback(
		async (targetId: string) => {
			await mutate(window.maestro.pianola.supervisor.remove(targetId), 'stop watching the agent');
		},
		[mutate]
	);
	const setEnabled = useCallback(
		async (targetId: string, enabled: boolean) => {
			await mutate(
				window.maestro.pianola.supervisor.setEnabled(targetId, enabled),
				enabled ? 'resume watching' : 'pause watching'
			);
		},
		[mutate]
	);
	const setJudgeAnswers = useCallback(
		async (allowed: boolean) => {
			await mutate(
				window.maestro.pianola.setJudgeAnswers(allowed),
				allowed ? 'switch judge answers on' : 'switch judge answers off'
			);
		},
		[mutate]
	);
	const setDrive = useCallback(
		async (drive: boolean): Promise<SaveRefusal | null> => {
			return mutate(
				window.maestro.pianola.setDrive(drive),
				drive ? 'keep your agents moving' : 'switch to only watching'
			);
		},
		[mutate]
	);
	const setReader = useCallback(
		async (setting: PianolaReaderSetting) => {
			await mutate(window.maestro.pianola.setReader(setting), 'choose the model');
		},
		[mutate]
	);
	const readerName = reader?.name ?? null;
	const testReader = useCallback(async (): Promise<PianolaReaderTestResult> => {
		try {
			const result = await window.maestro.pianola.testReader();
			void load();
			return result;
		} catch (err) {
			return {
				ok: false,
				readerName,
				latencyMs: 0,
				error: ipcErrorMessage(err),
			};
		}
	}, [load, readerName]);
	const sweepWaiting = useCallback(async (): Promise<PianolaSweepResult> => {
		try {
			const result = await window.maestro.pianola.sweepWaiting();
			void load();
			return result;
		} catch (err) {
			const message = ipcErrorMessage(err);
			notifyToast({
				color: 'red',
				title: 'Could not sweep waiting chats',
				message,
			});
			return { queued: 0, skipped: 0, tabs: [], reason: message };
		}
	}, [load]);
	const leaveOut = useCallback(
		async (subject: { agentId: string } | { groupId: string }, out: boolean) => {
			await mutate(
				window.maestro.pianola.leaveOut(subject, out),
				out ? 'leave it out' : 'include it again'
			);
		},
		[mutate]
	);
	// The picker shows the refusal beside the choice that caused it, so a scope
	// save reports its reason instead of raising a toast.
	const saveScope = useCallback(
		(target: Partial<PianolaSupervisedTarget>) =>
			mutate(window.maestro.pianola.supervisor.add(target), 'save selection', true),
		[mutate]
	);

	const { watched } = useMemo(
		() => deriveWatchState(sessions, targets, health),
		[sessions, targets, health]
	);

	const refresh = useCallback(() => void load(), [load]);

	return {
		loaded,
		error,
		targets,
		health,
		checkpoints,
		canConfigure,
		rulesChangedFor,
		approvedRules,
		judge,
		reader,
		setReader,
		testReader,
		sweepWaiting,
		setJudgeAnswers,
		saveScope,
		watched,
		autoWatchNewAgents,
		setAutoWatchNewAgents,
		watch,
		unwatch,
		setEnabled,
		setDrive,
		leaveOut,
		refresh,
	};
}
