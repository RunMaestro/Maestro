/**
 * Tests for the Verify Command field of the Goal-Driven tab.
 *
 * @file src/renderer/components/GoalVerifyCommandField.tsx
 */

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { GoalVerifyCommandField } from '../../../renderer/components/GoalVerifyCommandField';
import type { GoalVerifyResult } from '../../../shared/goalDriven/types';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';

const result = (overrides: Partial<GoalVerifyResult> = {}): GoalVerifyResult => ({
	command: 'npm test',
	status: 'failed',
	exitCode: 1,
	durationMs: 900,
	output: '1 failed',
	fingerprint: 'a',
	...overrides,
});

const sshConfig = { enabled: true, remoteId: 'r1' };
const agent = createMockSession({
	id: 's1',
	cwd: '/srv/app',
	customEnvVars: { CI: '1' },
	sessionSshRemoteConfig: sshConfig,
});

function Field({ initial = 'npm test' }: { initial?: string }) {
	const [value, setValue] = useState(initial);
	return (
		<GoalVerifyCommandField theme={mockTheme} agent={agent} value={value} onChange={setValue} />
	);
}

describe('GoalVerifyCommandField', () => {
	const run = vi.fn();
	const cancel = vi.fn();

	beforeEach(() => {
		run.mockReset().mockResolvedValue(result());
		cancel.mockReset().mockResolvedValue(true);
		Object.assign(window.maestro.autorun, { runVerifyCommand: run, cancelVerifyCommand: cancel });
	});
	afterEach(() => vi.clearAllMocks());

	const test = () => screen.getByRole('button', { name: 'Test' });
	const press = async () => {
		await act(async () => {
			fireEvent.click(test());
		});
	};

	it('is a single-line field marked optional, with the text the feature promises', () => {
		render(<Field initial="" />);
		expect(screen.getByLabelText('Verify Command').tagName).toBe('INPUT');
		expect(screen.getByText('(optional)')).toBeInTheDocument();
		expect(
			screen.getByText(
				'Maestro runs this when the agent says it is done. Exit code 0 ends the run. Anything else sends it back to work.'
			)
		).toBeInTheDocument();
		expect(test()).toBeDisabled();
	});

	it("runs the command as the agent would, on the agent's own host", async () => {
		render(<Field />);
		await press();
		expect(run).toHaveBeenCalledWith({
			id: expect.any(String),
			ownerAgentId: expect.any(String),
			command: 'npm test',
			toolType: 'claude-code',
			cwd: '/srv/app',
			customEnvVars: { CI: '1' },
			sshConfig,
		});
	});

	it('reports a failure as the expected result, with its output on request', async () => {
		render(<Field />);
		await press();
		expect(screen.getByRole('status')).toHaveTextContent('Fails now (exit 1), as expected.');
		expect(screen.queryByText('1 failed')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Show output' }));
		expect(screen.getByText('1 failed')).toBeInTheDocument();
	});

	it('warns that a check which already passes proves nothing', async () => {
		run.mockResolvedValue(result({ status: 'passed', exitCode: 0 }));
		render(<Field />);
		await press();
		expect(screen.getByRole('status')).toHaveTextContent('proves nothing about the work');
	});

	it('drops a result once the command changes', async () => {
		render(<Field />);
		await press();
		fireEvent.change(screen.getByLabelText('Verify Command'), { target: { value: 'npm t' } });
		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('cancels a running test from its button', async () => {
		run.mockReturnValue(new Promise(() => {}));
		render(<Field />);
		await press();
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));
		});
		expect(cancel).toHaveBeenCalledWith(run.mock.calls[0][0].id);
		expect(test()).toBeEnabled();
		expect(screen.queryByRole('status')).not.toBeInTheDocument();
	});

	it('cancels a running test when the dialog closes', async () => {
		run.mockReturnValue(new Promise(() => {}));
		const { unmount } = render(<Field />);
		await press();
		unmount();
		expect(cancel).toHaveBeenCalledTimes(1);
	});
});
