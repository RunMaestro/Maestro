/**
 * The Feedback modal's part in a restart started in another window. Once the
 * restart has checked this window's draft, nothing in the modal may save,
 * delete, switch or close that draft until the restart commits or lifts the
 * pause. A plain save carries no conflict guard, so a close in a window
 * holding an older copy would put that copy over newer text another window
 * saved, after the restart already counted the newer text as kept.
 */

import { StrictMode, useState } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { FeedbackModal } from '../../../renderer/components/FeedbackModal';
import {
	useFeedbackDraftStore,
	type FeedbackDraft,
} from '../../../renderer/stores/feedbackDraftStore';
import { useFeedbackIssueHistoryStore } from '../../../renderer/stores/feedbackIssueHistoryStore';
import { useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';
import { resetStore } from '../../helpers/resetStores';
import { mockTheme } from '../../helpers/mockTheme';

/** The props the modal last gave the editor, which is stubbed out here. */
const editor = vi.hoisted(() => ({ props: null as null | { onRequestMinimize?: () => void } }));

vi.mock('../../../renderer/components/FeedbackChatView', () => ({
	FeedbackChatView: (props: { onRequestMinimize?: () => void }) => {
		editor.props = props;
		return <div>Feedback editor</div>;
	},
}));

function draft(id: string, name: string): FeedbackDraft {
	return {
		id,
		suggestedName: name,
		category: 'bug_report',
		summary: '',
		confidence: 10,
		agentType: 'claude-code',
		messages: [],
		attachments: [],
		inputDraft: `${name} text`,
		includeDebugPackage: false,
		createdAt: 1,
		updatedAt: 50,
	};
}

const held = draft('d1', 'Held draft');
const other = draft('d2', 'Other draft');

describe('FeedbackModal while a restart has paused this window', () => {
	let saveDraft: ReturnType<typeof vi.fn>;
	let deleteDraft: ReturnType<typeof vi.fn>;
	let onClose: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		resetStore(useFeedbackDraftStore);
		resetStore(useCenterFlashStore);
		saveDraft = vi.fn(async () => 'd1');
		deleteDraft = vi.fn(async () => {});
		onClose = vi.fn();
		useFeedbackDraftStore.setState({
			hasDraft: true,
			activeDraft: held,
			activeDraftId: 'd1',
			persistedDraft: held,
			drafts: [held, other],
			loadDrafts: vi.fn(async () => {}),
			saveDraft,
			deleteDraft,
		});
		useFeedbackIssueHistoryStore.setState({
			loadIssues: vi.fn(async () => {}),
			refreshStates: vi.fn(async () => {}),
		});
	});

	afterEach(() => {
		useFeedbackDraftStore.getState().releaseRestartPause();
	});

	function renderModal() {
		return renderWithLayerStack(
			<FeedbackModal theme={mockTheme} sessions={[]} onClose={onClose} />
		);
	}

	const pause = () => useFeedbackDraftStore.getState().pauseForRestart(30_000);
	const release = () => useFeedbackDraftStore.getState().releaseRestartPause();
	const closeButton = () => screen.getByRole('button', { name: 'Close modal' });

	it('makes the header controls inert in the same call as the pause, and lifts it on release', () => {
		renderModal();
		expect(closeButton().closest('[inert]')).toBeNull();

		pause();
		expect(closeButton().closest('[inert]')).not.toBeNull();
		expect(
			screen.getByRole('button', { name: 'View saved drafts' }).closest('[inert]')
		).not.toBeNull();

		release();
		expect(closeButton().closest('[inert]')).toBeNull();
	});

	it('keeps the header inert under StrictMode, which mounts everything twice in development', () => {
		renderWithLayerStack(
			<StrictMode>
				<FeedbackModal theme={mockTheme} sessions={[]} onClose={onClose} />
			</StrictMode>
		);

		pause();
		expect(closeButton().closest('[inert]')).not.toBeNull();

		release();
		expect(closeButton().closest('[inert]')).toBeNull();
	});

	it('neither saves nor closes on X, Escape or a backdrop click while paused', async () => {
		renderModal();
		pause();

		fireEvent.click(closeButton());
		fireEvent.keyDown(window, { key: 'Escape' });
		// The dialog element is the backdrop; a click on it lands outside the card.
		fireEvent.click(screen.getByRole('dialog', { name: 'Send Feedback' }));
		// Give a layer-stack Escape the same chance it gets after release.
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(saveDraft).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		// Nor does it claim the draft was kept.
		expect(useCenterFlashStore.getState().active).toBeNull();
	});

	it('saves the draft on X again once the pause is lifted', async () => {
		renderModal();
		pause();
		release();

		fireEvent.click(closeButton());

		await waitFor(() => expect(saveDraft).toHaveBeenCalledWith(held));
	});

	it('takes no minimize from the editor while paused, and saves on one after release', async () => {
		// Starting a trace minimizes once its IPC call returns, which can be
		// after the pause began.
		renderModal();
		pause();

		editor.props?.onRequestMinimize?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(saveDraft).not.toHaveBeenCalled();

		release();
		editor.props?.onRequestMinimize?.();
		await waitFor(() => expect(saveDraft).toHaveBeenCalledWith(held));
	});

	it('saves on Escape again once the pause is lifted', async () => {
		renderModal();
		pause();
		release();

		fireEvent.keyDown(window, { key: 'Escape' });

		await waitFor(() => expect(saveDraft).toHaveBeenCalledWith(held));
	});

	it('saves on a backdrop click again once the pause is lifted', async () => {
		renderModal();
		pause();
		release();

		fireEvent.click(screen.getByRole('dialog', { name: 'Send Feedback' }));

		await waitFor(() => expect(saveDraft).toHaveBeenCalledWith(held));
	});

	it('neither resumes nor deletes from the drafts list while paused, and does both after release', async () => {
		renderModal();
		fireEvent.click(screen.getByRole('button', { name: 'View saved drafts' }));
		const resumeOther = () => screen.getAllByTitle('Resume this draft')[1];
		const deleteOther = () => screen.getAllByRole('button', { name: 'Delete draft' })[1];
		pause();

		expect(resumeOther().closest('[inert]')).not.toBeNull();
		fireEvent.click(resumeOther());
		fireEvent.click(deleteOther());
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(saveDraft).not.toHaveBeenCalled();
		expect(deleteDraft).not.toHaveBeenCalled();
		expect(useFeedbackDraftStore.getState().resumeDraftId).toBeNull();

		release();
		expect(resumeOther().closest('[inert]')).toBeNull();
		fireEvent.click(deleteOther());
		expect(deleteDraft).toHaveBeenCalledWith('d2');
		fireEvent.click(resumeOther());
		await waitFor(() => expect(useFeedbackDraftStore.getState().resumeDraftId).toBe('d2'));
		expect(saveDraft).toHaveBeenCalledWith(held);
	});

	it('opens the drafts list inert when it opens during the pause', () => {
		renderModal();
		pause();

		fireEvent.click(screen.getByRole('button', { name: 'View saved drafts' }));

		expect(screen.getAllByTitle('Resume this draft')[0].closest('[inert]')).not.toBeNull();
	});

	it('leaves Save & Close and Discard in an open dialog without effect while paused', async () => {
		renderModal();
		fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
		pause();

		fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
		fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(saveDraft).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();

		release();
		fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
		expect(saveDraft).toHaveBeenCalledWith(held);
	});

	describe('when the pause starts while a save is still in flight', () => {
		let finishSave: (savedId: string | null) => void;

		beforeEach(() => {
			saveDraft.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishSave = resolve;
					})
			);
		});

		/** Let the save resolve, then every frame and timer a close would need. */
		async function settle(savedId: string | null) {
			finishSave(savedId);
			await new Promise((resolve) => setTimeout(resolve, 60));
		}

		const isMinimized = () => useFeedbackDraftStore.getState().isMinimized;
		const flash = () => useCenterFlashStore.getState().active;

		it.each([
			['X', () => fireEvent.click(closeButton())],
			['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
			[
				'a backdrop click',
				() => fireEvent.click(screen.getByRole('dialog', { name: 'Send Feedback' })),
			],
			["the editor's minimize", () => editor.props?.onRequestMinimize?.()],
		])('stays open after %s, and minimizes on the next one after release', async (_name, close) => {
			renderModal();
			close();
			await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));

			pause();
			await settle('d1');
			expect(isMinimized()).toBe(false);
			expect(onClose).not.toHaveBeenCalled();
			// The modal is still on screen, so it must not say it was put away.
			expect(flash()).toBeNull();

			release();
			close();
			await waitFor(() => expect(isMinimized()).toBe(true));
			expect(saveDraft).toHaveBeenCalledTimes(2);
		});

		it('stays open after Save & Close, and closes on the next one after release', async () => {
			renderModal();
			const saveAndClose = () => {
				fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
				fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
			};
			saveAndClose();
			await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));

			pause();
			await settle('d1');
			expect(onClose).not.toHaveBeenCalled();

			release();
			saveAndClose();
			await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
		});

		it('keeps the open draft when another was picked, and switches after release', async () => {
			renderModal();
			fireEvent.click(screen.getByRole('button', { name: 'View saved drafts' }));
			const resumeOther = () => fireEvent.click(screen.getAllByTitle('Resume this draft')[1]);
			resumeOther();
			await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));

			pause();
			await settle('d1');
			expect(useFeedbackDraftStore.getState().resumeDraftId).toBeNull();

			release();
			resumeOther();
			await waitFor(() => expect(useFeedbackDraftStore.getState().resumeDraftId).toBe('d2'));
		});
	});

	describe('when Save & Close closes the modal while an X save is in flight', () => {
		const saves: Array<(savedId: string | null) => void> = [];

		/** Unmounts the modal on close, the way the app does. */
		function Host() {
			const [open, setOpen] = useState(true);
			return open ? (
				<FeedbackModal theme={mockTheme} sessions={[]} onClose={() => setOpen(false)} />
			) : null;
		}

		beforeEach(() => {
			saves.length = 0;
			saveDraft.mockImplementation(() => new Promise((resolve) => saves.push(resolve)));
		});

		afterEach(() => {
			document.querySelector('[data-feedback-button]')?.remove();
		});

		async function clickXThenSaveAndClose() {
			renderWithLayerStack(<Host />);
			fireEvent.click(closeButton());
			fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
			fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
			await waitFor(() => expect(saves).toHaveLength(2));
		}

		/** Past every frame and the animation timer a minimize would still run. */
		const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
		const isClosed = () => screen.queryByRole('dialog', { name: 'Send Feedback' }) === null;

		it('does not minimize a modal that closed before the X save landed', async () => {
			await clickXThenSaveAndClose();

			saves[1]('d1');
			await waitFor(() => expect(isClosed()).toBe(true));
			saves[0]('d1');
			await settle();

			// Left minimized with no modal, the next click on Feedback opens nothing.
			expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
			expect(useCenterFlashStore.getState().active).toBeNull();
		});

		it('does not minimize a modal that closed right after the X save landed', async () => {
			await clickXThenSaveAndClose();

			saves[0]('d1');
			saves[1]('d1');
			await waitFor(() => expect(isClosed()).toBe(true));
			await settle();

			expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
		});

		it('does not minimize a modal that closed during the minimize animation', async () => {
			// The animation needs a Feedback button and real sizes, which jsdom lacks.
			const button = document.createElement('button');
			button.setAttribute('data-feedback-button', '');
			document.body.appendChild(button);
			const rect = vi
				.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
				.mockReturnValue(new DOMRect(0, 0, 100, 100));
			try {
				await clickXThenSaveAndClose();

				saves[0]('d1');
				await waitFor(() => expect(document.querySelector('[style*="translate("]')).not.toBeNull());
				expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
				saves[1]('d1');
				await waitFor(() => expect(isClosed()).toBe(true));
				await settle();

				expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
			} finally {
				rect.mockRestore();
			}
		});
	});

	describe('when Discard closes the modal while a save is in flight', () => {
		let finishSave: (savedId: string | null) => void;
		let setHostOpen: (open: boolean) => void;

		/** Unmounts the modal on close and can open it again, the way the app does. */
		function Host() {
			const [open, setOpen] = useState(true);
			setHostOpen = setOpen;
			return open ? (
				<FeedbackModal theme={mockTheme} sessions={[]} onClose={() => setOpen(false)} />
			) : null;
		}

		beforeEach(() => {
			saveDraft.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
		});

		const dialog = () => screen.queryByRole('dialog', { name: 'Send Feedback' });

		async function discard() {
			fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
			fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
			await waitFor(() => expect(dialog()).toBeNull());
		}

		async function landSave() {
			await act(async () => {
				finishSave('d1');
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		}

		it('does not leave the picked draft to open in the next modal', async () => {
			renderWithLayerStack(<Host />);
			fireEvent.click(screen.getByRole('button', { name: 'View saved drafts' }));
			fireEvent.click(screen.getAllByTitle('Resume this draft')[1]);
			await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
			await discard();

			await landSave();

			expect(useFeedbackDraftStore.getState().resumeDraftId).toBeNull();
		});

		it('does not close a modal opened after an earlier Save & Close', async () => {
			renderWithLayerStack(<Host />);
			fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
			fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
			await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
			await discard();
			act(() => setHostOpen(true));
			expect(dialog()).not.toBeNull();

			await landSave();

			expect(dialog()).not.toBeNull();
		});
	});

	it('minimizes on X under StrictMode, which mounts everything twice in development', async () => {
		renderWithLayerStack(
			<StrictMode>
				<FeedbackModal theme={mockTheme} sessions={[]} onClose={onClose} />
			</StrictMode>
		);

		fireEvent.click(closeButton());

		await waitFor(() => expect(useFeedbackDraftStore.getState().isMinimized).toBe(true));
	});

	it('says the draft was kept once X has put the modal away', async () => {
		renderModal();

		fireEvent.click(closeButton());

		await waitFor(() => expect(useFeedbackDraftStore.getState().isMinimized).toBe(true));
		expect(useCenterFlashStore.getState().active?.message).toBe('Feedback kept');
	});

	it('does not say the draft was kept when saving it failed', async () => {
		saveDraft.mockResolvedValueOnce(null);
		renderModal();

		fireEvent.click(closeButton());
		await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 60));

		expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
		expect(useCenterFlashStore.getState().active).toBeNull();
	});
});
