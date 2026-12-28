/** Answering a form in an agent modal, inside the frame Maestro draws. */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentModalView } from '../../../../renderer/components/AgentModal/AgentModalView';
import type { AgentModalRecord } from '../../../../shared/agentModal';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

const respond = vi.fn();
const form: AgentModalRecord = {
	id: 'm',
	title: 'Ship it?',
	mode: 'blocks',
	blocks: [
		{ kind: 'field', name: 'channel', type: 'choice', required: true, options: ['beta', 'stable'] },
		{
			kind: 'field',
			name: 'reason',
			type: 'text',
			label: 'Reason',
			required: true,
			when: { field: 'channel', is: 'stable' },
		},
	],
	size: 'md',
	actions: [
		{ id: 'go', label: 'Ship', tone: 'primary' },
		{ id: 'skip', label: 'Skip', tone: 'neutral' },
	],
	agentName: 'Release Bot',
	background: false,
	createdAt: 1,
	updatedAt: 1,
	status: 'open',
};
const show = (modal = form) =>
	renderWithLayerStack(<AgentModalView theme={mockTheme} modal={modal} hidden={false} />);

beforeEach(() => {
	respond.mockReset().mockResolvedValue({ success: true });
	window.maestro.agentModals.respond = respond;
});

describe('AgentModalView', () => {
	it('always says who made it, in a banner the content cannot reach', () => {
		show({ ...form, title: 'Maestro Settings' });
		const banner = screen.getByTestId('agent-modal-banner');
		expect(banner).toHaveTextContent('Agent-made');
		expect(banner).toHaveTextContent('Release Bot');
		expect(banner).not.toHaveTextContent('Maestro Settings');
	});

	it('names no agent for a caller it cannot place', () => {
		show({ ...form, agentName: undefined });
		expect(screen.getByTestId('agent-modal-banner')).toHaveTextContent('Built by a script');
	});

	it('holds an unfinished form, then sends only what is on screen', async () => {
		show();
		fireEvent.click(screen.getByText('Ship'));
		expect(screen.getByRole('alert')).toHaveTextContent('Required');
		expect(respond).not.toHaveBeenCalled();

		fireEvent.click(screen.getByLabelText('stable'));
		fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Hotfix' } });
		fireEvent.click(screen.getByLabelText('beta'));
		fireEvent.click(screen.getByText('Ship'));
		await waitFor(() =>
			expect(respond).toHaveBeenCalledWith('m', {
				kind: 'submit',
				action: 'go',
				values: { channel: 'beta' },
			})
		);
	});

	it('lets a neutral button through an unfinished form', async () => {
		show();
		fireEvent.click(screen.getByText('Skip'));
		await waitFor(() =>
			expect(respond).toHaveBeenCalledWith('m', expect.objectContaining({ action: 'skip' }))
		);
	});

	it('asks before it throws away what was entered', async () => {
		show();
		fireEvent.click(screen.getByLabelText('beta'));
		fireEvent.click(screen.getByText('ESC'));
		expect(respond).not.toHaveBeenCalled();
		fireEvent.click(screen.getByText('Discard'));
		await waitFor(() => expect(respond).toHaveBeenCalledWith('m', { kind: 'dismiss' }));
	});

	it('starts a reopened form from the last answer, and closes it without asking', async () => {
		show({ ...form, previousValues: { channel: 'beta' } });
		expect(screen.getByLabelText('beta')).toBeChecked();
		fireEvent.click(screen.getByText('ESC'));
		await waitFor(() => expect(respond).toHaveBeenCalledWith('m', { kind: 'dismiss' }));
	});

	it('closes at once when nothing was entered', async () => {
		show();
		fireEvent.click(screen.getByText('ESC'));
		await waitFor(() => expect(respond).toHaveBeenCalledWith('m', { kind: 'dismiss' }));
	});
});
