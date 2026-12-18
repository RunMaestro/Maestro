import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CodeRunButton } from '../../../../renderer/components/CodeFence/CodeRunButton';
import { mockTheme } from '../../../helpers/mockTheme';

it('opens an interactive terminal through its own button and preserves both Run gestures', () => {
	const command = 'sudo apt install ./fixture.deb';
	const onRun = vi.fn();
	render(<CodeRunButton command={command} theme={mockTheme} onRun={onRun} />);

	fireEvent.click(screen.getByRole('button', { name: 'Run in terminal: ' + command }));
	fireEvent.click(screen.getByRole('button', { name: 'Run command: ' + command }));
	fireEvent.click(screen.getByRole('button', { name: 'Run command: ' + command }), {
		altKey: true,
	});

	expect(onRun.mock.calls).toEqual([
		[command, 'terminal'],
		[command, 'run'],
		[command, 'prefill'],
	]);
});
