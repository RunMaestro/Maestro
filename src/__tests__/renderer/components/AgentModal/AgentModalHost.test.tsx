/** When a waiting agent modal raises a notice, and when only the Left Bar count holds it. */
import { act } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentModalHost } from '../../../../renderer/components/AgentModal/AgentModalHost';
import {
	selectWaitingAgentModals,
	useAgentModalStore,
} from '../../../../renderer/stores/agentModalStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import type { AgentModalRecord } from '../../../../shared/agentModal';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

const modal = (id: string): AgentModalRecord => ({
	id,
	title: `Modal ${id}`,
	mode: 'blocks',
	blocks: [{ kind: 'markdown', text: 'hi' }],
	size: 'md',
	actions: [{ id: 'done', label: 'Done', tone: 'primary' }],
	background: true,
	createdAt: 1,
	updatedAt: 1,
	status: 'open',
});
const store = () => useAgentModalStore.getState();
const notices = () => useNotificationStore.getState().toasts.map((toast) => toast.message);
const settle = () => act(() => vi.advanceTimersByTimeAsync(1000));

let push: (modals: AgentModalRecord[]) => void;

beforeEach(async () => {
	vi.useFakeTimers();
	useAgentModalStore.setState({
		modals: [],
		activeId: null,
		shownIds: [],
		noticeDismissedIds: [],
	});
	useNotificationStore.setState({ toasts: [] });
	const api = window.maestro.agentModals;
	vi.mocked(api.list).mockResolvedValue([]);
	vi.mocked(api.onChanged).mockImplementation((callback) => {
		push = callback;
		return () => {};
	});
	renderWithLayerStack(<AgentModalHost theme={mockTheme} />);
	await settle();
});
afterEach(() => vi.useRealTimers());

it('announces a new modal, and not one the user set aside', async () => {
	act(() => push([modal('a')]));
	await settle();
	expect(notices()).toEqual(['Modal a. Click to open it.']);
	act(() => store().show('a'));
	expect(notices()).toEqual([]);
	act(() => store().setAside());
	await settle();
	expect(notices()).toEqual([]);
	expect(selectWaitingAgentModals(store())).toHaveLength(1);
});

it('brings back a notice the user never dismissed, and not one they did', async () => {
	act(() => push([modal('a'), modal('b'), modal('c')]));
	await settle();
	const { toasts, removeToast } = useNotificationStore.getState();
	act(() => removeToast(toasts[1].id));
	act(() => store().show('a'));
	act(() => store().setAside());
	await settle();
	expect(notices()).toEqual(['Modal c. Click to open it.']);
});

it('announces a new modal that reuses the id of an ended one', async () => {
	act(() => push([modal('a')]));
	await settle();
	act(() => useNotificationStore.setState({ toasts: [] }));
	act(() => push([]));
	act(() => push([modal('a')]));
	await settle();
	expect(notices()).toHaveLength(1);
});
