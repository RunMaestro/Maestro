import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StudioDiffStack } from '../../../renderer/components/StudioDiffStack';
import { StudioWorkingDiff } from '../../../renderer/components/StudioWorkingDiff';
import { GitDiffViewer } from '../../../renderer/components/GitDiffViewer';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { gitService } from '../../../renderer/services/git';
import { parseGitDiff } from '../../../renderer/utils/gitDiffParser';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { parseGitStatusPorcelain } from '../../../shared/gitUtils';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { mockTheme } from '../../helpers/mockTheme';

const { refreshGitStatus, notifyToast } = vi.hoisted(() => ({
	refreshGitStatus: vi.fn(),
	notifyToast: vi.fn(),
}));
vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitDetail: () => ({ refreshGitStatus }),
}));
vi.mock('../../../renderer/stores/notificationStore', () => ({ notifyToast }));
vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		stage: vi.fn(),
		unstage: vi.fn(),
		getStatus: vi.fn(),
		getFolderPlace: vi.fn(),
		revert: vi.fn(),
		commitAll: vi.fn(),
		getReviewDiff: vi.fn(),
	},
}));
vi.mock('../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));
vi.mock('../../../renderer/components/ui/Modal', () => ({
	ModalSubtitle: () => null,
	Modal: ({
		children,
		footer,
		title,
	}: {
		children: React.ReactNode;
		footer: React.ReactNode;
		title: string;
	}) => (
		<div role="dialog" aria-label={title}>
			{children}
			{footer}
		</div>
	),
	ModalFooter: ({
		onConfirm,
		onCancel,
		confirmLabel,
		confirmDisabled,
	}: {
		onConfirm: () => void;
		onCancel: () => void;
		confirmLabel: string;
		confirmDisabled: boolean;
	}) => (
		<>
			<button disabled={confirmDisabled} onClick={onConfirm}>
				{confirmLabel}
			</button>
			<button onClick={onCancel}>Cancel</button>
		</>
	),
}));

const patch = (name: string) =>
	`diff --git a/${name} b/${name}\nindex 1234567..2345678 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+new\n`;
const diffText = patch('src/a.ts') + patch('src/b.ts');
const props = {
	files: parseGitDiff(diffText),
	theme: mockTheme,
	cwd: '/repo',
	sshRemoteId: 'remote',
	viewType: 'unified' as const,
	colorBlindMode: false,
};
beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(gitService.stage).mockResolvedValue({ success: true });
	vi.mocked(gitService.revert).mockResolvedValue({ success: true });
	vi.mocked(gitService.getStatus).mockResolvedValue({ files: [] });
	vi.mocked(gitService.getFolderPlace).mockResolvedValue({ root: '/repo', prefix: '' });
	vi.mocked(gitService.commitAll).mockResolvedValue({ success: true, committed: true });
	vi.mocked(gitService.getReviewDiff).mockResolvedValue({ diff: '' });
	refreshGitStatus.mockResolvedValue(undefined);
	useSettingsStore.setState({
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: false },
	});
});

