/**
 * Wires the dispatch-callback registry to the rest of the main process:
 * Auto Run finality in, prompt delivery out.
 *
 * Delivery goes through the renderer's authoritative execution queue (the same
 * `enqueue_command` path `dispatch --queue` uses) rather than a raw send. That
 * is what makes a callback safe to deliver into a caller that is still busy:
 * it lands on the next idle turn instead of being rejected or interleaved. And
 * because it is a real turn in the caller's live tab, the orchestrator answers
 * with its accumulated context - unlike a Cue chain, which spawns a fresh
 * headless process.
 */

import { getAutoRunStateTracker } from '../autorun/autorun-state-tracker';
import { DispatchCallbackRegistry } from './dispatch-callback-registry';
import { renderCallbackPrompt, truncateDispatchOutput } from './dispatch-callback-prompt';
import type { DispatchCallbackEntry, DispatchCallbackFire } from './types';
import type {
	AutoRunDelegationEvent,
	AutoRunDelegationEventKind,
} from '../../shared/autoRunDelegation';
import type { HistoryEntry } from '../../shared/types';

/**
 * Which History entries may stand in for a dispatch's result. History is per
 * agent, so without a scope the newest entry can belong to an unrelated turn
 * in another tab (#2220).
 */
export interface DispatchTargetOutputScope {
	/** The tab the prompt was dispatched to. */
	tabId: string;
	/**
	 * The callback waited for an Auto Run batch. Its summary is an `AUTO` entry
	 * that carries no tab id; one batch runs per agent, so the type scopes it.
	 */
	autoRun: boolean;
}

/**
 * Pick the History entry that reports this dispatch: the newest one written at
 * or after `since` by the dispatched tab (or, for an awaited Auto Run, the
 * batch summary). Returns undefined rather than borrow another tab's turn.
 */
export function selectDispatchTargetOutput(
	entries: readonly HistoryEntry[],
	since: number,
	scope: DispatchTargetOutputScope
): string | undefined {
	const candidate = entries
		.filter((entry) => entry.timestamp >= since)
		.filter((entry) => (scope.autoRun ? entry.type === 'AUTO' : entry.tabId === scope.tabId))
		.sort((a, b) => b.timestamp - a.timestamp)[0];
	return candidate?.fullResponse || candidate?.summary || undefined;
}

export interface DispatchCallbackServiceDeps {
	/**
	 * Enqueue a prompt into a caller agent's tab. Resolves the same shape the
	 * web server's enqueueCommand callback does.
	 */
	enqueue: (
		agentId: string,
		prompt: string,
		tabId?: string
	) => Promise<{ success: boolean; error?: string; reason?: string }>;
	/**
	 * Open a new background AI tab in the caller agent with the prompt as its
	 * first turn. Used when the callback has no tab of its own to return to. The
	 * tab is hidden and quiet (no chip, no unread mark, no completion toast):
	 * nobody is watching that work, and a chip per result was clutter.
	 */
	openTab: (agentId: string, prompt: string) => Promise<{ success: boolean; error?: string }>;
	/**
	 * Fallback result text for the finished dispatch, used only when the
	 * registry captured no live output for it.
	 */
	getTargetOutput?: (
		agentId: string,
		since: number,
		scope: DispatchTargetOutputScope
	) => Promise<string | undefined> | string | undefined;
	/** Whether a queued message has not started yet (see DispatchCallbackRegistryDeps). */
	isItemQueued?: (agentId: string, queueItemId: string) => boolean;
	/**
	 * Report an Auto Run delegation's lifecycle to the renderer that owns the run
	 * (entries armed with `autoRunId`). Those never wake a tab: the run itself
	 * waits for the result and feeds it into its next turn.
	 */
	notifyAutoRun?: (event: AutoRunDelegationEvent) => void;
	/** Called only after the parent queue/new-tab accepted delivery. */
	onDelivered?: (fire: DispatchCallbackFire) => void | Promise<void>;
	/** Display name lookup for {{DISPATCH_TARGET_NAME}} at fire time. */
	logger?: {
		info: (msg: string, context?: string) => void;
		warn: (msg: string, context?: string) => void;
	};
}

