import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PresetChips } from '../../../../renderer/components/PianolaDashboard/Instructions';
import {
	PIANOLA_INSTRUCTION_PRESETS,
	STARTER_INSTRUCTIONS,
} from '../../../../shared/pianola/turn/instructions';

describe('PresetChips', () => {
	it('marks the active preset and calls onSelect with the chosen preset text', () => {
		const onSelect = vi.fn();
		render(<PresetChips value={STARTER_INSTRUCTIONS} onSelect={onSelect} />);

		const balanced = screen.getByRole('button', { name: 'Balanced default' });
		const overnight = screen.getByRole('button', { name: 'Autonomous PR merge' });
		expect(balanced).toHaveAttribute('aria-pressed', 'true');
		expect(overnight).toHaveAttribute('aria-pressed', 'false');

		fireEvent.click(overnight);
		expect(onSelect).toHaveBeenCalledWith(
			PIANOLA_INSTRUCTION_PRESETS.find((p) => p.id === 'overnight')!.text
		);
	});
});
