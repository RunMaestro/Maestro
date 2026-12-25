import { describe, expect, it } from 'vitest';
import {
	draftLines,
	instructionsFor,
	readPianolaInstructions,
	STARTER_INSTRUCTIONS,
} from '../../../shared/pianola/turn/instructions';

describe('the words that apply to one agent', () => {
	const owners = new Map(
		[
			{ id: 'parent', groupId: 'g', parentSessionId: null },
			{ id: 'tree', groupId: null, parentSessionId: 'parent' },
			{ id: 'loner', groupId: null, parentSessionId: null },
		].map((owner) => [owner.id, owner])
	);
	const saved = {
		everywhere: 'All.',
		groups: { g: 'Group.' },
		agents: { parent: 'Parent.', tree: 'Tree.' },
	};

	it('puts the closest word last, and passes them on to a worktree', () => {
		expect(instructionsFor(saved, 'tree', owners)).toBe('All.\nGroup.\nParent.\nTree.');
		expect(instructionsFor(saved, 'loner', owners)).toBe('All.');
	});

	it('keeps an emptied text empty instead of bringing the starter back', () => {
		expect(instructionsFor({ ...saved, everywhere: '' }, 'loner', owners)).toBe('');
		expect(instructionsFor(readPianolaInstructions(null), 'loner', owners)).toBe(
			STARTER_INSTRUCTIONS
		);
	});
});

describe('lines drafted from the own answers', () => {
	const asked = (question: string, answer: string, kind: string, over = {}) =>
		({
			classification: { kind: 'question', risk: 'low', topic: question, confidence: 1 },
			decision: { action: 'auto_answer', answer, matchedRuleId: null, reason: '' },
			lifecycle: { source: { kind } },
			dryRun: false,
			...over,
		}) as never;

	it('offers what the person said, latest first of each question, and nothing risky or by others', () => {
		const lines = draftLines(
			[
				asked('Which port?', '8080', 'human'),
				asked('Which port?', '9000', 'human'),
				asked('Tabs?', 'Yes', 'rule'),
				asked('Drop the table?', 'Yes', 'human', {
					classification: { kind: 'question', risk: 'high', topic: 'Drop the table?' },
				}),
				asked('Logo?', 'x', 'manager', {
					drive: { outcome: 'send', decided: 'Red or green?', changed: 'Red' },
				}),
			],
			''
		);
		expect(lines).toEqual(['When asked "Which port?": 9000', 'When asked "Red or green?": Red']);
		expect(draftLines([asked('Which port?', '9000', 'human')], lines[0])).toEqual([]);
	});
});
