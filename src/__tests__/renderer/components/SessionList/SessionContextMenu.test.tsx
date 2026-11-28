/**
 * Tests for SessionContextMenu - the Left Bar right-click menu.
 *
 * Focus is on the git action section, which mirrors the header branch pill's
 * dropdown but acts on the right-clicked agent rather than the active one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SessionContextMenu } from '../../../../renderer/components/SessionList/SessionContextMenu';
import {
	gitRunKey,
	useGitCommandRunStore,
	type GitCommandRun,
} from '../../../../renderer/stores/gitCommandRunStore';
import { usePRCreationStore, prRunKey } from '../../../../renderer/stores/prCreationStore';
import type { Session } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import {
	requestMoveBackFromHost,
	requestMoveToHost,
} from '../../../../renderer/services/agentLift';
import { usePeerMirrorStore } from '../../../../renderer/stores/peerMirrorStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import {
	createMirroredPeer,
	replacePeerAgents,
	setPeerConnection,
	type PeerMirrorConnection,
} from '../../../../shared/maestro-lib/client/peer-mirror';
import { resetStores } from '../../../helpers';

const DEFAULT_BRANCH_INFO = { branch: 'feature/login', remote: '', ahead: 2, behind: 3 };
const mockGetBranchInfo = vi.fn(() => DEFAULT_BRANCH_INFO);
const mockRefreshGitStatus = vi.fn().mockResolvedValue(undefined);
const mockGetFileDetails = vi.fn(() => ({
	totalAdditions: 206,
	totalDeletions: 37,
	modifiedCount: 5,
}));
const mockGetFileCount = vi.fn(() => 5);
vi.mock('../../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: mockGetBranchInfo }),
	useGitDetail: () => ({
		getFileDetails: mockGetFileDetails,
		refreshGitStatus: mockRefreshGitStatus,
	}),
	useGitFileStatus: () => ({ getFileCount: mockGetFileCount }),
}));

vi.mock('../../../../renderer/services/git', () => ({
	gitService: { getDiff: vi.fn().mockResolvedValue({ diff: 'diff --git a/x b/x' }) },
}));

// Spread the real module: `resetStores` (from the helpers) imports the store
// itself, so a factory that only returns `notifyCenterFlash` throws at import.
vi.mock('../../../../renderer/stores/centerFlashStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/stores/centerFlashStore')>()),
	notifyCenterFlash: vi.fn(),
}));

const mockOpenModal = vi.fn();
// Spread the real module so a new modalStore export cannot break this mock at
// import time. `fileExplorerStore` calls `registerExternalDestination` at module
// scope, and a factory mock that omits it throws before any test runs.
vi.mock('../../../../renderer/stores/modalStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/stores/modalStore')>()),
	useModalStore: Object.assign(
		vi.fn((selector) => selector({ openModal: mockOpenModal })),
		{ getState: () => ({ openModal: mockOpenModal }) }
	),
}));

vi.mock('../../../../renderer/services/agentLift', () => ({
	requestMoveToHost: vi.fn(),
	requestMoveBackFromHost: vi.fn(),
}));

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'session-1',
		name: 'Test Agent',
		cwd: '/test/repo',
		fullPath: '/test/repo',
		toolType: 'claude-code',
		inputMode: 'ai',
		aiTabs: [],
		terminalTabs: [],
		isGitRepo: true,
		bookmarked: false,
		...overrides,
	} as Session;
}

function renderMenu(overrides: Partial<React.ComponentProps<typeof SessionContextMenu>> = {}) {
	const props = {
		x: 10,
		y: 10,
		theme: mockTheme,
		session: makeSession(),
		groups: [],
		hasWorktreeChildren: false,
		onRename: vi.fn(),
		onEdit: vi.fn(),
		onDuplicate: vi.fn(),
		onToggleBookmark: vi.fn(),
		onMoveToGroup: vi.fn(),
		onDelete: vi.fn(),
		onDismiss: vi.fn(),
		...overrides,
	};
	render(<SessionContextMenu {...props} />);
	return props;
}

describe('SessionContextMenu', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useSessionStore.setState({ sessions: [] });
		mockGetBranchInfo.mockReturnValue(DEFAULT_BRANCH_INFO);
		mockGetFileDetails.mockReturnValue({
			totalAdditions: 206,
			totalDeletions: 37,
			modifiedCount: 5,
		});
		mockGetFileCount.mockReturnValue(5);
	});

	it('draws every icon in the accent except Remove Agent', () => {
		renderMenu({ theme: { ...mockTheme, colors: { ...mockTheme.colors, accent: '#9146ff' } } });
		const iconColor = (label: string) =>
			screen.getByText(label).closest('button')!.querySelector('svg')!.style.color;
		expect(iconColor('Rename')).toBe('rgb(145, 70, 255)');
		expect(iconColor('Edit Agent...')).toBe('rgb(145, 70, 255)');
		// The destructive row keeps an unstyled icon, so it takes the row's error color.
		expect(iconColor('Remove Agent')).toBe('');
	});

	it('names the agent in the accent header band', () => {
		renderMenu();
		const header = screen.getByTestId('context-menu-header');
		expect(header.textContent).toBe('Test Agent');
		expect(header.style.backgroundColor).toBeTruthy();
	});

	it.each(['incoming', 'outgoing'] as const)(
		'opens the clicked agent cluster for %s delegations',
		(direction) => {
			const agent = makeSession({
				id: 'a',
				peerAgents: direction === 'outgoing' ? [{ sessionId: 'b', read: true, write: true }] : [],
			});
			const peer = makeSession({
				id: 'b',
				peerAgents: direction === 'incoming' ? [{ sessionId: 'a', read: true, write: true }] : [],
			});
			useSessionStore.setState({ sessions: [agent, peer] });
			const props = renderMenu({ session: agent });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			fireEvent.click(screen.getByRole('button', { name: 'View Delegation Graph' }));
			expect(mockOpenModal).toHaveBeenCalledWith('delegationGraph', {
				scope: { kind: 'agent', sessionId: 'a' },
			});
			expect(props.onDismiss).toHaveBeenCalledOnce();
		}
	);

	it('hides the delegation graph action for an isolated agent', () => {
		const agent = makeSession({ id: 'a' });
		useSessionStore.setState({ sessions: [agent] });
		renderMenu({ session: agent });
		fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
		expect(screen.queryByRole('button', { name: 'View Delegation Graph' })).toBeNull();
	});

	it('offers Export Agent only when a handler is given, and fires it', () => {
		const onExport = vi.fn();
		const props = renderMenu({ onExport });
		fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
		fireEvent.click(screen.getByText('Export Agent...'));
		expect(onExport).toHaveBeenCalledTimes(1);
		expect(props.onDismiss).toHaveBeenCalled();
	});

	it('hides Export Agent without a handler', () => {
		renderMenu();
		fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
		expect(screen.queryByText('Export Agent...')).not.toBeInTheDocument();
	});

	it('keeps utilities collapsed until Agent Tools opens and excludes its portal from outside clicks', () => {
		const props = renderMenu({ onConfigureCue: vi.fn(), onExport: vi.fn() });
		expect(screen.queryByText('Duplicate...')).not.toBeInTheDocument();
		expect(screen.queryByText('View Git Log')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Agent Tools' }));
		const flyout = screen.getByTestId('session-context-flyout');
		expect(screen.getByTestId('session-context-menu')).not.toContainElement(flyout);
		expect(flyout).toHaveTextContent('Configure Maestro Cue');
		expect(screen.getByRole('button', { name: 'Configure Maestro Cue' })).toHaveStyle({
			color: mockTheme.colors.textMain,
		});
		expect(flyout).toHaveTextContent('Export Agent...');
		expect(flyout).toHaveTextContent('Copy Agent GUID');
		fireEvent.mouseDown(screen.getByText('Duplicate...'));
		expect(props.onDismiss).not.toHaveBeenCalled();
		fireEvent.click(screen.getByText('Duplicate...'));
		expect(props.onDuplicate).toHaveBeenCalledOnce();
		expect(props.onDismiss).toHaveBeenCalledOnce();
	});

	it('switches categories and supports entering and leaving a flyout with arrow keys', () => {
		const props = renderMenu();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));
		expect(screen.getByText('View Git Log')).toBeInTheDocument();
		const tools = screen.getByRole('button', { name: 'Agent Tools' });
		fireEvent.keyDown(tools, { key: 'ArrowRight' });
		expect(screen.queryByText('View Git Log')).not.toBeInTheDocument();
		const duplicate = screen.getByText('Duplicate...');
		expect(duplicate).toHaveFocus();
		fireEvent.keyDown(duplicate, { key: 'Escape' });
		expect(screen.queryByText('Duplicate...')).not.toBeInTheDocument();
		expect(tools).toHaveFocus();
		expect(props.onDismiss).not.toHaveBeenCalled();
		fireEvent.keyDown(tools, { key: 'Escape' });
		expect(props.onDismiss).toHaveBeenCalledOnce();
	});

	it('keeps worktree creation and configuration together under Repository', () => {
		const props = renderMenu({
			session: makeSession({
				worktreeConfig: { basePath: '/worktrees' } as Session['worktreeConfig'],
			}),
			onQuickCreateWorktree: vi.fn(),
			onConfigureWorktrees: vi.fn(),
		});
		expect(screen.queryByText('Create Worktree')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));
		expect(screen.getByTestId('session-context-flyout')).toContainElement(
			screen.getByText('Configure Worktrees')
		);
		for (const name of ['Create Worktree', 'Configure Worktrees']) {
			expect(screen.getByRole('button', { name })).toHaveStyle({
				color: mockTheme.colors.textMain,
			});
		}
		fireEvent.click(screen.getByText('Create Worktree'));
		expect(props.onQuickCreateWorktree).toHaveBeenCalledOnce();
		expect(props.onDismiss).toHaveBeenCalledOnce();
	});

	it('renders the git actions for a git agent', () => {
		renderMenu();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));
		expect(screen.getByTestId('session-context-git-log')).toBeInTheDocument();
		expect(screen.getByTestId('session-context-git-diff')).toBeInTheDocument();
		expect(screen.getByTestId('session-context-git-pull')).toBeInTheDocument();
		expect(screen.getByTestId('session-context-git-push')).toBeInTheDocument();
		expect(screen.getByTestId('session-context-change-branch')).toBeInTheDocument();
		expect(screen.getByTestId('session-context-create-pr')).toBeInTheDocument();
		expect(screen.getByTestId('session-context-create-pr')).toHaveStyle({
			color: mockTheme.colors.textMain,
		});
	});

	it('hides the git actions for a non-git agent', () => {
		renderMenu({ session: makeSession({ isGitRepo: false }) });
		expect(screen.queryByRole('button', { name: /^Repository/ })).not.toBeInTheDocument();
		expect(screen.queryByTestId('session-context-git-log')).not.toBeInTheDocument();
		expect(screen.queryByTestId('session-context-git-diff')).not.toBeInTheDocument();
		expect(screen.queryByTestId('session-context-git-pull')).not.toBeInTheDocument();
		expect(screen.queryByTestId('session-context-create-pr')).not.toBeInTheDocument();
		// Non-git entries still render.
		expect(screen.getByText('Rename')).toBeInTheDocument();
	});

	it('badges pull and push with the behind/ahead counts', () => {
		renderMenu();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));
		expect(screen.getByTestId('session-context-git-pull')).toHaveTextContent('3');
		expect(screen.getByTestId('session-context-git-push')).toHaveTextContent('2');
	});

	// A push dismissed with Run in Background left no trace anywhere until this
	// badge, so the menu that started it now says it is still going.
	it('badges push as running while a backgrounded run is in flight', () => {
		const key = gitRunKey({ operation: 'push', cwd: '/test/repo' });
		useGitCommandRunStore.setState({
			runs: {
				[key]: {
					key,
					runId: 'run-1',
					sessionId: 'session-1',
					operation: 'push',
					cwd: '/test/repo',
					setUpstream: false,
					output: '',
					status: 'running',
					announced: false,
				} as GitCommandRun,
			},
		});
		renderMenu();
		expect(screen.getByTestId('session-context-repository-running')).toHaveTextContent('Pushing');
		expect(screen.getByTestId('session-context-repository-changes')).toHaveTextContent('5');
		expect(screen.queryByTestId('session-context-git-push-running')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		expect(screen.getByTestId('session-context-git-push-running')).toBeInTheDocument();
		// The running badge replaces the ahead count, which is stale mid-push.
		expect(screen.getByTestId('session-context-git-push')).not.toHaveTextContent('2');
		// Pull is untouched: the runs are keyed per operation.
		expect(screen.queryByTestId('session-context-git-pull-running')).not.toBeInTheDocument();
		expect(screen.getByTestId('session-context-git-pull')).toHaveTextContent('3');

		useGitCommandRunStore.setState({ runs: {} });
	});

	// Closing the Create PR form no longer abandons the request, so the row that
	// opens it says the request is still going.
	it('badges Create Pull Request while a backgrounded creation is in flight', () => {
		const key = prRunKey('/test/repo');
		usePRCreationStore.setState({
			runs: {
				[key]: {
					key,
					sessionId: 'session-1',
					worktreePath: '/test/repo',
					sourceBranch: 'feature/login',
					targetBranch: 'main',
					title: 'feature login',
					description: '',
					status: 'running',
					announced: false,
				},
			},
		});
		renderMenu();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		expect(screen.getByTestId('session-context-create-pr-running')).toBeInTheDocument();
		// Clicking the badged row re-opens the form on that same attempt.
		fireEvent.click(screen.getByTestId('session-context-create-pr'));
		expect(mockOpenModal).toHaveBeenCalledWith('createPR', expect.anything());

		usePRCreationStore.setState({ runs: {} });
	});

	// Without this the row offered a diff without saying whether there was one.
	it('badges the diff row with the working-tree change counts', () => {
		renderMenu();
		const summary = screen.getByTestId('session-context-repository-changes');
		expect(summary).toHaveTextContent(/^5$/);
		expect(summary).toHaveAttribute('title', '+206 −37 ~5 in 5 files');
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));
		const row = screen.getByTestId('session-context-git-diff');
		expect(row).toHaveTextContent('206');
		expect(row).toHaveTextContent('37');
		expect(row).toHaveAttribute('title', '+206 −37 ~5 in 5 files');
	});

	it('falls back to a file count when only basic status was polled', () => {
		// Non-active agents are polled without numstat, so they have no line counts.
		mockGetFileDetails.mockReturnValue({
			totalAdditions: 0,
			totalDeletions: 0,
			modifiedCount: 0,
		});
		mockGetFileCount.mockReturnValue(4);
		renderMenu();
		expect(screen.getByTestId('session-context-repository-changes')).toHaveTextContent(/^4$/);
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		const row = screen.getByTestId('session-context-git-diff');
		expect(row).toHaveTextContent('4');
		expect(row).toHaveAttribute('title', '4 files changed');
	});

	it('leaves the diff row unbadged on a clean tree', () => {
		mockGetFileCount.mockReturnValue(0);
		renderMenu();
		expect(screen.queryByTestId('session-context-repository-changes')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		const row = screen.getByTestId('session-context-git-diff');
		expect(row).toHaveTextContent(/^View Git Diff$/);
		expect(row).toHaveAttribute('title', 'No uncommitted changes');
	});

	it('opens the git log for the right-clicked agent, not the active one', () => {
		const props = renderMenu({
			session: makeSession({ id: 'other-agent', cwd: '/other/repo' }),
		});
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-git-log'));

		expect(mockOpenModal).toHaveBeenCalledWith(
			'gitLog',
			expect.objectContaining({ cwd: '/other/repo' })
		);
		expect(props.onDismiss).toHaveBeenCalled();
	});

	it('opens the streaming runner for pull and push against this agent', () => {
		renderMenu({ session: makeSession({ id: 'other-agent', cwd: '/other/repo' }) });
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-git-pull'));
		expect(mockOpenModal).toHaveBeenCalledWith(
			'gitCommandRunner',
			expect.objectContaining({
				operation: 'pull',
				cwd: '/other/repo',
				sessionId: 'other-agent',
				branch: 'feature/login',
			})
		);
	});

	it('uses the live shell cwd for a terminal-mode agent', () => {
		renderMenu({
			session: makeSession({ inputMode: 'terminal', shellCwd: '/test/repo/packages/app' }),
		});
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-git-push'));

		expect(mockOpenModal).toHaveBeenCalledWith(
			'gitCommandRunner',
			expect.objectContaining({ cwd: '/test/repo/packages/app', operation: 'push' })
		);
	});

	it('passes the SSH remote through to the git actions', () => {
		renderMenu({
			session: makeSession({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			} as Partial<Session>),
		});
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-change-branch'));

		expect(mockOpenModal).toHaveBeenCalledWith(
			'branchSwitcher',
			expect.objectContaining({ sshRemoteId: 'remote-1', currentBranch: 'feature/login' })
		);
	});

	it('opens the PR modal for this agent when no explicit handler is given', () => {
		const session = makeSession({ id: 'other-agent' });
		renderMenu({ session });
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-create-pr'));

		expect(mockOpenModal).toHaveBeenCalledWith(
			'createPR',
			expect.objectContaining({ session: expect.objectContaining({ id: 'other-agent' }) })
		);
	});

	it('prefers the supplied onCreatePR handler when present', () => {
		const onCreatePR = vi.fn();
		renderMenu({
			session: makeSession({ parentSessionId: 'parent-1', worktreeBranch: 'feature/x' }),
			onCreatePR,
		});
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-create-pr'));

		expect(onCreatePR).toHaveBeenCalled();
		expect(mockOpenModal).not.toHaveBeenCalledWith('createPR', expect.anything());
	});

	it('hides Create Pull Request when no branch is known', () => {
		mockGetBranchInfo.mockReturnValue({ branch: '', remote: '', ahead: 0, behind: 0 });
		renderMenu();
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		expect(screen.queryByTestId('session-context-create-pr')).not.toBeInTheDocument();
		// The other git actions remain available.
		expect(screen.getByTestId('session-context-git-log')).toBeInTheDocument();
	});

	it('still renders Remove Worktree for a worktree child', () => {
		const onDeleteWorktree = vi.fn();
		renderMenu({
			session: makeSession({ parentSessionId: 'parent-1', worktreeBranch: 'feature/x' }),
			onDeleteWorktree,
		});

		fireEvent.click(screen.getByText('Remove Worktree'));
		expect(onDeleteWorktree).toHaveBeenCalled();
	});

	it('opens the diff for the right-clicked agent and dismisses the menu', async () => {
		const props = renderMenu({
			session: makeSession({ id: 'other-agent', cwd: '/other/repo' }),
		});
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.click(screen.getByTestId('session-context-git-diff'));

		// The diff is fetched asynchronously, but the menu closes immediately.
		expect(props.onDismiss).toHaveBeenCalled();
		await waitFor(() =>
			expect(mockOpenModal).toHaveBeenCalledWith(
				'gitDiff',
				expect.objectContaining({ cwd: '/other/repo' })
			)
		);
	});

	it('lists Move to Group targets in the Left Bar order, ignoring leading emojis', () => {
		// Stored order is arbitrary; the submenu must read in the order the user
		// already scans the sidebar in, and an emoji in the name must not sort a
		// group to the top of the list.
		renderMenu({
			groups: [
				{ id: 'g1', name: 'Zebra', emoji: '🦓', collapsed: false },
				{ id: 'g2', name: '🚀 Apollo', emoji: '🚀', collapsed: false },
				{ id: 'g3', name: 'Mercury', emoji: '☿', collapsed: false },
			],
		});
		fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));

		fireEvent.mouseEnter(screen.getByText('Move to Group').closest('div') as HTMLElement);

		const names = screen
			.getAllByRole('button')
			.map((button) => button.textContent ?? '')
			.filter((text) => ['Zebra', '🚀 Apollo', 'Mercury'].some((name) => text.includes(name)));

		expect(names.map((text) => text.replace(/[^A-Za-z]/g, ''))).toEqual([
			'Apollo',
			'Mercury',
			'Zebra',
		]);
	});

	// The menu itself is `overflow-y: auto` so a long one can scroll, and CSS
	// computes the other axis to `auto` the moment one axis is not `visible`. A
	// flyout rendered INSIDE it is therefore clipped away entirely, which is what
	// made hovering these rows look like nothing happened at all.
	describe('submenu flyouts escape the scrollable menu', () => {
		const GROUPS = [{ id: 'g1', name: 'Alpha', emoji: '🅰️', collapsed: false }];

		function openFlyout(label: string) {
			fireEvent.mouseEnter(screen.getByText(label).closest('div') as HTMLElement);
			return screen.getByTestId('session-context-flyout');
		}

		it('renders the Move to Group flyout outside the menu container', () => {
			renderMenu({
				groups: GROUPS,
				session: makeSession({ groupId: 'g1' }),
				onCreateGroup: vi.fn(),
			});

			const flyout = openFlyout('Move to Group');
			expect(screen.getByRole('button', { name: 'Create New Group' })).toHaveStyle({
				color: mockTheme.colors.textMain,
			});

			expect(screen.getByTestId('session-context-menu')).not.toContainElement(flyout);
			expect(flyout).toContainElement(screen.getByText('Ungrouped'));
		});

		it('renders the Move to Window flyout outside the menu container', () => {
			renderMenu({
				onMoveToNewWindow: vi.fn(),
				onMoveToWindow: vi.fn(),
				windowTargets: [
					{
						windowId: 'w1',
						windowNumber: 1,
						label: 'Main Window',
						isMain: true,
						isCurrentOwner: true,
					},
					{
						windowId: 'w2',
						windowNumber: 2,
						label: 'Window 2',
						isMain: false,
						isCurrentOwner: false,
					},
				],
			});

			const flyout = openFlyout('Move to Window');
			expect(screen.getByRole('button', { name: 'New Window' })).toHaveStyle({
				color: mockTheme.colors.textMain,
			});

			expect(screen.getByTestId('session-context-menu')).not.toContainElement(flyout);
			expect(flyout).toContainElement(screen.getByText('Window 2'));
		});

		// Portaling puts the flyout outside `menuRef`, so the menu's click-outside
		// watcher has to know about it: otherwise mousedown on a submenu item
		// dismisses the menu and the click never reaches the item.
		it('does not dismiss the menu when a flyout item is pressed', () => {
			const props = renderMenu({ groups: GROUPS, session: makeSession({ groupId: 'g1' }) });

			openFlyout('Move to Group');
			const ungrouped = screen.getByText('Ungrouped').closest('button') as HTMLElement;

			fireEvent.mouseDown(ungrouped);
			expect(props.onDismiss).not.toHaveBeenCalled();

			fireEvent.click(ungrouped);
			expect(props.onMoveToGroup).toHaveBeenCalledWith('');
		});

		it('still closes the menu on a mousedown outside both the menu and its flyout', () => {
			const props = renderMenu({ groups: GROUPS, session: makeSession({ groupId: 'g1' }) });

			openFlyout('Move to Group');
			fireEvent.mouseDown(document.body);

			expect(props.onDismiss).toHaveBeenCalled();
		});
	});

	// Move to Host lives in the Agent Tools submenu beside Duplicate and Export.
	describe('Federation (Move to Host)', () => {
		const sshSession = (overrides: Partial<Session> = {}) =>
			makeSession({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
				...overrides,
			});

		function mirror(connection: PeerMirrorConnection = 'connected') {
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Build Box' }),
				[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [] }],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([setPeerConnection(peer, connection).peer]);
		}

		beforeEach(() => {
			resetStores(usePeerMirrorStore);
			// Hosting is opt-in: these cases run with it switched on.
			useSettingsStore.setState({ federationHostedAgents: true });
		});

		afterEach(() => {
			useSettingsStore.setState({ federationHostedAgents: false });
		});

		it('offers Move Back for a moved agent with hosting off and no mirror running', () => {
			for (const hosting of [false, undefined as unknown as boolean]) {
				useSettingsStore.setState({ federationHostedAgents: hosting });
				renderMenu({ session: sshSession({ liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }) });
				fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
				// No mirror: the peer id names the host.
				const item = screen.getByTestId('session-menu-move-back-from-host');
				expect(item).toHaveTextContent('Move Back from Host (box)...');
				fireEvent.click(item);
				expect(requestMoveBackFromHost).toHaveBeenLastCalledWith('session-1', 'Test Agent', 'box');
				// It stays a moved agent: no Move to Host beside it.
				expect(screen.queryByText(/Move to Host/)).not.toBeInTheDocument();
				cleanup();
			}
		});

		it('offers nothing before the mirror knows the remote (opted out, or not loaded yet)', () => {
			renderMenu({ session: sshSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			expect(screen.queryByText(/Move to Host/)).not.toBeInTheDocument();
		});

		it('offers Move to Host for an SSH agent whose remote runs no host (it sets one up first)', () => {
			mirror('not-installed');
			const props = renderMenu({ session: sshSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			const item = screen.getByTestId('session-menu-move-to-host');
			expect(item).toHaveTextContent('Move to Host (Build Box)...');
			expect(item.getAttribute('title')).toMatch(/^Set up a Maestro host on Build Box/);
			fireEvent.click(item);
			expect(requestMoveToHost).toHaveBeenCalledWith('session-1');
			expect(props.onDismiss).toHaveBeenCalled();
		});

		it('offers Move to Host for an SSH agent whose remote is a connected peer', () => {
			mirror();
			const props = renderMenu({ session: sshSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			const item = screen.getByTestId('session-menu-move-to-host');
			expect(item.getAttribute('title')).toMatch(
				/^Run this agent on the Maestro host on Build Box/
			);
			fireEvent.click(item);
			expect(requestMoveToHost).toHaveBeenCalledWith('session-1');
			expect(props.onDismiss).toHaveBeenCalled();
		});

		it('offers one Move to Host when the peer is not connected, and none for a local agent', () => {
			mirror('lost');
			renderMenu({ session: sshSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			// A host that went away is set up again through the same action.
			expect(screen.getAllByText(/Move to Host/)).toHaveLength(1);
			cleanup();
			renderMenu({ session: makeSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			expect(screen.queryByText(/Move to Host/)).not.toBeInTheDocument();
		});

		it('offers Move Back from Host for a hosted agent, connected or not', () => {
			for (const connection of [undefined, 'lost'] as const) {
				mirror(connection);
				const props = renderMenu({
					session: sshSession({ liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }),
				});
				// Beside Move to Host, under Agent Tools.
				fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
				const item = screen.getByTestId('session-menu-move-back-from-host');
				expect(item).toHaveTextContent('Move Back from Host (Build Box)...');
				fireEvent.click(item);
				expect(requestMoveBackFromHost).toHaveBeenLastCalledWith(
					'session-1',
					'Test Agent',
					'Build Box'
				);
				expect(props.onDismiss).toHaveBeenCalled();
				cleanup();
			}
		});

		it('offers no Move Back for an SSH or a local agent', () => {
			mirror();
			renderMenu({ session: sshSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			expect(screen.queryByTestId('session-menu-move-back-from-host')).not.toBeInTheDocument();
			cleanup();
			renderMenu({ session: makeSession() });
			fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
			expect(screen.queryByTestId('session-menu-move-back-from-host')).not.toBeInTheDocument();
		});

		it('local, SSH, and hosted agents get the same rows, but for the one transport toggle', () => {
			mirror();
			const transportToggles = new Set([
				'session-menu-move-to-host',
				'session-menu-move-back-from-host',
			]);
			const rowsFor = (session: Session) => {
				renderMenu({
					session: { ...session, worktreeConfig: { basePath: '/test/wt', watchEnabled: false } },
					onExport: vi.fn(),
					onQuickCreateWorktree: vi.fn(),
					onConfigureWorktrees: vi.fn(),
					onConfigureCue: vi.fn(),
				});
				// Rows sit in the top level and in two submenus whose flyouts draw outside the menu
				// element, one open at a time: read the document with each submenu open in turn.
				const buttons = new Set<HTMLButtonElement>();
				const collect = () =>
					document.body.querySelectorAll('button').forEach((button) => buttons.add(button));
				collect();
				fireEvent.click(screen.getByRole('button', { name: /^Repository/ }));
				collect();
				fireEvent.click(screen.getByRole('button', { name: /^Agent Tools/ }));
				collect();
				const all = Array.from(buttons);
				const rows = all
					.filter((button) => !transportToggles.has(button.getAttribute('data-testid') ?? ''))
					.map((button) => button.textContent?.trim());
				const toggles = new Set(
					all
						.map((button) => button.getAttribute('data-testid') ?? '')
						.filter((testId) => transportToggles.has(testId))
				);
				cleanup();
				return { rows, toggles: toggles.size };
			};
			const local = rowsFor(makeSession());
			const ssh = rowsFor(sshSession());
			const hosted = rowsFor(sshSession({ liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }));
			expect(local.rows).toContain('Rename');
			expect(local.rows).toContain('Create Worktree');
			expect(local.rows).toContain('Configure Maestro Cue');
			expect(ssh.rows).toEqual(local.rows);
			expect(hosted.rows).toEqual(local.rows);
			// The toggle is the transport switch itself: none for local, one for SSH and hosted.
			expect([local.toggles, ssh.toggles, hosted.toggles]).toEqual([0, 1, 1]);
		});

		it("gives a hosted agent a local agent's menu: no address, Reconnect, or Start Host rows", () => {
			for (const connection of [undefined, 'lost'] as const) {
				mirror(connection);
				renderMenu({ session: sshSession({ liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }) });
				expect(screen.queryByText(/Move to Host/)).not.toBeInTheDocument();
				expect(screen.queryByText(/^Copy box:/)).not.toBeInTheDocument();
				expect(screen.queryByText(/Reconnect/)).not.toBeInTheDocument();
				expect(screen.queryByText(/Start Host/)).not.toBeInTheDocument();
				expect(screen.getByText('Rename')).toBeInTheDocument();
				expect(screen.getByText('Edit Agent...')).toBeInTheDocument();
				cleanup();
			}
		});
	});
});
