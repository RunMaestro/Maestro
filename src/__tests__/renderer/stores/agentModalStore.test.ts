/** Which agent modal is on screen, and which one may come up by itself. */
import { beforeEach, describe, expect, it } from 'vitest';
import {
	selectNextAgentModal,
	selectWaitingAgentModals,
	useAgentModalStore,
} from '../../../renderer/stores/agentModalStore';
import type { AgentModalRecord } from '../../../shared/agentModal';

const modal = (id: string, background = false) => ({ id, background }) as AgentModalRecord;
const store = () => useAgentModalStore.getState();

beforeEach(() =>
	useAgentModalStore.setState({ modals: [], activeId: null, shownIds: [], noticeDismissedIds: [] })
);

describe('agentModalStore', () => {
	it('brings up the oldest one, never a background one, and one at a time', () => {
		store().setModals([modal('quiet', true), modal('a'), modal('b')]);
		expect(selectNextAgentModal(store())?.id).toBe('a');
		store().show('a');
		expect(selectNextAgentModal(store())).toBeUndefined();
		expect(selectWaitingAgentModals(store()).map((m) => m.id)).toEqual(['quiet', 'b']);
	});

	it('leaves a modal the user set aside mounted, and does not bring it back', () => {
		store().setModals([modal('a')]);
		store().show('a');
		store().setAside();
		expect(store().shownIds).toEqual(['a']);
		expect(selectNextAgentModal(store())).toBeUndefined();
		expect(selectWaitingAgentModals(store()).map((m) => m.id)).toEqual(['a']);
	});

	it('takes a settled modal off the screen, and lets its id come up again later', () => {
		store().setModals([modal('a')]);
		store().show('a');
		store().setModals([]);
		expect(store()).toMatchObject({ activeId: null, shownIds: [] });
		store().setModals([modal('a')]);
		expect(selectNextAgentModal(store())?.id).toBe('a');
	});

	it('shows a reopened modal before the new list arrives, and only once after', () => {
		store().setModals([modal('a')]);
		store().reveal(modal('b', true));
		expect(store().activeId).toBe('b');
		store().setModals([modal('a'), modal('b', true)]);
		expect(store()).toMatchObject({ activeId: 'b', shownIds: ['b'] });
		store().reveal(modal('a'));
		expect(store().modals).toHaveLength(2);
	});

	it('ignores an id that is not open', () => {
		store().show('ghost');
		expect(store().activeId).toBeNull();
	});
});
