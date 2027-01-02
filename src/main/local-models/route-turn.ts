/**
 * Turn routing (`maestro-lib/routing/route-turn`) on this app's routers: the
 * embedding router, the local judge and System One, and the decision ledger
 * that records the two local ones. The rules every caller relies on (the hard
 * timeout, no stand-in, one record per routing) are the library's.
 */

import {
	EMBEDDING_ROUTER_ENGINE_ID,
	MODEL_ROUTING_QUESTION_IDS,
	MODEL_ROUTING_TASK_ID,
	modelRouteAnswers,
	modelRouteFromSystemOne,
	modelRouterKind,
	type ModelRoutingEngine,
} from '../../shared/local-models/model-routing-task';
import {
	assignmentChanged,
	cancelledRoute,
	createTurnRouter,
	noRoute,
	reportRoutingBug,
	routeFromVote,
	type AttemptSignals,
	type LocalRouter,
	type RouteAttempt,
	type RouteQuestion,
	type RouteTurnInput,
} from '../../shared/maestro-lib/routing/route-turn';
import { isSystemOneEngineCalibrated } from '../../shared/local-models/system-one';
import {
	formatLocalModelAssignmentSpec,
	localModelAssignmentSourceLabel,
	resolveLocalModelAssignment,
} from '../../shared/local-models/tasks';
import type Store from 'electron-store';

import type { MaestroSettings } from '../stores/types';
import { logger } from '../utils/logger';
import { beginSleepAwareSpan, sleepAwareElapsedMs } from '../utils/sleep-tracker';
import { getConfiguredLocalModelEndpoints } from './endpoint-service';
import {
	isLocalModelCancelled,
	isLocalModelEndpointError,
	isLocalModelError,
	isSystemOneError,
} from './errors';
import { getEmbeddingRouter } from './model-router';
import { readLocalModelAssignments, sourceForAssignment } from './sources';
import { keepSystemOneDecision } from './system-one/decisions';
import { askLocalJudge } from './system-one/local-judge';
import { systemOneKeepsInputs } from './system-one/service';
import { runEmbeddingRouteTask, runSystemOneTask } from './task-router';

const LOG_CONTEXT = 'ModelRouting';

const TASK_ID = MODEL_ROUTING_TASK_ID;

// ---------------------------------------------------------------------------
// The three routers
// ---------------------------------------------------------------------------

function attemptRoute(
	{ kind, input, prompt, local }: RouteQuestion,
	signals: AttemptSignals
): Promise<RouteAttempt> {
	if (kind === 'system-one' || !local) return routeOnSystemOne(input, signals);
	// The agent rides on the run a local router's model leaves (`local_model_runs`).
	const agentId = input.agent?.id;
	return kind === EMBEDDING_ROUTER_ENGINE_ID
		? routeOnEmbeddings(prompt, local, signals, agentId)
		: routeOnLocalJudge(local, signals, agentId);
}

/** The embedding router: the prompt's nearest labeled prompts vote. */
async function routeOnEmbeddings(
	prompt: string,
	local: LocalRouter,
	signals: AttemptSignals,
	agentId: string | undefined
): Promise<RouteAttempt> {
	const { engine } = local;
	const verdict = await runEmbeddingRouteTask(TASK_ID, {
		text: prompt,
		...(agentId ? { agentId } : {}),
		// The router has no budget of its own, so the deadline is its signal too.
		signal: signals.caller ? AbortSignal.any([signals.caller, signals.deadline]) : signals.deadline,
	});
	switch (verdict.status) {
		case 'ok':
			return { route: routeFromVote(verdict.decision), engine, recorded: false };
		case 'cancelled':
			return signals.caller?.aborted
				? cancelledRoute(engine)
				: {
						skipped: 'timeout',
						code: 'timeout',
						detail: `${engine.label}: no decision within ${signals.timeoutMs} ms.`,
						engine,
						recorded: false,
					};
		case 'unavailable':
			return {
				skipped: 'unavailable',
				code: 'unavailable',
				detail: `${engine.label}: could not route. ${verdict.reason}`,
				engine,
				recorded: false,
			};
		case 'off':
			return assignmentChanged(engine);
	}
}

