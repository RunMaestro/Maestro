/**
 * Pianola task DAG - the pure data layer the orchestrator consumes.
 *
 * Pianola's coordinator plans work as a directed acyclic graph of tasks. This
 * module is that graph's pure core: validation, cycle detection, readiness,
 * status transitions, blocked propagation, and progress. Everything here is a
 * pure function over plain data - no fs, no electron, no Node APIs - so the same
 * logic runs in the CLI watcher, the main process, and (if needed) the renderer.
 *
 * Every function is immutable: inputs are never mutated, new objects/arrays are
 * returned. Untrusted input is validated at the boundary (validatePlan), and
 * malformed plans are reported rather than thrown, matching how the rest of the
 * Pianola storage layer drops bad data instead of crashing.
 */

import { isRecord, isStringArray } from '../typeGuards';

/** Lifecycle state of a single task in a plan. `needs_review` and `fixing` (F8)
 *  mirror the AgentRun/CampaignTask states so a task can reflect a ledger-driven
 *  review/fix cycle, not just busy-to-idle completion. */
export type PianolaTaskStatus =
	| 'pending'
	| 'running'
	| 'needs_review'
	| 'fixing'
	| 'done'
	| 'failed'
	| 'blocked'
	| 'skipped';
export interface PianolaTaskValidation {
	command: string[];
	target: string;
	artifacts?: string[];
	timeoutSeconds?: number;
}

export interface PianolaTaskValidationBaseline {
	verdict: 'verified' | 'failed' | 'unknown';
	failureLines: string[];
	key?: string;
	capturedAt?: number;
	/** Set by revisePlanTask so the next dispatch recaptures and intersects against the prior baseline. */
	needsRecapture?: boolean;
}

/** One unit of work in a plan, with its dependency edges and runtime binding. */
export interface PianolaTask {
	id: string;
	title: string;
	prompt: string;
	/** Ids of tasks that must reach 'done' before this one can run. */
	dependsOn: string[];
	status: PianolaTaskStatus;
	/** Agent the orchestrator bound this task to, once dispatched. */
	agentId?: string;
	/** Agent provider type (claude-code, codex, etc.), if pinned. */
	agentType?: string;
	/** Working directory the task should run in, if pinned. */
	cwd?: string;
	/** AI tab the task is running in, once dispatched. */
	tabId?: string;
	/** Failure detail, populated when status is 'failed'. */
	error?: string;
	/** Machine-readable controller hold; error remains human-readable detail only. */
	holdReason?: 'acceptance' | 'delivery_uncertain';
	/** The captured AgentRun id this task is bound to (F8 / ISC-8.1), so the task
	 *  and its real run are one record, not a duplicate projection. */
	runId?: string;
	/** Physical process receipt for the current worker; fixes keep runId as the acceptance ledger. */
	executionRunId?: string;
	/** Count of bounded auto-fix attempts (F8 / ISC-8.8). Escalates when capped. */
	fixAttempts?: number;
	/** Named AgentRun checks required before dependents may start. Omit for legacy execution-only tasks. */
	requiredChecks?: string[];
	/** Stable transcript observation after confirmed process completion. */
	completionCursor?: string;
	/** Transcript length when the current run (dispatch or fix) was sent, so a run that
	 *  finishes between two polls is still recognised by the reply that follows it. */
	dispatchedMessageCount?: number;
	/** Id of the last transcript message captured on the target tab BEFORE the
	 * current dispatch or fix; `null` when that transcript was empty. Id boundaries
	 * remain valid when a capped history tail would hide a length offset. */
	dispatchedMessageId?: string | null;
	validation?: PianolaTaskValidation;
	/** Persisted pre-edit validation baseline captured when the task was dispatched with --baseline. */
	validationBaseline?: PianolaTaskValidationBaseline;
	/** Consecutive infrastructure-unknown verdicts for the current completed run. */
	validationUnknownAttempts?: number;
}

