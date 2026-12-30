/**
 * The host loads GitPillModals only while one of its modals is open, so every
 * modal GitPillModals draws has to be in that condition. One that is missing
 * opens in the store and never reaches the screen.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { AppStandaloneModals } from '../../../renderer/components/AppStandaloneModals';
import { GitStatusProvider } from '../../../renderer/contexts/GitStatusContext';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/components/GitCommandRunnerModal', () => ({
	GitCommandRunnerModal: () => <div data-testid="git-command-runner" />,
}));
vi.mock('../../../renderer/components/BranchSwitcherModal', () => ({
	BranchSwitcherModal: () => <div data-testid="branch-switcher" />,
}));
vi.mock('../../../renderer/components/CheckpointsModal', () => ({
	CheckpointsModal: () => <div data-testid="checkpoints" />,
}));

const repo = { sessionId: 'agent-1', cwd: '/repo' };

const GIT_PILL_MODALS = [
	{
		testId: 'git-command-runner',
		open: () =>
			useModalStore.getState().openModal('gitCommandRunner', { ...repo, operation: 'pull' }),
	},
	{
		testId: 'branch-switcher',
		open: () => useModalStore.getState().openModal('branchSwitcher', repo),
	},
	{
		testId: 'checkpoints',
		open: () => useModalStore.getState().openModal('checkpoints', repo),
	},
];

/** The host reads what these tests need from the stores; the rest belongs to closed modals. */
function renderHost() {
	const props = {
		theme: mockTheme,
		encoreFeatures: {},
		shortcuts: {},
		tabShortcuts: {},
	} as unknown as ComponentProps<typeof AppStandaloneModals>;
	return render(
		<LayerStackProvider>
			<GitStatusProvider sessions={[]}>
				<AppStandaloneModals {...props} />
			</GitStatusProvider>
		</LayerStackProvider>
	);
}

describe('AppStandaloneModals git pill modals', () => {
	beforeEach(() => useModalStore.getState().closeAll());
	afterEach(() => useModalStore.getState().closeAll());

	it.each(GIT_PILL_MODALS)('draws $testId when it opens', async ({ testId, open }) => {
		renderHost();
		expect(screen.queryByTestId(testId)).not.toBeInTheDocument();

		act(() => open());

		await waitFor(() => expect(screen.getByTestId(testId)).toBeInTheDocument());
	});
});
