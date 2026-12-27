/**
 * The text a workflow stage editor holds, and the stage fields it saves.
 */

import type {
	GroupChatWorkflowStage,
	GroupChatWorkflowStageFields,
} from '../../../shared/group-chat-workflow-types';

/** Height past which a stage's text boxes scroll instead of growing, in pixels. */
export const MAX_AUTO_TEXTAREA_HEIGHT = 220;

export interface WorkflowStageDraft {
	name: string;
	/** The stage's agents, or the one agent whose Auto Run it starts. */
	agents: string[];
	mode: GroupChatWorkflowStage['mode'];
	instruction: string;
	expects: string;
	autoRun: boolean;
	filename: string;
}

export function draftFromStage(stage: GroupChatWorkflowStage | null): WorkflowStageDraft {
	return {
		name: stage?.name ?? '',
		agents: stage?.autoRun ? [stage.autoRun.participantName] : (stage?.agents ?? []),
		mode: stage?.mode ?? 'parallel',
		instruction: stage?.instruction ?? '',
		expects: stage?.expects ?? '',
		autoRun: Boolean(stage?.autoRun),
		filename: stage?.autoRun?.filename ?? '',
	};
}

/** What the draft still needs before it can be saved, or null. */
export function draftProblem(draft: WorkflowStageDraft): string | null {
	if (!draft.name.trim()) return 'Give the stage a name.';
	if (draft.agents.length === 0) return 'Choose at least one agent.';
	if (!draft.instruction.trim()) return 'Write an instruction.';
	return null;
}

function toFields(draft: WorkflowStageDraft): GroupChatWorkflowStageFields {
	const filename = draft.filename.trim();
	return {
		name: draft.name.trim(),
		agents: draft.autoRun ? [] : draft.agents,
		mode: draft.mode,
		instruction: draft.instruction.trim(),
		expects: draft.expects.trim() || null,
		autoRun: draft.autoRun
			? { participantName: draft.agents[0] ?? '', ...(filename ? { filename } : {}) }
			: null,
	};
}

/** The fields to save: all of them for a new stage, else only those that differ from `initial`. */
export function draftToFields(
	draft: WorkflowStageDraft,
	initial: WorkflowStageDraft | null
): Partial<GroupChatWorkflowStageFields> {
	const fields = toFields(draft);
	if (!initial) return fields;
	const before = toFields(initial);
	return Object.fromEntries(
		Object.entries(fields).filter(
			([key, value]) =>
				JSON.stringify(value) !== JSON.stringify(before[key as keyof GroupChatWorkflowStageFields])
		)
	);
}

export function isDraftChanged(initial: WorkflowStageDraft, draft: WorkflowStageDraft): boolean {
	return Object.keys(draftToFields(draft, initial)).length > 0;
}