describe('Studio diff actions', () => {
	it('stages one file or all visible files with the same SSH target and refreshes', async () => {
		const onRefresh = vi.fn().mockResolvedValue(undefined);
		render(<StudioDiffStack {...props} onRefresh={onRefresh} />);
		fireEvent.click(screen.getByRole('button', { name: 'Stage src/a.ts' }));
		await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
		expect(gitService.stage).toHaveBeenCalledWith('/repo', ['src/a.ts'], 'remote');
		fireEvent.click(screen.getByRole('button', { name: 'More for these changes' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'Stage all' }));
		await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2));
		expect(gitService.stage).toHaveBeenLastCalledWith('/repo', ['src/a.ts', 'src/b.ts'], 'remote');
	});

	it.each([
		['More for src/a.ts', 'Revert changes...', ['src/a.ts']],
		['More for these changes', 'Revert all...', ['src/a.ts', 'src/b.ts']],
	])('confirms a revert from %s with exact paths', async (menu, label, paths) => {
		render(<StudioDiffStack {...props} onRefresh={vi.fn().mockResolvedValue(undefined)} />);
		fireEvent.click(screen.getByRole('button', { name: menu as string }));
		fireEvent.click(screen.getByRole('menuitem', { name: label as string }));
		expect(gitService.revert).not.toHaveBeenCalled();
		const dialog = screen.getByRole('dialog', { name: 'Revert changes?' });
		for (const file of paths) expect(within(dialog).getByText(file)).toBeInTheDocument();
		expect(dialog).toHaveTextContent('new files are deleted');
		await act(async () => {
			fireEvent.click(within(dialog).getByRole('button', { name: /^Revert files?$/ }));
		});
		expect(gitService.revert).toHaveBeenCalledWith('/repo', paths, 'remote');
	});

	it('keeps a file collapsed when another file leaves the review', () => {
		const { rerender } = render(<StudioDiffStack {...props} />);
		const header = (path: string) =>
			document.querySelector(`[data-studio-diff-card="${path}"] button[aria-expanded]`)!;
		fireEvent.click(header('src/b.ts'));
		expect(header('src/b.ts')).toHaveAttribute('aria-expanded', 'false');
		rerender(<StudioDiffStack {...props} files={parseGitDiff(patch('src/b.ts'))} />);
		expect(header('src/b.ts')).toHaveAttribute('aria-expanded', 'false');
	});

	describe('hidden lines', () => {
		const files = parseGitDiff(patch('src/a.ts').replace('@@ -1 +1 @@', '@@ -3 +3 @@'));
		const hidden = () => screen.queryByRole('button', { name: 'Show 2 hidden lines' });
		const live = { ...props, files, onRefresh: vi.fn().mockResolvedValue(undefined) };

		it.each([undefined, 'remote'])('are read where the files are (remote: %s)', async (id) => {
			const showFile = vi.fn().mockResolvedValue({ content: 'one\ntwo\nold\n' });
			window.maestro.git.showFile = showFile;
			render(<StudioDiffStack {...live} sshRemoteId={id} />);
			fireEvent.click(hidden()!);
			// Relative to the folder reviewed, which can be below the top of the repository.
			await waitFor(() => expect(showFile).toHaveBeenCalledWith('/repo', 'HEAD', './src/a.ts', id));
			await waitFor(() => expect(hidden()).toBeNull());
		});

		it('are not offered for a saved comparison, whose old side is no commit', () => {
			render(<StudioDiffStack {...props} files={files} />);
			expect(hidden()).toBeNull();
			expect(screen.queryByRole('button', { name: 'Show lines below' })).toBeNull();
		});

		it.each([
			['a commit has moved the lines', { content: 'zero\none\ntwo\nold\n' }, /committed since/],
			['they cannot be read', { error: 'SSH remote not found: r' }, /SSH remote not found/],
		])('stay hidden, and say why, when %s', async (_when, reply, message) => {
			window.maestro.git.showFile = vi.fn().mockResolvedValue(reply);
			render(<StudioDiffStack {...live} />);
			fireEvent.click(hidden()!);
			await waitFor(() =>
				expect(notifyToast).toHaveBeenCalledWith(
					expect.objectContaining({ message: expect.stringMatching(message) })
				)
			);
			expect(hidden()).not.toBeNull();
			expect(screen.queryByText('zero')).toBeNull();
		});
	});

	it('takes both sides of a changed image from the remote, never from this machine', async () => {
		const error = 'Cannot read an image from a remote commit';
		const showFile = vi.fn().mockResolvedValue({ error });
		const readFile = vi.fn().mockResolvedValue('data:image/png;base64,bmV3');
		window.maestro.git.showFile = showFile;
		window.maestro.fs.readFile = readFile;
		const changed = `diff --git a/logo.png b/logo.png\nindex 1234567..89abcde 100644\nBinary files a/logo.png and b/logo.png differ\n`;
		render(<StudioDiffStack {...props} files={parseGitDiff(changed)} />);
		expect(await screen.findByText(error)).toBeInTheDocument();
		expect(document.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,bmV3');
		expect(showFile).toHaveBeenCalledWith('/repo', 'HEAD', 'logo.png', 'remote');
		expect(readFile).toHaveBeenCalledWith('/repo/logo.png', 'remote');
	});

	it('offers the staged file of the folder reviewed, not one below it with the same end', async () => {
		vi.mocked(gitService.getFolderPlace).mockResolvedValue({ root: '/', prefix: 'repo/' });
		vi.mocked(gitService.getStatus).mockResolvedValue({
			files: parseGitStatusPorcelain('M  repo/a.ts\n M repo/repo/a.ts\nM  outside.ts\n'),
		});
		render(<StudioWorkingDiff {...props} diffText={patch('a.ts') + patch('repo/a.ts')} />);
		await screen.findByRole('button', { name: /^Staged/ });
		fireEvent.click(screen.getByRole('button', { name: 'Commit...' }));
		fireEvent.change(screen.getByLabelText('Commit message'), { target: { value: 'One' } });
		fireEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
		await waitFor(() =>
			expect(gitService.commitAll).toHaveBeenCalledWith('/repo', 'One', 'remote', ['a.ts'])
		);
	});

	it('checks no file for a commit while the place of the folder is not known', async () => {
		const edit = (path: string) => ({
			id: path,
			timestamp: 1,
			source: 'tool' as const,
			text: 'Edit',
			metadata: { toolState: { status: 'completed', input: { file_path: path } } },
		});
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'thread',
					aiTabs: [createMockAITab({ id: 'tab', logs: [edit('/repo/a.ts')] })],
					activeTabId: 'tab',
				}),
			],
		});
		vi.mocked(gitService.getFolderPlace).mockResolvedValue({});
		vi.mocked(gitService.getStatus).mockResolvedValue({
			files: parseGitStatusPorcelain('M  repo/a.ts\n'),
		});
		render(
			<StudioWorkingDiff
				{...props}
				sessionId="thread"
				diffText={patch('a.ts') + patch('repo/a.ts')}
			/>
		);
		await act(async () => {});
		fireEvent.click(screen.getByRole('button', { name: 'Commit...' }));
		const dialog = screen.getByRole('dialog', { name: 'Commit' });
		for (const box of within(dialog).getAllByRole('checkbox')) expect(box).not.toBeChecked();
	});

	it('commits both names of a staged rename', async () => {
		const gone = `diff --git a/src/old name.ts b/src/old name.ts\ndeleted file mode 100644\nindex 1234567..0000000\n--- a/src/old name.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`;
		vi.mocked(gitService.getStatus).mockResolvedValue({
			files: parseGitStatusPorcelain('R  "src/old name.ts" -> src/new.ts\n M src/b.ts\n'),
		});
		render(
			<StudioWorkingDiff {...props} diffText={gone + patch('src/new.ts') + patch('src/b.ts')} />
		);
		await screen.findByRole('button', { name: /^Staged/ });
		fireEvent.click(screen.getByRole('button', { name: 'Commit...' }));
		fireEvent.change(screen.getByLabelText('Commit message'), { target: { value: 'Rename' } });
		fireEvent.click(screen.getByRole('button', { name: 'Commit 2 files' }));
		await waitFor(() =>
			expect(gitService.commitAll).toHaveBeenCalledWith('/repo', 'Rename', 'remote', [
				'src/old name.ts',
				'src/new.ts',
			])
		);
	});

	it('opens with a deleted file folded and the others open', () => {
		const gone = `diff --git a/src/gone.ts b/src/gone.ts\ndeleted file mode 100644\nindex 1234567..0000000\n--- a/src/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`;
		render(<StudioDiffStack {...props} files={parseGitDiff(gone + patch('src/a.ts'))} />);
		const header = (path: string) =>
			document.querySelector(`[data-studio-diff-card="${path}"] button[aria-expanded]`)!;
		expect(header('src/gone.ts')).toHaveAttribute('aria-expanded', 'false');
		expect(header('src/a.ts')).toHaveAttribute('aria-expanded', 'true');
	});

	it('opens message entry and commits only after a nonempty message is submitted', async () => {
		render(<StudioDiffStack {...props} onRefresh={vi.fn().mockResolvedValue(undefined)} />);
		fireEvent.click(screen.getByRole('button', { name: 'Commit...' }));
		expect(gitService.commitAll).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Commit 2 files' })).toBeDisabled();
		fireEvent.change(screen.getByLabelText('Commit message'), { target: { value: 'Fix review' } });
		fireEvent.click(screen.getByRole('button', { name: 'Commit 2 files' }));
		await waitFor(() =>
			expect(gitService.commitAll).toHaveBeenCalledWith('/repo', 'Fix review', 'remote', [
				'src/a.ts',
				'src/b.ts',
			])
		);
	});

	it('offers the staged files first and commits exactly the ones left checked', async () => {
		render(
			<StudioDiffStack
				{...props}
				staged={new Map([['src/b.ts', 'staged']])}
				onRefresh={vi.fn().mockResolvedValue(undefined)}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'Commit...' }));
		fireEvent.change(screen.getByLabelText('Commit message'), { target: { value: 'Only b' } });
		fireEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
		await waitFor(() =>
			expect(gitService.commitAll).toHaveBeenCalledWith('/repo', 'Only b', 'remote', ['src/b.ts'])
		);
	});

	it('checks only the files this thread changed', () => {
		render(
			<StudioDiffStack
				{...props}
				threadPaths={new Set(['src/a.ts'])}
				onRefresh={vi.fn().mockResolvedValue(undefined)}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'Commit...' }));
		const dialog = screen.getByRole('dialog', { name: 'Commit' });
		expect(within(dialog).getByLabelText('src/a.ts')).toBeChecked();
		expect(within(dialog).getByLabelText('src/b.ts')).not.toBeChecked();
	});

	it('limits the bulk actions to the changes on screen', async () => {
		render(
			<StudioDiffStack
				{...props}
				threadPaths={new Set(['src/a.ts'])}
				onRefresh={vi.fn().mockResolvedValue(undefined)}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'This thread 1' }));
		fireEvent.click(screen.getByRole('button', { name: 'More for these changes' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'Stage these' }));
		await waitFor(() =>
			expect(gitService.stage).toHaveBeenCalledWith('/repo', ['src/a.ts'], 'remote')
		);
	});

	it('disables mutation buttons throughout the operation and refresh', async () => {
		const { promise, resolve: finish } = Promise.withResolvers<{ success: boolean }>();
		vi.mocked(gitService.stage).mockReturnValue(promise);
		render(<StudioDiffStack {...props} onRefresh={vi.fn().mockResolvedValue(undefined)} />);
		fireEvent.click(screen.getByRole('button', { name: 'More for these changes' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'Stage all' }));
		for (const name of ['Commit...', 'Stage src/a.ts']) {
			expect(screen.getByRole('button', { name })).toBeDisabled();
		}
		await act(async () => {
			finish({ success: true });
		});
		expect(screen.getByRole('button', { name: 'Commit...' })).not.toBeDisabled();
	});

	it('reports failures and refreshes even when git rejects an action', async () => {
		vi.mocked(gitService.stage).mockResolvedValue({ success: false, error: 'index locked' });
		const refresh = vi.fn().mockResolvedValue(undefined);
		render(<StudioDiffStack {...props} onRefresh={refresh} />);
		fireEvent.click(screen.getByRole('button', { name: 'More for these changes' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'Stage all' }));
		await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'red', message: 'index locked' })
		);
	});

	it('refreshes the live pane and centralized git status after an action', async () => {
		render(<StudioWorkingDiff {...props} diffText={diffText} />);
		fireEvent.click(screen.getByRole('button', { name: 'More for these changes' }));
		fireEvent.click(screen.getByRole('menuitem', { name: 'Stage all' }));
		await waitFor(() => expect(screen.getByText('0 files changed')).toBeInTheDocument());
		expect(gitService.getReviewDiff).toHaveBeenCalledWith('/repo', 'remote');
		expect(refreshGitStatus).toHaveBeenCalledOnce();
		expect(screen.queryByRole('button', { name: 'Stage src/a.ts' })).not.toBeInTheDocument();
	});

	it('keeps historical or synthetic diff stacks read-only', () => {
		render(<StudioDiffStack {...props} />);
		expect(
			screen.queryByRole('button', { name: 'More for these changes' })
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'More for these changes' })
		).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Commit...' })).not.toBeInTheDocument();
	});
	it.each([false, true])('only exposes working-tree buttons when Studio is %s', (studio) => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio },
		});
		render(
			<GitDiffViewer
				diffText={diffText}
				cwd="/repo"
				theme={mockTheme}
				onClose={vi.fn()}
				workingTree
			/>
		);
		if (studio) {
			expect(screen.getByRole('button', { name: 'More for these changes' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Commit...' })).toBeInTheDocument();
		} else {
			expect(
				screen.queryByRole('button', { name: 'More for these changes' })
			).not.toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Commit...' })).not.toBeInTheDocument();
		}
	});
});
