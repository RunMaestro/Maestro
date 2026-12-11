import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
	LinkStationModalHost,
	requestUnlinkStation,
} from '../../../renderer/components/LinkStationModal';
import { SessionList } from '../../../renderer/components/SessionList/SessionList';
import { buildFederationCommands } from '../../../renderer/components/QuickActionsModal/commands/federationCommands';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { SidebarNavSync } from '../../../renderer/hooks/session/SidebarNavSync';
import { hostedTargetOf } from '../../../renderer/services/hostedTurns';
import {
	followFederationStationLinks,
	startFederationStationSync,
	useFederationStationStore,
} from '../../../renderer/services/federationStations';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useSidebarNavStore } from '../../../renderer/stores/sidebarNavStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';
import { resetStores } from '../../helpers/resetStores';

vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));

vi.mock('../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({ wizardActiveTabs: new Map() }),
}));

const noop = () => {};
const agent: AgentRecord = {
	id: 'same-host-id',
	name: 'Same agent',
	toolType: 'claude-code',
	cwd: '/host/project',
};

function peer(remoteId: string, agents: AgentRecord[]) {
	const entry = createMirroredPeer({ remoteId, peerId: remoteId, name: 'Lab' });
	return { ...replacePeerAgents(entry, agents, [], 1).peer, connection: 'connected' as const };
}

let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
});

it('shows local agents beside two stations and restores the original group on unlink', async () => {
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
	useSessionStore.setState({
		sessions: [saved, local],
		groups: [{ id: 'original', name: 'Original Group', emoji: '', collapsed: false }],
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
			<SessionList
				theme={mockTheme}
				isLiveMode={false}
				webInterfaceUrl={null}
				toggleGlobalLive={async () => {}}
				restartWebServer={async () => null}
				toggleGroup={noop}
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
			/>
			<LinkStationModalHost theme={mockTheme} />
		</LayerStackProvider>
	);

	fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
	fireEvent.click(screen.getByRole('button', { name: /Link Station/ }));
	fireEvent.click(screen.getByRole('button', { name: 'Federation host' }));
	fireEvent.click(screen.getByRole('option', { name: /ssh-one/ }));
	await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Link Station' })));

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
	fireEvent.click(screen.getByRole('button', { name: 'Federation host' }));
	expect(screen.queryByRole('option', { name: /ssh-one/ })).toBeNull();
	fireEvent.click(screen.getByRole('option', { name: /ssh-two/ }));
	await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Link Station' })));

	const navIds = () =>
		useSidebarNavStore
			.getState()
			.visibleRows?.flatMap((row) => (row.type === 'session' ? [row.id] : []));
	expect(screen.getByRole('button', { name: 'Lab · ssh-two, Connected' })).toBeInTheDocument();
	expect(screen.getAllByText('Same agent')).toHaveLength(1);
	expect(navIds()?.sort()).toEqual([local.id, saved.id].sort());
	fireEvent.click(screen.getByText(local.name));
	expect(useSessionStore.getState().activeSessionId).toBe(local.id);
	expect(hostedTargetOf(local)).toBeUndefined();
	fireEvent.click(screen.getByText('Same agent'));
	expect(useSessionStore.getState().activeSessionId).toBe(saved.id);
	expect(useSessionStore.getState().sessions[0]).toBe(saved);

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
	expect(navIds()?.sort()).toEqual([local.id, saved.id, secondRow.id].sort());
	await act(async () =>
		usePeerMirrorStore
			.getState()
			.hydrate([{ ...first, connection: 'lost' }, peer(empty.remoteId, [agent])])
	);
	const firstHeader = screen.getByRole('button', { name: 'Lab · ssh-one, Offline' });
	fireEvent.click(firstHeader);
	expect(firstHeader).toHaveAttribute('aria-expanded', 'false');
	expect(navIds()?.sort()).toEqual([local.id, secondRow.id].sort());
	fireEvent.click(firstHeader);

	fireEvent.click(screen.getByRole('button', { name: 'Unlink Station: Lab · ssh-one' }));
	await act(async () => useModalStore.getState().getData('confirm')?.onConfirm());
	expect(screen.queryByRole('button', { name: 'Lab · ssh-one, Offline' })).toBeNull();
	expect(useSessionStore.getState().sessions[0]).toBe(saved);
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
	expect(useSessionStore.getState().sessions.map((row) => row.id)).toEqual([saved.id, local.id]);
	expect(screen.queryByRole('button', { name: 'Lab, Connected' })).toBeNull();
});
