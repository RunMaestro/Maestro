import { useRef, type PropsWithChildren } from 'react';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
	LinkStationModalHost,
	requestUnlinkStation,
} from '../../../renderer/components/LinkStationModal';
import { EditAgentModal } from '../../../renderer/components/NewInstanceModal/EditAgentModal';
import { ConfirmModal } from '../../../renderer/components/ConfirmModal';
import { SessionList } from '../../../renderer/components/SessionList/SessionList';
import { buildFederationCommands } from '../../../renderer/components/QuickActionsModal/commands/federationCommands';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useKeyboardNavigation } from '../../../renderer/hooks/keyboard/useKeyboardNavigation';
import { SidebarNavSync } from '../../../renderer/hooks/session/SidebarNavSync';
import { useSessionCategories } from '../../../renderer/hooks/session/useSessionCategories';
import { hostedTargetOf } from '../../../renderer/services/hostedTurns';
import {
	followFederationStationLinks,
	linkFederationStation,
	startFederationStationSync,
	useFederationStationStore,
} from '../../../renderer/services/federationStations';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { updateSessionWith, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useSidebarNavStore } from '../../../renderer/stores/sidebarNavStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AgentRecord, GroupRecord } from '../../../shared/maestro-lib/store/records';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';
import { resetStores } from '../../helpers/resetStores';

vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

vi.mock('../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({ wizardActiveTabs: new Map() }),
}));

vi.mock('../../../renderer/hooks/usePluginGroupings', () => {
	const groupings = [
		{
			id: 'test-plugin:grouping',
			pluginId: 'test-plugin',
			label: 'Test Grouping',
			groups: [
				{ id: 'parent', label: 'Parent' },
				{ id: 'child', label: 'Child', parentId: 'parent' },
			],
			assignments: { 'early-local': 'parent', 'local-id': 'child' },
		},
	];
	return { usePluginGroupings: () => groupings };
});

const noop = () => {};

function SidebarKeys({ children }: PropsWithChildren) {
	const ui = useUIStore();
	const session = useSessionStore();
	const settings = useSettingsStore();
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const keys = useKeyboardNavigation({
		selectedSidebarIndex: ui.selectedSidebarIndex,
		setSelectedSidebarIndex: ui.setSelectedSidebarIndex,
		sidebarExtraSelection: ui.sidebarExtraSelection,
		setSidebarExtraSelection: ui.setSidebarExtraSelection,
		activeSessionId: session.activeSessionId,
		setActiveSessionId: session.setActiveSessionId,
		activeFocus: ui.activeFocus,
		setActiveFocus: ui.setActiveFocus,
		groups: session.groups,
		setGroups: session.setGroups,
		bookmarksCollapsed: ui.bookmarksCollapsed,
		setBookmarksCollapsed: ui.setBookmarksCollapsed,
		inputRef,
		terminalOutputRef: { current: null },
		starredSectionCollapsed: settings.starredSessionsCollapsed,
		setStarredSectionCollapsed: settings.setStarredSessionsCollapsed,
		groupChats: [],
		handleOpenGroupChat: noop,
		groupChatsExpanded: false,
		setGroupChatsExpanded: noop,
		groupChatSortAlphabetical: false,
		showUnreadAgentsOnly: false,
		ungroupedCollapsed: false,
		setUngroupedCollapsed: noop,
	});
	return (
		<div
			onKeyDown={(event) => {
				if (keys.handleSidebarNavigation(event.nativeEvent)) return;
				if (keys.handleEnterToActivate(event.nativeEvent)) return;
				keys.handleTabNavigation(event.nativeEvent);
			}}
		>
			{children}
			<textarea aria-label="Main input" ref={inputRef} />
		</div>
	);
}

function UnlinkConfirmation() {
	const confirm = useModalStore((s) => (s.isOpen('confirm') ? s.getData('confirm') : undefined));
	if (!confirm) return null;
	return (
		<ConfirmModal
			theme={mockTheme}
			message={confirm.message}
			onConfirm={confirm.onConfirm}
			onClose={() => useModalStore.getState().closeModal('confirm')}
		/>
	);
}
const agent: AgentRecord = {
	id: 'same-host-id',
	name: 'Same agent',
	toolType: 'claude-code',
	cwd: '/host/project',
};

