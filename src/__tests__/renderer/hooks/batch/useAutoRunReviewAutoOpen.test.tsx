/**
 * useAutoRunReviewAutoOpen - a finished run's review opens by itself only on
 * the agent that ran it.
 *
 * Pinned: a run of another agent waits while the user is elsewhere and opens
 * once they switch to that agent; nothing opens over the programme already on
 * screen, and the waiting review opens when it closes. With the setting off,
 * nothing opens and no agent is left waiting, even when it goes off later.
 */

import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetStore } from '../../../helpers/resetStores';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';

const openPendingAutoRunReview = vi.fn((_sessionId: string) => true);
vi.mock('../../../../renderer/services/autoRunProgramme', () => ({
	stopWaitingAutoRunReviews: () => useAutoRunReviewStore.getState().clearAllPending(),
	openPendingAutoRunReview: (sessionId: string) => openPendingAutoRunReview(sessionId),
}));

import { useAutoRunReviewAutoOpen } from '../../../../renderer/hooks/batch/useAutoRunReviewAutoOpen';
import { useAutoRunReviewStore } from '../../../../renderer/stores/autoRunReviewStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

const wrapper = ({ children }: { children: ReactNode }) => (
	<LayerStackProvider>{children}</LayerStackProvider>
);

/** A run of `sessionId` finished and waits to open by itself. */
function finished(sessionId: string, entryId: string) {
	const store = useAutoRunReviewStore.getState();
	store.enqueue({ entryId, sessionId, finishedAt: 100 });
	store.markPending(sessionId, entryId);
}

beforeEach(() => {
	openPendingAutoRunReview.mockClear();
	resetStore(useAutoRunReviewStore);
	resetStore(useModalStore);
	useSessionStore.setState({ activeSessionId: 'agent-1' });
	useSettingsStore.setState({ autoRunProgrammeAutoOpen: true });
});

describe('useAutoRunReviewAutoOpen', () => {
	it("leaves another agent's run waiting until the user switches to that agent", () => {
		finished('agent-2', 'run-b');
		renderHook(() => useAutoRunReviewAutoOpen(), { wrapper });
		expect(openPendingAutoRunReview).not.toHaveBeenCalled();

		act(() => useSessionStore.setState({ activeSessionId: 'agent-2' }));
		expect(openPendingAutoRunReview).toHaveBeenCalledTimes(1);
		expect(openPendingAutoRunReview).toHaveBeenCalledWith('agent-2');
	});

	it('opens a run of the active agent at once when the user is free', () => {
		finished('agent-1', 'run-a');
		renderHook(() => useAutoRunReviewAutoOpen(), { wrapper });
		expect(openPendingAutoRunReview).toHaveBeenCalledWith('agent-1');
	});

	it('waits while the programme is already on screen, and opens when it closes', () => {
		act(() => useModalStore.getState().openModal('autoRunProgramme'));
		finished('agent-1', 'run-a');
		renderHook(() => useAutoRunReviewAutoOpen(), { wrapper });
		expect(openPendingAutoRunReview).not.toHaveBeenCalled();

		act(() => useModalStore.getState().closeModal('autoRunProgramme'));
		expect(openPendingAutoRunReview).toHaveBeenCalledWith('agent-1');
	});

	it('stops every waiting review when the setting goes off, and turning it on opens no old run', () => {
		finished('agent-2', 'run-b');
		renderHook(() => useAutoRunReviewAutoOpen(), { wrapper });

		act(() => useSettingsStore.setState({ autoRunProgrammeAutoOpen: false }));
		expect(useAutoRunReviewStore.getState().pendingAutoOpen).toEqual({});

		act(() => useSessionStore.setState({ activeSessionId: 'agent-2' }));
		act(() => useSettingsStore.setState({ autoRunProgrammeAutoOpen: true }));
		expect(openPendingAutoRunReview).not.toHaveBeenCalled();
	});
});