const LOG_CONTEXT = 'DispatchCallback';

let registry: DispatchCallbackRegistry | null = null;
let unsubscribeAutoRun: (() => void) | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** How often expired callbacks are swept. */
const SWEEP_INTERVAL_MS = 30_000;

/**
 * Initialise the process-wide registry. Idempotent: a second call replaces the
 * previous wiring (used by tests and by web-server restarts).
 */
export function initDispatchCallbacks(deps: DispatchCallbackServiceDeps): DispatchCallbackRegistry {
	disposeDispatchCallbacks();

	const tracker = getAutoRunStateTracker();

	registry = new DispatchCallbackRegistry({
		autoRunRunningSince: (agentId) => tracker.getRunningSince(agentId),
		isItemQueued: deps.isItemQueued,
		onFire: (fire) => {
			void deliverCallback(fire, deps);
		},
		onRegister: (entry) => {
			if (entry.autoRunId) deps.notifyAutoRun?.(buildAutoRunDelegationEvent(entry, 'started'));
		},
		onCancel: (entry) => {
			if (entry.autoRunId) deps.notifyAutoRun?.(buildAutoRunDelegationEvent(entry, 'withdrawn'));
		},
		logger: deps.logger
			? {
					info: (msg) => deps.logger?.info(msg, LOG_CONTEXT),
					warn: (msg) => deps.logger?.warn(msg, LOG_CONTEXT),
				}
			: undefined,
	});

	unsubscribeAutoRun = tracker.onFinal((agentId, payload) => {
		registry?.noteAutoRunFinal(agentId, payload);
	});

	sweepTimer = setInterval(() => registry?.sweepExpired(), SWEEP_INTERVAL_MS);
	// Never hold the process open just to sweep callbacks.
	sweepTimer.unref?.();

	return registry;
}

/** The live registry, or null when dispatch callbacks are not wired yet. */
export function getDispatchCallbackRegistry(): DispatchCallbackRegistry | null {
	return registry;
}

export function disposeDispatchCallbacks(): void {
	unsubscribeAutoRun?.();
	unsubscribeAutoRun = null;
	if (sweepTimer) clearInterval(sweepTimer);
	sweepTimer = null;
	registry?.dispose();
	registry = null;
}

/** The wire event for one Auto Run delegation. Pure; exported for tests. */
export function buildAutoRunDelegationEvent(
	entry: DispatchCallbackEntry,
	kind: AutoRunDelegationEventKind,
	settled?: { fire: DispatchCallbackFire; output?: string }
): AutoRunDelegationEvent {
	return {
		kind,
		autoRunId: entry.autoRunId ?? '',
		callbackId: entry.callbackId,
		callerAgentId: entry.callerAgentId,
		targetAgentId: entry.targetAgentId,
		targetTabId: entry.targetTabId,
		...(entry.targetName ? { targetName: entry.targetName } : {}),
		prompt: entry.prompt,
		startedAt: entry.createdAt,
		...(settled
			? {
					status: settled.fire.status,
					durationMs: settled.fire.durationMs,
					...(settled.fire.failureReason ? { failureReason: settled.fire.failureReason } : {}),
					// Capped here so a long transcript never rides the IPC push whole; the
					// tail is kept because that is where an agent states its result.
					...(settled.output ? { output: truncateDispatchOutput(settled.output).text } : {}),
				}
			: {}),
	};
}

