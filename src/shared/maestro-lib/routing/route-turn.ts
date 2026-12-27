/**
 * `routeTurn`: how much model and effort one turn needs, decided by whichever
 * router the `model-routing` task is assigned, inside a hard timeout.
 *
 * The task's one assignment names the router (`modelRouterKind`):
 *
 *   - an embedding model  - the embedding router votes by the prompt's nearest
 *                           labeled prompts;
 *   - a text model        - a local judge answers the task's two `score`
 *                           questions on THAT model;
 *   - `system-one`        - the System One engine in force answers the same two
 *                           questions.
 *
 * What holds for every caller:
 *
 *   1. **A send never waits past the timeout, and never fails here.** The
 *      answer is a route or a skip with its reason. A router that is slow, down
 *      or broken costs the turn its decision, and the turn runs at the agent's
 *      default tier. The wait is raced against the deadline, because not every
 *      router can be stopped (a model that is still loading finishes loading);
 *      work the deadline overtook is left to end by itself and is not waited
 *      on. An unclassified failure is reported to Sentry and answered as
 *      `unavailable`: a bug in routing must not become a failed send.
 *   2. **No router stands in for another.** An embedding model that will not
 *      load is not answered by asking Jev. The skip names the router assigned.
 *   3. **Every routing that asked a router is in the decision ledger**, under
 *      the task `model-routing`, whichever router it was. System One's
 *      path writes its own record; the host keeps the two local routers' in the
 *      same shape. `off` and a blank prompt ask nothing and record nothing.
 *
 * The embedding router is handed the prompt ALONE: its labeled examples are
 * bare prompts, and the recent exchange would dilute the match. The two
 * routers that read text are handed the recent exchange too, capped and
 * redacted, so a short prompt ("do it") can be judged.
 */

import { normalizeModelRoutingText, type ModelRouteVote } from '../../local-models/model-routing';
import {
	EMBEDDING_ROUTER_ENGINE_ID,
	MODEL_ROUTING_TASK_ID,
	MODEL_ROUTING_TIMEOUT_MS,
	modelRouterEngineLabel,
	modelRouterKind,
	modelRoutingSystemOneRequest,
	parseRouteTurnRequest,
	type ModelRoute,
	type ModelRouterKind,
	type ModelRoutingEngine,
	type ModelRoutingInput,
	type ModelRoutingSkipReason,
	type RouteTurnResult,
} from '../../local-models/model-routing-task';
import { taskAssignmentLocation } from '../../local-models/settings-location';
import {
	isSystemOneEngineCalibrated,
	type SystemOneTaskRequest,
	type SystemOneUsage,
} from '../../local-models/system-one';
import type { SystemOneDecisionCode } from '../../local-models/system-one-ledger';
import {
	LOCAL_MODEL_TASKS,
	formatLocalModelAssignmentSpec,
	type LocalModelAssignment,
} from '../../local-models/tasks';
import { captureException, logger } from '../host';

const LOG_CONTEXT = 'ModelRouting';

const TASK_ID = MODEL_ROUTING_TASK_ID;

/** What one turn hands the router. */
export interface RouteTurnInput extends ModelRoutingInput {
	/** The agent the turn is for, and its AI tab. Kept on the decision record. */
	agent?: { id: string; tabId?: string };
}

export interface RouteTurnOptions {
	/** The most the caller waits. Defaults to {@link MODEL_ROUTING_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** The caller stopped waiting (the send was cancelled). */
	signal?: AbortSignal;
}

/** How one attempt ended, before it is turned into the caller's answer. */
export type RouteAttempt =
	| {
			route: ModelRoute;
			engine: ModelRoutingEngine;
			usage?: SystemOneUsage;
			/** True when the path that ran has already kept the decision. */
			recorded: boolean;
	  }
	| {
			skipped: Exclude<ModelRoutingSkipReason, 'off' | 'no-prompt'>;
			/** The ledger's word for why. */
			code: SystemOneDecisionCode;
			detail: string;
			engine?: ModelRoutingEngine;
			recorded: boolean;
	  };

/** What both local routers need to file a decision. */
export interface LocalRouter {
	engine: ModelRoutingEngine;
	/** The assigned source, spelled `local:<id>` or `endpoint:<id>:<model>`. */
	model: string;
	/** What the router was given, kept only while "Keep inputs in the ledger" is on. */
	request: SystemOneTaskRequest;
}

export interface AttemptSignals {
	timeoutMs: number;
	/** Fires at the hard timeout. */
	deadline: AbortSignal;
	/** Fires when the caller stops waiting. */
	caller?: AbortSignal;
}

