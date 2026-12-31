/**
 * Pianola orchestrator - one iteration of the multi-agent coordination loop.
 *
 * This is the pure coordinator that drives a task DAG to completion, the sibling
 * of the watcher (pianola-watcher.ts). It consumes the DAG primitives in
 * pianola-tasks.ts (it never reimplements readiness, status transitions, blocked
 * propagation, or progress) and the verdict in pianola-completion-detector.ts to
 * decide whether a running task finished. One call advances the plan by a single
 * tick: it polls running tasks, settles done/failed, cascades blocked, then fills
 * free concurrency slots with newly-ready work.
 *
 * All side effects are injected through OrchestratorDeps, so the engine is
 * unit-testable without a desktop app, network, or filesystem, and the same logic
 * can back the CLI shell and a future in-app daemon. The CLI shell is the only
 * thing that loops: it calls runOrchestratorIteration, persists the returned
 * plan, sleeps, and stops when `done` flips true.
 *
 * Immutable by contract: the plan is rebuilt via markTaskStatus / propagateBlocked
 * on every change; the input state is never mutated. Audit-style failure handling:
 * an expected agent or dispatch failure is logged and the task is left pending to
 * retry next iteration; only genuinely unexpected errors propagate.
 *
 * Runtime-agnostic: no fs, no Electron, no Node, no app state, no renderer types.
 */

import type { AgentRunState } from './pianola-completion-detector';
import { detectTaskOutcome } from './pianola-completion-detector';
import type {
	PianolaPlan,
	PianolaPlanProgress,
	PianolaTask,
	PianolaTaskValidation,
} from './pianola-tasks';
import {
	computeReadyTasks,
	markTaskStatus,
	planProgress,
	propagateBlocked,
	syncPlanCompletedAt,
} from './pianola-tasks';
import type { PianolaMessage } from './types';
import type { PianolaProgramCharter } from './pianola-programs';

export type { AgentRunState } from './pianola-completion-detector';

/** Bounded auto-fix attempts before a needs_review task escalates (F8 / ISC-8.8). */
const MAX_FIX_ATTEMPTS = 2;

/**
 * The carried state of an orchestration run: the live plan plus the last observed
 * run state per task id. prevStates is what lets the completion detector see a
 * working-to-idle transition across iterations (a busy task that has since gone
 * idle is a completion signal).
 */
export interface OrchestratorState {
	plan: PianolaPlan;
	prevStates: Record<string, AgentRunState>;
}

/** Seed orchestration state from a plan, with no prior run states observed yet. */
export function initialOrchestratorState(plan: PianolaPlan): OrchestratorState {
	return { plan, prevStates: {} };
}

/**
 * The ledger view of a task's captured run (F8 / ISC-8.3). Lets the engine
 * settle a task on real checks/reviews/merge instead of busy-to-idle alone
 * (ISC-8.4). All fields optional so a run with no producers still resolves.
 */
export interface PianolaTaskLedger {
	runId?: string;
	executionRunId?: string;
	executionComplete?: boolean;
	executionFailed?: boolean;
	/** Final text supplied by the process-exit receipt, independent of renderer persistence. */
	transcriptSettled?: boolean;
	checksPassed?: boolean;
	/** Missing required or still-running checks wait for evidence, never a repair dispatch. */
	checksPending?: boolean;
	openCriticalOrHighFindings?: number;
	openFindings?: number;
	/** Concrete summary of failing checks and/or open blocking review findings for escalation and repair. */
	failureSummary?: string;
	pullRequestUrl?: string;
	merged?: boolean;
}