function peer(remoteId: string, agents: AgentRecord[], groups: GroupRecord[] = []) {
	const entry = createMirroredPeer({ remoteId, peerId: remoteId, name: 'Lab' });
	return { ...replacePeerAgents(entry, agents, groups, 1).peer, connection: 'connected' as const };
}

let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
	localStorage.clear();
	vi.useRealTimers();
});

function renderStationSidebar() {
	resetStores(
		useFederationStationStore,
		useModalStore,
		usePeerMirrorStore,
		useSessionStore,
		useSettingsStore,
		useSidebarNavStore,
		useUIStore
	);
	const first = peer('ssh-one', [agent]);
	const empty = peer('ssh-two', []);
	const saved = createMockSession({
		id: 'existing-id',
		name: agent.name,
		groupId: 'original',
		bookmarked: true,
		liftedTo: { peer: first.peerId, agentId: agent.id, at: 1 },
		sessionSshRemoteConfig: { enabled: true, remoteId: first.remoteId },
	});
	const local = createMockSession({ id: 'local-id', name: 'Local agent', groupId: 'original' });
	const earlyLocal = createMockSession({
		id: 'early-local',
		name: 'Early agent',
		groupId: 'early',
	});
	useSessionStore.setState({
		sessions: [saved, local, earlyLocal],
		groups: [
			{ id: 'original', name: 'Original Group', emoji: '', collapsed: false },
			{ id: 'early', name: 'Aardvark Group', emoji: '', collapsed: false },
		],
		sessionsLoaded: true,
		sessionsReadOk: true,
	});
	useSettingsStore.setState({ federationHostedAgents: true });
	useUIStore.setState({ leftSidebarOpen: true });
	usePeerMirrorStore.getState().hydrate([first, empty]);
	const unfollow = followFederationStationLinks();
	const stop = startFederationStationSync();
	dispose = () => {
		stop();
		unfollow();
	};

	render(
		<LayerStackProvider>
			<SidebarNavSync />
			<SidebarKeys>
				<SessionList
					theme={mockTheme}
					isLiveMode={false}
					webInterfaceUrl={null}
					toggleGlobalLive={async () => {}}
					restartWebServer={async () => null}
					toggleGroup={(id) =>
						useSessionStore
							.getState()
							.setGroups((groups) =>
								groups.map((group) =>
									group.id === id ? { ...group, collapsed: !group.collapsed } : group
								)
							)
					}
					toggleGroupHidden={noop}
					handleDragStart={noop}
					handleDragOver={noop}
					handleDropOnGroup={noop}
					handleDropOnUngrouped={noop}
					finishRenamingGroup={noop}
					finishRenamingSession={noop}
					startRenamingGroup={noop}
					startRenamingSession={noop}
					showConfirmation={noop}
					createNewGroup={noop}
					setGroupParent={noop}
					addNewSession={noop}
					onEditAgent={noop}
					onNewAgentSession={noop}
					onToggleWorktreeExpanded={(id) =>
						updateSessionWith(id, (row) => ({
							...row,
							worktreesExpanded: !(row.worktreesExpanded ?? true),
						}))
					}
				/>
			</SidebarKeys>
			<LinkStationModalHost theme={mockTheme} />
			<UnlinkConfirmation />
		</LayerStackProvider>
	);

	return { first, empty, saved, local, earlyLocal };
}

function press(key: string) {
	fireEvent.keyDown(document.activeElement ?? document.body, { key });
}

