/**
 * Holding Cue work while this computer runs on battery.
 *
 * Which subscriptions wait is decided in `src/shared/cue/battery-hold.ts`. This
 * service owns the rest: when the computer counts as on battery, what is
 * waiting, and how it starts again. Nothing here ever writes cue.yaml.
 *
 * Three behaviors are deliberate:
 *
 * - **A change must last.** The power source has to stay changed for
 *   {@link CUE_BATTERY_SETTLE_MS} before a hold starts or ends, so a bumped
 *   cable does nothing. The computer's state at engine start needs no wait: it
 *   did not just change.
 * - **What is waiting is saved.** Each held event is a row in `cue.db`, so it
 *   survives a quit, a crash, and Cue being switched off, however long the
 *   computer stays on battery. A row goes away when its run is dispatched, when
 *   its subscription is gone or paused or its filter or repo no longer lets the
 *   event through, or when its agent is removed. Held GitHub items count against
 *   the agent's `queue_size` like queued runs do.
 * - **Power does not start everything at once.** Held runs start one at a time,
 *   oldest first, {@link CUE_BATTERY_RELEASE_STAGGER_MS} apart, and one waits
 *   while its agent still has work queued. They then pass the usual checks and
 *   concurrency limits like any other event.
 *
 * An engine that cannot read the power source (`maestro-cli cue engine`, a
 * headless host) shares the database with the desktop, and takes no part: it
 * holds nothing and leaves every saved row for the desktop. "Plugged in" is only
 * its default, so starting them would run held work on battery.
 */

import type { MainLogLevel } from '../../shared/logger-types';
import type { CueLogPayload } from '../../shared/cue-log-types';
import type { CueEvent, CueSubscription } from './cue-types';
import {
	CUE_BATTERY_HOLD_REASON,
	CUE_BATTERY_RELEASE_REASON,
	cueBatteryHoldItemKey,
	cueWaitsForPower,
	isStartedByCue,
	type CueBatteryWaitingSubscription,
	type CueBatteryStatus,
} from '../../shared/cue/battery-hold';
import { formatCountNoun } from '../../shared/formatters';
import { errorText } from '../../shared/serializeError';
import { hasPowerSource, isOnBattery, whenPowerMayHaveChanged } from '../power-source';
import { passesFilter } from './triggers/cue-trigger-filter';
import {
	getBatteryHolds,
	safePersistBatteryHold,
	safeRemoveBatteryHold,
	type CueBatteryHoldRecord,
} from './cue-db';

/** How long the power source must stay changed before it counts. */
export const CUE_BATTERY_SETTLE_MS = 2 * 60_000;

/** The gap between two held runs starting once power is back. */
export const CUE_BATTERY_RELEASE_STAGGER_MS = 15_000;

/** One event on its way to a run: the arguments `dispatchSubscription` was called with. */
export interface CueHoldableDispatch {
	sessionId: string;
	subscription: CueSubscription;
	event: CueEvent;
	sourceSessionName: string;
	chainDepth?: number;
	promptOverride?: string;
	chainRootId?: string;
	parentEventId?: string;
}

/** How a released event says that its run is not decided yet. */
export interface CueBatteryRelease {
	/**
	 * A gate or an injection screen is still being asked. The event stays saved
	 * until this resolves, so stopping Cue meanwhile does not lose it.
	 */
	waitFor(checks: Promise<void>): void;
}

/** A subscription some agent runs now. */
export interface CueWiredSubscription {
	sessionId: string;
	subscription: CueSubscription;
}