/** A full plan: an ordered set of tasks forming a DAG. */
export interface PianolaPlan {
	id: string;
	title: string;
	programId?: string;
	/** Epoch ms the plan was created. */
	createdAt: number;
	/** Epoch ms the plan reached completion (all tasks terminal or blocked). */
	completedAt?: number;
	tasks: PianolaTask[];
}

const TASK_STATUSES: readonly PianolaTaskStatus[] = [
	'pending',
	'running',
	'needs_review',
	'fixing',
	'done',
	'failed',
	'blocked',
	'skipped',
];

const TERMINAL_STATUSES: readonly PianolaTaskStatus[] = ['done', 'failed', 'skipped'];

const OPTIONAL_STRING_FIELDS = [
	'agentId',
	'agentType',
	'cwd',
	'tabId',
	'error',
	'runId',
	'executionRunId',
	'completionCursor',
] as const;

/** True for statuses a task can never leave on its own: done, failed, or skipped. */
export function isTerminalStatus(s: PianolaTaskStatus): boolean {
	return TERMINAL_STATUSES.includes(s);
}

/**
 * Find a dependency cycle, returning the cycle as an ordered list of task ids
 * (each task depends on the next, and the last depends back on the first), or
 * null if the graph is acyclic. dependsOn entries that reference unknown ids are
 * NOT treated as edges here - validatePlan reports those separately - so this can
 * be called on a partially-built plan without unknown deps masking a real cycle.
 */
export function findPlanCycle(tasks: readonly PianolaTask[]): string[] | null {
	const ids = new Set(tasks.map((t) => t.id));
	const adjacency = new Map<string, string[]>();
	for (const task of tasks) {
		// Keep only real edges: known targets, and never a self-edge.
		adjacency.set(
			task.id,
			task.dependsOn.filter((dep) => dep !== task.id && ids.has(dep))
		);
	}

	const WHITE = 0;
	const GRAY = 1;
	const BLACK = 2;
	const color = new Map<string, number>();
	for (const id of ids) color.set(id, WHITE);

	const stack: string[] = [];

	function visit(node: string): string[] | null {
		color.set(node, GRAY);
		stack.push(node);
		for (const next of adjacency.get(node) ?? []) {
			if (color.get(next) === GRAY) {
				// Back-edge: the cycle is the stack slice from `next` to the top.
				return stack.slice(stack.indexOf(next));
			}
			if (color.get(next) === WHITE) {
				const found = visit(next);
				if (found) return found;
			}
		}
		stack.pop();
		color.set(node, BLACK);
		return null;
	}

	for (const task of tasks) {
		if (color.get(task.id) === WHITE) {
			const found = visit(task.id);
			if (found) return found;
		}
	}
	return null;
}

/**
 * Validate one untrusted task object, pushing human-readable problems onto
 * `errors`. Returns a typed PianolaTask (with only the optional fields that were
 * present and valid) or null when the shape is unusable.
 */