/** A local judge: the task's own text model answers the two questions. */
async function routeOnLocalJudge(
	local: LocalRouter,
	signals: AttemptSignals,
	agentId: string | undefined
): Promise<RouteAttempt> {
	const { engine, request } = local;
	try {
		const result = await askLocalJudge(request.state, request.questions, {
			taskId: TASK_ID,
			...(agentId ? { agentId } : {}),
			// The judge keeps its own budget, so a deadline reads as `timeout` and
			// only the caller's signal reads as `cancelled`.
			timeoutMs: signals.timeoutMs,
			...(signals.caller ? { signal: signals.caller } : {}),
		});
		const route = modelRouteFromSystemOne(result.answers);
		if (!route) return noRoute(engine, false);
		return { route, engine, usage: result.usage, recorded: false };
	} catch (error) {
		if (!isSystemOneError(error)) throw error;
		if (error.code === 'cancelled') return cancelledRoute(engine);
		return {
			skipped: error.code === 'timeout' ? 'timeout' : 'unavailable',
			code: error.code,
			detail: error.message,
			engine,
			recorded: false,
		};
	}
}

/** System One: the engine in force answers, and the task router keeps the record. */
async function routeOnSystemOne(
	input: RouteTurnInput,
	signals: AttemptSignals
): Promise<RouteAttempt> {
	const verdict = await runSystemOneTask(
		TASK_ID,
		{ prompt: input.prompt, ...(input.recent ? { recent: input.recent } : {}) },
		{
			timeoutMs: signals.timeoutMs,
			...(signals.caller ? { signal: signals.caller } : {}),
			...(input.agent ? { agentId: input.agent.id } : {}),
			...(input.agent?.tabId ? { tabId: input.agent.tabId } : {}),
		}
	);
	if (verdict.status === 'not-assigned') return assignmentChanged(undefined);

	const engine: ModelRoutingEngine | undefined =
		verdict.engine === 'off'
			? undefined
			: {
					id: verdict.engine,
					label: verdict.engineLabel,
					calibrated:
						verdict.status === 'ok'
							? verdict.calibrated
							: isSystemOneEngineCalibrated(verdict.engine),
				};
	switch (verdict.status) {
		case 'ok': {
			const route = modelRouteFromSystemOne(verdict.answers);
			// `ok` always names an engine; the guard is for the type.
			if (!route || !engine) return noRoute(engine, true);
			return { route, engine, recorded: true };
		}
		case 'cancelled':
			return { ...cancelledRoute(engine), recorded: true };
		case 'failed-open':
		case 'failed-closed':
		case 'unavailable':
			return {
				skipped: verdict.code === 'timeout' ? 'timeout' : 'unavailable',
				code: verdict.code,
				detail: verdict.reason,
				...(engine ? { engine } : {}),
				recorded: true,
			};
	}
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/**
 * File a decision one of the two local routers made, in the shape
 * `runSystemOneTask` files its own. Best-effort: a record that cannot be kept
 * never changes what the turn was told.
 */
async function keepRoutingDecision(
	attempt: RouteAttempt,
	local: LocalRouter | null,
	run: { startedAt: number; latencyMs: number; agent?: { id: string; tabId?: string } }
): Promise<void> {
	// A System One run that failed unexpectedly names no router to file under.
	if (!local) return;
	let keepInputs = false;
	try {
		keepInputs = await systemOneKeepsInputs();
	} catch (error) {
		// The setting could not be read. The decision is kept without its text.
		reportUnexpected(error, local.engine.id);
	}
	const answered = 'route' in attempt;
	keepSystemOneDecision(
		{
			taskId: TASK_ID,
			engine: local.engine.id,
			model: local.model,
			questionIds: [...MODEL_ROUTING_QUESTION_IDS],
			startedAt: run.startedAt,
			latencyMs: run.latencyMs,
			...(run.agent ? { agentId: run.agent.id } : {}),
			...(run.agent?.tabId ? { tabId: run.agent.tabId } : {}),
			...(answered
				? {
						outcome: 'ok' as const,
						answers: modelRouteAnswers(attempt.route),
						...(attempt.usage ? { usage: attempt.usage } : {}),
						// Both local routers run on hardware the user already pays for.
						costUsd: 0,
					}
				: {
						outcome: attempt.skipped === 'cancelled' ? ('cancelled' as const) : 'unavailable',
						code: attempt.code,
					}),
		},
		keepInputs ? local.request : null
	);
}

function reportUnexpected(error: unknown, router: string): void {
	if (!isLocalModelCancelled(error)) reportRoutingBug(error, router);
}

const router = createTurnRouter({
	assignment: () => resolveLocalModelAssignment(readLocalModelAssignments(), TASK_ID),
	sourceLabel: (assignment) =>
		localModelAssignmentSourceLabel(assignment, getConfiguredLocalModelEndpoints()),
	attempt: attemptRoute,
	keep: (attempt, local, run) => void keepRoutingDecision(attempt, local, run),
	isCancelled: isLocalModelCancelled,
	stopwatch: () => {
		const span = beginSleepAwareSpan();
		return () => sleepAwareElapsedMs(span);
	},
});

/** Decide a tier and an effort for one turn, or say why there is no decision. Never rejects. */
export const routeTurn = router.route;

/** `routeTurn` for a request from the renderer or the CLI. */
export const routeTurnRequest = router.routeRequest;

// ---------------------------------------------------------------------------
// Keeping the embedding router's vectors in step with the assignment
// ---------------------------------------------------------------------------

/** The embedding source routing was last seen on. `undefined` before the first look. */
let embeddingRouterKey: string | null | undefined;

/**
 * Bring the embedding router in step with the task's assignment. Call it
 * whenever `localModelAssignments` may have changed.
 *
 * A change TO an embedding model embeds the labeled examples now
 * (`EmbeddingRouter.warm`), so the first routed send does not find the vectors
 * missing and time out. A change away from one drops the vectors. The first
 * look only notes where routing stands: a start is not a change, and loading an
 * embedding model at every start, for sends that may never come, is work
 * nobody asked for.
 */
export function refreshModelRouting(): void {
	const assignment = resolveLocalModelAssignment(readLocalModelAssignments(), TASK_ID);
	const source =
		modelRouterKind(assignment) === EMBEDDING_ROUTER_ENGINE_ID
			? sourceForAssignment(assignment)
			: null;
	const key = source ? formatLocalModelAssignmentSpec(source) : null;
	if (key === embeddingRouterKey) return;
	const firstLook = embeddingRouterKey === undefined;
	embeddingRouterKey = key;
	if (!source) {
		if (!firstLook) getEmbeddingRouter().reset();
		return;
	}
	if (firstLook) return;
	void getEmbeddingRouter()
		.warm(source)
		.catch((error) => {
			// A model that is not downloaded, or a server that is down, is what the
			// task's readiness reports. Anything else is a bug.
			if (isLocalModelError(error) || isLocalModelEndpointError(error)) {
				logger.info(`The embedding router could not be warmed: ${error.message}`, LOG_CONTEXT);
				return;
			}
			reportUnexpected(error, EMBEDDING_ROUTER_ENGINE_ID);
		});
}

/**
 * Note where routing stands at a start, and follow the setting from there.
 * In-app changes arrive through the store's own change events; a change written
 * by another process (`maestro-cli models assign`) is the settings watcher's to
 * report, by calling {@link refreshModelRouting}.
 */
export function startModelRouting(settingsStore: Store<MaestroSettings>): void {
	refreshModelRouting();
	settingsStore.onDidChange('localModelAssignments', () => refreshModelRouting());
}

/** Forget where routing stood, so each test starts from a fresh process. */
export function resetModelRoutingForTests(): void {
	embeddingRouterKey = undefined;
}
