import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AllowsNote } from '../../../../renderer/components/PianolaDashboard/Instructions';
import {
	NO_INSTRUCTIONS,
	STARTER_INSTRUCTIONS,
	type PianolaInstructions,
} from '../../../../shared/pianola/turn/instructions';

const note = (words: string, over: Partial<Parameters<typeof AllowsNote>[0]> = {}) => {
	const instructions: PianolaInstructions = {
		...NO_INSTRUCTIONS,
		readings: {
			'Merge when green.': {
				allows: [
					{ what: 'Merge pull requests', quote: 'Merge when green', condition: 'when it is green' },
				],
				asks: [],
			},
			'Be brief.': { allows: [], asks: [] },
		},
	};
	const { container, unmount } = render(
		<AllowsNote
			instructions={instructions}
			checking={false}
			words={words}
			saved={words}
			{...over}
		/>
	);
	const text = container.textContent;
	unmount();
	return text;
};

describe('what the words in the box allow', () => {
	it('names each step with its condition and the words that allow it', () => {
		expect(note('Merge when green.')).toMatch(
			/^Allowed by these wordsMerge pull requests, when it is greenMerge when green/
		);
		expect(note(STARTER_INSTRUCTIONS, { saved: null })).toMatch(
			/^Allowed by these wordsPush feature branches[^]*Asks you beforeAnything that cannot be undone/
		);
	});

	it('says that a loose sentence allows a lot, once and not for every agent', () => {
		expect(note('Merge when green.')).toMatch(/A loose sentence allows a lot/);
		expect(note('Merge when green.', { quiet: true })).not.toMatch(/loose sentence/);
		expect(note('Be brief.')).toMatch(/^Nothing here allows a step that cannot be undone/);
		expect(note('Be brief.', { quiet: true })).toBe('');
	});

	it('claims nothing about a text that nobody has read', () => {
		expect(note('Ship it all', { saved: 'Be brief.' })).toMatch(/^Once you save this/);
		expect(note('Not read', { checking: true })).toMatch(/^Reading/);
		expect(note('Not read')).toMatch(/goes by your words all the same/);
	});

	it('is announced when it changes', () => {
		render(<AllowsNote instructions={NO_INSTRUCTIONS} checking={false} words="x" saved="y" />);
		expect(screen.getByRole('status')).toBeTruthy();
	});
});
