/** The header's way to the agent modals that wait. */
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { AgentModalPill } from '../../../../renderer/components/AgentModal/AgentModalPill';
import { useAgentModalStore } from '../../../../renderer/stores/agentModalStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import type { AgentModalRecord } from '../../../../shared/agentModal';
import { mockTheme } from '../../../helpers/mockTheme';

const modals = [{ id: 'a' }, { id: 'b' }] as AgentModalRecord[];

it('counts the modals that are not on screen, and opens the list', () => {
	useAgentModalStore.setState({ modals, activeId: 'a', shownIds: ['a'] });
	render(<AgentModalPill theme={mockTheme} />);
	fireEvent.click(screen.getByRole('button', { name: '1 agent modal waiting' }));
	expect(useModalStore.getState().modals.get('agentModals')?.open).toBe(true);
});

it('takes no room while none waits', () => {
	useAgentModalStore.setState({ modals: [modals[0]], activeId: 'a', shownIds: ['a'] });
	const { container } = render(<AgentModalPill theme={mockTheme} />);
	expect(container).toBeEmptyDOMElement();
});