function validatePianolaTask(raw: unknown, index: number, errors: string[]): PianolaTask | null {
	if (!isRecord(raw)) {
		errors.push(`Task at index ${index} is not an object.`);
		return null;
	}
	const label =
		typeof raw.id === 'string' && raw.id.length > 0 ? `"${raw.id}"` : `at index ${index}`;
	let ok = true;

	if (typeof raw.id !== 'string' || raw.id.length === 0) {
		errors.push(`Task at index ${index} must have a non-empty string id.`);
		ok = false;
	}
	if (typeof raw.title !== 'string' || raw.title.length === 0) {
		errors.push(`Task ${label} must have a non-empty string title.`);
		ok = false;
	}
	if (typeof raw.prompt !== 'string') {
		errors.push(`Task ${label} must have a string prompt.`);
		ok = false;
	}
	if (!isStringArray(raw.dependsOn)) {
		errors.push(`Task ${label} must have a dependsOn array of strings.`);
		ok = false;
	}
	if (!TASK_STATUSES.includes(raw.status as PianolaTaskStatus)) {
		errors.push(`Task ${label} has an invalid status.`);
		ok = false;
	}
	for (const field of OPTIONAL_STRING_FIELDS) {
		if (raw[field] !== undefined && typeof raw[field] !== 'string') {
			errors.push(`Task ${label} field "${field}" must be a string when present.`);
			ok = false;
		}
	}
	if (raw.validation !== undefined) {
		const v = raw.validation;
		if (
			!isRecord(v) ||
			!isStringArray(v.command) ||
			!v.command.length ||
			v.command.some((arg) => !arg) ||
			typeof v.target !== 'string' ||
			!v.target.trim() ||
			(v.artifacts !== undefined && !isStringArray(v.artifacts)) ||
			(v.timeoutSeconds !== undefined &&
				(typeof v.timeoutSeconds !== 'number' ||
					!Number.isFinite(v.timeoutSeconds) ||
					v.timeoutSeconds <= 0))
		) {
			errors.push('Task ' + label + ' has invalid validation (command and target required).');
			ok = false;
		}
	}
	if (raw.validationBaseline !== undefined) {
		const b = raw.validationBaseline;
		if (
			!isRecord(b) ||
			(b.verdict !== 'verified' && b.verdict !== 'failed' && b.verdict !== 'unknown') ||
			!isStringArray(b.failureLines) ||
			(b.key !== undefined && typeof b.key !== 'string') ||
			(b.capturedAt !== undefined &&
				(typeof b.capturedAt !== 'number' || !Number.isFinite(b.capturedAt))) ||
			(b.needsRecapture !== undefined && typeof b.needsRecapture !== 'boolean')
		) {
			errors.push('Task ' + label + ' has invalid validationBaseline.');
			ok = false;
		}
	}
	if (
		raw.validationUnknownAttempts !== undefined &&
		(!Number.isInteger(raw.validationUnknownAttempts) ||
			(raw.validationUnknownAttempts as number) < 0)
	) {
		errors.push('Task ' + label + ' has invalid validationUnknownAttempts.');
		ok = false;
	}
	if (
		raw.fixAttempts !== undefined &&
		(!Number.isInteger(raw.fixAttempts) || (raw.fixAttempts as number) < 0)
	) {
		errors.push('Task ' + label + ' has invalid fixAttempts.');
		ok = false;
	}
	if (
		raw.dispatchedMessageId !== undefined &&
		raw.dispatchedMessageId !== null &&
		typeof raw.dispatchedMessageId !== 'string'
	) {
		errors.push('Task ' + label + ' has invalid dispatchedMessageId.');
		ok = false;
	}

	if (
		raw.requiredChecks !== undefined &&
		(!isStringArray(raw.requiredChecks) || raw.requiredChecks.some((name) => !name.trim()))
	) {
		errors.push(`Task ${label} requiredChecks must be an array of non-empty strings.`);
		ok = false;
	}
	if (
		raw.fixAttempts !== undefined &&
		(!Number.isInteger(raw.fixAttempts) || (raw.fixAttempts as number) < 0)
	) {
		errors.push(`Task ${label} fixAttempts must be a non-negative integer.`);
		ok = false;
	}
	if (
		raw.holdReason !== undefined &&
		raw.holdReason !== 'acceptance' &&
		raw.holdReason !== 'delivery_uncertain'
	) {
		errors.push(`Task ${label} holdReason must be acceptance or delivery_uncertain.`);
		ok = false;
	}
	if (!ok) return null;

	const task: PianolaTask = {
		id: raw.id as string,
		title: raw.title as string,
		prompt: raw.prompt as string,
		dependsOn: [...(raw.dependsOn as string[])],
		status: raw.status as PianolaTaskStatus,
	};
	for (const field of OPTIONAL_STRING_FIELDS) {
		if (typeof raw[field] === 'string') task[field] = raw[field] as string;
	}
	if (isStringArray(raw.requiredChecks)) task.requiredChecks = [...raw.requiredChecks];
	if (raw.validation !== undefined)
		task.validation = raw.validation as unknown as PianolaTaskValidation;
	if (raw.validationBaseline !== undefined) {
		const b = raw.validationBaseline as Record<string, unknown>;
		task.validationBaseline = {
			verdict: b.verdict as PianolaTaskValidationBaseline['verdict'],
			failureLines: [...(b.failureLines as string[])],
			...(typeof b.key === 'string' ? { key: b.key } : {}),
			...(typeof b.capturedAt === 'number' ? { capturedAt: b.capturedAt } : {}),
			...(b.needsRecapture === true ? { needsRecapture: true } : {}),
		};
	}
	if (raw.validationUnknownAttempts !== undefined)
		task.validationUnknownAttempts = raw.validationUnknownAttempts as number;
	if (typeof raw.runId === 'string') task.runId = raw.runId;
	if (Number.isInteger(raw.fixAttempts)) task.fixAttempts = raw.fixAttempts as number;
	if (Number.isInteger(raw.dispatchedMessageCount))
		task.dispatchedMessageCount = raw.dispatchedMessageCount as number;
	if (raw.holdReason === 'acceptance' || raw.holdReason === 'delivery_uncertain')
		task.holdReason = raw.holdReason;
	if (raw.dispatchedMessageId === null || typeof raw.dispatchedMessageId === 'string')
		task.dispatchedMessageId = raw.dispatchedMessageId;
	return task;
}