it('draws host groups and worktrees inside a station and folds them without editing local group membership', async () => {
	const { first, empty, saved } = renderStationSidebar();
	const hostGroups = [
		{ id: 'group', name: 'Host projects' },
		{ id: 'nested', name: 'Host apps', parentGroupId: 'group' },
	];
	const worktree = {
		id: 'remote-worktree',
		name: 'Feature agent',
		toolType: 'claude-code',
		cwd: '/host/worktree',
		parentSessionId: agent.id,
		worktreeBranch: 'feature/sidebar',
	};
	await act(async () => {
		usePeerMirrorStore
			.getState()
			.hydrate([
				peer(first.remoteId, [{ ...agent, groupId: 'nested' }, worktree], hostGroups),
				empty,
			]);
		expect(linkFederationStation(first.remoteId)).toBe(true);
	});

	const rows = () =>
		useSidebarNavStore
			.getState()
			.visibleRows?.flatMap((row) => (row.type === 'session' ? [row.id] : []));
	const treeSession = useSessionStore
		.getState()
		.sessions.find((row) => row.liftedTo?.agentId === worktree.id)!;
	const group = screen.getByRole('button', { name: 'Host projects' });
	const subgroup = screen.getByRole('button', { name: 'Host apps' });
	const parent = screen.getByText(saved.name);
	const child = screen.getByText(worktree.name);
	expect(group.compareDocumentPosition(subgroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	expect(subgroup.compareDocumentPosition(parent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	expect(parent.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	expect(child.closest('.tree-child')).toBeInTheDocument();
	const drawn = rows()!;
	expect(drawn).toContain(saved.id);
	expect(drawn[drawn.indexOf(saved.id) + 1]).toBe(treeSession.id);

	fireEvent.click(screen.getByLabelText('Collapse worktrees'));
	expect(screen.queryByText(worktree.name)).toBeNull();
	expect(rows()).not.toContain(treeSession.id);
	fireEvent.click(screen.getByLabelText('Expand worktrees'));
	expect(screen.getByText(worktree.name)).toBeInTheDocument();

	fireEvent.click(group);
	expect(screen.queryByRole('button', { name: 'Host apps' })).toBeNull();
	expect(rows()).not.toContain(saved.id);
	expect(screen.getByRole('button', { name: `Switch to ${saved.name}` })).toBeInTheDocument();
	fireEvent.click(group);
	expect(screen.getByText(worktree.name)).toBeInTheDocument();

	const expandedChild = screen.getByText(worktree.name);
	fireEvent.click(expandedChild);
	act(() => useUIStore.setState({ activeFocus: 'sidebar' }));
	fireEvent.keyDown(expandedChild, { key: 'ArrowDown' });
	const expandedSubgroup = screen.getByRole('button', { name: 'Host apps' });
	expect(expandedSubgroup).toHaveFocus();
	press('ArrowLeft');
	expect(expandedSubgroup).toHaveAttribute('aria-expanded', 'false');
	expect(screen.queryByText(worktree.name)).toBeNull();
	press('ArrowRight');
	expect(expandedSubgroup).toHaveAttribute('aria-expanded', 'true');
	expect(screen.getByText(worktree.name)).toBeInTheDocument();

	const station = screen.getByLabelText('Lab, Connected');
	fireEvent.click(station);
	expect(station).toHaveAttribute('aria-expanded', 'false');
	expect(screen.queryByRole('button', { name: 'Host projects' })).toBeNull();
	expect(rows()).not.toContain(saved.id);
	expect(rows()).not.toContain(treeSession.id);
	fireEvent.click(screen.getByRole('button', { name: `Switch to ${saved.name}` }));
	expect(useSessionStore.getState().activeSessionId).toBe(saved.id);
	fireEvent.click(screen.getByRole('button', { name: `Switch to ${worktree.name}` }));
	expect(useSessionStore.getState().activeSessionId).toBe(treeSession.id);
	expect(station).toHaveAttribute('aria-expanded', 'false');

	expect(useSessionStore.getState().sessions[0].groupId).toBe(saved.groupId);
	expect(
		useSessionStore.getState().sessions.find((row) => row.id === treeSession.id)?.parentSessionId
	).toBeUndefined();
});

it('reaches and operates all controls on an empty connected station using the sidebar cursor', async () => {
	const { empty, local, earlyLocal } = renderStationSidebar();
	await act(async () => expect(linkFederationStation(empty.remoteId)).toBe(true));
	const sidebar = screen.getByText(local.name).closest<HTMLElement>('[data-panel="left"]')!;
	const header = within(sidebar).getByLabelText('Lab, Connected');
	const newAgent = within(sidebar).getByLabelText('New Agent on Lab');
	const unlink = within(sidebar).getByLabelText('Unlink Station: Lab');
	const mainInput = screen.getByLabelText('Main input');
	vi.useFakeTimers({
		toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
	});
	const focusBeforeStation = () => {
		useUIStore
			.getState()
			.setSelectedSidebarIndex(
				useSidebarNavStore.getState().navIndexMap.get(`group:early:${earlyLocal.id}`)!
			);
		sidebar.focus();
	};
	act(() => useSessionStore.getState().setActiveSessionId(local.id));
	act(focusBeforeStation);

	press('ArrowDown');
	expect(header).toHaveFocus();
	press('Enter');
	expect(header).toHaveAttribute('aria-expanded', 'false');
	press(' ');
	expect(header).toHaveAttribute('aria-expanded', 'true');
	press('ArrowDown');
	expect(newAgent).toHaveFocus();
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);
	press('ArrowDown');
	expect(unlink).toHaveFocus();
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);

	fireEvent.keyDown(unlink, { key: 'Tab', shiftKey: true });
	expect(useUIStore.getState().activeFocus).toBe('right');
	expect(unlink).not.toHaveFocus();
	act(focusBeforeStation);
	press('ArrowDown');
	press('ArrowDown');
	expect(newAgent).toHaveFocus();
	press('ArrowDown');
	expect(unlink).toHaveFocus();
	press('Tab');
	act(() => vi.advanceTimersByTime(0));
	expect(mainInput).toHaveFocus();
	expect(useUIStore.getState().activeFocus).toBe('main');

	act(focusBeforeStation);
	press('ArrowDown');
	press('ArrowDown');
	press('ArrowDown');
	expect(unlink).toHaveFocus();
	press('Enter');
	const confirm = within(screen.getByRole('dialog', { name: 'Confirm' })).getByRole('button', {
		name: 'Confirm',
	});
	act(() => vi.advanceTimersToNextFrame());
	expect(confirm).toHaveFocus();
	press('Enter');
	expect(unlink).not.toBeInTheDocument();
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);
});

it('reopens a virtual parent with only nested agents using the keyboard', async () => {
	const { local, earlyLocal } = renderStationSidebar();
	const independent = { ...earlyLocal, id: 'outside-virtual-groups' };
	await act(async () => useSessionStore.getState().setSessions([local, independent]));
	fireEvent.change(screen.getByLabelText('Session grouping mode'), {
		target: { value: 'test-plugin:grouping' },
	});
	const parent = screen.getByRole('button', { name: /^Parent/ });
	const sidebar = parent.closest<HTMLElement>('[data-panel="left"]')!;
	act(() => {
		useSessionStore.getState().setActiveSessionId(independent.id);
		useUIStore
			.getState()
			.setSelectedSidebarIndex(
				useSidebarNavStore.getState().navIndexMap.get(`group:early:${independent.id}`)!
			);
		sidebar.focus();
	});
	press('ArrowDown');
	expect(parent).toHaveFocus();
	press(' ');
	expect(parent).toHaveAttribute('aria-expanded', 'false');
	expect(screen.queryByText(local.name)).toBeNull();
	expect(useSessionStore.getState().activeSessionId).toBe(independent.id);

	press('ArrowDown');
	expect(sidebar).toHaveFocus();
	press('Enter');
	expect(useSessionStore.getState().activeSessionId).toBe(independent.id);
	press('ArrowUp');
	expect(parent).toHaveFocus();
	press('ArrowRight');
	expect(parent).toHaveAttribute('aria-expanded', 'true');
	expect(screen.getByText(local.name)).toBeInTheDocument();
	press('ArrowDown');
	expect(sidebar).toHaveFocus();
	await act(async () => press('Enter'));
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);
});

it('reaches a collapsed Groups+ parent whose only agent is in a subgroup', async () => {
	const { local, earlyLocal } = renderStationSidebar();
	await act(async () => {
		useSettingsStore.setState((settings) => ({
			encoreFeatures: { ...settings.encoreFeatures, groupsPlus: true },
		}));
		useSessionStore.setState({
			sessions: [local, earlyLocal],
			activeSessionId: earlyLocal.id,
			groups: [
				{ id: 'early', name: 'Aardvark Group', emoji: '', collapsed: false },
				{ id: 'parent', name: 'Parent Group', emoji: '', collapsed: true },
				{
					id: 'original',
					name: 'Subgroup',
					emoji: '',
					collapsed: false,
					parentGroupId: 'parent',
				},
			],
		});
	});
	const parent = screen.getByRole('button', { name: 'Parent Group' });
	const sidebar = parent.closest<HTMLElement>('[data-panel="left"]')!;
	expect(screen.queryByText(local.name)).toBeNull();
	act(() => sidebar.focus());
	press('ArrowDown');
	expect(parent).toHaveFocus();
	press('Enter');
	expect(parent).toHaveAttribute('aria-expanded', 'true');
	press('ArrowDown');
	expect(sidebar).toHaveFocus();
	await act(async () => press('Enter'));
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);
});

