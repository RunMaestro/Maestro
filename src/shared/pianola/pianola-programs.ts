import { planProgress, type PianolaPlan } from './pianola-tasks';
import type { PianolaDecisionRecord } from './storage';
import type { PianolaSupervisedTarget } from './storage';
import type { ProgramLoopMemo } from './pianola-program-loop';
import type { AgentRun } from '../agent-run/types';
import { isRecord } from '../typeGuards';
import { isAwaitingHuman, isParkedAsk } from './pianola-decision-lifecycle';

export type PianolaProgramStatus = 'active' | 'paused';
export interface PianolaProgramRole {
	name: string;
	agentId?: string;
	agentType?: string;
	instructions?: string;
	model?: string;
}
export interface PianolaProgramCharter {
	maxConcurrent: number;
	maxAttempts: number;
	validationRequired: boolean;
}
export interface PianolaProgram {
	id: string;
	title: string;
	root: string;
	remoteId?: string;
	/** Env for role agents on the SSH remote (CLI wrapper path, data dir, host as seen there). */
	remoteEnv?: Record<string, string>;
	/** Where the remote root is visible from the desktop host, if anywhere (e.g. \\\\wsl.localhost\\Ubuntu\\home\\dev\\app). */
	remoteRootOnHost?: string;
	leadAgentId?: string;
	roles: Record<string, PianolaProgramRole>;
	charter: PianolaProgramCharter;
	status: PianolaProgramStatus;
	createdAt: number;
	updatedAt: number;
}
export type PianolaAskSeverity = 'low' | 'medium' | 'high' | 'critical';
export type PianolaAskStatus = 'open' | 'resolved' | 'dismissed';
/** A ready-made answer to an ask. Choosing it records `value` as the resolution. */
export interface PianolaAskOption {
	label: string;
	value: string;
	recommended?: boolean;
}
export interface PianolaAsk {
	id: string;
	createdAt: string;
	updatedAt: string;
	programId?: string;
	agentId?: string;
	tabId?: string;
	title: string;
	detail: string;
	severity: PianolaAskSeverity;
	requestedAction?: string;
	options?: PianolaAskOption[];
	dedupeKey: string;
	status: PianolaAskStatus;
	resolution?: { option: string; note?: string; resolvedAt: string };
}
export interface PianolaBriefItem {
	kind: 'ask' | 'needs_review' | 'failed' | 'escalation';
	id: string;
	programId?: string;
	programTitle?: string;
	title: string;
	detail?: string;
	severity?: PianolaAskSeverity;
	/** Asks only: the ready-made answers. */
	options?: PianolaAskOption[];
	since: string;
	planId?: string;
	taskId?: string;
	decisionId?: string;
	agentId?: string;
	tabId?: string;
	/** Tasks only: the instructions the task ran with. */
	prompt?: string;
	/** Tasks only: named checks still have to pass, so nobody can accept it by hand. */
	awaitingChecks?: string[];
}
/** A planned task that has not started. */
export interface PianolaBriefWaiting {
	programId?: string;
	planId: string;
	planTitle: string;
	taskId: string;
	taskTitle: string;
}
export interface PianolaBriefInFlight {
	programId?: string;
	programTitle?: string;
	planId: string;
	planTitle: string;
	taskId: string;
	taskTitle: string;
	status: 'running' | 'fixing';
	agentId?: string;
	tabId?: string;
	since?: string;
}
export interface PianolaBriefVerified {
	programId?: string;
	programTitle?: string;
	planId: string;
	planTitle: string;
	taskId: string;
	taskTitle: string;
	runId?: string;
	checkName: string;
	completedAt: string;
	canMergeReviewed?: boolean;
	merged?: boolean;
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
}
export interface PianolaBriefProgram {
	id: string;
	title: string;
	status: PianolaProgramStatus;
	activePlanId?: string;
	activePlanTitle?: string;
	openAsks: number;
	running: number;
	verifiedLast7d: number;
	loop: { supervised: boolean; lastWakeReason?: string; lastWakeAt?: string };
}
export interface PianolaBriefGoalTask {
	id: string;
	title: string;
	status:
		| 'pending'
		| 'running'
		| 'fixing'
		| 'needs_review'
		| 'done'
		| 'failed'
		| 'skipped'
		| 'blocked';
	agentId?: string;
	tabId?: string;
	runId?: string;
	canMergeReviewed?: boolean;
	merged?: boolean;
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
}
export interface PianolaBriefGoal {
	id: string;
	title: string;
	programId?: string;
	createdAt: number;
	completedAt?: number;
	complete: boolean;
	done: number;
	total: number;
	tasks: PianolaBriefGoalTask[];
}
export interface PianolaBrief {
	generatedAt: string;
	needsMe: PianolaBriefItem[];
	inFlight: PianolaBriefInFlight[];
	waiting: PianolaBriefWaiting[];
	verified: PianolaBriefVerified[];
	programs: PianolaBriefProgram[];
	goals?: PianolaBriefGoal[];
}

