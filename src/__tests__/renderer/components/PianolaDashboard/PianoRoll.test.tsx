import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PianoRoll } from '../../../../renderer/components/PianolaDashboard/PianoRoll';
import { decision } from './fixtures';

describe('PianoRoll', () => {
	it('omits rendering when there are no decisions', () => {
		const { container } = render(<PianoRoll decisions={[]} variant="compact" />);
		expect(container.firstChild).toBeNull();
	});

	it('renders compact decision roll in header and opens history on click', () => {
		const now = Date.now();
		const onOpenHistory = vi.fn();
		const records = [
			decision('a1', 'Run tests', {
				timestamp: new Date(now - 60_000).toISOString(),
				decision: { action: 'auto_answer', matchedRuleId: null, answer: 'Yes', reason: 'ok' },
				dispatched: true,
			}),
			decision('a2', 'Drop table', {
				timestamp: new Date(now - 30_000).toISOString(),
				decision: { action: 'escalate', matchedRuleId: null, reason: 'high risk' },
			}),
		];
		render(<PianoRoll decisions={records} variant="compact" onOpenHistory={onOpenHistory} />);
		const btn = screen.getByRole('button', { name: /Decision roll: 2 recent decisions/i });
		expect(btn).toHaveTextContent('2 / 24h');
		fireEvent.click(btn);
		expect(onOpenHistory).toHaveBeenCalledTimes(1);
	});

	it('renders full decision roll in History and toggles outcome filter pills', () => {
		const onSelectFilter = vi.fn();
		const records = [
			decision('a1', 'Commit locally', {
				decision: { action: 'auto_answer', matchedRuleId: null, answer: 'Yes', reason: 'ok' },
				dispatched: true,
			}),
			decision('a2', 'Deploy migration', {
				decision: { action: 'escalate', matchedRuleId: null, reason: 'risky' },
			}),
		];
		render(
			<PianoRoll
				decisions={records}
				variant="full"
				activeFilter="all"
				onSelectFilter={onSelectFilter}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: /1 handled/i }));
		expect(onSelectFilter).toHaveBeenCalledWith('answered');
		fireEvent.click(screen.getByRole('button', { name: /1 asked you/i }));
		expect(onSelectFilter).toHaveBeenCalledWith('yours');
	});
});
