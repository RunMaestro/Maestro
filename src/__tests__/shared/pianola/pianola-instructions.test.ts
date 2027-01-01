import { describe, expect, it } from 'vitest';
import {
	draftLines,
	findInstructionPreset,
	instructionsFor,
	NO_INSTRUCTIONS,
	parseTextReading,
	PIANOLA_INSTRUCTION_PRESETS,
	readPianolaInstructions,
	readingOf,
	STARTER_INSTRUCTIONS,
	unreadTexts,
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

describe('what a saved text allows, as it is shown beside it', () => {
	const text = 'Merge when the checks pass.\nAsk me before you publish.';
	const raw = {
		allows: [
			{ what: 'Merge', quote: 'merge when the  checks pass', condition: 'when the checks pass' },
			{ what: 'Publish', quote: 'publish whenever you like', condition: '' },
		],
		asks: [{ what: 'Publish', quote: 'Ask me before you publish', condition: '' }],
	};

	it('shows nothing that it cannot quote from the text', () => {
		expect(parseTextReading(`Here: ${JSON.stringify(raw)}`, text)).toEqual({
			allows: [
				{ what: 'Merge', quote: 'merge when the checks pass', condition: 'when the checks pass' },
			],
			asks: [{ what: 'Publish', quote: 'Ask me before you publish' }],
		});
		expect(parseTextReading('{"allows":[]}', text)).toBeNull();
		expect(parseTextReading('no', text)).toBeNull();
	});

	it('is kept under the exact text, and the starter text needs no model', () => {
		const saved = readPianolaInstructions({
			everywhere: text,
			agents: { a: 'Other.' },
			readings: { [text]: raw },
		});
		expect(readingOf(saved, text)?.allows).toHaveLength(1);
		expect(unreadTexts(saved)).toEqual(['Other.']);
		const quotes = readingOf(saved, STARTER_INSTRUCTIONS)!;
		for (const { quote } of [...quotes.allows, ...quotes.asks])
			expect(STARTER_INSTRUCTIONS.split('\n')).toContain(quote);
	});

	it('ships built-in instruction presets with valid verbatim readings and case-insensitive lookup', () => {
		expect(PIANOLA_INSTRUCTION_PRESETS.map((p) => p.id)).toEqual([
			'ship-it',
			'balanced',
			'overnight',
			'cautious',
			'read-only',
		]);
		for (const preset of PIANOLA_INSTRUCTION_PRESETS) {
			expect(findInstructionPreset(preset.id.toUpperCase())).toEqual(preset);
			const reading = readingOf(NO_INSTRUCTIONS, preset.text);
			expect(reading).toEqual(preset.reading);
			for (const { quote } of [...preset.reading.allows, ...preset.reading.asks]) {
				expect(preset.text.split('\n')).toContain(quote);
			}
		}
		expect(findInstructionPreset('does-not-exist')).toBeUndefined();
	});
});
