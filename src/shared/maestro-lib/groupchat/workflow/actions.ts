/**
 * @file groupchat/workflow/actions.ts
 * @description The workflow actions a person takes (show, approve, cancel, dismiss, edit a
 * stage), as one function every host calls: the desktop's Stage Strip and its bridge, and a headless host. Only how the approval
 * reaches the moderator differs, so the host passes that in.
 */

import { errorText } from '../../../serializeError';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowActionResult,
	GroupChatWorkflowRun,
} from '../../../group-chat-workflow-types';

/** The message an approval sends: what a person types to start a plan. */
export const WORKFLOW_APPROVAL_MESSAGE = 'go';

/** A stage edit's answer: the run after it, or why it was refused. */
export type WorkflowEditResult = { run: GroupChatWorkflowRun } | { error: string };

export interface GroupChatWorkflowActionDeps {
	getRun(chatId: string): Promise<GroupChatWorkflowRun | null>;
	cancel(chatId: string): Promise<GroupChatWorkflowRun | null>;
	/** Hide a finished run's banner. Returns the dismissed run, or null when no finished run exists. */
	dismiss(chatId: string): Promise<GroupChatWorkflowRun | null>;
	/** Change a stage that has not started. The controller checks `edit`. */
	editStage(chatId: string, edit: unknown): Promise<WorkflowEditResult>;
	/** Send the approval to the moderator the way the host sends a typed message. Throws a refusal. */
	sendApproval(chatId: string, message: string): Promise<void>;
}

export async function runGroupChatWorkflowAction(
	deps: GroupChatWorkflowActionDeps,
	chatId: string,
	action: GroupChatWorkflowAction,
	/** The `edit-stage` payload, unchecked: it can come from another process. */
	edit?: unknown
): Promise<GroupChatWorkflowActionResult> {
	const run = await deps.getRun(chatId);
	if (action === 'show') return { ok: true, run };
	if (action === 'cancel') {
		const ended = await deps.cancel(chatId);
		return ended
			? { ok: true, run: ended }
			: { ok: false, error: 'This chat has no workflow running or waiting for approval.', run };
	}
	if (action === 'dismiss') {
		const dismissed = await deps.dismiss(chatId);
		return dismissed
			? { ok: true, run: dismissed }
			: { ok: false, error: 'This chat has no finished workflow to dismiss.', run };
	}
	if (action === 'edit-stage') {
		const edited = await deps.editStage(chatId, edit);
		return 'error' in edited
			? { ok: false, error: edited.error, run }
			: { ok: true, run: edited.run };
	}
	if (run?.status !== 'awaiting-approval') {
		return { ok: false, error: 'This chat has no workflow plan waiting for approval.', run };
	}
	try {
		await deps.sendApproval(chatId, WORKFLOW_APPROVAL_MESSAGE);
	} catch (error) {
		return { ok: false, error: errorText(error), run };
	}
	return { ok: true, run: await deps.getRun(chatId) };
}
