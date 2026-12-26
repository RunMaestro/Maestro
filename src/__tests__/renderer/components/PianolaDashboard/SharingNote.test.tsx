import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SharingNote } from '../../../../renderer/components/PianolaDashboard/Instructions';
import {
	NO_INSTRUCTIONS,
	STARTER_INSTRUCTIONS,
	type PianolaInstructions,
} from '../../../../shared/pianola/turn/instructions';

const note = (words: string, over: Partial<Parameters<typeof SharingNote>[0]> = {}) => {
	const instructions: PianolaInstructions = {
		...NO_INSTRUCTIONS,
		sharing: {
			'Ship it': { allows: 'yes', quote: 'Ship it' },
			'Ask me first.': { allows: 'no', quote: 'Ask me first' },
			'Be brief.': { allows: 'silent', quote: '' },
		},
	};
	const { container, unmount } = render(
		<SharingNote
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

describe('what the words about pushing mean', () => {
	it('says in plain words what a saved text allows, and which words decide it', () => {
		expect(note('Ship it')).toMatch(/^Pianola may push feature branches/);
		expect(note('Ask me first.')).toMatch(
			/may not push, because you wrote: \u201cAsk me first\u201d/
		);
		expect(note('Be brief.')).toMatch(/^Nothing here is about pushing/);
		expect(note('Be brief.', { quiet: true })).toBe('');
	});

	it('promises nothing before a text was saved and read', () => {
		expect(note(STARTER_INSTRUCTIONS, { saved: null })).toMatch(/^With these words/);
		expect(note('Push it all', { saved: 'Ship it' })).toMatch(/^Once you save this/);
		expect(note('Not read', { checking: true })).toMatch(/^Reading/);
		expect(note('Not read')).toMatch(/every push comes to you/);
	});

	it('is announced when it changes', () => {
		render(<SharingNote instructions={NO_INSTRUCTIONS} checking={false} words="x" saved="y" />);
		expect(screen.getByRole('status')).toBeTruthy();
	});
});