/** Injected side effects. Everything the engine touches that is not pure data. */
export interface OrchestratorDeps {
	/** Observe an agent's current run state for a dispatched (running) task. */
	getRunState: (task: PianolaTask) => Promise<AgentRunState>;
	/** Read the tail of a running task's transcript, chronological (oldest first). */
	getRecentMessages: (
		task: PianolaTask,
		options?: { fresh?: boolean }
	) => Promise<readonly PianolaMessage[]>;
	/** Program-specific validation and fix policy; absent programs preserve existing defaults. */
	getProgramCharter?: (
		programId: string
	) =>
		| (Pick<PianolaProgramCharter, 'validationRequired' | 'maxAttempts'> &
				Partial<Pick<PianolaProgramCharter, 'maxConcurrent'>>)
		| undefined;
	/** Reuse task.agentId or create an agent for the task. Returns the bound id/type (and isolated checkout if moved to a worktree) or an error. */
	ensureAgent: (task: PianolaTask) => Promise<
		| {
				agentId: string;
				agentType?: string;
				tabId?: string;
				cwd?: string;
				validation?: PianolaTaskValidation;
		  }
		| { error: string; agentId?: string; holdForReconciliation?: boolean }
	>;
	/** Capture the pre-edit validation baseline before persisting the running claim and sending the prompt. */
	captureBaseline?: (task: PianolaTask) => Promise<PianolaTask['validationBaseline'] | undefined>;
	/** Send the task's prompt to the bound agent, returning success and the tab it landed in. */
	dispatch: (
		task: PianolaTask,
		agentId: string
	) => Promise<{
		success: boolean;
		tabId?: string;
		deliveryUncertain?: boolean;
		error?: string;
	}>;
	/** Persist claims/receipts across delivery boundaries and the final plan each iteration. */
	persist: (plan: PianolaPlan) => void;
	/** Human-readable progress line. */
	log: (line: string) => void;
	/** Push a failure notification to the user's attention. Optional. */
	notify?: (event: { kind: 'task_failed'; task: PianolaTask }) => void | Promise<void>;
	/**
	 * F8 reactive loop master gate (ISC-8.12/8.13). Read fresh each iteration by
	 * the CLI (Pianola plus explicit automatic-repair permission). When absent or false, the
	 * engine runs NO auto-fix/auto-merge and behaves as the current supervisor.
	 */
	reactiveEnabled?: () => boolean;
	/**
	 * F8: read the captured AgentRun ledger for a task (checks/reviews/merge).
	 * Optional: when absent the engine falls back to busy-to-idle detection.
	 */
	getRunLedger?: (task: PianolaTask) => Promise<PianolaTaskLedger | undefined>;
	/** Run the independent oracle and append its Agent Run check before ledger settlement. */
	validate?: (
		task: PianolaTask
	) => Promise<{ verdict: 'verified' | 'failed' | 'unknown'; reason: string }>;
	/** Optional independent cross-family review-by-execution after validation passes. */
	review?: (
		task: PianolaTask
	) => Promise<{ verdict: 'accept' | 'fix' | 'unavailable'; reason: string }>;
	/**
	 * F8 reactive loop (optional, gated by the CLI on encore/autopilot): dispatch
	 * a bounded fix agent for a task whose run needs review. Returns success.
	 */
	dispatchFix?: (
		task: PianolaTask,
		ledger: PianolaTaskLedger
	) => Promise<{ success: boolean; tabId?: string; deliveryUncertain?: boolean; error?: string }>;
	/**
	 * F8 reactive loop (optional, gated + risk-rated + audited): request a merge
	 * for a green task's run. Returns whether the merge was requested.
	 */
	requestMerge?: (
		task: PianolaTask,
		ledger: PianolaTaskLedger
	) => Promise<{ merged: boolean; error?: string }>;
}

/** Structured outcome of a single orchestration tick. */
export interface OrchestratorIterationResult {
	state: OrchestratorState;
	progress: PianolaPlanProgress;
	/** Tasks that settled to 'done' this iteration. */
	completedTaskIds: string[];
	/** Tasks that settled to 'failed' this iteration. */
	failedTaskIds: string[];
	/** Tasks that were dispatched (moved to 'running') this iteration. */
	dispatchedTaskIds: string[];
	/** True when nothing can still run (every task terminal or blocked). */
	done: boolean;
}

