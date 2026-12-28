import type { MainLogLevel } from '../../shared/logger-types';
import type { CueBoundaryPresetConfig } from '../../shared/cue/policy-contracts';
import { describeFilter, matchesFilter } from './cue-filter';
import { type CueFanInTracker } from './cue-fan-in-tracker';
import {
	buildFilteredOutputs,
	mergeUpstreamForwarded,
	resolveSourceOutputMaxChars,
	type FanInSourceCompletion,
} from './cue-output-filter';
import { sliceTailByChars } from './cue-text-utils';
import {
	createCueEvent,
	type AgentCompletionData,
	type CueConfig,
	type CueSubscription,
} from './cue-types';
import type { CueAutoRunCompletion } from '../../shared/cue/contracts';

/**
 * Per-session view exposed to the completion service. `ownershipWarning` is
 * non-empty when the session is NOT the effective owner of its `cue.yaml`
 * (shared-projectRoot conflict). Unowned `agent.completed` subscriptions
 * must be skipped for those sessions, otherwise a workspace registered as
 * two agents would dispatch the same chain twice - exactly the duplication
 * the ownership gate exists to prevent.
 */
export interface CueCompletionSessionView {
	config: CueConfig;
	ownershipWarning?: string;
}

export interface CueCompletionServiceDeps {
	enabled: () => boolean;
	getSessions: () => Array<{ id: string; name: string }>;
	getSessionConfigs: () => Map<string, CueCompletionSessionView>;
	fanInTracker: CueFanInTracker;
	onDispatch: (
		ownerSessionId: string,
		sub: CueSubscription,
		event: ReturnType<typeof createCueEvent>,
		sourceSessionName: string,
		chainDepth?: number,
		chainRootId?: string,
		parentEventId?: string
	) => number;
	onLog: (level: MainLogLevel, message: string, data?: unknown) => void;
	maxChainDepth: number;
	getBoundaryPresetConfig?: () => CueBoundaryPresetConfig;
}

export interface CueCompletionService {
	hasCompletionSubscribers(sessionId: string): boolean;
	notifyAgentCompleted(sessionId: string, completionData?: AgentCompletionData): void;
	/**
	 * An agent's Auto Run ended. Fires every enabled `autorun.completed`
	 * subscription that names the agent; returns how many had a run accepted.
	 */
	notifyAutoRunCompleted(completion: CueAutoRunCompletion): number;
	/**
	 * A Cue run (`action: autorun`) started an Auto Run. That run's end is then a
	 * hop of this chain, not a new root, so `max_chain_depth` bounds a pipeline
	 * whose `autorun.completed` trigger starts the next run. The record is kept
	 * under the launching run's id, which the Auto Run reports back at its end.
	 */
	noteAutoRunLaunched(launch: CueAutoRunLineage): void;
	/** The engine stopped: drop every launch recorded above, with the rest of its chain state. */
	forgetAutoRunLaunches(): void;
}

/** The Cue run that started an Auto Run: what its `autorun.completed` event inherits. */
export interface CueAutoRunLineage {
	runId: string;
	chainDepth: number;
	chainRootId?: string;
}

/**
 * Most launches remembered at once. A launch the renderer accepted can still
 * come to nothing (no unchecked task left, the agent already running one), and
 * such a launch is never reported back, so the oldest records give way.
 */
export const MAX_REMEMBERED_AUTO_RUN_LAUNCHES = 256;

/** The sources an `agent.completed` subscription waits on; more than one makes it a fan-in. */
export function getMatchingSources(sub: CueSubscription): string[] {
	return Array.isArray(sub.source_session)
		? sub.source_session
		: sub.source_session
			? [sub.source_session]
			: [];
}

function asList(value: string | string[] | undefined): string[] {
	return Array.isArray(value) ? value : value ? [value] : [];
}

/**
 * Whether an `autorun.completed` subscription names the agent whose Auto Run
 * ended: by stable id in `source_session_ids`, or by name or id in
 * `source_session` (the same two spellings `agent.completed` takes there).
 * Any one listed agent is enough; there is no fan-in wait across several.
 */
export function matchesAutoRunSource(
	sub: CueSubscription,
	sessionId: string,
	sessionName: string
): boolean {
	return (
		asList(sub.source_session_ids).includes(sessionId) ||
		asList(sub.source_session).some((src) => src === sessionId || src === sessionName)
	);
}

