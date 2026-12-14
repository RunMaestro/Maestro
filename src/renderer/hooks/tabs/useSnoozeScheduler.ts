/**
 * useSnoozeScheduler - brings snoozed AI tabs back when their time arrives.
 *
 * Mounted once from App.tsx. Sweeps every session for due snoozes, restores
 * those tabs, and fires a sticky (must-dismiss) notification carrying the
 * user's note.
 *
 * Two properties worth keeping:
 *  - The first sweep runs on mount, and `getDueSnoozes` treats overdue entries
 *    as due, so a wake that came and went while Maestro was closed still fires
 *    on next launch instead of being silently dropped.
 *  - All due wakes across all agents are applied in ONE setSessions call, so a
 *    batch of simultaneous wakes costs a single re-render and a single
 *    persistence write rather than N of each.
 */

import { useEffect, useRef, useCallback } from 'react';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { filterLiveAgents, isAgentDormant } from '../../../shared/agentVisibility';
import { notifyToast } from '../../stores/notificationStore';
import { useEventListener } from '../utils/useEventListener';
import {
	wakeSnoozedTab,
	wakeSnoozedTabGroup,
	isSnoozeRestorable,
	isSnoozedGroup,
	getDueSnoozes,
	getSnoozedTabLabel,
	buildSnoozeHistoryRecord,
} from '../../utils/snoozeHelpers';
import { recordSnoozeResolution } from '../../stores/snoozeHistoryStore';
import { releaseSnoozedTranscript } from '../../utils/snoozeTranscriptMirror';
import {
	runSnoozeWakePrompt,
	runSnoozeWakePromptAfterGroupWake,
} from '../../services/snoozeWakePrompt';
import { logger } from '../../utils/logger';
import type { Session, SnoozedGroupMember, SnoozedTabEntry } from '../../types';

/** Maximum delay before re-checking the earliest upcoming snooze wake time. */
const MAX_SNOOZE_TIMER_MS = 60_000;
/** Past-due threshold for logging that a wake fired late after app restart. */
const OVERDUE_LOG_THRESHOLD_MS = 30_000;

/** A wake that happened, pending its notification. */
interface PendingWake {
	sessionId: string;
	sessionName: string;
	tabId: string;
	label: string;
	note?: string;
	wakeAt: number;
	/** Session and entry as they were at wake time, for releasing the mirror. */
	session: Session;
	entry: SnoozedTabEntry;
	/** Panes a group wake could not bring back, so the wake prompt skips them. */
	droppedMembers?: SnoozedGroupMember[];
}

