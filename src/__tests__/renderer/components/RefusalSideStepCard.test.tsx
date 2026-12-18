import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RefusalSideStepCard } from '../../../renderer/components/RefusalSideStepCard';
import type { LogEntry } from '../../../renderer/types';
import { mockTheme } from '../../helpers/mockTheme';

const entry = (refusalSideStep?: LogEntry['refusalSideStep']): LogEntry => ({
	id: 'log-1',
	timestamp: 0,
	source: 'system',
	text: '',
	refusalSideStep,
});

describe('RefusalSideStepCard', () => {
	it('says who refused, why, and who was asked instead', () => {
		render(
			<RefusalSideStepCard
				log={entry({
					fromModel: 'Opus 5.5',
					toModel: 'Codex',
					category: 'reasoning_extraction',
					explanation: 'Flagged.',
				})}
				theme={mockTheme}
			/>
		);
		const card = screen.getByTestId('refusal-side-step-card');
		expect(card).toHaveTextContent('Asked Codex instead');
		expect(card).toHaveTextContent('Opus 5.5 refused this message (reasoning extraction).');
		expect(card).toHaveAttribute('title', 'Flagged.');
	});

	it('still reads as a sentence when the provider named no model or category', () => {
		render(<RefusalSideStepCard log={entry({ toModel: 'Codex' })} theme={mockTheme} />);
		expect(screen.getByTestId('refusal-side-step-card')).toHaveTextContent(
			'The model refused this message.'
		);
	});
});
