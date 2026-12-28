/**
 * @file workflow-stage-edit.test.ts
 * @description Changing a run's stages: only the ones that have not started, one at a time, with
 * the same checks a proposed plan gets.
 */

import { describe, expect, it } from 'vitest';
import { applyStageEdit } from '../workflow/stage-edit';
import { abortRun, approveRun, createRun } from '../workflow/state';
import {
	MAX_WORKFLOW_STAGES,
	type GroupChatWorkflowRun,
	type GroupChatWorkflowStage,
} from '../../../group-chat-workflow-types';

const stage = (id: string, agent = 'Alice'): GroupChatWorkflowStage => ({
	id,
	name: id.toUpperCase(),
	agents: [agent],
	mode: 'serial',
	instruction: `Do ${id}`,
	expects: `${id} done`,
});

const waiting = (...ids: string[]) =>
	createRun({
		runId: 'run-1',
		title: 'Ship it',
		createdAt: 1,
		stages: ids.map((id) => stage(id)),
	});

const PARTICIPANTS = ['Alice', 'Bob'];

function apply(run: GroupChatWorkflowRun, edit: unknown) {
	const outcome = applyStageEdit(run, edit, PARTICIPANTS);
	if ('error' in outcome) throw new Error(outcome.error);
	return outcome;
}

function refusal(run: GroupChatWorkflowRun, edit: unknown): string {
	const outcome = applyStageEdit(run, edit, PARTICIPANTS);
	return 'error' in outcome ? outcome.error : '';
}

const order = (run: GroupChatWorkflowRun) => run.plan.stages.map((s) => s.id);

describe('applyStageEdit', () => {
	it('changes only the named fields, clears a null one, and leaves the input run alone', () => {
		const run = waiting('a', 'b');
		const { run: edited, summary } = apply(run, {
			op: 'update',
			stageId: 'b',
			changes: {
				instruction: 'Do it well',
				expects: null,
				agents: ['Alice', 'Bob'],
				mode: 'parallel',
			},
		});
		expect(edited.plan.stages[1]).toEqual({
			id: 'b',
			name: 'B',
			agents: ['Alice', 'Bob'],
			mode: 'parallel',
			instruction: 'Do it well',
		});
		expect(summary).toContain('stage 2, B (agents, mode, instruction, expected output)');
		expect(run.plan.stages[1].instruction).toBe('Do b');
	});

	it('reports no change when the edit matches the stage', () => {
		const run = waiting('a');
		expect(apply(run, { op: 'update', stageId: 'a', changes: { name: 'A' } })).toEqual({
			run,
			summary: null,
		});
	});

	it('refuses to touch the running stage or an earlier one, but edits a later one', () => {
		const run = { ...approveRun(waiting('a', 'b', 'c')), currentStageIndex: 1 };
		for (const stageId of ['a', 'b']) {
			expect(refusal(run, { op: 'update', stageId, changes: { name: 'X' } })).toContain(
				'already started'
			);
			expect(refusal(run, { op: 'remove', stageId })).toContain('already started');
		}
		expect(refusal(run, { op: 'move', stageId: 'c', index: 1 })).toContain('before stage 3');
		expect(refusal(run, { op: 'add', index: 0, stage: stage('x') })).toContain('before stage 3');
		expect(
			apply(run, { op: 'update', stageId: 'c', changes: { name: 'X' } }).run.plan.stages[2].name
		).toBe('X');
	});

	it('refuses every edit once the run has ended', () => {
		const ended = abortRun(approveRun(waiting('a', 'b')), 'Stopped');
		expect(refusal(ended, { op: 'remove', stageId: 'b' })).toContain('has ended');
	});

	it('refuses an edit made against a plan that was replaced', () => {
		const edit = { op: 'remove', stageId: 'b' };
		expect(refusal(waiting('a', 'b'), { ...edit, runId: 'run-0' })).toContain('replaced');
		expect(order(apply(waiting('a', 'b'), { ...edit, runId: 'run-1' }).run)).toEqual(['a']);
	});

	it('adds a pending stage with an ID no other stage has, whatever ID it was sent', () => {
		const { run } = apply(approveRun(waiting('a', 'stage-3')), {
			op: 'add',
			index: 1,
			stage: { ...stage('a'), name: 'New' },
		});
		expect(order(run)).toEqual(['a', 'stage-4', 'stage-3']);
		expect(run.stageStatuses).toEqual({ a: 'running', 'stage-4': 'pending', 'stage-3': 'pending' });
	});

	it('moves a stage and keeps each status with its stage', () => {
		const { run } = apply(approveRun(waiting('a', 'b', 'c')), {
			op: 'move',
			stageId: 'c',
			index: 1,
		});
		expect(order(run)).toEqual(['a', 'c', 'b']);
		expect(run.stageStatuses).toEqual({ a: 'running', b: 'pending', c: 'pending' });
		expect(refusal(run, { op: 'move', stageId: 'c', index: 3 })).toContain('has 3 stages');
	});

	it('removes a stage with its status, but never the last one', () => {
		const { run } = apply(waiting('a', 'b'), { op: 'remove', stageId: 'a' });
		expect(order(run)).toEqual(['b']);
		expect(run.stageStatuses).toEqual({ b: 'pending' });
		expect(refusal(run, { op: 'remove', stageId: 'b' })).toContain('at least one stage');
	});

	it('refuses an agent that is not in the chat, and accepts one the plan already names', () => {
		const run = createRun({
			...waiting('a').plan,
			stages: [stage('a'), stage('b', 'Later')],
		});
		const give = (name: string) => ({ op: 'update', stageId: 'a', changes: { agents: [name] } });
		expect(refusal(run, give('Mallory'))).toBe(
			'Not in this chat: @Mallory. Participants: @Alice, @Bob.'
		);
		expect(apply(run, give('Later')).run.plan.stages[0].agents).toEqual(['Later']);
	});

	it('refuses an incomplete stage, a full plan, and input that is not an edit', () => {
		const run = waiting('a');
		expect(refusal(run, { op: 'update', stageId: 'a', changes: { instruction: ' ' } })).not.toBe(
			''
		);
		expect(refusal(run, { op: 'add', stage: { name: 'Only a name' } })).not.toBe('');
		const full = waiting(...Array.from({ length: MAX_WORKFLOW_STAGES }, (_, i) => `s${i}`));
		expect(refusal(full, { op: 'add', stage: stage('x') })).toContain('at most');
		for (const edit of [null, 'remove', { op: 'explode', stageId: 'a' }, { op: 'remove' }]) {
			expect(refusal(run, edit)).not.toBe('');
		}
	});
});
