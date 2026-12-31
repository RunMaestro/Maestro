/** The Left Bar's way to the agent modals. */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { AgentModalButton } from '../../../../renderer/components/AgentModal/AgentModalButton';
import { useAgentModalStore } from '../../../../renderer/stores/agentModalStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import type { AgentModalRecord } from '../../../../shared/agentModal';
import { mockTheme } from '../../../helpers/mockTheme';

const modals = [{ id: 'a' }, { id: 'b' }] as AgentModalRecord[];
const listOpen = () => useModalStore.getState().modals.get('agentModals')?.open ?? false;

beforeEach(() => useModalStore.getState().closeModal('agentModals'));

it('counts the modals that are not on screen, and opens the list', () => {
	useAgentModalStore.setState({ modals, activeId: 'a', shownIds: ['a'] });
	render(<AgentModalButton theme={mockTheme} className="" />);
	fireEvent.click(screen.getByRole('button', { name: '1 agent modal waiting' }));
	expect(listOpen()).toBe(true);
});

it('draws nothing while none waits', () => {
	useAgentModalStore.setState({ modals: [modals[0]], activeId: 'a', shownIds: ['a'] });
	const { container } = render(<AgentModalButton theme={mockTheme} className="" />);
	expect(container).toBeEmptyDOMElement();
});
