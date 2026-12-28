import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioCleanTree } from '../../../renderer/components/StudioCleanTree';
import { updateSessionWith, useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers';
import { mockTheme } from '../../helpers/mockTheme';

const info = { branch: 'main', remote: 'git@example.invalid:a/b.git', ahead: 2, behind: 0 };
vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: () => info }),
	useGitDetail: () => ({ getFileDetails: () => undefined, refreshGitStatus: vi.fn() }),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

describe('after everything is committed', () => {
	let answer: (branch: string) => void;
	beforeEach(() => {
		window.maestro.git.getDefaultBranch = vi.fn(
			() => new Promise((resolve) => (answer = (branch) => resolve({ success: true, branch })))
		) as never;
		useSessionStore.setState({
			sessions: [createMockSession({ id: 's', cwd: '/repo', isGitRepo: true })],
		});
	});
	const open = () =>
		render(<StudioCleanTree theme={mockTheme} sessionId="s" reviewedCwd="/repo" />);

	it('offers no pull request before it knows which branch is the default', async () => {
		open();
		expect(screen.queryByRole('button')).toBeNull();
		await act(async () => answer('main'));
		expect(screen.getByRole('button', { name: 'Push 2 commits' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Create pull request' })).toBeNull();
	});

	it('offers nothing for another repository the terminal has moved to', async () => {
		open();
		await act(async () => answer('main'));
		act(() =>
			updateSessionWith('s', (s) => ({ ...s, inputMode: 'terminal', shellCwd: '/other-repo' }))
		);
		expect(screen.getByText('Everything is committed')).toBeInTheDocument();
		expect(screen.queryByRole('button')).toBeNull();
	});
});