/**
 * Returns the set of upstream subscription names that may fire this chain.
 * When empty (no `source_sub` configured), the chain accepts completions from
 * any run in its source session(s) - legacy behavior.
 *
 * `source_sub` narrows matching so a sub fires only on completions produced
 * by an explicit upstream sub. See the field docs on `CueSubscription` for
 * the full rationale (prevents command-↔-agent self-loops and fan-in
 * cross-fire when an agent shares its session with an upstream command).
 */
function getAllowedSourceSubs(sub: CueSubscription): string[] {
	return Array.isArray(sub.source_sub) ? sub.source_sub : sub.source_sub ? [sub.source_sub] : [];
}

/**
 * Returns true iff this chain sub's `source_sub` filter allows a completion
 * produced by the given upstream sub. An unset filter permits everything.
 *
 * When `source_sub` IS set, `triggeredBy` must also be set and present in
 * the allowed list. An undefined `triggeredBy` here in practice means an
 * external (non-Cue) completion of the source session - e.g. the user
 * interacting with the agent directly, or a system process exit reported
 * via exit-listener. Bypassing the filter for those would partially
 * re-introduce the self-loop / cross-fire behaviour `source_sub` exists
 * to prevent. Manual triggers and bootstrap events do NOT reach this
 * function; they dispatch through `dispatchService` directly.
 */
function allowsSourceSub(sub: CueSubscription, triggeredBy: string | undefined): boolean {
	const allowed = getAllowedSourceSubs(sub);
	if (allowed.length === 0) return true;
	if (!triggeredBy) return false;
	return allowed.includes(triggeredBy);
}