export interface CueBatteryHoldDeps {
	/** The `cueSaveBattery` setting, read live. */
	isSaveBatteryOn: () => boolean;
	/** Every enabled subscription, once per agent that runs its trigger. */
	getWiredSubscriptions: () => CueWiredSubscription[];
	/** Whether every agent the subscription runs on does its work on another computer. */
	runsElsewhere: (sessionId: string, sub: CueSubscription) => boolean;
	/** Whether the agent's cue.yaml is loaded. False at boot until it arrives. */
	isSessionLoaded: (sessionId: string) => boolean;
	getSessionName: (sessionId: string) => string | undefined;
	/** Whether every agent the subscription runs on has an empty queue. */
	hasQueueRoom: (sessionId: string, sub: CueSubscription) => boolean;
	/** The agent's `queue_size`: how many GitHub items it may have waiting. */
	getQueueSize: (sessionId: string) => number;
	/** The oldest held item was dropped to make room for a new one. */
	onOverflow: (dropped: CueBatteryHoldRecord) => void;
	/** False once the agent is deleted, also when that happened while Cue was off. */
	agentExists: (sessionId: string) => boolean;
	/** Start a held event. Must not come back to {@link CueBatteryHold.hold}. */
	dispatch: (held: CueHoldableDispatch, release: CueBatteryRelease) => void;
	onLog: (level: MainLogLevel, message: string, data?: unknown) => void;
}

export interface CueBatteryHold {
	/**
	 * Load what an earlier run left waiting and start watching the power source.
	 * Does nothing in a process that cannot read it.
	 */
	start(): void;
	/** Stop watching. What is waiting stays in the database. */
	stop(): void;
	/**
	 * Keep this event for later when its subscription waits for power now.
	 * Returns whether it was kept; when false the caller dispatches it.
	 */
	hold(dispatch: CueHoldableDispatch): boolean;
	/** Drop what an agent has waiting: it, or its cue.yaml, is gone. */
	clearSession(sessionId: string): void;
	/** Whether this event is one of those waiting. */
	isWaiting(eventId: string): boolean;
	getStatus(): CueBatteryStatus;
}

function holdKey(row: Pick<CueBatteryHoldRecord, 'sessionId' | 'subscriptionName' | 'itemKey'>) {
	return `${row.sessionId}\u0000${row.subscriptionName}\u0000${row.itemKey}`;
}

