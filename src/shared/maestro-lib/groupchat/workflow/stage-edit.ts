/**
 * @file groupchat/workflow/stage-edit.ts
 * @description Changing the stages of an active workflow run that have not started: update one,
 * add one, remove one, or move one. A stage the moderator already handed out, or finished, is
 * fixed: its agents hold the old text, and its handoff feeds the stages after it.
 *
 * One edit names one stage, so an edit made while another stage advances (or while another
 * client edits) applies to the run as it is now, not to a stale copy of the whole list.
 */

import { normalizeMentionName } from '../../../group-chat-types';
import {
	MAX_WORKFLOW_STAGES,
	type GroupChatWorkflowRun,
	type GroupChatWorkflowStage,
} from '../../../group-chat-workflow-types';
import { isRecord } from '../../../typeGuards';
import { parseWorkflowStage } from './plan';
import { isRunActive } from './state';

export type WorkflowStageEditOutcome =
	/** `summary` says what changed, for the chat. Null when the edit left the plan as it was. */
	{ run: GroupChatWorkflowRun; summary: string | null } | { error: string };

const STAGE_FIELDS = ['name', 'agents', 'mode', 'instruction', 'expects', 'autoRun'] as const;

/** The index of the first stage that can still be changed, or null when the run has ended. */
export function firstEditableStageIndex(run: GroupChatWorkflowRun): number | null {
	if (!isRunActive(run)) return null;
	return run.status === 'running' ? run.currentStageIndex + 1 : 0;
}

/** Whether the stage at `index` has not started, so it can be changed. */
export function isStageEditable(run: GroupChatWorkflowRun, index: number): boolean {
	const first = firstEditableStageIndex(run);
	return first !== null && index >= first && index < run.plan.stages.length;
}

/** `changes` over `stage`: an absent field stays, a null one is cleared. */
function mergeStage(stage: object, changes: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...stage };
	for (const field of STAGE_FIELDS) {
		if (changes[field] === undefined) continue;
		if (changes[field] === null) delete merged[field];
		else merged[field] = changes[field];
	}
	return merged;
}

function stageTargets(stage: GroupChatWorkflowStage): string[] {
	return [...stage.agents, ...(stage.autoRun ? [stage.autoRun.participantName] : [])];
}

/**
 * Why a stage names an agent the chat does not have, or null. A name the plan already uses is
 * accepted: the moderator may have planned with an agent that joins later.
 */
function unknownAgentError(
	run: GroupChatWorkflowRun,
	stage: GroupChatWorkflowStage,
	participants: readonly string[]
): string | null {
	const known = new Set(
		[...participants, ...run.plan.stages.flatMap(stageTargets)].map(normalizeMentionName)
	);
	const unknown = stageTargets(stage).filter((name) => !known.has(normalizeMentionName(name)));
	if (unknown.length === 0) return null;
	const roster = participants.map((name) => `@${normalizeMentionName(name)}`).join(', ');
	return `Not in this chat: ${unknown.map((name) => `@${name}`).join(', ')}. Participants: ${roster || '(none)'}.`;
}

function freshStageId(run: GroupChatWorkflowRun): string {
	const used = new Set(run.plan.stages.map((stage) => stage.id));
	let number = run.plan.stages.length + 1;
	while (used.has(`stage-${number}`)) number += 1;
	return `stage-${number}`;
}

/** The run with a new stage list. Each stage keeps its status; a new one is pending. */
function withStages(
	run: GroupChatWorkflowRun,
	stages: GroupChatWorkflowStage[]
): GroupChatWorkflowRun {
	return {
		...run,
		plan: { ...run.plan, stages },
		stageStatuses: Object.fromEntries(
			stages.map((stage) => [stage.id, run.stageStatuses[stage.id] ?? 'pending'])
		),
	};
}

/**
 * Apply one stage edit to a run. `edit` is untyped because it can come from another process;
 * every field goes through the same checks as a stage of a proposed plan.
 */