it('offers the configured shortcut and opens Link Station from the palette', async () => {
	const { first } = renderStationSidebar();
	await act(async () => expect(linkFederationStation(first.remoteId)).toBe(true));
	const [linkFromPalette] = buildFederationCommands({
		peers: [],
		reconnectPeer: noop,
		requestMoveToHost: noop,
		openLinkStation: () => useModalStore.getState().openModal('linkStation'),
		linkStationShortcut: { id: 'linkFederationStation', label: 'Link Station', keys: ['Alt', 'L'] },
		setQuickActionOpen: noop,
	});
	expect(linkFromPalette.shortcut?.keys).toEqual(['Alt', 'L']);
	act(() => linkFromPalette.action());
	fireEvent.click(screen.getByLabelText('Federation host'));
	expect(screen.queryByRole('option', { name: /ssh-one/ })).toBeNull();
	expect(screen.getByRole('option', { name: /ssh-two/ })).toBeInTheDocument();
	const hostList = screen.getByRole('listbox');
	fireEvent.keyDown(hostList, { key: 'End' });
	fireEvent.keyDown(hostList, { key: 'Enter' });
	const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Link Station' });
	expect(confirm).toBeEnabled();
	act(() => confirm.focus());
	press('Enter');
	expect(useFederationStationStore.getState().links).toContainEqual(
		expect.objectContaining({ remoteId: 'ssh-two', linked: true })
	);
});

