/**
 * The Feedback editor's part in a restart started in another window:
 * - once the restart has checked this window's draft it pauses the editor,
 *   which must take no input until the restart commits or lifts the pause;
 * - a draft resumed from disk counts as saved until the user changes it, so the
 *   restart does not write that older copy over newer text another window
 *   saved to the same draft;
 * - a reply or image still on its way into the draft changes it with no one
 *   typing, which the pause cannot stop, so the editor reports that work from
 *   the moment it starts until the draft it publishes holds the result.
 */

import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FeedbackChatView } from '../../../renderer/components/FeedbackChatView';
import {
	hasUnsavedFeedbackDraft,
	useFeedbackDraftStore,
	type FeedbackDraft,
} from '../../../renderer/stores/feedbackDraftStore';
import { resetStore } from '../../helpers/resetStores';
import { mockTheme } from '../../helpers/mockTheme';

const PAUSE_NOTICE = 'Maestro is getting ready to quit or restart. Editing is paused for a moment.';

/** Each turn the editor sends waits here until the test answers it. */
const turns = vi.hoisted(() => ({ pending: [] as Array<(result: unknown) => void> }));

vi.mock('../../../renderer/services/feedbackConversation', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/feedbackConversation')>()),
	FeedbackConversationManager: class {
		isActive = true;
		start() {}
		cleanup() {}
		switchAccount() {}
		sendTurn() {
			return new Promise((resolve) => turns.pending.push(resolve));
		}
	},
}));

const reply = {
	response: {
		confidence: 40,
		ready: false,
		message: 'Which file were you saving?',
		category: 'bug_report',
		summary: 'Crash on save',
		structured: {},
	},
	failed: false,
};

/**
 * Stored with a name, category and summary the editor works out differently
 * (as an older version or main's cleanup can leave them), and with no
 * `lastResponse` at all (a draft stored before that field existed).
 */
const storedDraft: FeedbackDraft = {
	id: 'd1',
	suggestedName: 'A name the editor would not pick',
	category: 'bug_report',
	summary: 'An older summary',
	confidence: 10,
	agentType: 'claude-code',
	messages: [{ role: 'user', content: 'It crashes', timestamp: 1 }] as FeedbackDraft['messages'],
	attachments: [],
	inputDraft: 'more detail',
	includeDebugPackage: false,
	createdAt: 1,
	updatedAt: 50,
};

/** The editor on the chat screen, resuming `storedDraft`. */
async function renderResumedEditor() {
	useFeedbackDraftStore.setState({ drafts: [storedDraft] });
	const view = render(
		<FeedbackChatView theme={mockTheme} onCancel={() => {}} resumeDraftId="d1" />
	);
	const textarea = await waitFor(() => {
		const found = view.container.querySelector('textarea');
		if (!found) throw new Error('chat screen not shown yet');
		return found;
	});
	return { ...view, textarea };
}

const inertRoot = (container: HTMLElement) => container.querySelector('[inert]');