const optionalString = (value: Record<string, unknown>, key: string): boolean =>
	value[key] === undefined || typeof value[key] === 'string';
const iso = (value: unknown): value is string =>
	typeof value === 'string' && Number.isFinite(Date.parse(value));
export function validatePianolaProgram(raw: unknown): PianolaProgram | null {
	if (
		!isRecord(raw) ||
		typeof raw.id !== 'string' ||
		!raw.id ||
		typeof raw.title !== 'string' ||
		!raw.title ||
		typeof raw.root !== 'string' ||
		!raw.root ||
		!optionalString(raw, 'remoteId') ||
		!optionalString(raw, 'remoteRootOnHost') ||
		(raw.remoteEnv !== undefined &&
			(!isRecord(raw.remoteEnv) ||
				Object.values(raw.remoteEnv).some((v) => typeof v !== 'string'))) ||
		!optionalString(raw, 'leadAgentId') ||
		!isRecord(raw.roles) ||
		!isRecord(raw.charter) ||
		(raw.status !== 'active' && raw.status !== 'paused') ||
		typeof raw.createdAt !== 'number' ||
		!Number.isFinite(raw.createdAt) ||
		typeof raw.updatedAt !== 'number' ||
		!Number.isFinite(raw.updatedAt)
	)
		return null;
	const charter = raw.charter;
	if (
		!Number.isInteger(charter.maxConcurrent) ||
		(charter.maxConcurrent as number) < 1 ||
		!Number.isInteger(charter.maxAttempts) ||
		(charter.maxAttempts as number) < 1 ||
		typeof charter.validationRequired !== 'boolean'
	)
		return null;
	for (const role of Object.values(raw.roles)) {
		if (
			!isRecord(role) ||
			typeof role.name !== 'string' ||
			!role.name ||
			!optionalString(role, 'agentId') ||
			!optionalString(role, 'agentType') ||
			!optionalString(role, 'instructions') ||
			!optionalString(role, 'model')
		)
			return null;
	}
	return raw as unknown as PianolaProgram;
}
const isAskOption = (raw: unknown): raw is PianolaAskOption =>
	isRecord(raw) &&
	typeof raw.label === 'string' &&
	!!raw.label.trim() &&
	typeof raw.value === 'string' &&
	!!raw.value.trim() &&
	(raw.recommended === undefined || typeof raw.recommended === 'boolean');