it('shows local agents beside two stations and restores the original group on unlink', async () => {
	const { first, empty, saved, local, earlyLocal } = renderStationSidebar();
	await act(async () => {
		expect(linkFederationStation(first.remoteId)).toBe(true);
		expect(linkFederationStation(empty.remoteId)).toBe(true);
	});

	const navIds = () =>
		useSidebarNavStore
			.getState()
			.visibleRows?.flatMap((row) => (row.type === 'session' ? [row.id] : []));
	expect(screen.getByLabelText('Lab · ssh-two, Connected')).toBeInTheDocument();
	expect(screen.getAllByText('Same agent')).toHaveLength(1);
	expect(navIds()?.sort()).toEqual([earlyLocal.id, local.id, saved.id].sort());
	fireEvent.click(screen.getByText(local.name));
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);
	expect(hostedTargetOf(local)).toBeUndefined();
	fireEvent.click(screen.getByText('Same agent'));
	expect(useSessionStore.getState().activeSessionId).toBe(saved.id);
	const confirmed = useSessionStore.getState().sessions[0];
	expect(confirmed).toEqual({
		...saved,
		liftedTo: { ...saved.liftedTo, hostRemoteId: first.remoteId },
	});

	await act(async () =>
		usePeerMirrorStore.getState().hydrate([first, peer(empty.remoteId, [agent])])
	);
	expect(screen.getAllByText('Same agent')).toHaveLength(2);
	const secondRow = useSessionStore
		.getState()
		.sessions.find((row) => row.liftedTo?.stationRemoteId)!;
	expect(hostedTargetOf(saved)).toMatchObject({ peerId: first.peerId, agentId: agent.id });
	expect(hostedTargetOf(secondRow)).toMatchObject({
		peerId: empty.peerId,
		agentId: agent.id,
		address: { remoteId: empty.remoteId },
	});
	expect(navIds()?.sort()).toEqual([earlyLocal.id, local.id, saved.id, secondRow.id].sort());
	await act(async () =>
		usePeerMirrorStore
			.getState()
			.hydrate([{ ...first, connection: 'lost' }, peer(empty.remoteId, [agent])])
	);
	const firstHeader = screen.getByLabelText('Lab · ssh-one, Offline');
	fireEvent.click(firstHeader);
	expect(firstHeader).toHaveAttribute('aria-expanded', 'false');
	expect(navIds()?.sort()).toEqual([earlyLocal.id, local.id, secondRow.id].sort());
	fireEvent.click(firstHeader);

	fireEvent.click(screen.getByLabelText('Unlink Station: Lab · ssh-one'));
	await act(async () => useModalStore.getState().getData('confirm')?.onConfirm());
	expect(screen.queryByLabelText('Lab · ssh-one, Offline')).toBeNull();
	expect(useSessionStore.getState().sessions[0]).toBe(confirmed);
	expect(useSidebarNavStore.getState().visibleRows).toContainEqual({
		type: 'session',
		id: saved.id,
		navKey: 'group:original:existing-id',
	});

	const [unlinkFromPalette] = buildFederationCommands({
		peers: [],
		reconnectPeer: noop,
		requestMoveToHost: noop,
		linkedStations: [{ remoteId: empty.remoteId, name: empty.name }],
		requestUnlinkStation,
		setQuickActionOpen: noop,
	});
	act(() => unlinkFromPalette.action());
	await act(async () => useModalStore.getState().getData('confirm')?.onConfirm());
	expect(useSessionStore.getState().sessions.map((row) => row.id)).toEqual([
		saved.id,
		local.id,
		earlyLocal.id,
	]);
	expect(screen.queryByLabelText('Lab, Connected')).toBeNull();
});

