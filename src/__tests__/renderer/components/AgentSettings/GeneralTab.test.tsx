/**
 * @fileoverview Tests for GeneralTab, the agent settings panel for name,
 * group, working directory, additional directories and the two messages.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import {
	GeneralTab,
	type GeneralTabProps,
} from '../../../../renderer/components/AgentSettings/GeneralTab';
import { AUTO_DRIVE_DEFAULT_INSTRUCTIONS } from '../../../../shared/autoDrive';
import { createMockTheme } from '../../../helpers/mockTheme';

function createProps(overrides: Partial<GeneralTabProps> = {}): GeneralTabProps {
	return {
		theme: createMockTheme(),
		idPrefix: 'edit-agent',
		name: 'Builder',
		onNameChange: vi.fn(),
		nameInputId: 'edit-agent-name-input',
		workingDirectory: <div data-testid="working-dir-slot" />,
		additionalDirectories: { directories: [], onChange: vi.fn() },
		newSessionMessage: 'first',
		onNewSessionMessageChange: vi.fn(),
		nudgeMessage: 'always',
		onNudgeMessageChange: vi.fn(),
		autoDrive: { enabled: false, instructions: '' },
		onAutoDriveChange: vi.fn(),
		...overrides,
	};
}

describe('GeneralTab', () => {
	it('is the general tabpanel, labelled by its tab', () => {
		render(<GeneralTab {...createProps()} />);
		const panel = screen.getByRole('tabpanel');
		expect(panel).toHaveAttribute('id', 'edit-agent-tabpanel-general');
		expect(panel).toHaveAttribute('aria-labelledby', 'edit-agent-tab-general');
	});

	it('edits the name and shows its error', () => {
		const onNameChange = vi.fn();
		render(<GeneralTab {...createProps({ onNameChange, nameError: 'Name is taken' })} />);

		fireEvent.change(screen.getByDisplayValue('Builder'), { target: { value: 'Planner' } });
		expect(onNameChange).toHaveBeenCalledWith('Planner');
		expect(screen.getByText('Name is taken')).toBeInTheDocument();
	});

	it('renders the group, working directory and remote path slots', () => {
		render(
			<GeneralTab
				{...createProps({
					groupPicker: <div data-testid="group-slot" />,
					remotePathStatus: <div data-testid="remote-path-slot" />,
					extra: <div data-testid="extra-slot" />,
				})}
			/>
		);
		expect(screen.getByTestId('group-slot')).toBeInTheDocument();
		expect(screen.getByTestId('working-dir-slot')).toBeInTheDocument();
		expect(screen.getByTestId('remote-path-slot')).toBeInTheDocument();
		expect(screen.getByTestId('extra-slot')).toBeInTheDocument();
	});

	it('grays out the Auto Drive text and model while it is off, and fills in an example when it goes on', () => {
		const onAutoDriveChange = vi.fn();
		render(<GeneralTab {...createProps({ onAutoDriveChange })} />);
		const field = within(screen.getByTestId('auto-drive-field'));
		expect(field.getByRole('textbox')).toBeDisabled();
		expect(field.getByLabelText('Auto Drive model')).toBeDisabled();
		expect(field.getByRole('option')).toHaveTextContent(/^Default \(Housekeeping/);

		fireEvent.click(field.getByRole('switch', { name: 'Auto Drive' }));
		expect(onAutoDriveChange).toHaveBeenLastCalledWith({
			enabled: true,
			instructions: AUTO_DRIVE_DEFAULT_INSTRUCTIONS,
		});
	});

	it('edits Auto Drive and its model while it is on', async () => {
		const onAutoDriveChange = vi.fn();
		const on = { enabled: true, instructions: 'Say yes' };
		const { rerender } = render(
			<GeneralTab {...createProps({ onAutoDriveChange, autoDrive: on })} />
		);
		const field = within(screen.getByTestId('auto-drive-field'));
		fireEvent.change(field.getByRole('textbox'), { target: { value: 'Say no' } });
		expect(onAutoDriveChange).toHaveBeenLastCalledWith({ ...on, instructions: 'Say no' });

		const model = await screen.findByLabelText('Auto Drive model');
		expect(model).toHaveValue('');
		const options = within(model).getAllByRole('option');
		expect(options[0]).toHaveTextContent(/^Default \(Housekeeping/);
		expect(options.map((option) => option.getAttribute('value'))).not.toContain('off');
		fireEvent.change(model, { target: { value: 'agent-model' } });
		expect(onAutoDriveChange).toHaveBeenLastCalledWith({ ...on, model: 'agent-model' });

		const mapped = { ...on, model: 'agent-model' };
		rerender(<GeneralTab {...createProps({ onAutoDriveChange, autoDrive: mapped })} />);
		fireEvent.change(screen.getByLabelText('Auto Drive model'), { target: { value: '' } });
		expect(onAutoDriveChange).toHaveBeenLastCalledWith(on);

		fireEvent.click(field.getByRole('switch', { name: 'Auto Drive' }));
		expect(onAutoDriveChange).toHaveBeenLastCalledWith({ ...mapped, enabled: false });
	});

	it('renders the additional directories and both messages', () => {
		const onNewSessionMessageChange = vi.fn();
		const onNudgeMessageChange = vi.fn();
		render(<GeneralTab {...createProps({ onNewSessionMessageChange, onNudgeMessageChange })} />);

		expect(screen.getByText('Add Directory')).toBeInTheDocument();
		expect(screen.getByText('New Session Message')).toBeInTheDocument();
		expect(screen.getByText('Nudge Message')).toBeInTheDocument();

		fireEvent.change(screen.getByDisplayValue('first'), { target: { value: 'hello' } });
		expect(onNewSessionMessageChange).toHaveBeenCalledWith('hello');
		fireEvent.change(screen.getByDisplayValue('always'), { target: { value: 'be brief' } });
		expect(onNudgeMessageChange).toHaveBeenCalledWith('be brief');
	});

	it('draws no name field for a form that names no agent', () => {
		const {
			name: _name,
			onNameChange: _onNameChange,
			nameInputId: _nameInputId,
			...unnamed
		} = createProps();
		render(<GeneralTab {...unnamed} lead={<div data-testid="lead-slot" />} />);

		expect(screen.queryByText('Agent Name')).not.toBeInTheDocument();
		expect(screen.queryByDisplayValue('Builder')).not.toBeInTheDocument();
		// The rest of the tab is still there, with the lead slot first, where the
		// name was. The "Runs on" chip lives in the modal title bar, not here.
		expect(screen.getByRole('tabpanel').firstElementChild).toBe(screen.getByTestId('lead-slot'));
		expect(screen.queryByTestId('edit-agent-runs-on')).not.toBeInTheDocument();
		expect(screen.getByTestId('working-dir-slot')).toBeInTheDocument();
		expect(screen.getByText('Nudge Message')).toBeInTheDocument();
	});
});