export function validatePianolaAsk(raw: unknown): PianolaAsk | null {
	if (
		!isRecord(raw) ||
		typeof raw.id !== 'string' ||
		!raw.id ||
		!iso(raw.createdAt) ||
		!iso(raw.updatedAt) ||
		!optionalString(raw, 'programId') ||
		!optionalString(raw, 'agentId') ||
		!optionalString(raw, 'tabId') ||
		typeof raw.title !== 'string' ||
		!raw.title ||
		typeof raw.detail !== 'string' ||
		!['low', 'medium', 'high', 'critical'].includes(raw.severity as string) ||
		!optionalString(raw, 'requestedAction') ||
		(raw.options !== undefined &&
			!(Array.isArray(raw.options) && raw.options.every(isAskOption))) ||
		typeof raw.dedupeKey !== 'string' ||
		raw.dedupeKey !== `${raw.agentId ?? 'unknown'}:${raw.programId ?? 'global'}` ||
		!['open', 'resolved', 'dismissed'].includes(raw.status as string)
	)
		return null;
	if (
		raw.resolution !== undefined &&
		(!isRecord(raw.resolution) ||
			typeof raw.resolution.option !== 'string' ||
			!optionalString(raw.resolution, 'note') ||
			!iso(raw.resolution.resolvedAt))
	)
		return null;
	return raw as unknown as PianolaAsk;
}
export function dedupeAsk(
	asks: readonly PianolaAsk[],
	incoming: PianolaAsk,
	distinct = false
): { asks: PianolaAsk[]; ask: PianolaAsk } {
	const index = distinct
		? -1
		: asks.findIndex((ask) => ask.status === 'open' && ask.dedupeKey === incoming.dedupeKey);
	if (index < 0) return { asks: [...asks, incoming], ask: incoming };
	const previous = asks[index];
	const levels: PianolaAskSeverity[] = ['low', 'medium', 'high', 'critical'];
	const ask = {
		...previous,
		title: incoming.title,
		detail: incoming.detail,
		requestedAction: incoming.requestedAction,
		// Never kept from the earlier question: they would answer this one wrongly.
		options: incoming.options,
		// The version an answer is checked against, so a replaced question always gets a later one,
		// even when both were raised in the same millisecond.
		updatedAt: new Date(
			Math.max(Date.parse(incoming.updatedAt), Date.parse(previous.updatedAt) + 1)
		).toISOString(),
		severity:
			levels[Math.max(levels.indexOf(previous.severity), levels.indexOf(incoming.severity))],
	};
	const updated = [...asks];
	updated[index] = ask;
	return { asks: updated, ask };
}
export function assertOneActivePlanPerProgram(
	plan: PianolaPlan,
	plans: readonly PianolaPlan[]
): void {
	if (
		plan.programId &&
		plans.some(
			(other) =>
				other.id !== plan.id && other.programId === plan.programId && !planProgress(other).complete
		)
	)
		throw new Error(`Program ${plan.programId} already has an active plan`);
}
export interface PianolaBriefRun {
	id: string;
	completedAt?: string;
	checks: readonly { name: string; status: string }[];
	canMergeReviewed?: boolean;
	merged?: boolean;
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
}
export function briefRunsForPlans(
	plans: readonly PianolaPlan[],
	agentRuns: readonly Pick<
		AgentRun,
		| 'id'
		| 'checks'
		| 'updatedAt'
		| 'reviews'
		| 'branch'
		| 'baseBranch'
		| 'repo'
		| 'cwd'
		| 'merge'
		| 'metadata'
	>[],
	runIdForTask: (planId: string, taskId: string) => string
): Record<string, PianolaBriefRun> {
	const byId = new Map(agentRuns.map((run) => [run.id, run]));
	const result: Record<string, PianolaBriefRun> = {};
	for (const plan of plans)
		for (const task of plan.tasks) {
			if (task.status !== 'done') continue;
			const run = byId.get(task.runId ?? runIdForTask(plan.id, task.id));
			if (!run) continue;
			const check = run.checks.find(
				(entry) => entry.name === 'independent-validation' && entry.status === 'passed'
			);
			const reviewedCommit =
				typeof run.metadata?.reviewedCommit === 'string' &&
				/^[0-9a-f]{40}$/i.test(run.metadata.reviewedCommit.trim())
					? run.metadata.reviewedCommit.trim()
					: undefined;
			const merged = run.merge?.status === 'merged';
			const openFindings = (run.reviews ?? []).some((finding) => finding.status === 'open');
			const allChecksPassed =
				run.checks.length > 0 && run.checks.every((entry) => entry.status === 'passed');
			const branch = run.branch?.trim();
			const baseBranch = run.baseBranch?.trim();
			const repoDir = (run.repo || run.cwd)?.trim();
			const canMergeReviewed = Boolean(
				!merged &&
				reviewedCommit &&
				allChecksPassed &&
				!openFindings &&
				branch &&
				baseBranch &&
				branch !== baseBranch &&
				repoDir
			);
			result[plan.id + ':' + task.id] = {
				id: run.id,
				checks: run.checks,
				completedAt: new Date(check?.completedAt ?? run.updatedAt).toISOString(),
				...(canMergeReviewed ? { canMergeReviewed: true } : {}),
				...(merged ? { merged: true } : {}),
				...(reviewedCommit ? { reviewedCommit } : {}),
				...(branch ? { branch } : {}),
				...(baseBranch ? { baseBranch } : {}),
			};
		}
	return result;
}
export function derivePianolaBrief(
	programs: readonly PianolaProgram[],
	plans: readonly PianolaPlan[],
	asks: readonly PianolaAsk[],
	decisions: readonly PianolaDecisionRecord[],
	runs: Readonly<Record<string, PianolaBriefRun | undefined>>,
	generatedAt: string = new Date().toISOString(),
	targets: readonly PianolaSupervisedTarget[] = [],
	memo: ProgramLoopMemo = {}
): PianolaBrief {
	const since = Date.parse(generatedAt) - 7 * 86400_000;
	const byId = new Map(programs.map((p) => [p.id, p]));
	const needsMe: PianolaBriefItem[] = asks
		.filter((a) => a.status === 'open')
		.map((a) => ({
			kind: 'ask',
			id: a.id,
			programId: a.programId,
			programTitle: a.programId ? byId.get(a.programId)?.title : undefined,
			title: a.title,
			detail: a.detail,
			severity: a.severity,
			...(a.options?.length ? { options: a.options } : {}),
			since: a.createdAt,
		}));
	const inFlight: PianolaBriefInFlight[] = [];
	const waiting: PianolaBriefWaiting[] = [];
	const verified: PianolaBriefVerified[] = [];
	for (const plan of plans)
		for (const task of plan.tasks) {
			const common = {
				programId: plan.programId,
				programTitle: plan.programId ? byId.get(plan.programId)?.title : undefined,
				planId: plan.id,
				planTitle: plan.title,
				taskId: task.id,
				taskTitle: task.title,
			};
			if (task.status === 'needs_review' || task.status === 'failed')
				needsMe.push({
					kind: task.status === 'failed' ? 'failed' : 'needs_review',
					id: `${plan.id}:${task.id}`,
					...common,
					title: task.title,
					detail: task.error,
					agentId: task.agentId,
					tabId: task.tabId,
					prompt: task.prompt,
					...(task.status === 'needs_review' && task.holdReason === 'acceptance'
						? { awaitingChecks: task.requiredChecks ?? [] }
						: {}),
					since: new Date(plan.createdAt).toISOString(),
				});
			if (task.status === 'pending')
				waiting.push({
					programId: plan.programId,
					planId: plan.id,
					planTitle: plan.title,
					taskId: task.id,
					taskTitle: task.title,
				});
			if (task.status === 'running' || task.status === 'fixing')
				inFlight.push({ ...common, status: task.status, agentId: task.agentId, tabId: task.tabId });
			const run = runs[`${plan.id}:${task.id}`];
			if (
				task.status === 'done' &&
				run?.checks.some(
					(check) => check.name === 'independent-validation' && check.status === 'passed'
				)
			)
				verified.push({
					...common,
					runId: run.id,
					checkName: 'independent-validation',
					completedAt: run.completedAt ?? generatedAt,
					...(run.canMergeReviewed ? { canMergeReviewed: true } : {}),
					...(run.merged ? { merged: true } : {}),
					...(run.reviewedCommit ? { reviewedCommit: run.reviewedCommit } : {}),
					...(run.branch ? { branch: run.branch } : {}),
					...(run.baseBranch ? { baseBranch: run.baseBranch } : {}),
				});
		}
	const now = Date.parse(generatedAt);
	for (const decision of decisions) {
		const recent = Date.parse(decision.timestamp) >= since;
		const { lifecycle: life } = decision;
		// A blocked ask may belong to a chat that is closed for good, and a parked one
		// may have been answered unseen, so those two age out. An open question never does.
		const open = !life
			? recent &&
				decision.decision.action === 'escalate' &&
				!/handed off/i.test(decision.decision.reason)
			: isAwaitingHuman(decision, now)
				? recent || life.status !== 'blocked' || life.delivery === 'unknown'
				: recent && isParkedAsk(decision);
		if (open)
			needsMe.push({
				kind: 'escalation',
				id: decision.id,
				decisionId: decision.id,
				agentId: decision.agentId,
				tabId: decision.tabId,
				title: decision.classification.topic || decision.decision.reason,
				detail: decision.decision.reason,
				since: decision.timestamp,
			});
	}
	const goalsCutoff = now - 86_400_000;
	const goals: PianolaBriefGoal[] = plans
		.map((plan) => {
			const progress = planProgress(plan);
			let completedAt = plan.completedAt;
			if (progress.complete && completedAt === undefined) {
				let latestRunCompletedAt = -Infinity;
				for (const task of plan.tasks) {
					const runCompletedAt = runs[`${plan.id}:${task.id}`]?.completedAt;
					const parsed = runCompletedAt ? Date.parse(runCompletedAt) : Number.NaN;
					if (Number.isFinite(parsed) && parsed > latestRunCompletedAt) {
						latestRunCompletedAt = parsed;
					}
				}
				if (Number.isFinite(latestRunCompletedAt)) {
					completedAt = latestRunCompletedAt;
				}
			}
			return {
				id: plan.id,
				title: plan.title,
				...(plan.programId ? { programId: plan.programId } : {}),
				createdAt: plan.createdAt,
				...(completedAt !== undefined ? { completedAt } : {}),
				complete: progress.complete,
				done: progress.done,
				total: progress.total,
				tasks: plan.tasks.map((task) => {
					const run = runs[`${plan.id}:${task.id}`];
					return {
						id: task.id,
						title: task.title,
						status: task.status,
						...(task.agentId ? { agentId: task.agentId } : {}),
						...(task.tabId ? { tabId: task.tabId } : {}),
						...(run?.id ? { runId: run.id } : {}),
						...(run?.canMergeReviewed ? { canMergeReviewed: true } : {}),
						...(run?.merged ? { merged: true } : {}),
						...(run?.reviewedCommit ? { reviewedCommit: run.reviewedCommit } : {}),
						...(run?.branch ? { branch: run.branch } : {}),
						...(run?.baseBranch ? { baseBranch: run.baseBranch } : {}),
					};
				}),
			};
		})
		.filter((goal) => !goal.complete || (goal.completedAt ?? goal.createdAt) >= goalsCutoff)
		.sort(
			(a, b) =>
				Number(a.complete) - Number(b.complete) ||
				(b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt)
		);

	return {
		generatedAt,
		needsMe,
		inFlight,
		waiting,
		verified,
		goals,
		programs: programs.map((program) => {
			const active = plans.find(
				(plan) => plan.programId === program.id && !planProgress(plan).complete
			);
			return {
				id: program.id,
				title: program.title,
				status: program.status,
				loop: {
					supervised: targets.some(
						(target) =>
							target.kind === 'program' && target.programId === program.id && target.enabled
					),
					lastWakeReason: memo[program.id]?.lastWakeReason,
					lastWakeAt: memo[program.id]?.lastWakeAt,
				},
				activePlanId: active?.id,
				activePlanTitle: active?.title,
				openAsks: asks.filter((ask) => ask.status === 'open' && ask.programId === program.id)
					.length,
				running: inFlight.filter((task) => task.programId === program.id).length,
				verifiedLast7d: verified.filter(
					(task) => task.programId === program.id && Date.parse(task.completedAt) >= since
				).length,
			};
		}),
	};
}