/** Fire a failure notification, swallowing errors so a notify failure never breaks the loop. */
async function safeNotify(deps: OrchestratorDeps, task: PianolaTask): Promise<void> {
	if (!deps.notify) return;
	try {
		await deps.notify({ kind: 'task_failed', task });
	} catch {
		// A failed toast must not crash autonomous orchestration; the plan stands.
	}
}

/**
 * Run one orchestration tick. Pure aside from the injected deps: it polls running
 * tasks, settles done/failed, cascades blocked, dispatches up to the concurrency
 * limit, persists delivery claims and receipts, and reports progress. Never throws for an expected agent
 * or dispatch failure - those are logged and the task is left pending to retry.
 */
export async function runOrchestratorIteration(
	state: OrchestratorState,
	deps: OrchestratorDeps,
	options: { concurrencyLimit: number }
): Promise<OrchestratorIterationResult> {
	let plan = state.plan;
	const charter = plan.programId ? deps.getProgramCharter?.(plan.programId) : undefined;
	const dispatchLimit = (): number =>
		Math.min(
			options.concurrencyLimit,
			(plan.programId ? deps.getProgramCharter?.(plan.programId)?.maxConcurrent : undefined) ??
				options.concurrencyLimit
		);
	const activeCount = (): number => {
		let count = 0;
		for (const task of plan.tasks)
			if (task.status === 'running' || task.status === 'fixing') count++;
		return count;
	};
	const maxFixAttempts = charter?.maxAttempts ?? MAX_FIX_ATTEMPTS;
	const missingRequiredValidation = (task: PianolaTask): boolean =>
		charter?.validationRequired === true && (!task.validation || !deps.validate);
	const completedTaskIds: string[] = [];
	const failedTaskIds: string[] = [];
	const dispatchedTaskIds: string[] = [];
	const failedValidationTaskIds = new Set<string>();

	// 1. Poll running tasks. Carry forward only the run states we actually observe
	//    this tick, keyed by task id, so prevStates reflects reality next iteration.
	const prevStates: Record<string, AgentRunState> = {};
	// Poll running AND fixing tasks: a fix agent is a live run whose completion is
	// detected the same way (F8). When a fixing task finishes it settles via the
	// same ledger gate below, re-entering needs_review or done.
	const running = plan.tasks.filter(
		(task) => task.status === 'running' || task.status === 'fixing'
	);
	for (const originalTask of running) {
		const observedLedger = deps.getRunLedger ? await deps.getRunLedger(originalTask) : undefined;
		const task = observedLedger
			? {
					...originalTask,
					runId: observedLedger.runId ?? originalTask.runId,
					executionRunId: observedLedger.executionRunId ?? originalTask.executionRunId,
				}
			: originalTask;
		if (task.runId !== originalTask.runId || task.executionRunId !== originalTask.executionRunId)
			plan = markTaskStatus(plan, task.id, task.status, {
				runId: task.runId,
				executionRunId: task.executionRunId,
			});
		const currentState = await deps.getRunState(task);
		const transcript =
			currentState === 'error' || currentState === 'unknown'
				? []
				: await deps.getRecentMessages(task);
		// Only messages from the current dispatch may decide this task's outcome.
		const recentMessages =
			task.dispatchedMessageId !== undefined
				? transcript.slice(
						task.dispatchedMessageId === null
							? 0
							: transcript.findIndex((message) => message.id === task.dispatchedMessageId) + 1
					)
				: task.dispatchedMessageCount !== undefined
					? transcript.slice(task.dispatchedMessageCount)
					: transcript;
		prevStates[task.id] = currentState;
		const detected = detectTaskOutcome({
			previousState: state.prevStates[task.id],
			currentState,
			recentMessages,
		});
		// An 'unknown' validation leaves the task running so the next tick re-validates
		// the same finished run; a 'fixing' task must still wait for its fix run.
		const revalidating =
			task.status === 'running' && !!task.validationUnknownAttempts && currentState === 'idle';
		// A run short enough to start and finish between two polls never shows a
		// busy state; the reply that arrived after the dispatch is its completion.
		const repliedSinceDispatch =
			currentState === 'idle' &&
			detected.outcome === 'working' &&
			(task.dispatchedMessageId !== undefined || task.dispatchedMessageCount !== undefined) &&
			recentMessages.some((message) => message.role === 'assistant');
		const outcome = revalidating || repliedSinceDispatch ? 'done' : detected.outcome;
		const reason =
			repliedSinceDispatch && !revalidating
				? 'agent replied after dispatch and is idle'
				: detected.reason;
		if (outcome === 'done') {
			if (missingRequiredValidation(task)) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					error: task.validation
						? 'required validation runner is unavailable'
						: 'validation required by program charter but task declares none',
				});
				continue;
			}
			// A capture can finish before the renderer has persisted its last output.
			// Require a stable post-exit transcript across ticks; persist the cursor
			// so controller recovery cannot turn an empty/partial snapshot into success.
			if (currentState === 'completed' && !observedLedger?.transcriptSettled) {
				const cursor = recentMessages
					.map((message) => `${message.id}:${message.content.length}`)
					.join('|');
				if (!cursor || task.completionCursor !== cursor) {
					plan = markTaskStatus(plan, task.id, task.status, { completionCursor: cursor });
					continue;
				}
			}
			const unknownAttempts = task.validationUnknownAttempts ?? 0;
			let ranVerification = false;
			if (task.validation && deps.validate) {
				ranVerification = true;
				const validation = await deps.validate(task);
				if (validation.verdict === 'unknown') {
					const attempts = unknownAttempts + 1;
					plan = markTaskStatus(plan, task.id, attempts >= 2 ? 'needs_review' : 'running', {
						validationUnknownAttempts: attempts,
						...(attempts >= 2 ? { holdReason: undefined, error: validation.reason } : {}),
					});
					continue;
				}
				if (validation.verdict === 'failed') {
					failedValidationTaskIds.add(task.id);
					plan = markTaskStatus(plan, task.id, 'needs_review', {
						validationUnknownAttempts: 0,
						error: validation.reason,
					});
				}
			}
			if (!failedValidationTaskIds.has(task.id) && deps.review) {
				ranVerification = true;
				const reviewed = await deps.review(task);
				if (reviewed.verdict === 'unavailable') {
					const attempts = unknownAttempts + 1;
					plan = markTaskStatus(plan, task.id, attempts >= 2 ? 'needs_review' : 'running', {
						validationUnknownAttempts: attempts,
						...(attempts >= 2 ? { holdReason: undefined, error: reviewed.reason } : {}),
					});
					continue;
				}
				if (reviewed.verdict === 'fix') {
					failedValidationTaskIds.add(task.id);
					plan = markTaskStatus(plan, task.id, 'needs_review', {
						validationUnknownAttempts: 0,
						holdReason: 'acceptance',
						error: reviewed.reason,
					});
				}
			}
			if (ranVerification && !failedValidationTaskIds.has(task.id)) {
				plan = markTaskStatus(plan, task.id, task.status, { validationUnknownAttempts: 0 });
			}
			// F8 (ISC-8.4): settle on the ledger, not busy-to-idle alone. Open
			// critical/high findings route the task to needs_review instead of done.
			const ledger = deps.getRunLedger ? await deps.getRunLedger(task) : undefined;
			if (ledger?.executionFailed) {
				plan = markTaskStatus(plan, task.id, 'failed', {
					error: 'correlated worker execution failed',
				});
				failedTaskIds.push(task.id);
				await safeNotify(deps, plan.tasks.find((entry) => entry.id === task.id) ?? task);
			} else if (failedValidationTaskIds.has(task.id)) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					runId: ledger?.runId,
					holdReason: 'acceptance',
				});
			} else if (ledger && (ledger.openCriticalOrHighFindings ?? 0) > 0) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					runId: ledger.runId,
					holdReason: 'acceptance',
				});
				deps.log(
					`[orchestrator] task "${task.id}" needs_review (${ledger.openCriticalOrHighFindings} open findings)`
				);
			} else if (
				(task.requiredChecks?.length && !ledger) ||
				ledger?.executionComplete === false ||
				ledger?.checksPending === true ||
				(ledger && ledger.checksPassed === false)
			) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					runId: ledger?.runId,
					holdReason: 'acceptance',
					error: 'Acceptance checks missing, pending or failing',
				});
				deps.log(
					`[orchestrator] task "${task.id}" needs_review (checks missing, pending or failing)`
				);
			} else {
				plan = markTaskStatus(plan, task.id, 'done', {
					runId: ledger?.runId,
					holdReason: undefined,
					error: undefined,
				});
				completedTaskIds.push(task.id);
				deps.log(`[orchestrator] task "${task.id}" done (${reason})`);
			}
		} else if (outcome === 'failed') {
			plan = markTaskStatus(plan, task.id, 'failed', { error: reason });
			failedTaskIds.push(task.id);
			deps.log(`[orchestrator] task "${task.id}" failed (${reason})`);
			// Notify against the failed task as it now stands in the rebuilt plan.
			const failedTask = plan.tasks.find((t) => t.id === task.id) ?? task;
			await safeNotify(deps, failedTask);
		}
		// 'working': leave it running; its current state is recorded for next tick.
	}

	// Acceptance is independent of repair permission. Re-read finished/review
	// tasks before admitting dependents; late checks/findings can revoke a stale
	// approval, while passing evidence releases a parked checks-only task.
	if (deps.getRunLedger) {
		for (const task of plan.tasks.filter(
			(task) => task.status === 'done' || task.status === 'needs_review'
		)) {
			const ledger = await deps.getRunLedger(task);
			if (ledger?.executionFailed) {
				plan = markTaskStatus(plan, task.id, 'failed', {
					error: 'correlated worker execution failed',
				});
				failedTaskIds.push(task.id);
				const completedIndex = completedTaskIds.indexOf(task.id);
				if (completedIndex !== -1) completedTaskIds.splice(completedIndex, 1);
				await safeNotify(deps, plan.tasks.find((entry) => entry.id === task.id) ?? task);
				continue;
			}
			if (task.holdReason === 'delivery_uncertain') continue;
			const requiredMissing = !!task.requiredChecks?.length && !ledger;
			const blocked =
				requiredMissing ||
				ledger?.executionComplete === false ||
				ledger?.checksPassed === false ||
				ledger?.checksPending === true ||
				(ledger?.openCriticalOrHighFindings ?? 0) > 0;
			if (task.status === 'done' && blocked) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					runId: ledger?.runId,
					holdReason: 'acceptance',
				});
				const completedIndex = completedTaskIds.indexOf(task.id);
				if (completedIndex !== -1) completedTaskIds.splice(completedIndex, 1);
			} else if (
				task.status === 'needs_review' &&
				task.holdReason === 'acceptance' &&
				(task.validationUnknownAttempts ?? 0) < 2 &&
				!failedValidationTaskIds.has(task.id) &&
				!blocked &&
				ledger &&
				(!task.requiredChecks?.length || ledger.checksPassed === true) &&
				(ledger.openFindings ?? 0) === 0
			) {
				plan = markTaskStatus(plan, task.id, 'done', {
					runId: ledger.runId,
					holdReason: undefined,
					error: undefined,
				});
				completedTaskIds.push(task.id);
			}
		}
	}

	// 2. Cascade blocked: any task whose dependency just failed (or was already
	//    blocked) becomes blocked, to a fixed point.
	plan = propagateBlocked(plan);

	// 2b. F8 reactive loop: drive needs_review tasks through a bounded fix cycle,
	//     and settle green tasks. The whole pass is gated by reactiveEnabled
	//     (ISC-8.12/8.13): with it off (or absent), Pianola behaves exactly as the
	//     current supervisor - no auto-fix, no auto-merge. Risk-rating + audit live
	//     in the dep implementations (ISC-8.9/8.10).
	if (deps.reactiveEnabled?.() === true) {
		for (const task of plan.tasks.filter((t) => t.status === 'needs_review')) {
			if (task.holdReason === 'delivery_uncertain') continue;
			if (missingRequiredValidation(task)) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					error: task.validation
						? 'required validation runner is unavailable'
						: 'validation required by program charter but task declares none',
				});
				continue;
			}
			// Infrastructure failures (validation unknown or reviewer unavailable) are not
			// candidate failures and must not trigger a fix or merge.
			if ((task.validationUnknownAttempts ?? 0) >= 2) continue;
			const ledger = deps.getRunLedger ? await deps.getRunLedger(task) : undefined;
			if (ledger?.executionComplete === false) continue;
			// Fully green (zero open findings of ANY severity AND checks passed): the
			// review work succeeded. Attempt a merge ONCE, then settle to done
			// regardless of the merge outcome (recorded on the run) so the task
			// leaves needs_review and does not re-attempt every tick. Anything less
			// than fully green falls through to the fix cycle below.
			if (
				!failedValidationTaskIds.has(task.id) &&
				ledger &&
				(ledger.openFindings ?? 0) === 0 &&
				ledger.checksPassed === true
			) {
				if (deps.requestMerge) {
					const merge = await deps.requestMerge(task, ledger);
					deps.log(
						merge.merged
							? `[orchestrator] task "${task.id}" merged + done`
							: `[orchestrator] task "${task.id}" done (merge not performed: ${merge.error ?? 'n/a'})`
					);
				} else {
					deps.log(`[orchestrator] task "${task.id}" done (review resolved, no merger wired)`);
				}
				plan = markTaskStatus(plan, task.id, 'done', {
					runId: ledger.runId,
					holdReason: undefined,
					error: undefined,
				});
				completedTaskIds.push(task.id);
				continue;
			}
			if (ledger?.checksPending) continue;
			// Still needs work: dispatch a bounded fix, or escalate when capped.
			const attempts = task.fixAttempts ?? 0;
			if (attempts >= maxFixAttempts) {
				const remaining = (ledger?.failureSummary || task.error || '').trim().slice(0, 800);
				plan = markTaskStatus(plan, task.id, 'failed', {
					error: remaining
						? `fix loop exhausted after ${attempts} attempts; escalated to user: ${remaining}`
						: `fix loop exhausted after ${attempts} attempts; escalated to user`,
				});
				failedTaskIds.push(task.id);
				await safeNotify(deps, plan.tasks.find((t) => t.id === task.id) ?? task);
				deps.log(`[orchestrator] task "${task.id}" escalated (fix loop exhausted)`);
				continue;
			}
			if (deps.dispatchFix && ledger) {
				if (activeCount() >= dispatchLimit()) continue;
				const beforeDispatch = await deps.getRecentMessages(task, { fresh: true });
				const previousId = beforeDispatch[beforeDispatch.length - 1]?.id ?? null;
				if (activeCount() >= dispatchLimit()) continue;
				const claimed = plan.tasks.filter(
					(entry) =>
						entry.status === 'running' ||
						entry.status === 'fixing' ||
						entry.holdReason === 'delivery_uncertain'
				).length;
				if (claimed >= options.concurrencyLimit) continue;
				plan = markTaskStatus(plan, task.id, 'fixing', {
					tabId: undefined,
					executionRunId: undefined,
					holdReason: undefined,
					completionCursor: '',
					fixAttempts: attempts + 1,
				});
				deps.persist(plan);
				const fix = await deps.dispatchFix(task, ledger);
				// An uncertain failure may already have started work. Keep its persisted
				// claim and attempt count; only a confirmed refusal can restore them.
				if ((fix.success && !fix.tabId) || (!fix.success && fix.deliveryUncertain)) {
					plan = markTaskStatus(plan, task.id, 'needs_review', {
						holdReason: 'delivery_uncertain',
						error: 'repair dispatch missing confirmed tab identity; reconcile manually',
					});
					continue;
				}
				if (fix.success) {
					plan = markTaskStatus(plan, task.id, 'fixing', {
						runId: ledger.runId,
						tabId: fix.tabId,
						executionRunId: undefined,
						holdReason: undefined,
						completionCursor: '',
						fixAttempts: attempts + 1,
						validationUnknownAttempts: 0,
						dispatchedMessageId: previousId,
					});
					prevStates[task.id] = 'idle';
					deps.log(`[orchestrator] task "${task.id}" fixing (attempt ${attempts + 1})`);
				} else {
					plan = markTaskStatus(plan, task.id, 'needs_review', {
						tabId: task.tabId,
						executionRunId: task.executionRunId,
						holdReason: task.holdReason,
						fixAttempts: attempts,
					});
					deps.log(
						`[orchestrator] task "${task.id}" fix dispatch failed (${fix.error ?? 'unknown'})`
					);
				}
			}
		}
	}

	// 3. Dispatch newly-ready work into free concurrency slots. Re-check the running
	//    count as we go so we never exceed concurrencyLimit within one iteration.
	// Both running and fixing tasks occupy a concurrency slot (each is a live agent).
	let runningCount = plan.tasks.filter(
		(task) =>
			task.status === 'running' ||
			task.status === 'fixing' ||
			task.holdReason === 'delivery_uncertain'
	).length;
	const ready = computeReadyTasks(plan);
	for (const task of ready) {
		if (runningCount >= dispatchLimit()) break;

		const agentResult = await deps.ensureAgent(task);
		if ('error' in agentResult) {
			if (agentResult.holdForReconciliation) {
				plan = markTaskStatus(plan, task.id, 'needs_review', {
					...(agentResult.agentId ? { agentId: agentResult.agentId } : {}),
					holdReason: 'delivery_uncertain',
					error: agentResult.error,
				});
				deps.persist(plan);
				runningCount += 1;
				deps.log(
					`[orchestrator] task "${task.id}" needs_review (reconcile before retry: ${agentResult.error})`
				);
				continue;
			}
			// Expected failure: no agent available yet. Leave pending; retry next tick.
			deps.log(`[orchestrator] task "${task.id}" pending (ensureAgent: ${agentResult.error})`);
			continue;
		}

		const checkoutPatch = {
			...(agentResult.cwd !== undefined ? { cwd: agentResult.cwd } : {}),
			...(agentResult.validation !== undefined ? { validation: agentResult.validation } : {}),
		};
		const dispatchedTask = {
			...task,
			agentId: agentResult.agentId,
			tabId: agentResult.tabId ?? task.tabId,
			...checkoutPatch,
		};
		let beforeDispatch: readonly PianolaMessage[];
		try {
			beforeDispatch = await deps.getRecentMessages(dispatchedTask, { fresh: true });
		} catch (error) {
			plan = markTaskStatus(plan, task.id, 'pending', {
				agentId: agentResult.agentId,
				agentType: agentResult.agentType,
				tabId: dispatchedTask.tabId,
				...checkoutPatch,
			});
			deps.log(`[orchestrator] task "${task.id}" pending (history unavailable: ${String(error)})`);
			continue;
		}
		// Charter edits during agent/history awaits must take effect before this send.
		if (runningCount >= dispatchLimit()) {
			plan = markTaskStatus(plan, task.id, 'pending', {
				agentId: agentResult.agentId,
				agentType: agentResult.agentType,
				tabId: dispatchedTask.tabId,
				...checkoutPatch,
			});
			break;
		}
		let baselinePatch: Partial<Pick<PianolaTask, 'validationBaseline'>> = {};
		if (deps.captureBaseline) {
			const capturedBaseline = await deps.captureBaseline(dispatchedTask);
			if (capturedBaseline !== undefined) {
				dispatchedTask.validationBaseline = capturedBaseline;
				baselinePatch = { validationBaseline: capturedBaseline };
			}
			// Charter edits during baseline capture must still take effect before this send.
			if (runningCount >= dispatchLimit()) {
				plan = markTaskStatus(plan, task.id, 'pending', {
					agentId: agentResult.agentId,
					agentType: agentResult.agentType,
					tabId: dispatchedTask.tabId,
					...checkoutPatch,
					...baselinePatch,
				});
				break;
			}
		}
		// Persist a claim (including any pre-edit validation baseline) before crossing
		// the delivery boundary. If the controller crashes or loses the reply, recovery
		// waits for reconciliation with the baseline intact instead of dispatching again.
		plan = markTaskStatus(plan, task.id, 'running', {
			agentId: agentResult.agentId,
			agentType: agentResult.agentType,
			tabId: undefined,
			runId: task.runId === task.executionRunId ? undefined : task.runId,
			executionRunId: undefined,
			completionCursor: '',
			holdReason: undefined,
			error: undefined,
			...checkoutPatch,
			...baselinePatch,
		});
		deps.persist(plan);
		const res = await deps.dispatch(dispatchedTask, agentResult.agentId);
		if (!res.success && res.deliveryUncertain) {
			plan = markTaskStatus(plan, task.id, 'needs_review', {
				holdReason: 'delivery_uncertain',
				error: 'Dispatch outcome unknown without a confirmed worker tab; reconcile before retry',
				...checkoutPatch,
				...baselinePatch,
			});
			deps.persist(plan);
			runningCount += 1;
			continue;
		}
		if (!res.success) {
			// Expected failure: dispatch did not land. Persist the agent we just
			// bound onto the still-pending task so the retry next tick REUSES it via
			// ensureAgent's `task.agentId` short-circuit, instead of creating (and
			// orphaning) a fresh session every iteration. The slot is not consumed,
			// so another ready task can take it.
			plan = markTaskStatus(plan, task.id, 'pending', {
				agentId: agentResult.agentId,
				agentType: agentResult.agentType,
				tabId: dispatchedTask.tabId,
				...checkoutPatch,
				...baselinePatch,
			});
			deps.log(
				`[orchestrator] task "${task.id}" pending (dispatch failed: ${res.error ?? 'unknown error'})`
			);
			continue;
		}

		if (!res.tabId) {
			plan = markTaskStatus(plan, task.id, 'needs_review', {
				agentId: agentResult.agentId,
				agentType: agentResult.agentType,
				holdReason: 'delivery_uncertain',
				error: 'Dispatch delivered without a confirmed worker tab; manual reconciliation required',
				...checkoutPatch,
				...baselinePatch,
			});
			deps.log(`[orchestrator] task "${task.id}" needs_review (missing dispatch tab identity)`);
			runningCount += 1;
			continue;
		}

		dispatchedTask.tabId = res.tabId;
		plan = markTaskStatus(plan, task.id, 'running', {
			agentId: agentResult.agentId,
			agentType: agentResult.agentType,
			dispatchedMessageId: beforeDispatch[beforeDispatch.length - 1]?.id ?? null,
			validationUnknownAttempts: 0,
			tabId: dispatchedTask.tabId ?? res.tabId,
			...checkoutPatch,
			...baselinePatch,
		});
		// A dispatch receipt proves delivery only; wait for a real run observation.
		// Checkpoint accepted work before another await or task can begin. A supervisor
		// pause/rebind may terminate this CLI, and resume must not replay this dispatch.
		deps.persist(plan);
		dispatchedTaskIds.push(task.id);
		runningCount += 1;
		deps.log(`[orchestrator] task "${task.id}" dispatched to agent "${agentResult.agentId}"`);
	}

	// 4. Record completion time when all tasks settle, then persist the final plan.
	plan = syncPlanCompletedAt(plan);
	deps.persist(plan);

	// 5. Report progress and the new carried state.
	const progress = planProgress(plan);
	return {
		state: { plan, prevStates },
		progress,
		completedTaskIds,
		failedTaskIds,
		dispatchedTaskIds,
		done: progress.complete,
	};
}
