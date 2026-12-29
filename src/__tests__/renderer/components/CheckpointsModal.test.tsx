/**
 * @file CheckpointsModal.test.tsx
 * @description The checkpoint list and the name field when git answers late.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { CheckpointsModal } from '../../../renderer/components/CheckpointsModal';
import { GitPillModals } from '../../../renderer/components/GitPillModals';
import { gitService } from '../../../renderer/services/git';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';
import { mockTheme } from '../../helpers/mockTheme';
import type { CheckpointListResult, GitCheckpoint } from '../../../shared/gitCheckpoints';

vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: () => undefined }),
	useGitDetail: () => ({ getFileDetails: () => undefined, refreshGitStatus: vi.fn() }),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

const AGENT_A = { sessionId: 'a', cwd: '/repo/a' };
const AGENT_B = { sessionId: 'b', cwd: '/repo/b' };

function checkpoint(id: string): GitCheckpoint {
	return {
		id,
		label: `label ${id}`,
		commitSha: 'c',
		treeSha: 't',
		indexTreeSha: 'i',
		headSha: null,
		branch: null,
		worktreePath: '/repo/a',
		includesIgnored: false,
		origin: 'manual',
		createdAt: 1,
	};
}

const listOf = (...ids: string[]): CheckpointListResult => ({
	success: true,
	checkpoints: ids.map(checkpoint),
});

/** Leave each git call pending, to answer them in any order. */
function holdCalls<T>(method: 'listCheckpoints' | 'createCheckpoint') {
	const answers: Array<(value: T) => void> = [];
	vi.spyOn(gitService, method).mockImplementation(
		() => new Promise((resolve) => answers.push(resolve as (value: T) => void)) as never
	);
	return answers;
}

const nameField = () => screen.getByTestId<HTMLInputElement>('checkpoints-label-input');

describe('CheckpointsModal', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		useModalStore.getState().closeModal('checkpoints');
	});

	it('ignores an older list that answers after a newer one', async () => {
		const answers = holdCalls<CheckpointListResult>('listCheckpoints');
		const { rerender } = renderWithLayerStack(
			<CheckpointsModal theme={mockTheme} data={AGENT_A} onClose={vi.fn()} />
		);
		rerender(<CheckpointsModal theme={mockTheme} data={AGENT_B} onClose={vi.fn()} />);
		expect(answers).toHaveLength(2);

		await act(async () => answers[1](listOf('newer')));
		await act(async () => answers[0](listOf('older')));

		expect(screen.getByTestId('checkpoints-row-newer')).toBeInTheDocument();
		expect(screen.queryByTestId('checkpoints-row-older')).not.toBeInTheDocument();
	});

	it.each([
		['clears the name it used', 'first', ''],
		['keeps a name typed while it was being taken', 'second', 'second'],
	])('%s once the checkpoint is created', async (_case, typed, expected) => {
		vi.spyOn(gitService, 'listCheckpoints').mockResolvedValue(listOf());
		const answers = holdCalls('createCheckpoint');
		renderWithLayerStack(<CheckpointsModal theme={mockTheme} data={AGENT_A} onClose={vi.fn()} />);

		fireEvent.change(nameField(), { target: { value: 'first' } });
		fireEvent.click(screen.getByTestId('checkpoints-create'));
		fireEvent.change(nameField(), { target: { value: typed } });
		await act(async () => answers[0]({ success: true, checkpoint: checkpoint('new') }));

		expect(gitService.createCheckpoint).toHaveBeenCalledWith(
			'/repo/a',
			{ label: 'first', includeIgnored: false },
			undefined,
			undefined
		);
		expect(nameField().value).toBe(expected);
	});

	it('keeps a failed checkpoint on screen when the list answers after it', async () => {
		const lists = holdCalls<CheckpointListResult>('listCheckpoints');
		vi.spyOn(gitService, 'createCheckpoint').mockResolvedValue({
			success: false,
			error: 'snapshot failed',
		});
		renderWithLayerStack(<CheckpointsModal theme={mockTheme} data={AGENT_A} onClose={vi.fn()} />);

		await act(async () => fireEvent.click(screen.getByTestId('checkpoints-create')));
		await act(async () => lists[0](listOf('one')));

		expect(screen.getByTestId('checkpoints-row-one')).toBeInTheDocument();
		expect(screen.getByTestId('checkpoints-error')).toHaveTextContent('snapshot failed');
	});

	it('clears the filter on the first Escape and closes on the second', async () => {
		vi.spyOn(gitService, 'listCheckpoints').mockResolvedValue(
			listOf(...Array.from({ length: 9 }, (_, i) => `c${i}`))
		);
		const onClose = vi.fn();
		renderWithLayerStack(<CheckpointsModal theme={mockTheme} data={AGENT_A} onClose={onClose} />);
		const filter = await screen.findByPlaceholderText('Filter checkpoints...');
		fireEvent.change(filter, { target: { value: 'c3' } });
		expect(screen.queryByTestId('checkpoints-row-c4')).not.toBeInTheDocument();

		fireEvent.keyDown(filter, { key: 'Escape' });
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByTestId('checkpoints-row-c4')).toBeInTheDocument();

		fireEvent.keyDown(filter, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('starts empty when it is opened for another working tree', async () => {
		vi.spyOn(gitService, 'listCheckpoints')
			.mockResolvedValueOnce(listOf('from-a'))
			.mockReturnValue(new Promise(() => {}));
		useModalStore.getState().openModal('checkpoints', AGENT_A);
		renderWithLayerStack(<GitPillModals theme={mockTheme} />);
		await waitFor(() => screen.getByTestId('checkpoints-row-from-a'));
		fireEvent.change(nameField(), { target: { value: 'for a' } });

		act(() => useModalStore.getState().openModal('checkpoints', AGENT_B));

		expect(screen.queryByTestId('checkpoints-row-from-a')).not.toBeInTheDocument();
		expect(nameField().value).toBe('');
	});
});