export function useSnoozeScheduler(): void {
	// Snooze IDs already woken this run. Guards against a sweep firing while a
	// prior setSessions is still in flight, which would double-notify.
	const wokenRef = useRef<Set<string>>(new Set());
	// Snooze IDs whose async file restorability check (`fs.stat`) is currently
	// in flight. Excluded from sweep(), applyWakes(), and scheduleNext() until
	// settled so slow SSH stat probes never spin at 1ms or fire duplicate RPCs.
	const inFlightChecksRef = useRef<Set<string>>(new Set());
	const mountedRef = useRef(true);
	const scheduleNextRef = useRef<() => void>(() => {});

	/** Apply every due wake. Split out so the fs check can gate it without
	 *  making the whole sweep asynchronous for snoozes that need no check. */
	const applyWakes = useCallback((unrestorable: Set<string>) => {
		const now = Date.now();
		const { setSessions } = useSessionStore.getState();
		const { encoreFeatures } = useSettingsStore.getState();

		const pending: PendingWake[] = [];
		/** Entries dropped entirely because the one thing they held is gone. */
		const dropped: PendingWake[] = [];

		setSessions((prev: Session[]) =>
			prev.map((session) => {
				// A dormant Pianola (flag off) keeps its snoozes until it is live again.
				if (isAgentDormant(session, encoreFeatures)) return session;
				const due = getDueSnoozes(session, now).filter(
					(entry) => !wokenRef.current.has(entry.id) && !inFlightChecksRef.current.has(entry.id)
				);
				if (due.length === 0) return session;

				// Apply each due wake in turn, threading the session through so
				// several tabs waking at once all land correctly.
				let next = session;
				for (const entry of due) {
					wokenRef.current.add(entry.id);
					const common = {
						sessionId: session.id,
						sessionName: session.name,
						label: getSnoozedTabLabel(entry),
						note: entry.note,
						wakeAt: entry.wakeAt,
						session,
						entry,
					};

					// A group rebuilds a layout rather than restoring one tab, so it
					// takes the group entry point. Panes whose file has gone are
					// dropped and the split rebalances around the survivors.
					if (isSnoozedGroup(entry)) {
						const result = wakeSnoozedTabGroup(
							next,
							entry.id,
							(member) => !unrestorable.has(member.tab.id)
						);
						if (!result) continue;
						next = result.session;
						(result.droppedMembers.length === entry.members.length ? dropped : pending).push({
							...common,
							tabId: result.groupId,
							droppedMembers: result.droppedMembers,
						});
						continue;
					}

					// A single tab whose file is gone is not restored at all: a tab
					// pointing at nothing is worse than a notification saying so.
					if (!isSnoozedGroup(entry) && unrestorable.has(entry.tab.id)) {
						next = {
							...next,
							snoozedTabs: (next.snoozedTabs || []).filter((s) => s.id !== entry.id),
						};
						dropped.push({ ...common, tabId: entry.tab.id });
						continue;
					}

					const result = wakeSnoozedTab(next, entry.id);
					if (!result) continue;
					next = result.session;
					pending.push({ ...common, tabId: result.tabId });
				}
				return next;
			})
		);

		for (const wake of pending) {
			const wasOverdue = now - wake.wakeAt > OVERDUE_LOG_THRESHOLD_MS;
			logger.info(
				`[snooze] woke tab ${wake.tabId} in session ${wake.sessionId}${
					wasOverdue ? ' (overdue - fired late after app restart)' : ''
				}`
			);

			// The tab is back, so the snooze no longer needs to hold its transcript
			// mirror. This rehydrates first, restoring the conversation if the
			// provider aged it out while the tab was away.
			releaseSnoozedTranscript(wake.session, wake.entry);

			// Log the completed snooze so the note outlives the notification.
			recordSnoozeResolution(
				buildSnoozeHistoryRecord(wake.entry, 'woke', wake.session, wake.tabId)
			);

			// Kick off the work the user scheduled for their return. Queued rather
			// than spawned, so this is safe here even though React has not
			// re-rendered around the restore yet.
			if (wake.droppedMembers) {
				runSnoozeWakePromptAfterGroupWake(
					wake.sessionId,
					wake.entry,
					wake.tabId,
					wake.droppedMembers
				);
			} else {
				runSnoozeWakePrompt(wake.sessionId, wake.entry, wake.tabId);
			}

			notifyToast({
				color: 'theme',
				title: wake.label,
				// The note is the whole point of the feature when present; fall back
				// to a plain statement of what happened when it isn't.
				message: wake.note || 'Snoozed tab is back.',
				project: wake.sessionName,
				tabName: wake.label,
				// Sticky: a reminder the user never sees is a reminder that failed.
				dismissible: true,
				sessionId: wake.sessionId,
				tabId: wake.tabId,
				clickAction: { kind: 'jump-session', sessionId: wake.sessionId, tabId: wake.tabId },
			});
		}

		// A snooze that came due but had nothing left to restore still has to be
		// reported. Silently dropping it would look like the reminder never fired.
		for (const wake of dropped) {
			logger.info(`[snooze] dropped ${wake.tabId} in session ${wake.sessionId} - file is gone`);
			recordSnoozeResolution(
				buildSnoozeHistoryRecord(wake.entry, 'woke', wake.session, wake.tabId)
			);
			notifyToast({
				color: 'orange',
				title: wake.label,
				message: wake.note
					? `${wake.note} (the file is no longer there, so nothing was reopened)`
					: 'This snooze came due, but the file is no longer there.',
				project: wake.sessionName,
				dismissible: true,
				sessionId: wake.sessionId,
			});
		}
	}, []);

	const sweep = useCallback(() => {
		const now = Date.now();
		// Live agents only: a dormant Pianola (flag off) wakes nothing.
		const sessions = filterLiveAgents(
			useSessionStore.getState().sessions,
			useSettingsStore.getState().encoreFeatures
		);

		// Nothing due? Bail before touching the store at all.
		const hasDue = sessions.some((session) =>
			getDueSnoozes(session, now).some(
				(entry) => !wokenRef.current.has(entry.id) && !inFlightChecksRef.current.has(entry.id)
			)
		);
		if (!hasDue) return;

		// Only a FILE snooze can become unrestorable, and checking that touches the
		// filesystem. Everything else resolves synchronously, so the common sweep -
		// AI tabs coming back - must not be pushed onto a microtask just in case.
		// Collect the entries that actually need a check; if there are none, wake
		// in this tick exactly as before.
		const fileChecks: { id: string; entry: SnoozedTabEntry }[] = [];
		const checkedEntryIds: string[] = [];
		for (const session of sessions) {
			for (const entry of getDueSnoozes(session, now)) {
				if (wokenRef.current.has(entry.id) || inFlightChecksRef.current.has(entry.id)) continue;
				if (isSnoozedGroup(entry)) {
					let entryHasFile = false;
					for (const member of entry.members) {
						if (member.type === 'file') {
							entryHasFile = true;
							fileChecks.push({
								id: member.tab.id,
								entry: { ...member, ...entry } as SnoozedTabEntry,
							});
						}
					}
					if (entryHasFile) checkedEntryIds.push(entry.id);
				} else if (entry.type === 'file') {
					checkedEntryIds.push(entry.id);
					fileChecks.push({ id: entry.tab.id, entry });
				}
			}
		}

		if (fileChecks.length === 0) {
			applyWakes(new Set());
			return;
		}

		for (const entryId of checkedEntryIds) {
			inFlightChecksRef.current.add(entryId);
		}

		void Promise.all(
			fileChecks.map(async ({ id, entry }) => ((await isSnoozeRestorable(entry)) ? null : id))
		)
			.then((results) => {
				for (const entryId of checkedEntryIds) {
					inFlightChecksRef.current.delete(entryId);
				}
				if (!mountedRef.current) return;
				applyWakes(new Set(results.filter((id): id is string => id !== null)));
				scheduleNextRef.current();
			})
			.catch((err) => {
				for (const entryId of checkedEntryIds) {
					inFlightChecksRef.current.delete(entryId);
				}
				logger.warn('[snooze] File restorability check failed:', undefined, err);
				if (mountedRef.current) scheduleNextRef.current();
			});
	}, [applyWakes]);

	const timerRef = useRef<number | null>(null);

	const clearScheduledTimer = useCallback(() => {
		if (timerRef.current !== null) {
			window.clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	/**
	 * Arm a single `setTimeout` for the earliest pending `wakeAt` across live
	 * agents (capped at 60s so clock skew/sleep gaps stay bounded). When zero
	 * tabs are snoozed, no timer is scheduled at all.
	 */
	const scheduleNext = useCallback(() => {
		clearScheduledTimer();
		const sessions = filterLiveAgents(
			useSessionStore.getState().sessions,
			useSettingsStore.getState().encoreFeatures
		);
		let earliestWakeAt: number | null = null;
		for (const session of sessions) {
			const snoozed = session.snoozedTabs;
			if (!snoozed || snoozed.length === 0) continue;
			for (const entry of snoozed) {
				if (wokenRef.current.has(entry.id) || inFlightChecksRef.current.has(entry.id)) continue;
				if (earliestWakeAt === null || entry.wakeAt < earliestWakeAt) {
					earliestWakeAt = entry.wakeAt;
				}
			}
		}
		if (earliestWakeAt === null) return;
		const delay = Math.min(MAX_SNOOZE_TIMER_MS, Math.max(1, earliestWakeAt - Date.now()));
		timerRef.current = window.setTimeout(() => {
			timerRef.current = null;
			sweep();
			scheduleNextRef.current();
		}, delay);
	}, [clearScheduledTimer, sweep]);
	scheduleNextRef.current = scheduleNext;

	const sweepAndReschedule = useCallback(() => {
		sweep();
		scheduleNext();
	}, [sweep, scheduleNext]);

	useEffect(() => {
		mountedRef.current = true;
		// Immediate sweep catches wakes missed while the app was closed, then arms
		// a single timeout only if any snoozed tabs remain.
		sweepAndReschedule();

		// Re-arm whenever sessions or encoreFeatures change (e.g., user snoozes a
		// tab, wakes one manually, or toggles a dormant agent live). Never calls
		// sweep() synchronously so mutations stay pure and focus-recovery tests
		// observe async scheduling.
		const unsubSessions = useSessionStore.subscribe(() => {
			scheduleNext();
		});
		const unsubSettings = useSettingsStore.subscribe(() => {
			scheduleNext();
		});

		return () => {
			mountedRef.current = false;
			unsubSessions();
			unsubSettings();
			clearScheduledTimer();
		};
	}, [sweepAndReschedule, scheduleNext, clearScheduledTimer]);

	// Timers stall while the machine is asleep, so re-sweep whenever the window
	// regains focus - otherwise a wake due overnight waits for the next tick
	// after wake-from-sleep.
	useEventListener('focus', sweepAndReschedule);
}
