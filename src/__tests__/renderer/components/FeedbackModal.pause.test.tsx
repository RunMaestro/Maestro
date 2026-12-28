/**
 * The Feedback modal's part in a restart started in another window. Once the
 * restart has checked this window's draft, nothing in the modal may save,
 * delete, switch or close that draft until the restart commits or lifts the
 * pause. A plain save carries no conflict guard, so a close in a window
 * holding an older copy would put that copy over newer text another window
 * saved, after the restart already counted the newer text as kept.
 */

import { StrictMode, useEffect, useState } from 'react';
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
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
const editor = vi.hoisted(() => ({
	props: null as null | { onRequestMinimize?: () => void },
	/** Reset the draft store on unmount, as the real editor does. */
	resetsOnUnmount: false,
}));

vi.mock('../../../renderer/components/FeedbackChatView', () => ({
	FeedbackChatView: (props: { onRequestMinimize?: () => void }) => {
		editor.props = props;
		useEffect(
			() => () => {
				if (editor.resetsOnUnmount) useFeedbackDraftStore.getState().reset();
			},
			[]
		);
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

/** Run every frame and timer due within `ms`, and let React commit what they changed. */
const advance = (ms: number) =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});

/** Longer than every frame and the animation timer a minimize needs. */
const PAST_MINIMIZE_MS = 400;

const held = draft('d1', 'Held draft');
const other = draft('d2', 'Other draft');

describe('FeedbackModal while a restart has paused this window', () => {
	let saveDraft: ReturnType<typeof vi.fn>;
	let deleteDraft: ReturnType<typeof vi.fn>;
	let onClose: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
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
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	function renderModal() {
		return renderWithLayerStack(
			<FeedbackModal theme={mockTheme} sessions={[]} onClose={onClose} />
		);
	}

	const pause = () => useFeedbackDraftStore.getState().pauseForRestart(30_000);
	const release = () => useFeedbackDraftStore.getState().releaseRestartPause();
	const closeButton = () => screen.getByRole('button', { name: 'Close modal' });

	/** The animation needs a Feedback button and real sizes, which jsdom lacks. */
	function enableAnimation() {
		const button = document.createElement('button');
		button.setAttribute('data-feedback-button', '');
		document.body.appendChild(button);
		onTestFinished(() => button.remove());
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
			new DOMRect(0, 0, 100, 100)
		);
	}
	const isShrunk = () => document.querySelector('[style*="translate("]') !== null;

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
		await advance(20);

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
		await advance(0);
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
		await advance(0);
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
		await advance(0);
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
			await advance(PAST_MINIMIZE_MS);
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

		async function clickXThenSaveAndClose() {
			renderWithLayerStack(<Host />);
			fireEvent.click(closeButton());
			fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
			fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
			await waitFor(() => expect(saves).toHaveLength(2));
		}

		const isClosed = () => screen.queryByRole('dialog', { name: 'Send Feedback' }) === null;

		it('does not minimize a modal that closed before the X save landed', async () => {
			await clickXThenSaveAndClose();

			saves[1]('d1');
			await waitFor(() => expect(isClosed()).toBe(true));
			saves[0]('d1');
			await advance(PAST_MINIMIZE_MS);

			// Left minimized with no modal, the next click on Feedback opens nothing.
			expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
			expect(useCenterFlashStore.getState().active).toBeNull();
		});

		it('does not minimize a modal that closed right after the X save landed', async () => {
			await clickXThenSaveAndClose();

			saves[0]('d1');
			saves[1]('d1');
			await waitFor(() => expect(isClosed()).toBe(true));
			await advance(PAST_MINIMIZE_MS);

			expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
		});

		it('does not minimize a modal that closed during the minimize animation', async () => {
			enableAnimation();
			await clickXThenSaveAndClose();

			saves[0]('d1');
			await waitFor(() => expect(isShrunk()).toBe(true));
			expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
			saves[1]('d1');
			await waitFor(() => expect(isClosed()).toBe(true));
			await advance(PAST_MINIMIZE_MS);

			expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
			// Nor does it offer to reopen a modal that has closed.
			expect(useCenterFlashStore.getState().active).toBeNull();
		});
	});

	describe('when the pause starts after the save, before the modal is put away', () => {
		const MID_ANIMATION_MS = 100;
		const isMinimized = () => useFeedbackDraftStore.getState().isMinimized;
		const flash = () => useCenterFlashStore.getState().active?.message;
		const isOnScreen = () =>
			!isShrunk() && screen.getByText('Feedback editor').closest('[aria-hidden="true"]') === null;

		beforeEach(() => {
			// Only `advance` moves this clock, so a slow machine cannot run a frame early.
			vi.useFakeTimers();
		});

		async function closeAndExpectPutAway() {
			fireEvent.click(closeButton());
			await advance(PAST_MINIMIZE_MS);
			expect(isMinimized()).toBe(true);
			expect(isOnScreen()).toBe(false);
			expect(flash()).toBe('Feedback kept');
		}

		it.each([
			['with a Feedback button to shrink to', enableAnimation],
			['without one', () => {}],
		])('stays open before the first frame, %s', async (_name, setUp) => {
			setUp();
			renderModal();
			fireEvent.click(closeButton());
			await advance(0);
			expect(saveDraft).toHaveBeenCalledTimes(1);

			pause();
			await advance(PAST_MINIMIZE_MS);
			expect(isMinimized()).toBe(false);
			expect(isOnScreen()).toBe(true);
			expect(flash()).toBeUndefined();

			release();
			await closeAndExpectPutAway();
		});

		it('comes back during the animation, and minimizes on the next X after release', async () => {
			enableAnimation();
			renderModal();
			fireEvent.click(closeButton());
			await advance(MID_ANIMATION_MS);
			expect(isShrunk()).toBe(true);
			// Not put away yet, so nothing says so.
			expect(flash()).toBeUndefined();

			pause();
			await advance(PAST_MINIMIZE_MS);
			expect(isMinimized()).toBe(false);
			expect(isOnScreen()).toBe(true);
			expect(flash()).toBeUndefined();

			release();
			await closeAndExpectPutAway();
		});

		it('stays put away when only a second X is still animating', async () => {
			enableAnimation();
			renderModal();
			fireEvent.click(closeButton());
			await advance(MID_ANIMATION_MS);
			fireEvent.click(closeButton());
			await advance(200);
			expect(isMinimized()).toBe(true);

			pause();
			await advance(PAST_MINIMIZE_MS);
			expect(isMinimized()).toBe(true);
			expect(isOnScreen()).toBe(false);
		});

		it('comes back when a second X starts to animate as the first one stops', async () => {
			enableAnimation();
			renderModal();
			// Frames run every 16 ms: the first X shrinks the card at 32 and ends at 292.
			fireEvent.click(closeButton());
			await advance(280);
			// The second one measures at 288, after which the pause starts, and
			// shrinks the card at 304.
			fireEvent.click(closeButton());
			await advance(10);
			pause();
			// Let the first one's stop commit before the second one's frame runs.
			await advance(5);
			await advance(PAST_MINIMIZE_MS);

			expect(isMinimized()).toBe(false);
			expect(isOnScreen()).toBe(true);
			expect(flash()).toBeUndefined();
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
			finishSave('d1');
			await advance(0);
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

	it('takes the modal off screen when there is no Feedback button to shrink to', async () => {
		// The button is not drawn while the Left Bar is collapsed or no agent exists.
		renderModal();
		const isHidden = () =>
			screen.getByText('Feedback editor').closest('[aria-hidden="true"]') !== null;
		closeButton().focus();

		fireEvent.click(closeButton());
		await advance(PAST_MINIMIZE_MS);
		expect(useFeedbackDraftStore.getState().isMinimized).toBe(true);
		expect(isHidden()).toBe(true);
		// Nor may the next keystrokes land in a modal nobody can see.
		expect(document.activeElement).toBe(document.body);

		act(() => useFeedbackDraftStore.getState().setMinimized(false));
		await advance(PAST_MINIMIZE_MS);
		expect(isHidden()).toBe(false);
	});

	it.each([
		['with a Feedback button to shrink to', enableAnimation],
		['without one', () => {}],
	])('takes no focus while minimized, %s', async (_name, setUp) => {
		setUp();
		renderModal();
		// Looked up now: a role query does not find it once it is hidden.
		const controls = [screen.getByText('Feedback editor'), closeButton()];
		const isInert = () => controls.map((el) => el.closest('[inert]') !== null);
		expect(isInert()).toEqual([false, false]);

		fireEvent.click(closeButton());
		await advance(PAST_MINIMIZE_MS);
		// Hidden by opacity alone, the editor would stay in the Tab order, and could
		// focus its input when a reply arrives.
		expect(isInert()).toEqual([true, true]);

		act(() => useFeedbackDraftStore.getState().setMinimized(false));
		await advance(PAST_MINIMIZE_MS);
		expect(isInert()).toEqual([false, false]);
	});

	describe('when the modal is reopened', () => {
		const isMinimized = () => useFeedbackDraftStore.getState().isMinimized;
		const isHidden = () =>
			screen.getByText('Feedback editor').closest('[aria-hidden="true"]') !== null;
		const reopen = () => act(() => useFeedbackDraftStore.getState().setMinimized(false));

		beforeEach(() => {
			vi.useFakeTimers();
		});

		it.each([
			['with a Feedback button to shrink to', enableAnimation],
			['without one', () => {}],
		])('stays open when the save of a second X lands afterwards, %s', async (_name, setUp) => {
			setUp();
			const saves: Array<(savedId: string) => void> = [];
			saveDraft.mockImplementation(() => new Promise((resolve) => saves.push(resolve)));
			renderModal();
			fireEvent.click(closeButton());
			fireEvent.click(closeButton());
			saves[0]('d1');
			await advance(PAST_MINIMIZE_MS);
			expect(isMinimized()).toBe(true);

			reopen();
			await advance(PAST_MINIMIZE_MS);
			useCenterFlashStore.setState({ active: null });
			saves[1]?.('d1');
			await advance(PAST_MINIMIZE_MS);

			expect(isMinimized()).toBe(false);
			expect(isHidden()).toBe(false);
			expect(useCenterFlashStore.getState().active).toBeNull();

			// The next X still puts it away.
			fireEvent.click(closeButton());
			saves.at(-1)?.('d1');
			await advance(PAST_MINIMIZE_MS);
			expect(isMinimized()).toBe(true);
		});

		it.each([
			['with a Feedback button to shrink to', enableAnimation],
			['without one', () => {}],
		])('goes away again on an X during the reopen animation, %s', async (_name, setUp) => {
			setUp();
			renderModal();
			fireEvent.click(closeButton());
			await advance(PAST_MINIMIZE_MS);

			reopen();
			await advance(100);
			fireEvent.click(closeButton());
			await advance(2 * PAST_MINIMIZE_MS);

			expect(isMinimized()).toBe(true);
			expect(isHidden()).toBe(true);
		});

		describe.each([
			['with a Feedback button to shrink to', enableAnimation, 100],
			['without one', () => {}, 0],
		])('after two closes, %s', (_name, setUp, secondCloseAfterMs) => {
			let saves: Array<(savedId: string) => void>;

			beforeEach(() => {
				setUp();
				saves = [];
				saveDraft.mockImplementation(() => new Promise((resolve) => saves.push(resolve)));
				renderModal();
			});

			/** Close twice, and let only the first save land and put the modal away. */
			async function closeTwiceWithTheSecondSavePending() {
				fireEvent.click(closeButton());
				fireEvent.click(closeButton());
				saves[0]('d1');
				await advance(PAST_MINIMIZE_MS);
				expect(isMinimized()).toBe(true);
				useCenterFlashStore.setState({ active: null });
			}

			async function expectOpenUntilTheNextClose() {
				await advance(2 * PAST_MINIMIZE_MS);
				expect(isMinimized()).toBe(false);
				expect(isHidden()).toBe(false);
				expect(isShrunk()).toBe(false);
				expect(useCenterFlashStore.getState().active).toBeNull();

				fireEvent.click(closeButton());
				saves.at(-1)?.('d1');
				await advance(PAST_MINIMIZE_MS);
				expect(isMinimized()).toBe(true);
				expect(isHidden()).toBe(true);
			}

			it('stays open when reopened as the first close ends', async () => {
				fireEvent.click(closeButton());
				saves[0]('d1');
				await advance(secondCloseAfterMs);
				fireEvent.click(closeButton());
				saves[1]('d1');
				for (let ms = 0; ms < PAST_MINIMIZE_MS && !isMinimized(); ms++) await advance(1);
				expect(isMinimized()).toBe(true);

				useCenterFlashStore.setState({ active: null });
				reopen();

				await expectOpenUntilTheNextClose();
			});

			it('stays hidden when the second save lands while minimized, and a reopen sticks', async () => {
				await closeTwiceWithTheSecondSavePending();

				saves[1]('d1');
				for (let ms = 0; ms < 100; ms += 10) {
					await advance(10);
					expect(isMinimized()).toBe(true);
					expect(isHidden()).toBe(true);
				}
				reopen();

				await expectOpenUntilTheNextClose();
			});

			it('stays open when reopened between the second save and its first frame', async () => {
				await closeTwiceWithTheSecondSavePending();

				saves[1]('d1');
				await advance(0);
				reopen();

				await expectOpenUntilTheNextClose();
			});
		});

		describe.each([
			['with a Feedback button to shrink to', enableAnimation],
			['without one', () => {}],
		])('while another action still waits on its save, %s', (_name, setUp) => {
			let saves: Array<(savedId: string) => void>;

			beforeEach(() => {
				setUp();
				saves = [];
				saveDraft.mockImplementation(() => new Promise((resolve) => saves.push(resolve)));
				renderModal();
			});

			const saveAndClose = () => {
				fireEvent.click(screen.getByRole('button', { name: 'Discard feedback' }));
				fireEvent.click(screen.getByRole('button', { name: 'Save & Close' }));
			};
			const pickOther = () => {
				if (!screen.queryAllByTitle('Resume this draft').length) {
					fireEvent.click(screen.getByRole('button', { name: 'View saved drafts' }));
				}
				fireEvent.click(screen.getAllByTitle('Resume this draft')[1]);
			};
			const resumed = () => useFeedbackDraftStore.getState().resumeDraftId;

			/** Click X around `action` and let only the X save land. Returns what lands the other. */
			async function minimizeAround(action: () => void, order: string) {
				const xFirst = order === 'after X';
				if (xFirst) fireEvent.click(closeButton());
				action();
				if (!xFirst) fireEvent.click(closeButton());
				expect(saves).toHaveLength(2);

				saves[xFirst ? 0 : 1]('d1');
				await advance(PAST_MINIMIZE_MS);
				expect(isMinimized()).toBe(true);
				return async () => {
					saves[xFirst ? 1 : 0]('d1');
					await advance(PAST_MINIMIZE_MS);
				};
			}

			async function reopenBeforeTheSaveLands(action: () => void, order: string) {
				const landSave = await minimizeAround(action, order);
				reopen();
				await advance(PAST_MINIMIZE_MS);
				await landSave();

				expect(isMinimized()).toBe(false);
				expect(isHidden()).toBe(false);
			}

			it.each(['after X', 'before X'])(
				'stays open when Save & Close was clicked %s, and closes on the next one',
				async (order) => {
					await reopenBeforeTheSaveLands(saveAndClose, order);
					expect(onClose).not.toHaveBeenCalled();

					saveAndClose();
					saves.at(-1)?.('d1');
					await advance(PAST_MINIMIZE_MS);
					expect(onClose).toHaveBeenCalledTimes(1);
				}
			);

			it.each(['after X', 'before X'])(
				'keeps the open draft when another was picked %s, and switches on the next pick',
				async (order) => {
					await reopenBeforeTheSaveLands(pickOther, order);
					expect(resumed()).toBeNull();

					pickOther();
					saves.at(-1)?.('d1');
					await advance(PAST_MINIMIZE_MS);
					expect(resumed()).toBe('d2');
				}
			);

			it.each(['after X', 'before X'])(
				'stays minimized when the save for a draft picked %s lands while it is put away',
				async (order) => {
					editor.resetsOnUnmount = true;
					onTestFinished(() => {
						editor.resetsOnUnmount = false;
					});
					const landSave = await minimizeAround(pickOther, order);
					await landSave();

					expect(isMinimized()).toBe(true);
					expect(isHidden()).toBe(true);
					expect(useFeedbackDraftStore.getState().activeDraftId).toBe('d1');
				}
			);

			it.each(['after X', 'before X'])(
				'still closes when the save for a Save & Close clicked %s lands while it is put away',
				async (order) => {
					const landSave = await minimizeAround(saveAndClose, order);
					await landSave();

					expect(onClose).toHaveBeenCalledTimes(1);
				}
			);
		});
	});

	it('does not say the draft was kept when saving it failed', async () => {
		saveDraft.mockResolvedValueOnce(null);
		renderModal();

		fireEvent.click(closeButton());
		await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
		await advance(PAST_MINIMIZE_MS);

		expect(useFeedbackDraftStore.getState().isMinimized).toBe(false);
		expect(useCenterFlashStore.getState().active).toBeNull();
	});
});
