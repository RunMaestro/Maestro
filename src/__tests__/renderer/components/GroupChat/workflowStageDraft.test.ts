import { describe, expect, it } from 'vitest';
import {
	draftFromStage,
	draftProblem,
	draftToFields,
	isDraftChanged,
} from '../../../../renderer/components/GroupChat/workflowStageDraft';

const stage = {
	id: 'a',
	name: 'Review',
	agents: ['Alice'],
	mode: 'serial' as const,
	instruction: 'Review it',
	expects: 'Notes',
};

describe('workflow stage draft', () => {
	it('sends only what changed, so another client’s edit to the rest survives', () => {
		const initial = draftFromStage(stage);
		expect(isDraftChanged(initial, { ...initial, name: ' Review ' })).toBe(false);
		expect(draftToFields({ ...initial, expects: ' ' }, initial)).toEqual({ expects: null });
	});

	it('keeps an Auto Run stage an Auto Run stage when its agent changes', () => {
		const initial = draftFromStage({
			...stage,
			agents: [],
			autoRun: { participantName: 'Alice', filename: 'plan.md' },
		});
		expect(draftToFields({ ...initial, agents: ['Bob'] }, initial)).toEqual({
			autoRun: { participantName: 'Bob', filename: 'plan.md' },
		});
	});

	it('names what a new stage still needs', () => {
		const empty = draftFromStage(null);
		expect(draftProblem(empty)).toContain('name');
		expect(draftProblem({ ...empty, name: 'X' })).toContain('agent');
		expect(draftProblem({ ...empty, name: 'X', agents: ['Bob'] })).toContain('instruction');
		expect(draftProblem(draftFromStage(stage))).toBeNull();
	});
});
