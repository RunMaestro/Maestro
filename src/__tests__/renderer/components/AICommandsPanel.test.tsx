import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AICommandsPanel } from '../../../renderer/components/AICommandsPanel';
import type { CustomAICommand } from '../../../renderer/types';
import { mockTheme } from '../../helpers/mockTheme';

function renderPanel(command: Partial<CustomAICommand> & { id: string }) {
	const setCustomAICommands = vi.fn();
	render(
		<AICommandsPanel
			theme={mockTheme}
			customAICommands={[
				{ command: `/${command.id}`, description: 'A command', prompt: 'Do it', ...command },
			]}
			setCustomAICommands={setCustomAICommands}
		/>
	);
	return { setCustomAICommands };
}

const pill = (id: string, axis: 'tier' | 'effort') =>
	screen.getByTestId(`ai-command-levels-${id}-${axis}`);

describe('AICommandsPanel levels in the collapsed list', () => {
	it('shows Agent on both axes, with no fill, for a command that sets no level', () => {
		renderPanel({ id: 'perf' });

		expect(pill('perf', 'tier')).toHaveTextContent('Tier Agent');
		expect(pill('perf', 'effort')).toHaveTextContent('Effort Agent');
		expect(pill('perf', 'tier').style.backgroundColor).toBe('');
		expect(pill('perf', 'effort').style.backgroundColor).toBe('');
	});

	it('fills only the axis that sets a level', () => {
		renderPanel({ id: 'assess', tier: 'high', effort: 'default' });

		expect(pill('assess', 'tier')).toHaveTextContent('Tier High');
		expect(pill('assess', 'tier').style.backgroundColor).not.toBe('');
		expect(pill('assess', 'effort')).toHaveTextContent('Effort Agent');
		expect(pill('assess', 'effort').style.backgroundColor).toBe('');
	});

	it("shows Maestro's own level for an axis a built-in leaves absent, and Agent for one set to it", () => {
		renderPanel({ id: 'commit', isBuiltIn: true, effort: 'default' });

		expect(pill('commit', 'tier')).toHaveTextContent('Tier Low');
		expect(pill('commit', 'effort')).toHaveTextContent('Effort Agent');
	});

	it("does not give a user's own command a built-in level through its id", () => {
		renderPanel({ id: 'commit' });

		expect(pill('commit', 'tier')).toHaveTextContent('Tier Agent');
	});

	it('saves the level the row showed when a built-in is edited without touching it', () => {
		const { setCustomAICommands } = renderPanel({ id: 'commit', isBuiltIn: true });

		fireEvent.click(screen.getByText('/commit'));
		fireEvent.click(screen.getByTitle('Edit command'));
		fireEvent.click(screen.getByText('Save'));

		expect(setCustomAICommands).toHaveBeenCalledWith([
			expect.objectContaining({ id: 'commit', tier: 'low', effort: 'low' }),
		]);
	});
});