async function deliverCallback(
	fire: DispatchCallbackFire,
	deps: DispatchCallbackServiceDeps
): Promise<void> {
	const { entry } = fire;
	// Prefer the text the dispatched process itself emitted. The History
	// fallback rarely has an entry yet: an interactive turn writes one only after
	// its opt-in synopsis, which lands well after the callback fires. An Auto Run
	// callback is the reverse: the captured text is the turn's launch reply, and
	// the batch summary is already in History when the batch reports done.
	const captured = fire.output?.trim() ? fire.output : undefined;
	let output: string | undefined = fire.awaitedAutoRun ? undefined : captured;
	// A tab's History cannot be trusted for a queued message: other messages ran
	// there first, and a synopsis of one of them can be saved after this turn began.
	// An Auto Run entry is the batch's own summary, so that one is still read.
	const historyIsAmbiguous = entry.queueItemId !== undefined && !fire.awaitedAutoRun;
	if (output === undefined && !historyIsAmbiguous) {
		const since = entry.startedAt ?? entry.createdAt;
		try {
			output = await deps.getTargetOutput?.(entry.targetAgentId, since, {
				tabId: entry.targetTabId,
				autoRun: fire.awaitedAutoRun === true,
			});
		} catch (error) {
			deps.logger?.warn(
				`Failed to read target output for ${entry.callbackId}: ${String(error)}`,
				LOG_CONTEXT
			);
		}
		if (!output) output = captured;
	}

	// An Auto Run delegation goes back to the run, never into a tab: the run is
	// parked waiting for it and hands the result to its next turn itself.
	if (entry.autoRunId) {
		if (!deps.notifyAutoRun) {
			deps.logger?.warn(
				`Callback ${entry.callbackId}: no Auto Run delivery is wired, result dropped`,
				LOG_CONTEXT
			);
			return;
		}
		deps.notifyAutoRun(buildAutoRunDelegationEvent(entry, 'settled', { fire, output }));
		deps.logger?.info(
			`Callback ${entry.callbackId} delivered to Auto Run ${entry.autoRunId} (status=${fire.status})`,
			LOG_CONTEXT
		);
		return;
	}

	const prompt = renderCallbackPrompt({ fire, output });

	// A callback only ever lands in the conversation that asked for it. With no
	// such tab it opens a fresh one, never the caller's ACTIVE tab: that tab is
	// whatever the user happens to be reading when the dispatch finishes, so the
	// result arrived mid-thread in an unrelated conversation that then had to make
	// sense of a plan it never made. Two cases have no tab: the dispatch came from
	// a run with no tab at all (a Cue or bot run, which has exited by now), or the
	// `--callback-tab` was closed while the dispatch ran. The fresh tab is hidden
	// (see `openTab`); its turn still lands in History and the Notification Center.
	// An Auto Run task's callback goes to the run (above) unless the run could not take it.
	const openTab = () => deps.openTab(entry.callerAgentId, prompt);
	try {
		let result: { success: boolean; error?: string; reason?: string };
		if (!entry.callerTabId) {
			deps.logger?.info(
				`Callback ${entry.callbackId}: no caller tab, delivering to a new tab in ${entry.callerAgentId}`,
				LOG_CONTEXT
			);
			result = await openTab();
		} else {
			result = await deps.enqueue(entry.callerAgentId, prompt, entry.callerTabId);
			// Only a closed tab is retried: a new tab fixes none of the other causes.
			if (!result.success && result.reason === 'tab-not-found') {
				deps.logger?.info(
					`Callback ${entry.callbackId}: caller tab ${entry.callerTabId} no longer exists, delivering to a new tab in ${entry.callerAgentId} instead`,
					LOG_CONTEXT
				);
				result = await openTab();
			}
		}

		if (!result.success) {
			deps.logger?.warn(
				`Callback ${entry.callbackId} could not be delivered to ${entry.callerAgentId}: ${result.error ?? 'unknown error'}`,
				LOG_CONTEXT
			);
			return;
		}
		await deps.onDelivered?.(fire);
		deps.logger?.info(
			`Callback ${entry.callbackId} delivered to ${entry.callerAgentId} (status=${fire.status})`,
			LOG_CONTEXT
		);
	} catch (error) {
		deps.logger?.warn(`Callback ${entry.callbackId} delivery threw: ${String(error)}`, LOG_CONTEXT);
	}
}