it('navigates stations and only visible virtual group rows', async () => {
	const { first, empty, saved, local, earlyLocal } = renderStationSidebar();
	await act(async () => {
		usePeerMirrorStore.getState().hydrate([first, peer(empty.remoteId, [agent])]);
		expect(linkFederationStation(first.remoteId)).toBe(true);
		expect(linkFederationStation(empty.remoteId)).toBe(true);
	});
	const secondRow = useSessionStore
		.getState()
		.sessions.find((row) => row.liftedTo?.stationRemoteId)!;
	const firstHeader = screen.getByLabelText('Lab · ssh-one, Connected');
	const navIds = () =>
		useSidebarNavStore
			.getState()
			.visibleRows?.flatMap((row) => (row.type === 'session' ? [row.id] : []));

	// SessionList draws plugin groups first even if a station sorts before a saved group.
	const grouping = screen.getByLabelText('Session grouping mode');
	fireEvent.change(grouping, { target: { value: 'test-plugin:grouping' } });
	const localRow = screen.getByText(local.name);
	fireEvent.click(localRow);
	act(() => useUIStore.setState({ activeFocus: 'sidebar' }));
	const localIndex = useSidebarNavStore.getState().navIndexMap.get('group:original:local-id');
	expect(localRow.closest('[data-nav-key]')).toHaveAttribute('data-nav-key', `idx:${localIndex}`);
	expect(navIds()).toEqual([earlyLocal.id, local.id, saved.id, secondRow.id]);
	const selectedId = () =>
		useSidebarNavStore.getState().navSessions[useUIStore.getState().selectedSidebarIndex]?.id;

	fireEvent.click(firstHeader);
	const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
		throw new Error('Station storage is full');
	});
	try {
		fireEvent.keyDown(localRow, { key: 'ArrowDown' });
		expect(write).toHaveBeenCalled();
		expect(firstHeader).toHaveAttribute('aria-expanded', 'false');
		expect(selectedId()).toBe(local.id);
		fireEvent.keyDown(localRow, { key: 'Enter' });
		expect(useSessionStore.getState().activeSessionId).toBe(local.id);
	} finally {
		write.mockRestore();
	}
	fireEvent.keyDown(localRow, { key: 'ArrowDown' });
	expect(firstHeader).toHaveAttribute('aria-expanded', 'true');
	expect(selectedId()).toBe(saved.id);
	fireEvent.keyDown(localRow, { key: 'ArrowDown' });
	expect(firstHeader).toHaveFocus();
	press('ArrowDown');
	press('ArrowDown');
	press('ArrowDown');
	expect(selectedId()).toBe(secondRow.id);
	fireEvent.click(firstHeader);
	expect(firstHeader).toHaveAttribute('aria-expanded', 'false');
	press('ArrowUp');
	expect(firstHeader).toHaveAttribute('aria-expanded', 'true');
	expect(selectedId()).toBe(saved.id);
	fireEvent.keyDown(localRow, { key: 'ArrowUp' });
	expect(selectedId()).toBe(local.id);
	const parentRow = screen.getByText(earlyLocal.name);
	fireEvent.click(parentRow);
	act(() => useUIStore.setState({ activeFocus: 'sidebar' }));
	await act(async () => fireEvent.keyDown(parentRow, { key: ' ' }));
	expect(navIds()).toEqual([saved.id, secondRow.id]);
	expect(selectedId()).toBe(saved.id);
	expect(useSessionStore.getState().activeSessionId).toBe(saved.id);
});

