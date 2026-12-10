/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewModal } from '../../../../renderer/components/Crew/CrewModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { buildCrewCommands } from '../../../../renderer/components/QuickActionsModal/commands/crewCommands';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { computeCrewWorkspaceHash } from '../../../../renderer/utils/crewWorkspaceHash';

vi.mock('../../../../renderer/components/Crew/CrewStageView', () => ({
	CrewStageView: ({
		boardFilterInputRef,
		onOpenDossier,
	}: {
		boardFilterInputRef?: React.RefObject<HTMLInputElement>;
		onOpenDossier: (id: string) => void;
	}) => (
		<div data-testid="mock-crew-stage-view">
			<input ref={boardFilterInputRef} aria-label="Filter board posts" />
			<button type="button" onClick={() => onOpenDossier('hipster')}>
				Open Mock Dossier
			</button>
		</div>
	),
}));

vi.mock('../../../../renderer/components/Crew/CrewStandupCard', () => ({
	CrewStandupModal: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
		isOpen ? (
			<div data-testid="mock-standup-modal">
				<button type="button" onClick={onClose}>
					Close Standup
				</button>
			</div>
		) : null,
}));

vi.mock('../../../../renderer/components/Crew/CrewYearbookModal', () => ({
	CrewYearbookModal: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
		isOpen ? (
			<div data-testid="mock-yearbook-modal">
				<button type="button" onClick={onClose}>
					Close Yearbook
				</button>
			</div>
		) : null,
}));

