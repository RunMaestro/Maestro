/**
 * Delete Worktree: work the deletion would destroy is shown, and only an
 * explicit choice forces it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DeleteWorktreeModal } from '../../../renderer/components/DeleteWorktreeModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import type { Session } from '../../../renderer/types';
import type { WorktreeRemovalStatus } from '../../../shared/worktreeRemoval';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';

const CLEAN: WorktreeRemovalStatus = {
	isLinkedWorktree: true,
	branch: 'feature-1',
	uncommittedChanges: 0,
	unmergedCommits: 0,
};

function open(session: Partial<Session> = {}) {
	const onConfirmAndDelete = vi.fn().mockResolvedValue(undefined);
	const onConfirm = vi.fn();
	const onClose = vi.fn();
	render(
		<LayerStackProvider>
			<DeleteWorktreeModal
				theme={mockTheme}
				session={createMockSession({
					id: 'wt',
					name: 'feature-1',
					cwd: '/wt/feature-1',
					...session,
				})}
				onClose={onClose}
				onConfirm={onConfirm}
				onConfirmAndDelete={onConfirmAndDelete}
			/>
		</LayerStackProvider>
	);
	return { onConfirmAndDelete, onConfirm, onClose };
}

const deleteButton = () => screen.getByRole('button', { name: 'Remove and Delete' });
const check = () => vi.mocked(window.maestro.git.worktreeRemovalStatus);

describe('DeleteWorktreeModal', () => {
	beforeEach(() => {
		check().mockReset().mockResolvedValue(CLEAN);
	});
	afterEach(cleanup);

	it('deletes a clean worktree without force', async () => {
		const { onConfirmAndDelete, onClose } = open();
		// Nothing can be deleted before the answer is in.
		expect(deleteButton()).toBeDisabled();
		await waitFor(() => expect(deleteButton()).toBeEnabled());
		expect(screen.queryByRole('checkbox')).toBeNull();

		fireEvent.click(deleteButton());
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(onConfirmAndDelete).toHaveBeenCalledWith({ force: false });
	});

	it('names uncommitted work and forces only after the box is ticked', async () => {
		check().mockResolvedValue({ ...CLEAN, uncommittedChanges: 3 });
		const { onConfirmAndDelete } = open();

		await screen.findByText(/3 uncommitted changes/);
		expect(deleteButton()).toBeDisabled();
		fireEvent.keyDown(deleteButton(), { key: 'Enter' });
		expect(onConfirmAndDelete).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole('checkbox', { name: 'Delete the folder anyway' }));
		fireEvent.click(deleteButton());
		await waitFor(() => expect(onConfirmAndDelete).toHaveBeenCalledWith({ force: true }));
	});

	it('reports unmerged commits on a branch, which survive the deletion, without asking for force', async () => {
		check().mockResolvedValue({ ...CLEAN, unmergedCommits: 2 });
		open();
		await screen.findByText(/2 commits on feature-1 not merged into another branch/);
		expect(deleteButton()).toBeEnabled();
	});

	it('asks for the explicit choice when the folder could not be checked', async () => {
		check().mockRejectedValue(new Error('Connection refused'));
		open();
		await screen.findByText(/Could not check this folder.*Connection refused/);
		expect(deleteButton()).toBeDisabled();
	});

	it('offers the explicit choice when the removal itself is refused', async () => {
		const { onConfirmAndDelete, onClose } = open();
		onConfirmAndDelete.mockRejectedValueOnce(new Error('1 uncommitted change.'));
		await waitFor(() => expect(deleteButton()).toBeEnabled());
		fireEvent.click(deleteButton());

		await screen.findByText('1 uncommitted change.');
		expect(onClose).not.toHaveBeenCalled();
		expect(deleteButton()).toBeDisabled();
		fireEvent.click(screen.getByRole('checkbox'));
		fireEvent.click(deleteButton());
		await waitFor(() => expect(onConfirmAndDelete).toHaveBeenLastCalledWith({ force: true }));
	});

	it("checks a remote agent's folder on its SSH remote", async () => {
		open({ sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' } });
		await waitFor(() => expect(check()).toHaveBeenCalledWith('/wt/feature-1', 'remote-1'));
	});

	it("never deletes a hosted agent's path on this machine", () => {
		open({ liftedTo: { at: 1 } as unknown as Session['liftedTo'] });
		screen.getByText(/runs on its host/);
		expect(deleteButton()).toBeDisabled();
		expect(check()).not.toHaveBeenCalled();
	});
});