export function applyStageEdit(
	run: GroupChatWorkflowRun,
	edit: unknown,
	participants: readonly string[]
): WorkflowStageEditOutcome {
	const first = firstEditableStageIndex(run);
	if (first === null) return { error: 'This workflow has ended, so its stages cannot be changed.' };
	if (!isRecord(edit)) return { error: 'A stage edit must be an object.' };
	if (edit.runId !== undefined && edit.runId !== run.plan.runId) {
		return { error: 'This plan was replaced by a newer one. Look at the new plan, then edit it.' };
	}

	const { stages } = run.plan;
	const targetIndex = (value: unknown): number | { error: string } => {
		if (typeof value !== 'number' || !Number.isInteger(value)) {
			return { error: 'The stage position must be a whole number.' };
		}
		if (value < first) {
			return { error: `A stage cannot go before stage ${first + 1}: the earlier ones started.` };
		}
		return value;
	};

	if (edit.op === 'add') {
		if (stages.length >= MAX_WORKFLOW_STAGES) {
			return { error: `A workflow has at most ${MAX_WORKFLOW_STAGES} stages.` };
		}
		const index = edit.index === undefined ? stages.length : targetIndex(edit.index);
		if (typeof index !== 'number') return index;
		if (index > stages.length) return { error: `This plan has ${stages.length} stages.` };
		const parsed = parseWorkflowStage(
			{ ...mergeStage({}, isRecord(edit.stage) ? edit.stage : {}), id: freshStageId(run) },
			index
		);
		if ('error' in parsed) return parsed;
		const unknown = unknownAgentError(run, parsed.stage, participants);
		if (unknown) return { error: unknown };
		return {
			run: withStages(run, [...stages.slice(0, index), parsed.stage, ...stages.slice(index)]),
			summary: `Workflow plan changed: stage ${index + 1}, ${parsed.stage.name}, was added.`,
		};
	}

	const from = stages.findIndex((stage) => stage.id === edit.stageId);
	if (from < 0) return { error: `This plan has no stage "${String(edit.stageId)}".` };
	const stage = stages[from];
	if (from < first) {
		return {
			error: `Stage ${from + 1}, ${stage.name}, already started, so it cannot be changed.`,
		};
	}

	switch (edit.op) {
		case 'update': {
			const changes = isRecord(edit.changes) ? edit.changes : {};
			const parsed = parseWorkflowStage(mergeStage(stage, changes), from);
			if ('error' in parsed) return parsed;
			const unknown = unknownAgentError(run, parsed.stage, participants);
			if (unknown) return { error: unknown };
			const changed = STAGE_FIELDS.filter(
				(field) => JSON.stringify(parsed.stage[field]) !== JSON.stringify(stage[field])
			);
			if (changed.length === 0) return { run, summary: null };
			const labels = changed.map((field) =>
				field === 'expects' ? 'expected output' : field === 'autoRun' ? 'Auto Run' : field
			);
			return {
				run: withStages(
					run,
					stages.map((existing, index) => (index === from ? parsed.stage : existing))
				),
				summary: `Workflow plan changed: stage ${from + 1}, ${parsed.stage.name} (${labels.join(', ')}).`,
			};
		}
		case 'remove': {
			if (stages.length === 1) {
				return { error: 'A plan needs at least one stage. Discard the plan instead.' };
			}
			return {
				run: withStages(
					run,
					stages.filter((_, index) => index !== from)
				),
				summary: `Workflow plan changed: stage ${from + 1}, ${stage.name}, was removed.`,
			};
		}
		case 'move': {
			const to = targetIndex(edit.index);
			if (typeof to !== 'number') return to;
			if (to >= stages.length) return { error: `This plan has ${stages.length} stages.` };
			if (to === from) return { run, summary: null };
			const rest = stages.filter((_, index) => index !== from);
			return {
				run: withStages(run, [...rest.slice(0, to), stage, ...rest.slice(to)]),
				summary: `Workflow plan changed: ${stage.name} moved from stage ${from + 1} to stage ${to + 1}.`,
			};
		}
		default:
			return { error: 'A stage edit must be update, add, remove, or move.' };
	}
}