export const CANCELLED_DETAIL = 'The send was stopped before a router answered.';

/** The caller stopped waiting. */
export function cancelledRoute(engine: ModelRoutingEngine | undefined): RouteAttempt {
	return {
		skipped: 'cancelled',
		code: 'cancelled',
		detail: CANCELLED_DETAIL,
		...(engine ? { engine } : {}),
		recorded: false,
	};
}

/** The router an assigned model makes, and what a record of its decision keeps. */
function localRouter(
	host: TurnRouterHost,
	kind: Exclude<ModelRouterKind, 'system-one'>,
	assignment: LocalModelAssignment,
	input: ModelRoutingInput,
	prompt: string
): LocalRouter {
	const name = host.sourceLabel(assignment);
	const model = formatLocalModelAssignmentSpec(assignment);
	if (kind === EMBEDDING_ROUTER_ENGINE_ID) {
		return {
			engine: { id: kind, label: modelRouterEngineLabel(kind, name), calibrated: false },
			model,
			// The embedding router reads the prompt and asks no question.
			request: { state: prompt, questions: {} },
		};
	}
	return {
		engine: {
			id: kind,
			label: modelRouterEngineLabel(kind, name),
			calibrated: isSystemOneEngineCalibrated(kind),
		},
		model,
		request: modelRoutingSystemOneRequest(input),
	};
}

/** What a router is asked. `local` is null for System One, which names its own engine. */
export interface RouteQuestion {
	kind: ModelRouterKind;
	input: RouteTurnInput;
	/** The prompt, made ready for a router. */
	prompt: string;
	local: LocalRouter | null;
}

/** The routers and the record, which the host owns. */
export interface TurnRouterHost {
	/** The `model-routing` task's assignment now. */
	assignment(): LocalModelAssignment;
	/** The assigned source, as the user knows it. */
	sourceLabel(assignment: LocalModelAssignment): string | null;
	/** Ask the assigned router, and no other. An unclassified failure may throw. */
	attempt(question: RouteQuestion, signals: AttemptSignals): Promise<RouteAttempt>;
	/** Keep a decision the router did not record. Best-effort: must not throw. */
	keep(
		attempt: RouteAttempt,
		local: LocalRouter | null,
		run: { startedAt: number; latencyMs: number; agent?: { id: string; tabId?: string } }
	): void;
	/** Whether a thrown failure only says the caller stopped waiting. */
	isCancelled(error: unknown): boolean;
	/** Start a clock that leaves out system sleep. Answers the ms since. */
	stopwatch(): () => number;
}

export interface TurnRouter {
	/** Never rejects. */
	route(input: RouteTurnInput, options?: RouteTurnOptions): Promise<RouteTurnResult>;
	/** The same for a request that crossed a process boundary. Rejects one that cannot be read. */
	routeRequest(request: unknown): Promise<RouteTurnResult>;
}

export function createTurnRouter(host: TurnRouterHost): TurnRouter {
	return {
		route: (input, options = {}) => routeTurn(host, input, options),
		routeRequest: (request) => routeTurnRequest(host, request),
	};
}

const TIMED_OUT = Symbol('timed-out');

/**
 * Decide a tier and an effort for one turn, or say why there is no decision.
 *
 * Never rejects: see rule 1 in the module comment.
 */