/**
 * Validate an untrusted plan. Collects human-readable errors for bad shape,
 * unknown/self dependencies, duplicate ids, and dependency cycles. Returns
 * `plan: null` when there is any fatal structural error; otherwise the typed
 * plan with `errors: []`.
 */
export function validatePlan(raw: unknown): { plan: PianolaPlan | null; errors: string[] } {
	const errors: string[] = [];

	if (!isRecord(raw)) {
		return { plan: null, errors: ['Plan is not an object.'] };
	}
	if (typeof raw.id !== 'string' || raw.id.length === 0) {
		errors.push('Plan id must be a non-empty string.');
	}
	if (typeof raw.title !== 'string' || raw.title.length === 0) {
		errors.push('Plan title must be a non-empty string.');
	}
	if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) {
		errors.push('Plan createdAt must be a finite number.');
	}
	if (
		raw.completedAt !== undefined &&
		(typeof raw.completedAt !== 'number' || !Number.isFinite(raw.completedAt))
	) {
		errors.push('Plan completedAt must be a finite number when provided.');
	}
	if (raw.programId !== undefined && (typeof raw.programId !== 'string' || !raw.programId)) {
		errors.push('Plan programId must be a non-empty string when provided.');
	}
	if (!Array.isArray(raw.tasks)) {
		errors.push('Plan tasks must be an array.');
		return { plan: null, errors };
	}

	const ids = new Set<string>();
	const tasks: PianolaTask[] = [];
	const rawTasks = raw.tasks as unknown[];
	for (let i = 0; i < rawTasks.length; i++) {
		const task = validatePianolaTask(rawTasks[i], i, errors);
		if (!task) continue;
		if (ids.has(task.id)) {
			errors.push(`Duplicate task id "${task.id}".`);
		} else {
			ids.add(task.id);
		}
		tasks.push(task);
	}

	for (const task of tasks) {
		for (const dep of task.dependsOn) {
			if (dep === task.id) {
				errors.push(`Task "${task.id}" depends on itself.`);
			} else if (!ids.has(dep)) {
				errors.push(`Task "${task.id}" depends on unknown task "${dep}".`);
			}
		}
	}

	const cycle = findPlanCycle(tasks);
	if (cycle) {
		errors.push(`Plan has a dependency cycle: ${cycle.join(' -> ')}.`);
	}

	if (errors.length > 0) return { plan: null, errors };

	const plan: PianolaPlan = {
		id: raw.id as string,
		title: raw.title as string,
		...(raw.programId !== undefined ? { programId: raw.programId as string } : {}),
		createdAt: raw.createdAt as number,
		...(raw.completedAt !== undefined ? { completedAt: raw.completedAt as number } : {}),
		tasks,
	};
	return { plan, errors: [] };
}