describe('FeedbackChatView in a restart started in another window', () => {
	beforeEach(() => {
		resetStore(useFeedbackDraftStore);
		vi.mocked(window.maestro.feedback.listAccounts).mockResolvedValue({
			accounts: [
				{
					key: 'claude-code::default',
					toolType: 'claude-code',
					label: 'Claude Code',
					env: {},
					sshRemoteId: null,
					agentNames: [],
					source: 'provider-default',
					status: 'ready',
				},
			],
			lastWorkingKey: null,
		});
	});

	afterEach(() => {
		useFeedbackDraftStore.getState().releaseRestartPause();
		turns.pending.length = 0;
		vi.unstubAllGlobals();
	});

	/** Every draft the store held when pending work stopped counting. */
	function draftsWhenWorkCleared() {
		const cleared: Array<FeedbackDraft | null> = [];
		const unsubscribe = useFeedbackDraftStore.subscribe((state, prev) => {
			if (prev.draftWorkPending && !state.draftWorkPending) cleared.push(state.activeDraft);
		});
		return { cleared, unsubscribe };
	}

	it('reports a reply as pending from the send until the draft holds it', async () => {
		const { textarea } = await renderResumedEditor();
		await waitFor(() =>
			expect(useFeedbackDraftStore.getState().activeDraft?.inputDraft).toBe('more detail')
		);
		const { cleared, unsubscribe } = draftsWhenWorkCleared();

		fireEvent.keyDown(textarea, { key: 'Enter' });
		// Before the keystroke returns: a restart cannot slip in before it.
		expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(true);
		expect(turns.pending).toHaveLength(1);

		await act(async () => turns.pending[0](reply));
		await waitFor(() => expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(false));
		unsubscribe();

		// It stopped counting once, and only with the reply in the draft.
		expect(cleared).toHaveLength(1);
		expect(cleared[0]?.messages.at(-1)).toEqual(
			expect.objectContaining({ role: 'assistant', content: 'Which file were you saving?' })
		);
	});

	it('reports an image as pending from the drop until the draft holds it', async () => {
		const finishRead: Array<() => void> = [];
		vi.stubGlobal(
			'FileReader',
			class {
				result: string | null = null;
				onload: (() => void) | null = null;
				onerror: (() => void) | null = null;
				readAsDataURL() {
					finishRead.push(() => {
						this.result = 'data:image/png;base64,eA==';
						this.onload?.();
					});
				}
			}
		);
		const { container } = await renderResumedEditor();
		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		const { cleared, unsubscribe } = draftsWhenWorkCleared();

		fireEvent.change(input, {
			target: { files: [new File(['x'], 'shot.png', { type: 'image/png' })] },
		});
		expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(true);
		expect(finishRead).toHaveLength(1);

		await act(async () => finishRead[0]());
		await waitFor(() => expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(false));
		unsubscribe();

		expect(cleared).toHaveLength(1);
		expect(cleared[0]?.attachments).toEqual([expect.objectContaining({ name: 'shot.png' })]);
	});

	it('refuses a file selection that arrives while paused, and takes one after release', async () => {
		const reads: string[] = [];
		vi.stubGlobal(
			'FileReader',
			class {
				result: string | null = null;
				onload: (() => void) | null = null;
				onerror: (() => void) | null = null;
				readAsDataURL(file: File) {
					reads.push(file.name);
					this.result = 'data:image/png;base64,eA==';
					queueMicrotask(() => this.onload?.());
				}
			}
		);
		const { container } = await renderResumedEditor();
		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		const choose = (name: string) =>
			fireEvent.change(input, {
				target: { files: [new File(['x'], name, { type: 'image/png' })] },
			});

		// A picker opened before the pause hands its selection over after it.
		useFeedbackDraftStore.getState().pauseForRestart(30_000);
		choose('late.png');
		await act(async () => {});
		expect(reads).toEqual([]);
		expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(false);
		expect(useFeedbackDraftStore.getState().activeDraft?.attachments).toEqual([]);

		useFeedbackDraftStore.getState().releaseRestartPause();
		choose('after.png');
		await waitFor(() =>
			expect(useFeedbackDraftStore.getState().activeDraft?.attachments).toEqual([
				expect.objectContaining({ name: 'after.png' }),
			])
		);
		expect(reads).toEqual(['after.png']);
	});

	it('takes no Save draft while paused, and saves after release', async () => {
		await renderResumedEditor();
		const saveDraft = vi.fn(async () => 'd1');
		useFeedbackDraftStore.setState({ saveDraft });
		const saveButton = screen.getByRole('button', { name: /Save draft/ });

		useFeedbackDraftStore.getState().pauseForRestart(30_000);
		fireEvent.click(saveButton);
		await act(async () => {});
		expect(saveDraft).not.toHaveBeenCalled();

		useFeedbackDraftStore.getState().releaseRestartPause();
		fireEvent.click(saveButton);
		await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
	});

	it('stops reporting pending work when the editor closes', async () => {
		const { textarea, unmount } = await renderResumedEditor();
		await waitFor(() =>
			expect(useFeedbackDraftStore.getState().activeDraft?.inputDraft).toBe('more detail')
		);
		fireEvent.keyDown(textarea, { key: 'Enter' });
		expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(true);

		unmount();

		expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(false);
	});

	it('makes the editor inert in the same call as the pause, and lifts it on release', async () => {
		const { container, textarea } = await renderResumedEditor();
		expect(inertRoot(container)).toBeNull();

		// Checked with no render in between: a keystroke must not land after the
		// restart has read the draft.
		useFeedbackDraftStore.getState().pauseForRestart(30_000);
		expect(inertRoot(container)).not.toBeNull();
		expect(inertRoot(container)!.contains(textarea)).toBe(true);
		expect(await screen.findByText(PAUSE_NOTICE)).toBeTruthy();

		useFeedbackDraftStore.getState().releaseRestartPause();
		expect(inertRoot(container)).toBeNull();
		await waitFor(() => expect(screen.queryByText(PAUSE_NOTICE)).toBeNull());
	});

	it('stays inert under StrictMode, which mounts everything twice in development', async () => {
		useFeedbackDraftStore.setState({ drafts: [storedDraft] });
		const { container } = render(
			<StrictMode>
				<FeedbackChatView theme={mockTheme} onCancel={() => {}} resumeDraftId="d1" />
			</StrictMode>
		);
		const textarea = await waitFor(() => {
			const found = container.querySelector('textarea');
			if (!found) throw new Error('chat screen not shown yet');
			return found;
		});

		useFeedbackDraftStore.getState().pauseForRestart(30_000);
		expect(inertRoot(container)?.contains(textarea)).toBe(true);
	});

	it('opens paused when the pause began before the editor did', async () => {
		useFeedbackDraftStore.getState().pauseForRestart(30_000);

		const { container, textarea } = await renderResumedEditor();

		expect(inertRoot(container)!.contains(textarea)).toBe(true);
	});

	it('counts a resumed draft as saved until the user changes it', async () => {
		const { textarea } = await renderResumedEditor();
		await waitFor(() =>
			expect(useFeedbackDraftStore.getState().activeDraft?.inputDraft).toBe('more detail')
		);
		expect(useFeedbackDraftStore.getState().persistedDraft?.updatedAt).toBe(50);
		expect(hasUnsavedFeedbackDraft(useFeedbackDraftStore.getState())).toBe(false);

		fireEvent.change(textarea, { target: { value: 'more detail, and a fix' } });

		await waitFor(() =>
			expect(hasUnsavedFeedbackDraft(useFeedbackDraftStore.getState())).toBe(true)
		);
	});
});
