/**
 * The Feedback editor's part in a restart started in another window:
 * - once the restart has checked this window's draft it pauses the editor,
 *   which must take no input until the restart commits or lifts the pause;
 * - a draft resumed from disk counts as saved until the user changes it, so the
 *   restart does not write that older copy over newer text another window
 *   saved to the same draft.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FeedbackChatView } from '../../../renderer/components/FeedbackChatView';
import {
	hasUnsavedFeedbackDraft,
	useFeedbackDraftStore,
	type FeedbackDraft,
} from '../../../renderer/stores/feedbackDraftStore';
import { resetStore } from '../../helpers/resetStores';
import { mockTheme } from '../../helpers/mockTheme';

const PAUSE_NOTICE = 'Maestro is getting ready to restart. Editing is paused for a moment.';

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
