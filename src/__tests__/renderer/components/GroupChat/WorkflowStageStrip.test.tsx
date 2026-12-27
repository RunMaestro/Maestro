/**
 * @file WorkflowStageStrip.test.tsx
 * @description The Stage Strip's finished-run banners: a failure reason renders as markdown in a
 * selectable, height-capped box, and the X dismisses the banner through the workflow action,
 * whose saved mark keeps it hidden until a new run arrives. Its title opens the stage list,
 * where a stage that has not started can be changed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WorkflowStageStrip } from '../../../../renderer/components/GroupChat/WorkflowStageStrip';
import { useGroupChatStore } from '../../../../renderer/stores/groupChatStore';
import { resetStore } from '../../../helpers/resetStores';
import { mockTheme } from '../../../helpers/mockTheme';
import {
	approveRun,
	createRun,
	dismissRun,
	failStage,
} from '../../../../shared/maestro-lib/groupchat/workflow/state';
import type { GroupChatWorkflowRun } from '../../../../shared/group-chat-workflow-types';

const plan = {
	runId: 'run-1',
	title: 'Release prep',
	createdAt: 1,
	stages: [
		{
			id: 'sync',
			name: 'Sync rc with origin and merge main',
			agents: ['Alice'],
			mode: 'serial' as const,
			instruction: 'Sync',
		},
	],
};

const REASON = [
	'Merge **blocked** by conflicts in `src/main/index.ts`.',
	'',
	'| File | State |',
	'| --- | --- |',
	'| index.ts | conflict |',
].join('\n');

const workflowAction = vi.fn();
const groupChatBridge = (): Record<string, unknown> =>
	(window as unknown as { maestro: { groupChat: Record<string, unknown> } }).maestro.groupChat;

function showRun(run: GroupChatWorkflowRun | null): void {
	act(() => {
		useGroupChatStore.setState({ workflowRun: run });
	});
}

function renderStrip() {
	return render(
		<WorkflowStageStrip theme={mockTheme} groupChatId="chat-1" participants={['Alice', 'Bob']} />
	);
}

describe('WorkflowStageStrip finished banners', () => {
	beforeEach(() => {
		resetStore(useGroupChatStore);
		workflowAction.mockReset();
		groupChatBridge().workflowAction = workflowAction;
	});

	afterEach(() => {
		delete groupChatBridge().workflowAction;
	});

	it('renders a failure reason as markdown, not literal syntax, in a selectable capped box', () => {
		showRun(failStage(approveRun(createRun(plan)), REASON));
		renderStrip();

		expect(screen.getByText('Workflow failed at Sync rc with origin and merge main:')).toBeTruthy();
		const reason = screen.getByTestId('workflow-abort-reason');
		expect(reason.className).toContain('select-text');
		expect(reason.className).toContain('max-h-24');
		expect(reason.className).toContain('overflow-y-auto');
		expect(reason.querySelector('strong')?.textContent).toBe('blocked');
		expect(reason.querySelector('code')?.textContent).toBe('src/main/index.ts');
		expect(reason.querySelector('table')).not.toBeNull();
		expect(reason.textContent).not.toContain('**');
		expect(reason.textContent).not.toContain('| File |');
	});

	it('dismisses a failed banner through the workflow action and stays hidden for that run', async () => {
		const failed = failStage(approveRun(createRun(plan)), REASON);
		workflowAction.mockImplementation(async () => {
			const dismissed = dismissRun(failed);
			// The run's change arrives on `workflowRunChanged`, which sets the store.
			useGroupChatStore.setState({ workflowRun: dismissed });
			return { ok: true, run: dismissed };
		});
		showRun(failed);
		renderStrip();

		await act(async () => {
			fireEvent.click(screen.getByTestId('workflow-strip-dismiss'));
		});

		expect(workflowAction).toHaveBeenCalledWith('chat-1', 'dismiss');
		expect(screen.queryByTestId('workflow-stage-strip')).toBeNull();

		// The same dismissed run, read back after a reload, stays hidden.
		showRun(dismissRun(failed));
		expect(screen.queryByTestId('workflow-stage-strip')).toBeNull();

		// A new plan is a new run, and its strip shows again.
		showRun(createRun({ ...plan, runId: 'run-2' }));
		expect(screen.getByTestId('workflow-stage-strip')).toBeTruthy();
	});

	it('offers dismiss on the complete banner too', async () => {
		const complete: GroupChatWorkflowRun = {
			...approveRun(createRun(plan)),
			status: 'complete',
			stageStatuses: { sync: 'complete' },
		};
		workflowAction.mockResolvedValue({ ok: true, run: dismissRun(complete) });
		showRun(complete);
		renderStrip();

		expect(screen.getByText('Workflow complete:')).toBeTruthy();
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Dismiss workflow result' }));
		});
		expect(workflowAction).toHaveBeenCalledWith('chat-1', 'dismiss');
	});
});

describe('WorkflowStageStrip stage list', () => {
	const twoStages = {
		...plan,
		stages: [
			plan.stages[0],
			{ ...plan.stages[0], id: 'ship', name: 'Ship', instruction: 'Ship it' },
		],
	};

	beforeEach(() => {
		resetStore(useGroupChatStore);
		workflowAction.mockReset();
		groupChatBridge().workflowAction = workflowAction;
	});

	afterEach(() => {
		delete groupChatBridge().workflowAction;
	});

	it('offers edits only for the stage that has not started, and sends the changed field', async () => {
		workflowAction.mockResolvedValue({ ok: true, run: null });
		showRun(approveRun(createRun(twoStages)));
		renderStrip();
		fireEvent.click(screen.getByTestId('workflow-stages-toggle'));
		expect(screen.getByTestId('workflow-stages-toggle').getAttribute('aria-expanded')).toBe('true');
		expect(screen.queryByLabelText(`Edit ${plan.stages[0].name}`)).toBeNull();

		fireEvent.click(screen.getByLabelText('Edit Ship'));
		fireEvent.change(screen.getByLabelText('Instruction'), { target: { value: 'Ship on Monday' } });
		await act(async () => {
			fireEvent.click(screen.getByText('Save'));
		});

		expect(workflowAction).toHaveBeenCalledWith('chat-1', 'edit-stage', {
			op: 'update',
			runId: 'run-1',
			stageId: 'ship',
			changes: { instruction: 'Ship on Monday' },
		});
		expect(screen.queryByTestId('workflow-stage-editor')).toBeNull();
	});

	it('keeps the text and shows why when a save is refused, also after a fold', async () => {
		workflowAction.mockResolvedValue({ ok: false, error: 'Stage 2 already started.', run: null });
		showRun(createRun(twoStages));
		renderStrip();
		const toggle = screen.getByTestId('workflow-stages-toggle');
		fireEvent.click(toggle);
		fireEvent.click(screen.getByLabelText('Edit Ship'));
		fireEvent.change(screen.getByLabelText('Instruction'), { target: { value: 'New text' } });
		await act(async () => {
			fireEvent.click(screen.getByText('Save'));
		});
		expect(screen.getByRole('alert').textContent).toBe('Stage 2 already started.');

		fireEvent.click(toggle);
		fireEvent.click(toggle);
		expect((screen.getByLabelText('Instruction') as HTMLTextAreaElement).value).toBe('New text');
	});
});