export function createCueBatteryHold(deps: CueBatteryHoldDeps): CueBatteryHold {
	const held = new Map<string, CueBatteryHoldRecord>();
	/** Released rows whose gate or screen has not answered: saved, but no longer waiting. */
	const checking = new Set<CueBatteryHoldRecord>();
	const waitingRows = () => [...held.values()].filter((row) => !checking.has(row));
	let watching: AbortController | null = null;
	/** The power source that counts: the live one once it has lasted. */
	let onBattery = false;
	/** When the live source began to differ from {@link onBattery}. */
	let changedAt: number | null = null;
	let lastLookAt = 0;
	/** Whether the user was told a hold is on, and not yet that it ended. */
	let announced = false;
	let settleTimer: NodeJS.Timeout | null = null;
	let releaseTimer: NodeJS.Timeout | null = null;

	/** Read the live power source and move {@link onBattery} once a change has lasted. */
	function settle(): void {
		const now = Date.now();
		const live = isOnBattery();
		if (live === onBattery) {
			changedAt = null;
		} else {
			// A gap this long between two looks means the computer slept through
			// it. The change is then older than this look, and overdue work is
			// about to fire: waiting again would let all of it start on battery.
			changedAt ??= now - lastLookAt >= CUE_BATTERY_SETTLE_MS ? lastLookAt : now;
			if (now - changedAt >= CUE_BATTERY_SETTLE_MS) {
				onBattery = live;
				changedAt = null;
			}
		}
		lastLookAt = now;
	}

	/** Without an event: whether the subscription's own trigger waits. */
	function waits(sessionId: string, sub: CueSubscription, event?: CueEvent | null): boolean {
		return (
			onBattery &&
			cueWaitsForPower(sub, {
				saveBattery: deps.isSaveBatteryOn(),
				elsewhere: deps.runsElsewhere(sessionId, sub),
				startedByCue: event ? isStartedByCue(event) : false,
			})
		);
	}

	const waitingSubscriptions = () =>
		onBattery
			? deps
					.getWiredSubscriptions()
					.filter(({ sessionId, subscription }) => waits(sessionId, subscription))
			: [];

	/** Tell the user once when a hold starts and once when it ends. */
	function announce(): void {
		const waiting = waitingSubscriptions();
		if (waiting.length > 0 && !announced) {
			announced = true;
			const message = `${formatCountNoun(waiting.length, 'subscription')} wait for power. What they miss starts when this computer is plugged in again.`;
			deps.onLog('cue', `[CUE] On battery: ${message}`, {
				type: 'batteryHoldStarted',
				sessionId: waiting[0].sessionId,
				message,
			} satisfies CueLogPayload);
		} else if (waiting.length === 0 && announced) {
			// An agent whose config has not loaded yet says nothing about whether
			// the hold is over, so on battery only a loaded one can end it.
			if (onBattery && [...held.values()].some((row) => !deps.isSessionLoaded(row.sessionId))) {
				return;
			}
			announced = false;
			const count = waitingRows().length;
			const message =
				count === 0
					? 'Nothing was waiting.'
					: `${formatCountNoun(count, 'waiting run')} will start, spread out.`;
			const sessionId =
				held.values().next().value?.sessionId ?? deps.getWiredSubscriptions()[0]?.sessionId ?? '';
			deps.onLog('cue', `[CUE] Battery hold ended: ${message}`, {
				type: 'batteryHoldEnded',
				sessionId,
				message,
			} satisfies CueLogPayload);
		}
	}

	function remove(row: CueBatteryHoldRecord): void {
		held.delete(holdKey(row));
		safeRemoveBatteryHold(row);
		deps.onLog('cue', `[CUE] "${row.subscriptionName}" is no longer waiting for power`, {
			type: 'batteryWaitingChanged',
			sessionId: row.sessionId,
			subscriptionName: row.subscriptionName,
		} satisfies CueLogPayload);
	}

	/** Remove a released row once its checks answered, unless Cue stopped first. */
	function removeAfter(checks: Promise<void>, row: CueBatteryHoldRecord): void {
		const run = watching;
		checking.add(row);
		void checks.finally(() => {
			if (watching !== run) return;
			checking.delete(row);
			// Unplugged again meanwhile, a newer fire may have taken its place.
			if (held.get(holdKey(row)) === row) remove(row);
		});
	}

	/** The subscription a row belongs to, as it is configured now. */
	function currentSubscription(row: CueBatteryHoldRecord): CueSubscription | undefined {
		return deps
			.getWiredSubscriptions()
			.find(
				(wired) =>
					wired.sessionId === row.sessionId && wired.subscription.name === row.subscriptionName
			)?.subscription;
	}

	/**
	 * Whether the subscription, as it is now, would still take this event. The
	 * trigger checked it before the hold, and the user may have edited it since.
	 */
	function stillWanted(sub: CueSubscription, event: CueEvent): boolean {
		const { repo } = event.payload;
		if (sub.event !== event.type) return false;
		// A trigger by name skipped the filter, and has nothing to filter on.
		if (event.payload.manual === true) return true;
		if (sub.repo && repo !== undefined && repo !== sub.repo) return false;
		return passesFilter(sub, event, deps.onLog);
	}

	/** Drop the agent's oldest held items until one more fits in its queue size. */
	function makeRoomForItem(sessionId: string): void {
		const items = waitingRows()
			.filter((row) => row.sessionId === sessionId && row.itemKey !== '')
			.sort((a, b) => a.heldSince - b.heldSince);
		// At least one, so `queue_size: 0` (no buffering) still keeps the newest.
		const room = Math.max(1, deps.getQueueSize(sessionId));
		for (const row of items.slice(0, Math.max(0, items.length - room + 1))) {
			remove(row);
			deps.onOverflow(row);
		}
	}

	/** Start the oldest held run that may start. Returns whether any row is still to start. */
	function releaseNext(): boolean {
		let more = false;
		let started = false;
		const rows = waitingRows().sort((a, b) => a.heldSince - b.heldSince);
		for (const row of rows) {
			if (!deps.agentExists(row.sessionId)) {
				remove(row);
				continue;
			}
			// At boot the agents arrive after the engine starts. One that turns out to
			// have no cue.yaml is cleared then (`onConfigMissing` in the engine), so what
			// stays is a project folder that is away or a cue.yaml that does not parse.
			if (!deps.isSessionLoaded(row.sessionId)) continue;
			const sub = currentSubscription(row);
			const event = parseHeldEvent(row);
			if (!sub || !event || !stillWanted(sub, event)) {
				deps.onLog(
					'cue',
					`[CUE] "${row.subscriptionName}" changed, was paused or was removed while it waited for power: its waiting run is dropped`
				);
				remove(row);
				continue;
			}
			if (waits(row.sessionId, sub, event)) continue;
			if (started || !deps.hasQueueRoom(row.sessionId, sub)) {
				more = true;
				continue;
			}
			started = true;
			deps.onLog(
				'cue',
				`[CUE] Starting "${row.subscriptionName}", which waited for power (${formatCountNoun(row.fires, 'fire')} as one run)`
			);
			// Dispatched before the row goes: a crash in between runs it twice,
			// where the other order would lose it.
			let checks: Promise<void> | undefined;
			deps.dispatch(
				{
					sessionId: row.sessionId,
					subscription: sub,
					event: {
						...event,
						payload: {
							...event.payload,
							heldOnBattery: { since: row.heldSince, fires: row.fires },
						},
					},
					sourceSessionName: row.sourceSessionName,
					chainDepth: row.chainDepth,
					promptOverride: row.promptOverride,
					chainRootId: row.chainRootId,
					parentEventId: row.parentEventId,
				},
				{ waitFor: (pending) => (checks = pending) }
			);
			if (checks) removeAfter(checks, row);
			else remove(row);
		}
		return more;
	}

	function look(): void {
		if (!watching) return;
		settle();
		announce();
		scheduleSettle();
		// Unplugged again, though not for long enough to count: start nothing
		// more until it is known which way this goes.
		if (releaseTimer || waitingRows().length === 0 || (isOnBattery() && !onBattery)) return;
		if (releaseNext()) {
			releaseTimer = setTimeout(() => {
				releaseTimer = null;
				look();
			}, CUE_BATTERY_RELEASE_STAGGER_MS);
			releaseTimer.unref?.();
		}
	}

	/** Look again the moment a pending change has lasted long enough. */
	function scheduleSettle(): void {
		if (settleTimer) clearTimeout(settleTimer);
		settleTimer = null;
		if (changedAt === null) return;
		settleTimer = setTimeout(look, Math.max(0, changedAt + CUE_BATTERY_SETTLE_MS - Date.now()));
		settleTimer.unref?.();
	}

	async function watch(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			await whenPowerMayHaveChanged(signal);
			if (!signal.aborted) look();
		}
	}

	return {
		start(): void {
			if (watching) return;
			held.clear();
			let saved: CueBatteryHoldRecord[] = [];
			try {
				saved = getBatteryHolds();
			} catch (err) {
				deps.onLog('warn', `[CUE] Could not read the work held on battery: ${errorText(err)}`);
			}
			if (!hasPowerSource()) {
				if (saved.length > 0) {
					deps.onLog(
						'cue',
						`[CUE] ${formatCountNoun(saved.length, 'run')} left waiting for power: this engine cannot read the power source, so the desktop app starts them`
					);
				}
				return;
			}
			for (const row of saved) held.set(holdKey(row), row);
			onBattery = isOnBattery();
			changedAt = null;
			lastLookAt = Date.now();
			// With work already waiting, the user was told before the restart.
			announced = held.size > 0;
			watching = new AbortController();
			void watch(watching.signal);
		},

		stop(): void {
			watching?.abort();
			watching = null;
			if (settleTimer) clearTimeout(settleTimer);
			if (releaseTimer) clearTimeout(releaseTimer);
			settleTimer = null;
			releaseTimer = null;
			held.clear();
			checking.clear();
			announced = false;
		},

		hold(dispatch: CueHoldableDispatch): boolean {
			if (!watching) return false;
			settle();
			const { sessionId, subscription, event } = dispatch;
			const key = {
				sessionId,
				subscriptionName: subscription.name,
				itemKey: cueBatteryHoldItemKey(event),
			};
			const saved = held.get(holdKey(key));
			// One whose checks are being asked has started: this is new work.
			const prior = saved && !checking.has(saved) ? saved : undefined;
			if (!waits(sessionId, subscription, event)) {
				// This run does the waiting one's work, so that one is not needed.
				if (prior) remove(prior);
				return false;
			}
			const row: CueBatteryHoldRecord = {
				...key,
				eventJson: JSON.stringify(event),
				sourceSessionName: dispatch.sourceSessionName,
				promptOverride: dispatch.promptOverride,
				chainDepth: dispatch.chainDepth,
				chainRootId: dispatch.chainRootId,
				parentEventId: dispatch.parentEventId,
				heldSince: prior?.heldSince ?? Date.now(),
				fires: (prior?.fires ?? 0) + 1,
			};
			if (!prior && row.itemKey !== '') makeRoomForItem(sessionId);
			held.set(holdKey(row), row);
			safePersistBatteryHold(row);
			// One line per held run, not one per missed fire: a five-minute
			// heartbeat would otherwise write twelve an hour that say nothing new.
			if (!prior) {
				deps.onLog('cue', `[CUE] "${subscription.name}": ${CUE_BATTERY_HOLD_REASON}`, {
					type: 'batteryWaitingChanged',
					sessionId,
					subscriptionName: subscription.name,
				} satisfies CueLogPayload);
			}
			announce();
			return true;
		},

		clearSession(sessionId: string): void {
			for (const row of [...held.values()]) {
				if (row.sessionId === sessionId) remove(row);
			}
		},

		isWaiting(eventId: string): boolean {
			return waitingRows().some((row) => parseHeldEvent(row)?.id === eventId);
		},

		getStatus(): CueBatteryStatus {
			const bySubscription = new Map<string, CueBatteryWaitingSubscription>();
			for (const row of waitingRows()) {
				const key = holdKey({ ...row, itemKey: '' });
				const entry = bySubscription.get(key);
				if (entry) {
					entry.fires += row.fires;
					entry.runs += 1;
					entry.waitingSince = Math.min(entry.waitingSince, row.heldSince);
					continue;
				}
				const sub = currentSubscription(row);
				const waiting = sub ? waits(row.sessionId, sub, parseHeldEvent(row)) : onBattery;
				bySubscription.set(key, {
					sessionId: row.sessionId,
					sessionName: deps.getSessionName(row.sessionId) ?? row.sessionId,
					subscriptionName: row.subscriptionName,
					waitingSince: row.heldSince,
					fires: row.fires,
					runs: 1,
					reason: waiting ? CUE_BATTERY_HOLD_REASON : CUE_BATTERY_RELEASE_REASON,
				});
			}
			return {
				saveBattery: deps.isSaveBatteryOn(),
				onBattery,
				subscriptions: waitingSubscriptions().length,
				waiting: [...bySubscription.values()].sort((a, b) => a.waitingSince - b.waitingSince),
			};
		},
	};
}

/** The event of a row, or null when it does not read back as one. */
function parseHeldEvent(row: CueBatteryHoldRecord): CueEvent | null {
	try {
		const parsed = JSON.parse(row.eventJson) as Partial<CueEvent> | null;
		return parsed && typeof parsed.type === 'string' && typeof parsed.payload === 'object'
			? (parsed as CueEvent)
			: null;
	} catch {
		return null;
	}
}