/**
 * Tasks that can run now: status 'pending' and every dependency 'done'. A task
 * whose dependency failed or was skipped is NOT ready (it should be blocked via
 * propagateBlocked), so this only greenlights work whose prerequisites all
 * succeeded.
 */
export function computeReadyTasks(plan: PianolaPlan): PianolaTask[] {
	const byId = new Map(plan.tasks.map((task) => [task.id, task]));
	return plan.tasks.filter((task) => {
		if (task.status !== 'pending') return false;
		return task.dependsOn.every((dep) => byId.get(dep)?.status === 'done');
	});
}

/**
 * Return a new plan with one task's status (and optional patch fields) updated.
 * A no-op clone is returned when `taskId` is not found, so callers always get a
 * fresh plan and never mutate the input.
 */
export function markTaskStatus(
	plan: PianolaPlan,
	taskId: string,
	status: PianolaTaskStatus,
	patch?: Partial<
		Pick<
			PianolaTask,
			| 'tabId'
			| 'agentId'
			| 'agentType'
			| 'cwd'
			| 'validation'
			| 'validationBaseline'
			| 'error'
			| 'runId'
			| 'executionRunId'
			| 'fixAttempts'
			| 'completionCursor'
			| 'holdReason'
			| 'dispatchedMessageCount'
			| 'dispatchedMessageId'
			| 'validationUnknownAttempts'
		>
	>
): PianolaPlan {
	const tasks = plan.tasks.map((task) => {
		if (task.id !== taskId) return task;
		const next: PianolaTask = { ...task, status };
		if (patch) {
			if ('tabId' in patch) next.tabId = patch.tabId;
			if (patch.agentId !== undefined) next.agentId = patch.agentId;
			if (patch.agentType !== undefined) next.agentType = patch.agentType;
			if (patch.cwd !== undefined) next.cwd = patch.cwd;
			if (patch.validation !== undefined) next.validation = patch.validation;
			if ('validationBaseline' in patch) next.validationBaseline = patch.validationBaseline;
			if ('error' in patch) next.error = patch.error;
			if ('holdReason' in patch) next.holdReason = patch.holdReason;
			if ('runId' in patch) next.runId = patch.runId;
			if ('executionRunId' in patch) next.executionRunId = patch.executionRunId;
			if (patch.fixAttempts !== undefined) next.fixAttempts = patch.fixAttempts;
			if (patch.completionCursor !== undefined) next.completionCursor = patch.completionCursor;
			if (patch.validationUnknownAttempts !== undefined)
				next.validationUnknownAttempts = patch.validationUnknownAttempts;
			if (patch.dispatchedMessageCount !== undefined)
				next.dispatchedMessageCount = patch.dispatchedMessageCount;
			if (patch.dispatchedMessageId !== undefined)
				next.dispatchedMessageId = patch.dispatchedMessageId;
		}
		return next;
	});
	return { ...plan, tasks };
}

