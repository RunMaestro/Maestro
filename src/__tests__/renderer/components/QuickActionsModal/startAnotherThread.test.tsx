import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QuickActionsModal } from '../../../../renderer/components/QuickActionsModal/QuickActionsModal';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { Session } from '../../../../renderer/types';
import { createMockSession } from '../../../helpers';
import { mockTheme } from '../../../helpers/mockTheme';

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../../../../renderer/services/studioProviderSwitch', async (original) => ({
	...(await original<object>()),
	createQuickConversation: create,
}));
vi.mock('../../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: () => undefined }),
	useGitDetail: () => ({ getFileDetails: () => undefined, refreshGitStatus: vi.fn() }),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));
vi.mock('../../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

function openPalette(session: Partial<Session>) {
	const active = createMockSession({
		id: 'open',
		sessionKind: 'conversation',
		cwd: '/work/app',
		projectRoot: '/work/app',
		...session,
	});
	useSessionStore.setState({ sessions: [active], activeSessionId: 'open' });
	const props = {
		theme: mockTheme,
		sessions: [active],
		activeSessionId: 'open',
		groups: [],
		shortcuts: {},
		initialMode: 'main',
		setQuickActionOpen: vi.fn(),
	};
	render(<QuickActionsModal {...(props as never)} />);
	fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Start Another Thread' } });
	return screen.queryByText('Start Another Thread');
}

describe('Start Another Thread', () => {
	beforeEach(() => {
		create.mockReset();
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
	});

	it('stays on the SSH host and in the project of the open thread', () => {
		const command = openPalette({
			cwd: '/work/worktrees/fix',
			worktreeOf: '/work/app',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'build-box' },
		});
		fireEvent.click(command!);
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({
				workingDir: '/work/app',
				sshRemoteId: 'build-box',
				groupKey: 'ssh:build-box:/work/app',
			})
		);
	});

	it('is not offered on a host that takes no quick thread', () => {
		expect(openPalette({ liftedTo: { peer: 'station' } } as Partial<Session>)).toBeNull();
	});
});

describe('Go to Subagents Tab', () => {
	it('comes and goes with its plugin while the palette is open', () => {
		const setPlugin = (subagents: boolean) =>
			useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, subagents } }));
		setPlugin(false);
		openPalette({});
		fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Go to Subagents Tab' } });
		expect(screen.queryByText('Go to Subagents Tab')).toBeNull();
		act(() => setPlugin(true));
		expect(screen.getByText('Go to Subagents Tab')).toBeInTheDocument();
		act(() => setPlugin(false));
		expect(screen.queryByText('Go to Subagents Tab')).toBeNull();
	});
});