export function createCueCompletionService(deps: CueCompletionServiceDeps): CueCompletionService {
	/** The chain depth limit for one config: its own setting, else the boundary preset, else the default. */
	const resolveMaxChainDepth = (config: CueConfig): number => {
		const presetMaxChainDepth = deps.getBoundaryPresetConfig?.().max_chain_depth;
		const fallbackMaxChainDepth =
			typeof presetMaxChainDepth === 'number' &&
			Number.isFinite(presetMaxChainDepth) &&
			presetMaxChainDepth >= 1
				? Math.floor(presetMaxChainDepth)
				: deps.maxChainDepth;
		return typeof config.settings?.max_chain_depth === 'number' &&
			Number.isFinite(config.settings.max_chain_depth) &&
			config.settings.max_chain_depth >= 1
			? Math.floor(config.settings.max_chain_depth)
			: fallbackMaxChainDepth;
	};

	/**
	 * Auto Runs a Cue run started, by the id of that Cue run, until each one's
	 * end names it. Keyed by the launch and not by the agent: only the run that
	 * launch started can claim the record, so a launch that came to nothing, a
	 * second launch into the same agent, or a run the user starts there next can
	 * never inherit it. In memory only, and dropped when the engine stops: a run
	 * carried across either ends as a new chain root.
	 */
	const launchedAutoRuns = new Map<string, CueAutoRunLineage>();

	return {
		hasCompletionSubscribers(sessionId: string): boolean {
			if (!deps.enabled()) return false;

			const allSessions = deps.getSessions();
			const completingSession = allSessions.find((session) => session.id === sessionId);
			const completingName = completingSession?.name ?? sessionId;

			for (const [ownerSessionId, view] of deps.getSessionConfigs()) {
				for (const sub of view.config.subscriptions) {
					if (sub.event !== 'agent.completed' || sub.enabled === false) continue;
					if (sub.agent_id && sub.agent_id !== ownerSessionId) continue;
					// Skip unowned subs on non-owner sessions so the ownership
					// gate covers the completion path the same way it covers
					// trigger-source wiring in the runtime service.
					if (view.ownershipWarning && !sub.agent_id) continue;

					const sources = getMatchingSources(sub);
					if (sources.some((src) => src === sessionId || src === completingName)) {
						return true;
					}
				}
			}

			return false;
		},

		notifyAgentCompleted(sessionId: string, completionData?: AgentCompletionData): void {
			if (!deps.enabled()) return;

			const chainDepth = completionData?.chainDepth ?? 0;

			const allSessions = deps.getSessions();
			const completingSession = allSessions.find((session) => session.id === sessionId);
			const completingName = completionData?.sessionName ?? completingSession?.name ?? sessionId;

			for (const [ownerSessionId, view] of deps.getSessionConfigs()) {
				const config = view.config;
				const effectiveMaxChainDepth = resolveMaxChainDepth(config);
				if (chainDepth >= effectiveMaxChainDepth) {
					deps.onLog(
						'error',
						`[CUE] Max chain depth (${effectiveMaxChainDepth}) exceeded - aborting to prevent infinite loop`
					);
					continue;
				}
				for (const sub of config.subscriptions) {
					if (sub.event !== 'agent.completed' || sub.enabled === false) continue;
					if (sub.agent_id && sub.agent_id !== ownerSessionId) continue;
					if (view.ownershipWarning && !sub.agent_id) continue;

					const sources = getMatchingSources(sub);
					if (!sources.some((src) => src === sessionId || src === completingName)) continue;

					// Narrow by `source_sub` (upstream subscription name) when configured.
					// This is the self-loop / cross-fire guard: a chain sub that lists
					// its upstream sub name only fires on completions produced by that
					// exact sub, not on any completion in the source session. Without
					// this, a `Cmd(owner=S) → Agent(S) → Main` chain re-triggers itself
					// on Agent's own completion and leaks Cmd's completion into Main's
					// fan-in before Agent has run.
					if (!allowsSourceSub(sub, completionData?.triggeredBy)) {
						deps.onLog(
							'cue',
							`[CUE] "${sub.name}" skipped - triggeredBy "${completionData?.triggeredBy ?? '(none)'}" not in source_sub`
						);
						continue;
					}

					if (sources.length === 1) {
						const rawStdout = completionData?.stdout ?? '';
						const outputLimit = resolveSourceOutputMaxChars(sub);
						const slicedOutput = sliceTailByChars(rawStdout, outputLimit);
						const completion: FanInSourceCompletion = {
							sessionId,
							sessionName: completingName,
							output: slicedOutput,
							truncated: rawStdout.length > outputLimit,
							chainDepth: completionData?.chainDepth ?? 0,
						};
						// Honor include_output_from / forward_output_from on single-
						// source subscriptions via the shared filter. Previously this
						// path bypassed both lists, so any UI toggle silently no-op'd
						// for 1-source chains; the fan-in path already filtered.
						const { outputCompletions, perSourceOutputs, forwardedOutputs } = buildFilteredOutputs(
							[completion],
							sub
						);
						// Preserve pass-through of upstream-forwarded data - but filter
						// by forward_output_from when the list is set so user intent
						// is respected through the full chain.
						const mergedForwarded = mergeUpstreamForwarded(
							forwardedOutputs,
							completionData?.forwardedOutputs,
							sub
						);
						const event = createCueEvent('agent.completed', sub.name, {
							sourceSession: completingName,
							sourceSessionId: sessionId,
							...(completionData?.sourceProcessId
								? { sourceProcessId: completionData.sourceProcessId }
								: {}),
							...(completionData?.sourceTabId ? { sourceTabId: completionData.sourceTabId } : {}),
							status: completionData?.status ?? 'completed',
							exitCode: completionData?.exitCode ?? null,
							durationMs: completionData?.durationMs ?? 0,
							sourceOutput: outputCompletions.map((c) => c.output).join('\n---\n'),
							outputTruncated: outputCompletions.some((c) => c.truncated),
							triggeredBy: completionData?.triggeredBy,
							perSourceOutputs,
							...(Object.keys(mergedForwarded).length > 0
								? { forwardedOutputs: mergedForwarded }
								: {}),
						});

						if (sub.filter && !matchesFilter(event.payload, sub.filter)) {
							deps.onLog(
								'cue',
								`[CUE] "${sub.name}" filter not matched (${describeFilter(sub.filter)})`
							);
							continue;
						}

						// Phase 01 - propagate chain lineage. The downstream run
						// inherits the parent's chainRootId (or the parent's
						// runId, when the parent was itself a root). parentEventId
						// is always the parent's runId. Both undefined for non-Cue
						// completions (e.g. exit-listener) - those start a new
						// root in the next run's `cue_events` row.
						const childChainRootId = completionData?.chainRootId ?? completionData?.parentRunId;
						const childParentEventId = completionData?.parentRunId;
						deps.onLog('cue', `[CUE] "${sub.name}" triggered (agent.completed)`);
						deps.onDispatch(
							ownerSessionId,
							sub,
							event,
							completingName,
							chainDepth,
							childChainRootId,
							childParentEventId
						);
						continue;
					}

					deps.fanInTracker.handleCompletion(
						ownerSessionId,
						config.settings,
						sub,
						sources,
						sessionId,
						completingName,
						completionData
					);
				}
			}
		},

		noteAutoRunLaunched(launch: CueAutoRunLineage): void {
			launchedAutoRuns.set(launch.runId, launch);
			if (launchedAutoRuns.size > MAX_REMEMBERED_AUTO_RUN_LAUNCHES) {
				// A Map iterates in insertion order, so the first key is the oldest.
				const oldest = launchedAutoRuns.keys().next().value;
				if (oldest !== undefined) launchedAutoRuns.delete(oldest);
			}
		},

		forgetAutoRunLaunches(): void {
			launchedAutoRuns.clear();
		},

		notifyAutoRunCompleted(completion: CueAutoRunCompletion): number {
			const { sessionId, cueRunId } = completion;
			// Claimed by the id the run reports back, and whether or not Cue is on:
			// the run it names has ended either way.
			const lineage = cueRunId ? launchedAutoRuns.get(cueRunId) : undefined;
			if (cueRunId) launchedAutoRuns.delete(cueRunId);
			if (!deps.enabled()) return 0;

			const sessionName =
				deps.getSessions().find((session) => session.id === sessionId)?.name ?? sessionId;
			// A run the user started is a new chain root. A run Cue started is one hop
			// past the run that started it, so a pipeline whose `autorun.completed`
			// trigger starts the next Auto Run stops at the depth limit.
			const chainDepth = lineage ? lineage.chainDepth + 1 : 0;
			const chainRootId = lineage ? (lineage.chainRootId ?? lineage.runId) : undefined;

			let dispatched = 0;
			for (const [ownerSessionId, view] of deps.getSessionConfigs()) {
				const maxChainDepth = resolveMaxChainDepth(view.config);
				if (chainDepth >= maxChainDepth) {
					if (view.config.subscriptions.some((sub) => sub.event === 'autorun.completed')) {
						deps.onLog(
							'error',
							`[CUE] Max chain depth (${maxChainDepth}) exceeded - aborting to prevent infinite loop`
						);
					}
					continue;
				}
				for (const sub of view.config.subscriptions) {
					if (sub.event !== 'autorun.completed' || sub.enabled === false) continue;
					if (sub.agent_id && sub.agent_id !== ownerSessionId) continue;
					// Same ownership gate as `agent.completed`: a workspace registered as
					// two agents would otherwise dispatch an unowned sub twice.
					if (view.ownershipWarning && !sub.agent_id) continue;
					if (!matchesAutoRunSource(sub, sessionId, sessionName)) continue;

					const event = createCueEvent('autorun.completed', sub.name, {
						sourceSession: sessionName,
						// Both spellings of "the agent that did the work", so
						// {{CUE_SOURCE_AGENT_ID}} and {{CUE_FROM_AGENT}} each resolve.
						sourceSessionId: sessionId,
						sourceAgentId: sessionId,
						status: completion.status,
						durationMs: completion.elapsedTimeMs,
						documents: completion.documents,
						completedTasks: completion.completedTasks,
						totalTasks: completion.totalTasks,
					});

					if (sub.filter && !matchesFilter(event.payload, sub.filter)) {
						deps.onLog(
							'cue',
							`[CUE] "${sub.name}" filter not matched (${describeFilter(sub.filter)})`
						);
						continue;
					}

					deps.onLog(
						'cue',
						`[CUE] "${sub.name}" triggered (autorun.completed: ${sessionName} ${completion.status}, ${completion.completedTasks}/${completion.totalTasks} tasks)`
					);
					// Counted per subscription, and only when a run was accepted: a
					// subscription whose every target is gone dispatches nothing.
					const accepted = deps.onDispatch(
						ownerSessionId,
						sub,
						event,
						sessionName,
						chainDepth,
						chainRootId,
						lineage?.runId
					);
					if (accepted > 0) dispatched++;
				}
			}
			return dispatched;
		},
	};
}