/** Requeue reviewed work while preserving its oracle, role agent, and completed dependencies. */
export function revisePlanTask(
	plan: PianolaPlan,
	taskId: string,
	prompt: string,
	attemptId?: string
): PianolaPlan {
	if (!prompt.trim()) throw new Error('A revised task requires a non-empty prompt.');
	const task = plan.tasks.find((entry) => entry.id === taskId);
	if (!task) throw new Error(`No task with id "${taskId}" in plan "${plan.id}".`);
	if (task.status !== 'needs_review' && task.status !== 'failed')
		throw new Error(`Task "${taskId}" must be awaiting review or failed before revision.`);
	const revised: PianolaTask = {
		...task,
		prompt,
		status: 'pending',
		...(attemptId !== undefined ? { runId: attemptId } : {}),
	};
	delete revised.tabId;
	if (attemptId === undefined) delete revised.runId;
	delete revised.error;
	delete revised.fixAttempts;
	if (task.validationBaseline) {
		revised.validationBaseline = {
			...task.validationBaseline,
			needsRecapture: true,
		};
	} else {
		delete revised.validationBaseline;
	}
	delete revised.validationUnknownAttempts;
	delete revised.dispatchedMessageCount;
	delete revised.dispatchedMessageId;
	const byId = new Map(plan.tasks.map((entry) => [entry.id, entry]));
	byId.set(taskId, revised);
	const reopened = new Set([taskId]);
	let changed = true;
	while (changed) {
		changed = false;
		for (const original of plan.tasks) {
			const entry = byId.get(original.id)!;
			if (entry.status !== 'blocked' || !entry.dependsOn.some((id) => reopened.has(id))) continue;
			if (
				entry.dependsOn.some((id) => {
					const status = byId.get(id)?.status;
					return status === 'failed' || status === 'skipped' || status === 'blocked';
				})
			)
				continue;
			const next: PianolaTask = { ...entry, status: 'pending' };
			delete next.error;
			byId.set(entry.id, next);
			reopened.add(entry.id);
			changed = true;
		}
	}
	const { completedAt: _cleared, ...planWithoutCompletedAt } = plan;
	return { ...planWithoutCompletedAt, tasks: plan.tasks.map((entry) => byId.get(entry.id)!) };
}

/**
 * Record `completedAt` when every task in the plan is terminal or blocked, and
 * clear it if the plan is reopened. Preserves an existing `completedAt` timestamp.
 */
export function syncPlanCompletedAt(plan: PianolaPlan, now = Date.now()): PianolaPlan {
	if (planProgress(plan).complete) {
		return plan.completedAt !== undefined ? plan : { ...plan, completedAt: now };
	}
	if (plan.completedAt === undefined) return plan;
	const { completedAt: _cleared, ...rest } = plan;
	return rest;
}

/**
 * Mark as 'blocked' any non-terminal, non-running task that has at least one
 * dependency which is failed, skipped, or already blocked. Applied iteratively
 * to a fixed point so blocking cascades down the chain: a task blocked by a
 * failed upstream will, in turn, block its own dependents. Immutable.
 */
export function propagateBlocked(plan: PianolaPlan): PianolaPlan {
	let tasks = plan.tasks;
	let changed = true;
	while (changed) {
		changed = false;
		const byId = new Map(tasks.map((task) => [task.id, task]));
		tasks = tasks.map((task) => {
			if (task.status === 'running' || task.status === 'blocked' || isTerminalStatus(task.status)) {
				return task;
			}
			const hasBlockingDep = task.dependsOn.some((dep) => {
				const upstream = byId.get(dep);
				if (!upstream) return false;
				return (
					upstream.status === 'failed' ||
					upstream.status === 'skipped' ||
					upstream.status === 'blocked'
				);
			});
			if (!hasBlockingDep) return task;
			changed = true;
			return { ...task, status: 'blocked' as PianolaTaskStatus };
		});
	}
	return { ...plan, tasks };
}

/** Tallied progress for a plan. `complete` is true when nothing can still run. */
export interface PianolaPlanProgress {
	total: number;
	pending: number;
	running: number;
	needs_review: number;
	fixing: number;
	done: number;
	failed: number;
	blocked: number;
	skipped: number;
	complete: boolean;
}

/**
 * Count tasks by status. `complete` is true when every task is terminal or
 * blocked, i.e. there is nothing left that could still run.
 */
export function planProgress(plan: PianolaPlan): PianolaPlanProgress {
	const counts = {
		total: plan.tasks.length,
		pending: 0,
		running: 0,
		needs_review: 0,
		fixing: 0,
		done: 0,
		failed: 0,
		blocked: 0,
		skipped: 0,
	};
	for (const task of plan.tasks) {
		counts[task.status] += 1;
	}
	const complete = plan.tasks.every(
		(task) => isTerminalStatus(task.status) || task.status === 'blocked'
	);
	return { ...counts, complete };
}
