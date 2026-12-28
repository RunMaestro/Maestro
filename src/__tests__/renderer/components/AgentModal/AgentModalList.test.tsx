/** Going back to an agent modal: an open one is shown, an ended one is reopened first. */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentModalList } from '../../../../renderer/components/AgentModal/AgentModalList';
import { useAgentModalStore } from '../../../../renderer/stores/agentModalStore';
import type { AgentModalRecord, AgentModalSummary } from '../../../../shared/agentModal';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

const open = {
	id: 'o',
	title: 'Pick a database',
	status: 'open',
	createdAt: 1,
} as AgentModalRecord;
const ended = {
	id: 'e',
	title: 'Release check',
	status: 'dismissed',
	createdAt: 1,
	settledAt: 2,
	asks: true,
} as AgentModalSummary;

const onClose = vi.fn();
const reopen = vi.fn();
const store = () => useAgentModalStore.getState();
const show = async () => {
	renderWithLayerStack(<AgentModalList theme={mockTheme} onClose={onClose} />);
	await screen.findByText('Release check');
};

beforeEach(() => {
	onClose.mockReset();
	reopen.mockReset().mockResolvedValue({ ...ended, status: 'open' });
	window.maestro.agentModals.recent = vi.fn().mockResolvedValue([ended]);
	window.maestro.agentModals.reopen = reopen;
	useAgentModalStore.setState({ modals: [open], activeId: null, shownIds: ['o'] });
});

describe('AgentModalList', () => {
	it('shows an open one with Enter, without reopening it', async () => {
		await show();
		expect(screen.getByText('Set aside')).toBeInTheDocument();
		fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Enter' });
		expect(store().activeId).toBe('o');
		expect(onClose).toHaveBeenCalled();
		expect(reopen).not.toHaveBeenCalled();
	});

	it('brings a dismissed one back and shows it', async () => {
		await show();
		fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowDown' });
		fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Enter' });
		await waitFor(() => expect(store().activeId).toBe('e'));
		expect(reopen).toHaveBeenCalledWith('e');
		expect(onClose).toHaveBeenCalled();
	});

	it('stays up when the modal is no longer kept', async () => {
		reopen.mockRejectedValue(new Error('No modal called "e"'));
		await show();
		fireEvent.click(screen.getByText('Release check'));
		await waitFor(() => expect(reopen).toHaveBeenCalled());
		expect(store().activeId).toBeNull();
		expect(onClose).not.toHaveBeenCalled();
	});
});