it('keeps a confirmed legacy row in its station when another SSH host claims its former label', () => {
	resetStores(useFederationStationStore, usePeerMirrorStore, useSessionStore, useSettingsStore);
	const first = { ...peer('ssh-one', [agent]), peerId: 'old' };
	const saved = createMockSession({
		id: 'legacy',
		liftedTo: { peer: first.peerId, agentId: agent.id, at: 1 },
	});
	useSessionStore.setState({ sessions: [saved] });
	usePeerMirrorStore.getState().hydrate([first]);
	useSettingsStore.setState({ federationHostedAgents: true });
	useFederationStationStore.setState({
		links: [{ remoteId: first.remoteId, peerId: first.peerId, name: first.name, linked: true }],
	});
	const sorted = [saved];
	const { result } = renderHook(() => useSessionCategories('', sorted));
	const groupId = () =>
		result.current.sortedFilteredSessions.find((row) => row.id === saved.id)?.groupId;
	expect(groupId()).toBe('federation-station:ssh-one');
	act(() =>
		useSessionStore.setState({
			sessions: [{ ...saved, liftedTo: { ...saved.liftedTo!, hostRemoteId: first.remoteId } }],
		})
	);
	act(() =>
		usePeerMirrorStore.getState().hydrate([
			{ ...first, peerId: 'new', reportedSinceLink: false },
			{ ...peer('ssh-two', [agent]), peerId: 'old' },
		])
	);
	expect(groupId()).toBe('federation-station:ssh-one');
});

it('shows read-only station ownership in Edit Agent and retains Move Back for a lifted row', async () => {
	const lifted = createMockSession({
		id: 'lifted',
		liftedTo: { peer: 'Lab', agentId: agent.id, at: 1 },
		sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-one' },
	});
	const station = createMockSession({
		...lifted,
		id: 'station',
		liftedTo: { ...lifted.liftedTo!, stationRemoteId: 'ssh-one' },
	});
	const edit = (session: typeof lifted) => (
		<LayerStackProvider>
			<EditAgentModal
				key={session.id}
				isOpen
				onClose={noop}
				onSave={noop}
				theme={mockTheme}
				session={session}
				existingSessions={[station, lifted]}
			/>
		</LayerStackProvider>
	);
	const view = render(edit(station));
	expect(await screen.findByPlaceholderText('Select directory...')).toBeDisabled();
	// Station ownership and hosting live on the SSH tab of the tabbed Edit Agent form.
	fireEvent.click(screen.getByRole('tab', { name: /^SSH/ }));
	expect(screen.queryByTestId('hosted-agent-section')).toBeNull();
	expect(screen.getByText(/Change its SSH settings there/)).toBeInTheDocument();

	view.rerender(edit(lifted));
	// Edit Agent reopens on the last tab used (SSH here); the directory is on General.
	fireEvent.click(await screen.findByRole('tab', { name: /^General/ }));
	expect(await screen.findByPlaceholderText('Select directory...')).toBeEnabled();
	fireEvent.click(screen.getByRole('tab', { name: /^SSH/ }));
	const hosting = await screen.findByRole('switch', { name: /Run on Lab/ });
	expect(hosting).toHaveAttribute('aria-checked', 'true');
	fireEvent.click(hosting);
	expect(useModalStore.getState().isOpen('confirm')).toBe(true);
});