describe('CrewModal & buildCrewCommands', () => {
	const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
	const setVisibilityMock = vi.fn().mockResolvedValue(undefined);
	const loadSnapshotMock = vi.fn().mockResolvedValue(undefined);
	const forceRefreshMock = vi.fn().mockResolvedValue(undefined);
	const loadSetupStatusMock = vi.fn().mockResolvedValue(null);
	const loadPushbacksMock = vi.fn().mockResolvedValue([]);
	const loadPostureMock = vi.fn().mockResolvedValue(null);
	const loadMeterMock = vi.fn().mockResolvedValue(null);
	const loadFederationPeersMock = vi.fn().mockResolvedValue([]);
	const unsubEvents = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useCrewStore.setState({
			activeTab: 'stage',
			workspaceScope: 'current',
			floating: false,
			floatingPosition: null,
			selectedNodeId: null,
			selectedLiveSessionId: null,
			dossierModalPersonaId: null,
			standupModalOpen: false,
			yearbookModalOpen: false,
			activePokeBubble: null,
			boardFilterQuery: '',
			rosterFilterQuery: '',
			loading: false,
			federationPeers: [],
			selectedPeerId: null,
			posture: null,
			postureSaving: false,
			postureError: null,
			setVisibility: setVisibilityMock,
			loadSnapshot: loadSnapshotMock,
			forceRefresh: forceRefreshMock,
			loadSetupStatus: loadSetupStatusMock,
			loadPushbacks: loadPushbacksMock,
			loadPosture: loadPostureMock,
			loadMeter: loadMeterMock,
			loadFederationPeers: loadFederationPeersMock,
			subscribeToEvents: () => unsubEvents,
		});
	});

	afterEach(() => {
		(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
	});

	it('renders tabs, toggles floating pop-out, opens Standup/Yearbook, and refreshes telemetry', () => {
		const onClose = vi.fn();
		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div data-testid="mock-setup-banner" />}
					rosterTabSlot={<div data-testid="mock-roster-slot" />}
					watercoolerTabSlot={<div data-testid="mock-watercooler-slot" />}
					dossierDetailModalSlot={<div data-testid="mock-dossier-slot" />}
				/>
			</LayerStackProvider>
		);

		expect(screen.getByTestId('mock-crew-stage-view')).toBeTruthy();
		expect(loadSetupStatusMock).toHaveBeenCalledTimes(1);
		expect(loadPushbacksMock).toHaveBeenCalledTimes(1);
		expect(loadPostureMock).toHaveBeenCalledTimes(1);
		expect(loadMeterMock).toHaveBeenCalledTimes(1);
		expect(loadFederationPeersMock).toHaveBeenCalledTimes(1);

		// Switch tabs
		fireEvent.click(screen.getByTestId('crew-modal-tabs-roster'));
		expect(screen.getByTestId('mock-roster-slot')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-modal-tabs-watercooler'));
		expect(screen.getByTestId('mock-watercooler-slot')).toBeTruthy();

		// Open Standup & Yearbook modals
		fireEvent.click(screen.getByTestId('crew-open-standup-btn'));
		expect(screen.getByTestId('mock-standup-modal')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-open-yearbook-btn'));
		expect(screen.getByTestId('mock-yearbook-modal')).toBeTruthy();

		// Toggle floating pop-out
		fireEvent.click(screen.getByTestId('crew-float-toggle'));
		expect(useCrewStore.getState().floating).toBe(true);

		// Refresh button
		fireEvent.click(screen.getByTestId('crew-refresh-btn'));
		expect(forceRefreshMock).toHaveBeenCalledTimes(1);
	});

	it('executes the 5-rung capture-phase Escape ladder before parking Crew HQ', () => {
		const onClose = vi.fn();
		useCrewStore.setState({
			activeTab: 'stage',
			activePokeBubble: {
				personaId: 'hipster',
				displayName: 'Hipster',
				text: 'Nice spacing.',
				createdAtMs: 1,
			},
			boardFilterQuery: 'pkce',
			selectedNodeId: 'node-1',
			selectedLiveSessionId: 'sess-1',
			dossierModalPersonaId: 'hipster',
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		// Rung 1: Dismiss Desk Poke bubble via Escape key
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().activePokeBubble).toBeNull();
		expect(onClose).not.toHaveBeenCalled();

		// Rung 2: Blur focused filter input while preserving query
		const filterInput = screen.getByLabelText('Filter board posts');
		filterInput.focus();
		expect(document.activeElement).toBe(filterInput);
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().boardFilterQuery).toBe('pkce');

		// Rung 3: Clear board filter query
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().boardFilterQuery).toBe('');
		expect(onClose).not.toHaveBeenCalled();

		// Rung 4a -> 4b -> 4c: Close selected node -> live session -> dossier modal
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedNodeId).toBeNull();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().selectedLiveSessionId).toBeNull();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().dossierModalPersonaId).toBeNull();
		expect(onClose).not.toHaveBeenCalled();

		// Rung 5: Park Crew HQ
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);

		// Explicit EscCloseButton closes directly
		fireEvent.click(screen.getByTestId('crew-modal-esc'));
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it('clears roster filter on Rung 3 when activeTab is roster and pauses on window blur', () => {
		const onClose = vi.fn();
		useCrewStore.setState({
			activeTab: 'roster',
			rosterFilterQuery: 'edgelord',
		});

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={onClose}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(useCrewStore.getState().rosterFilterQuery).toBe('');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent(window, new Event('blur'));
		expect(setVisibilityMock).toHaveBeenCalledWith(true);
		fireEvent(window, new Event('focus'));
		expect(setVisibilityMock).toHaveBeenCalledWith(false);
	});

	it('wires every buildCrewCommands action and returns [] when disabled', () => {
		const openCrewHq = vi.fn();
		const openCrewStandup = vi.fn();
		const openCrewYearbook = vi.fn();
		const toggleCrewFloating = vi.fn();
		const runCrewChaosDrill = vi.fn();
		const setQuickActionOpen = vi.fn();

		expect(
			buildCrewCommands({
				crewEnabled: false,
				crewFloating: false,
				openCrewHq,
				toggleCrewFloating,
				runCrewChaosDrill,
				setQuickActionOpen,
				shortcuts: {},
			})
		).toEqual([]);

		const actions = buildCrewCommands({
			crewEnabled: true,
			crewFloating: true,
			openCrewHq,
			openCrewStandup,
			openCrewYearbook,
			toggleCrewFloating,
			runCrewChaosDrill,
			setQuickActionOpen,
			shortcuts: {},
		});
		expect(actions).toHaveLength(8);
		for (const cmd of actions) {
			cmd.action();
		}
		expect(openCrewHq).toHaveBeenCalledWith();
		expect(openCrewHq).toHaveBeenCalledWith('stage');
		expect(openCrewHq).toHaveBeenCalledWith('roster');
		expect(openCrewHq).toHaveBeenCalledWith('watercooler');
		expect(openCrewStandup).toHaveBeenCalledTimes(1);
		expect(openCrewYearbook).toHaveBeenCalledTimes(1);
		expect(toggleCrewFloating).toHaveBeenCalledTimes(1);
		expect(runCrewChaosDrill).toHaveBeenCalledTimes(1);
		expect(setQuickActionOpen).toHaveBeenCalledTimes(8);

		// Fallback paths when optional Standup/Yearbook callbacks are omitted
		const fallbackActions = buildCrewCommands({
			crewEnabled: true,
			crewFloating: false,
			openCrewHq,
			toggleCrewFloating,
			runCrewChaosDrill,
			setQuickActionOpen,
			shortcuts: {},
		});
		fallbackActions.find((a) => a.id === 'crew-shift-handoff-standup')?.action();
		fallbackActions.find((a) => a.id === 'crew-executive-review-yearbook')?.action();
		expect(openCrewHq).toHaveBeenCalledWith('stage');
		expect(openCrewHq).toHaveBeenCalledWith('roster');
	});

	it('syncs crewStore.workspaceHash from the active session cwd when CrewModal opens', async () => {
		const expectedHash = await computeCrewWorkspaceHash('/tmp/crew-modal-active-ws');
		useSessionStore.setState({
			activeSessionId: 'sess-active-1',
			sessions: [
				{
					id: 'sess-active-1',
					cwd: '/tmp/crew-modal-active-ws',
					projectRoot: '/tmp/crew-modal-active-ws',
				} as never,
			],
		});
		useCrewStore.setState({ workspaceHash: undefined });

		render(
			<LayerStackProvider>
				<CrewModal
					theme={mockTheme}
					isOpen
					onClose={vi.fn()}
					setupBannerSlot={<div />}
					rosterTabSlot={<div />}
					watercoolerTabSlot={<div />}
					dossierDetailModalSlot={<div />}
				/>
			</LayerStackProvider>
		);

		await waitFor(() => {
			expect(useCrewStore.getState().workspaceHash).toBe(expectedHash);
		});

		useSessionStore.setState({ activeSessionId: '', sessions: [] });
	});
});