async function routeTurn(
	host: TurnRouterHost,
	input: RouteTurnInput,
	options: RouteTurnOptions
): Promise<RouteTurnResult> {
	const elapsed = host.stopwatch();
	const startedAt = Date.now();
	const task = LOCAL_MODEL_TASKS[TASK_ID];

	const assignment = host.assignment();
	const kind = modelRouterKind(assignment);
	if (!kind) {
		return {
			skipped: 'off',
			detail: `${task.label} is off. Assign it a router in ${taskAssignmentLocation(TASK_ID)}.`,
			latencyMs: elapsed(),
		};
	}
	const prompt = normalizeModelRoutingText(input.prompt);
	if (!prompt) {
		return { skipped: 'no-prompt', detail: 'There is no prompt to route.', latencyMs: elapsed() };
	}

	if (options.signal?.aborted) {
		// Stopped before anything was asked, so there is nothing to record.
		return { skipped: 'cancelled', detail: CANCELLED_DETAIL, latencyMs: elapsed() };
	}

	const timeoutMs = options.timeoutMs ?? MODEL_ROUTING_TIMEOUT_MS;
	const local = kind === 'system-one' ? null : localRouter(host, kind, assignment, input, prompt);

	// The deadline is this module's own timer, not the routers': it is the one
	// thing that holds whether or not the work underneath can be stopped.
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), timeoutMs);
	const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
		deadline.signal.addEventListener('abort', () => resolve(TIMED_OUT), { once: true });
	});

	const report = (error: unknown): void => {
		if (!host.isCancelled(error)) reportRoutingBug(error, kind);
	};

	let attempt: RouteAttempt;
	const work = host.attempt(
		{ kind, input, prompt, local },
		{
			timeoutMs,
			deadline: deadline.signal,
			...(options.signal ? { caller: options.signal } : {}),
		}
	);
	try {
		const settled = await Promise.race([work, timedOut]);
		if (settled === TIMED_OUT) {
			// Overtaken, and possibly still running. It ends by itself; a failure it
			// meets on the way is still a bug worth knowing about.
			work.catch((error) => report(error));
			attempt = {
				skipped: 'timeout',
				code: 'timeout',
				detail: `${local?.engine.label ?? task.label}: no decision within ${timeoutMs} ms.`,
				...(local ? { engine: local.engine } : {}),
				// System One's own budget ends with this one, and it files the timeout.
				recorded: kind === 'system-one',
			};
		} else {
			attempt = settled;
		}
	} catch (error) {
		report(error);
		attempt = {
			skipped: 'unavailable',
			code: 'unavailable',
			detail: `${local?.engine.label ?? task.label} failed: ${error instanceof Error ? error.message : String(error)}`,
			...(local ? { engine: local.engine } : {}),
			// A System One run that threw recorded nothing; neither path did.
			recorded: false,
		};
	} finally {
		clearTimeout(timer);
	}

	const latencyMs = elapsed();
	if (!attempt.recorded) {
		host.keep(attempt, local, {
			startedAt,
			latencyMs,
			...(input.agent ? { agent: input.agent } : {}),
		});
	}
	if ('route' in attempt) {
		return { ...attempt.route, engine: attempt.engine, latencyMs };
	}
	return {
		skipped: attempt.skipped,
		detail: attempt.detail,
		...(attempt.engine ? { engine: attempt.engine } : {}),
		latencyMs,
	};
}

/**
 * `routeTurn` for a request that crossed a process boundary: the renderer's
 * send path (`localModels:routeTurn`) and the CLI (`model_route_turn`). A
 * request that cannot be read is the caller's bug and rejects with what is
 * wrong with it; a routing itself never rejects.
 */
async function routeTurnRequest(host: TurnRouterHost, request: unknown): Promise<RouteTurnResult> {
	const parsed = parseRouteTurnRequest(request);
	if (!parsed.ok) throw new Error(parsed.error);
	const { prompt, recent, agentId, tabId, timeoutMs } = parsed.request;
	return routeTurn(
		host,
		{
			prompt,
			...(recent ? { recent } : {}),
			...(agentId ? { agent: { id: agentId, ...(tabId ? { tabId } : {}) } } : {}),
		},
		timeoutMs !== undefined ? { timeoutMs } : {}
	);
}

/** The route a vote of the nearest examples makes. */
export function routeFromVote(vote: ModelRouteVote): ModelRoute {
	return {
		tier: vote.tier,
		effort: vote.effort,
		tierConfidence: vote.tierConfidence,
		effortConfidence: vote.effortConfidence,
	};
}

/** The router answered, and not with a tier and an effort. */
export function noRoute(engine: ModelRoutingEngine | undefined, recorded: boolean): RouteAttempt {
	return {
		skipped: 'unavailable',
		code: 'unavailable',
		detail: `${engine?.label ?? LOCAL_MODEL_TASKS[TASK_ID].label}: the answer was not a tier and an effort.`,
		...(engine ? { engine } : {}),
		recorded,
	};
}

/**
 * The assignment was read a moment ago and is another one now: the user changed
 * it while this turn was being routed. Nothing was asked, so nothing is kept.
 */
export function assignmentChanged(engine: ModelRoutingEngine | undefined): RouteAttempt {
	return {
		skipped: 'unavailable',
		code: 'unavailable',
		detail: `${LOCAL_MODEL_TASKS[TASK_ID].label} was reassigned while this turn was being routed.`,
		...(engine ? { engine } : {}),
		recorded: true,
	};
}

/** A failure no router classified is a bug: logged and sent to Sentry, never thrown at a send. */
export function reportRoutingBug(error: unknown, router: string): void {
	logger.error(`Model routing failed unexpectedly: ${error}`, LOG_CONTEXT, { router });
	void captureException(error instanceof Error ? error : new Error(String(error)), {
		operation: 'modelRouting:routeTurn',
		router,
	});
}
