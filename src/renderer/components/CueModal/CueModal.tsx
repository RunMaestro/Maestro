/**
 * CueModal - Main modal for Maestro Cue dashboard and pipeline editor.
 *
 * Thin shell: layer stack, tab switching, help overlay, unsaved changes
 * confirmation. Delegates:
 *   - Graph data fetch + refresh → useCueGraphData
 *   - Master toggle state + handler → useCueToggle
 *   - Header chrome → CueModalHeader
 *   - Dashboard sections → CueDashboard
 *   - Pipeline tab → CuePipelineEditor (with Fix #3 save-refresh wiring)
 */

import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import type { SshRemoteConfig } from '../../../shared/types';
import { hostVisibleProjectRoot } from '../../../shared/hostVisibleProjectRoot';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useLayerStack } from '../../contexts/LayerStackContext';
import { useBracketTabCycle } from '../../hooks/utils/useBracketTabCycle';
import { useResizableModal } from '../../hooks/ui/useResizableModal';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useCue } from '../../hooks/useCue';
import type { CueSessionStatus } from '../../hooks/useCue';
import { useCuePolicy } from '../../hooks/cue/useCuePolicy';
import { isSusFactorFailOpen } from '../../../shared/cue/screen-status';
import { CueEscalationDrawer } from './policy';
import { CueHelpModal } from '../CueHelpModal';
import { CuePipelineEditor } from '../CuePipelineEditor';
import type { CueGraphTarget } from '../CuePipelineEditor/CuePipelineEditor';
import { pipelinesForSession } from '../CuePipelineEditor/utils/pipelineMembership';
import { generateId } from '../../utils/ids';
import { useSessionStore } from '../../stores/sessionStore';
import { useLiveSessions } from '../../hooks/session/useLiveSessions';
import { openConfirmModal, useModalStore, selectModalData } from '../../stores/modalStore';
import { notifyToast } from '../../stores/notificationStore';
import { captureException } from '../../utils/sentry';
import { cueService } from '../../services/cue';
import { useCueDirtyStore } from '../../stores/cueDirtyStore';
import { useCueGraphData } from '../../hooks/cue/useCueGraphData';
import { useCueToggle } from '../../hooks/cue/useCueToggle';
import { useCueSafetyAcknowledgements } from '../../hooks/cue/useCueSafetyAcknowledgements';
import { groupOpenQuarantines } from '../../utils/cueQuarantine';
import {
	CUE_FAIL_OPEN_ATTENTION_KEY,
	countCueSafetyAttention,
	cueBannerAttentionKeys,
	hasUnacknowledgedAttention,
} from '../../utils/cueSafetyAttention';
import { useCueFleetSummary } from '../../hooks/cue/useCueFleetSummary';
import { CueModalHeader, CUE_MODAL_TAB_IDS, type CueModalTab } from './CueModalHeader';
import { CueBatteryTab } from './CueBatteryTab';
import { CueDashboard } from './CueDashboard';
import { ActivityLog } from './ActivityLog';
import { PipelineListTab } from './PipelineListTab';
import { ScheduledTasksTab } from './ScheduledTasksTab';
import { BackupTab } from './BackupTab';
import { CueSafetyTab } from './CueSafetyTab';
import { CueRuntimeAlertBanner } from './CueRuntimeAlertBanner';
import { CueErrorBanner } from './CueErrorBanner';
import { ResizeHandles } from '../ui/ResizeHandles';

// In-memory only - last tab the user was on. Reopening the modal lands here
// instead of snapping back to Dashboard, matching how the Settings modal
// behaves. Resets on app restart by design, and an explicit `initialTab`
// (a deep link, `maestro-cli open cue --tab ...`) always wins over it.
let lastOpenCueTab: CueModalTab | null = null;

/** Test-only: clear the remembered tab so suites that assume a fresh open
 *  aren't polluted by a prior test in the same file. */
export function __resetLastOpenCueTabForTests(): void {
	lastOpenCueTab = null;
}

export interface CueModalProps {
	theme: Theme;
	onClose: () => void;
	cueShortcutKeys?: string[];
}

export function CueModal({ theme, onClose, cueShortcutKeys }: CueModalProps) {
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	const {
		sessions,
		activeRuns,
		activityLog,
		queueStatus,
		loading,
		error,
		leaseBlockedReason,
		enable,
		disable,
		stopRun,
		stopAll,
		triggerSubscription,
		refresh,
	} = useCue();

	// Live agents only: a dormant Pianola (flag off) is neither listed nor schedulable.
	const allSessions = useLiveSessions();
	const groups = useSessionStore((state) => state.groups);
	const setActiveSessionId = useSessionStore((state) => state.setActiveSessionId);
	const [hostRemotes, setHostRemotes] = useState<SshRemoteConfig[] | null>(null);
	useEffect(() => {
		let cancelled = false;
		async function loadRemotes() {
			try {
				const remotes = await window.maestro.settings.get('sshRemotes');
				if (!cancelled) setHostRemotes(Array.isArray(remotes) ? remotes : []);
			} catch (error) {
				captureException(error, { extra: { context: 'Cue host mount configuration' } });
			}
		}
		void loadRemotes();
		return () => {
			cancelled = true;
		};
	}, []);
	const sessionInfoList = useMemo(
		() =>
			allSessions.map((s) => ({
				id: s.id,
				groupId: s.groupId,
				name: s.name,
				toolType: s.toolType,
				projectRoot:
					s.sessionSshRemoteConfig?.enabled && hostRemotes === null
						? undefined
						: hostVisibleProjectRoot(s, hostRemotes ?? []) || undefined,
			})),
		[allSessions, hostRemotes]
	);

	// Agents that can own a scheduled task. Terminal agents are excluded: they
	// have no AI turn to send a prompt into.
	const activeSessionId = useSessionStore((state) => state.activeSessionId);
	const scheduledTaskAgents = useMemo(
		() =>
			allSessions
				.filter((s) => s.toolType !== 'terminal')
				.map((s) => ({ id: s.id, name: s.name, toolType: s.toolType })),
		[allSessions]
	);

	const handleSwitchToSession = useCallback(
		(id: string) => {
			setActiveSessionId(id);
			onClose();
		},
		[setActiveSessionId, onClose]
	);

	// Counting leaseBlockedReason keeps the switch on while waiting for a peer's
	// lease so one click routes to disable() and cancels the pending retry.
	const isEnabled = sessions.some((s) => s.enabled) || leaseBlockedReason !== null;
	const { toggling, handleToggle } = useCueToggle({ isEnabled, enable, disable });

	// Help modal state
	const [showHelp, setShowHelp] = useState(false);

	// Policy state & runtime escalation slide-over drawer
	const cuePolicy = useCuePolicy();
	const layerStack = useLayerStack();
	const layerStackRef = useRef(layerStack);
	layerStackRef.current = layerStack;

	// Activity Log & Safety Audit search state - lifted here so the modal layer
	// escape handler clears an active filter before closing the modal.
	const [activitySearchQuery, setActivitySearchQuery] = useState('');
	const activitySearchInputRef = useRef<HTMLInputElement>(null);
	const activitySearchQueryRef = useRef(activitySearchQuery);
	activitySearchQueryRef.current = activitySearchQuery;

	const [auditSearchQuery, setAuditSearchQuery] = useState('');
	const auditSearchInputRef = useRef<HTMLInputElement>(null);
	const auditSearchQueryRef = useRef(auditSearchQuery);
	auditSearchQueryRef.current = auditSearchQuery;

	const handleLayerEscape = () => {
		// The help guide registers its own layer above this one (CUE_HELP), so
		// Escape while the guide is open is handled there - it never reaches here.
		// If Activity Log or Safety Audit search is focused with text, clear it
		// instead of closing. First Escape clears, second Escape closes the modal.
		if (
			document.activeElement === activitySearchInputRef.current &&
			activitySearchQueryRef.current.length > 0
		) {
			setActivitySearchQuery('');
			return;
		}
		if (
			document.activeElement === auditSearchInputRef.current &&
			auditSearchQueryRef.current.length > 0
		) {
			setAuditSearchQuery('');
			return;
		}
		// Skip the dirty-changes confirmation when a save is already in flight -
		// the save promise lives in the persistence hook and continues running
		// after CueModal unmounts (it toasts success/failure when it lands).
		// Forcing the user to wait or discard would defeat the whole point of
		// being able to close mid-save.
		const cueDirtyState = useCueDirtyStore.getState();
		if (cueDirtyState.pipelineDirty && !cueDirtyState.pipelineSaving) {
			openConfirmModal('You have unsaved changes in the pipeline editor. Discard and close?', () =>
				onCloseRef.current()
			);
			return;
		}
		onCloseRef.current();
	};
	const cardRef = useRef<HTMLDivElement>(null);
	useModalLayer(MODAL_PRIORITIES.CUE_MODAL, undefined, handleLayerEscape, {
		containerRef: cardRef,
	});

	// Read initial tab from modal data (e.g., when navigating from YAML editor)
	// Resolved once in the lazy initializer rather than via a restore effect:
	// under StrictMode a restore-via-effect double-fires and clobbers the
	// remembered value with the default before it lands.
	const cueModalData = useModalStore(selectModalData('cueModal'));
	const [activeTab, setActiveTab] = useState<CueModalTab>(
		() => cueModalData?.initialTab ?? lastOpenCueTab ?? 'dashboard'
	);
	const [escalationDrawerOpen, setEscalationDrawerOpen] = useState<boolean>(() =>
		Boolean(cueModalData?.escalationId)
	);
	const [focusedEscalationId, setFocusedEscalationId] = useState<string | null>(
		() => cueModalData?.escalationId ?? null
	);
	const escalationDrawerOpenRef = useRef(escalationDrawerOpen);
	escalationDrawerOpenRef.current = escalationDrawerOpen;

	// Remember the tab for the next open.
	useEffect(() => {
		lastOpenCueTab = activeTab;
	}, [activeTab]);

	// Live deep-link handler while CueModal is already mounted (e.g., clicking
	// an escalation toast or running `maestro-cli open cue --tab safety`).
	const prevDeepLinkRef = useRef<{
		initialTab?: CueModalTab;
		escalationId?: string;
	}>({
		initialTab: cueModalData?.initialTab,
		escalationId: cueModalData?.escalationId,
	});
	useEffect(() => {
		const nextTab = cueModalData?.initialTab;
		const nextEscalationId = cueModalData?.escalationId;
		const prev = prevDeepLinkRef.current;

		if (nextTab && nextTab !== prev.initialTab) {
			if (nextTab !== 'pipeline') setPendingGraphTarget(null);
			setActiveTab(nextTab);
		}
		if (nextEscalationId && nextEscalationId !== prev.escalationId) {
			setFocusedEscalationId(nextEscalationId);
			setEscalationDrawerOpen(true);
		}
		prevDeepLinkRef.current = {
			initialTab: nextTab,
			escalationId: nextEscalationId,
		};
	}, [cueModalData?.initialTab, cueModalData?.escalationId]);

	// Graph data (owned by hook: fetch on mount + tab change, cancellation race guard, refreshGraphData)
	const {
		graphSessions,
		graphError,
		initialLoading: graphInitialLoading,
		loadCount: graphLoadCount,
		dashboardPipelines,
		subscriptionPipelineMap,
		refreshGraphData,
	} = useCueGraphData({ activeTab, sessionInfoList });

	// Reset pipeline dirty state when the modal unmounts
	useEffect(() => {
		return () => {
			useCueDirtyStore.getState().resetAll();
		};
	}, []);

	// The fleet panels are only fetched while the Dashboard tab is showing: the
	// summary is a few aggregate queries, but there is no reason to poll them
	// behind another tab.
	const {
		summary: fleetSummary,
		error: fleetError,
		refresh: refreshFleet,
	} = useCueFleetSummary(activeTab === 'dashboard');

	// Which agent's Pipeline List section to show: from a right-click "open
	// Cue" on that agent, or from a Needs attention row. A new object per
	// request, so asking for the same agent twice still scrolls to it.
	const [focusAgent, setFocusAgent] = useState<{ sessionId: string } | null>(() =>
		cueModalData?.focusSessionId ? { sessionId: cueModalData.focusSessionId } : null
	);

	const handleEditYaml = useCallback((session: CueSessionStatus) => {
		useModalStore.getState().openModal('cueYamlEditor', {
			sessionId: session.sessionId,
			projectRoot: session.projectRoot,
		});
	}, []);

	const [pendingGraphTarget, setPendingGraphTarget] = useState<CueGraphTarget | null>(null);

	// Every tab change goes through here, so a focus or graph target meant for
	// one tab never outlives a move to another (the graph links included).
	const handleSetActiveTab = useCallback((tab: CueModalTab) => {
		if (tab !== 'pipeline') {
			setPendingGraphTarget(null);
			setPipelineNameToOpen(null);
		}
		if (tab !== 'pipeline-list') setFocusAgent(null);
		setActiveTab(tab);
	}, []);

	// Jump to the graph tab with a specific pipeline pre-selected. The nonce is
	// what lets the editor re-apply the same target on a repeat click.
	const handleViewInGraph = useCallback(
		(pipelineId: string | null) => {
			handleSetActiveTab('pipeline');
			setPendingGraphTarget({ id: pipelineId, nonce: generateId() });
		},
		[handleSetActiveTab]
	);

	const handleViewInGraphFromSession = useCallback(
		(session: CueSessionStatus) => {
			// Resolve by session membership, not by color: several pipelines can
			// share a color, and a command-only pipeline has no agent node to
			// match at all. `pipelinesForSession` covers both, plus pipelines the
			// agent declares in its cue.yaml without appearing in.
			const owned = pipelinesForSession(session.sessionId, dashboardPipelines, graphSessions);
			if (owned.length === 1) {
				handleViewInGraph(owned[0].id);
				return;
			}
			// More than one: stay in the All Pipelines view but scope it to this
			// agent's pipelines, so the user sees their fleet instead of everyone's.
			// Zero: no scope to apply - fall through to the unfiltered view.
			handleSetActiveTab('pipeline');
			setPendingGraphTarget({
				id: null,
				nonce: generateId(),
				scope:
					owned.length > 1
						? {
								sessionId: session.sessionId,
								sessionName: session.sessionName,
								pipelineIds: owned.map((p) => p.id),
							}
						: undefined,
			});
		},
		[dashboardPipelines, graphSessions, handleViewInGraph, handleSetActiveTab]
	);

	const handleRemoveCue = useCallback(
		(session: CueSessionStatus) => {
			openConfirmModal(
				`Remove Cue configuration for "${session.sessionName}"?\n\nThis will delete the cue.yaml file from this project. This cannot be undone.`,
				async () => {
					try {
						const { preservedForeign } = await cueService.deleteYaml(
							session.projectRoot,
							session.sessionId
						);
						if (preservedForeign > 0) {
							notifyToast({
								title: "Kept another computer's pipelines",
								message: `cue.yaml stays: ${preservedForeign} subscription${preservedForeign === 1 ? '' : 's'} in it belong to an agent on another computer. Only this computer's subscriptions were removed.`,
								type: 'info',
							});
						}
					} catch (err) {
						captureException(err, {
							extra: { context: 'handleRemoveCue', projectRoot: session.projectRoot },
						});
						notifyToast({
							title: 'Failed to remove Cue configuration',
							message: 'Could not delete cue.yaml. Check file permissions.',
							type: 'error',
						});
						return;
					}
					// The graph drives the pipeline list and count, so it goes stale too.
					refreshGraphData();
					try {
						await refresh();
					} catch (err) {
						captureException(err, {
							extra: { context: 'handleRemoveCue', projectRoot: session.projectRoot },
						});
						notifyToast({
							title: 'Failed to refresh project',
							message: 'Cue configuration was removed but the view could not be refreshed.',
							type: 'error',
						});
					}
				}
			);
		},
		[refresh, refreshGraphData]
	);

	// Close with unsaved changes confirmation. A save in flight bypasses the
	// confirmation (see escape handler above for the rationale).
	const handleCloseWithConfirm = useCallback(() => {
		const cueDirtyState = useCueDirtyStore.getState();
		if (cueDirtyState.pipelineDirty && !cueDirtyState.pipelineSaving) {
			openConfirmModal('You have unsaved changes in the pipeline editor. Discard and close?', () =>
				onClose()
			);
			return;
		}
		onClose();
	}, [onClose]);

	const handleOpenSafetySettings = useCallback(() => {
		const cueDirtyState = useCueDirtyStore.getState();
		if (cueDirtyState.pipelineDirty && !cueDirtyState.pipelineSaving) {
			openConfirmModal(
				'You have unsaved changes in the pipeline editor. Discard and open Safety settings?',
				() => {
					onCloseRef.current();
					useModalStore
						.getState()
						.openModal('settings', { tab: 'encore', settingId: 'encore-cue-safety' });
				}
			);
			return;
		}
		onCloseRef.current();
		useModalStore
			.getState()
			.openModal('settings', { tab: 'encore', settingId: 'encore-cue-safety' });
	}, []);

	// Wrap tab switching so navigating away from the pipeline tab clears the
	// pending selection token - prevents a stale nonce from re-snapping the editor
	// to the "View in Graph" target on the next remount.
	// Leaving Pipeline List likewise drops a consumed agent focus, so coming back
	// keeps the user's own grouping, filter and search.
	// A right-click "open Cue" on another agent while the modal is already open
	// replaces the modal data without remounting: apply its tab and focus too.
	const appliedModalDataRef = useRef(cueModalData);
	useEffect(() => {
		if (cueModalData === appliedModalDataRef.current) return;
		appliedModalDataRef.current = cueModalData;
		if (!cueModalData?.focusSessionId) return;
		setFocusAgent({ sessionId: cueModalData.focusSessionId });
		if (cueModalData.initialTab) handleSetActiveTab(cueModalData.initialTab);
	}, [cueModalData, handleSetActiveTab]);

	const handleOpenAgent = useCallback(
		(sessionId: string) => {
			setFocusAgent({ sessionId });
			handleSetActiveTab('pipeline-list');
		},
		[handleSetActiveTab]
	);

	// Fleet panels name pipelines; the graph selects them by id.
	// A Dashboard link names a pipeline; the graph knows it by id. A name that
	// does not resolve yet (the graph is still loading, or its last read failed)
	// waits for the next successful load, which switching to the graph tab or
	// Retry starts, rather than opening the unfiltered view. A failed read is
	// not a load: it sets graphError and leaves graphLoadCount alone. A name that load still lacks (a pipeline
	// removed since the summary was read) falls back to All Pipelines.
	const [pipelineNameToOpen, setPipelineNameToOpen] = useState<{
		name: string;
		afterLoad: number;
	} | null>(null);
	const handleOpenPipelineByName = useCallback(
		(pipelineName: string) => {
			const id = dashboardPipelines.find((p) => p.name === pipelineName)?.id;
			if (id === undefined) {
				handleSetActiveTab('pipeline');
				setPipelineNameToOpen({ name: pipelineName, afterLoad: graphLoadCount });
				return;
			}
			handleViewInGraph(id ?? null);
		},
		[dashboardPipelines, graphLoadCount, handleSetActiveTab, handleViewInGraph]
	);
	useEffect(() => {
		if (pipelineNameToOpen === null || graphLoadCount <= pipelineNameToOpen.afterLoad) return;
		setPipelineNameToOpen(null);
		handleViewInGraph(
			dashboardPipelines.find((p) => p.name === pipelineNameToOpen.name)?.id ?? null
		);
	}, [pipelineNameToOpen, graphLoadCount, dashboardPipelines, handleViewInGraph]);

	// Cmd/Ctrl+Shift+[/] cycles between tabs. Disabled while help or the escalation
	// drawer is open, and ignored while a higher-priority policy/confirmation modal
	// is up, so those surfaces keep full ownership of keyboard navigation.
	useBracketTabCycle({
		enabled: !showHelp && !escalationDrawerOpen,
		values: CUE_MODAL_TAB_IDS,
		active: activeTab,
		onChange: (tab) => {
			const topLayer = layerStackRef.current.getTopLayer?.();
			if (topLayer && topLayer.priority > MODAL_PRIORITIES.CUE_MODAL) return;
			handleSetActiveTab(tab);
		},
	});

	const handleOpenHelp = useCallback(() => setShowHelp(true), []);
	const handleCloseHelp = useCallback(() => setShowHelp(false), []);
	const handleOpenEscalationDrawer = useCallback((escalationId?: string) => {
		if (escalationId) {
			setFocusedEscalationId(escalationId);
		}
		setEscalationDrawerOpen(true);
	}, []);
	const handleCloseEscalationDrawer = useCallback(() => {
		setEscalationDrawerOpen(false);
		setFocusedEscalationId(null);
	}, []);
	const handleOpenPolicyReceipt = useCallback(
		(receiptId: string) => {
			setAuditSearchQuery(receiptId);
			handleSetActiveTab('safety');
		},
		[handleSetActiveTab]
	);

	const susFactorFailOpen = isSusFactorFailOpen(cuePolicy.screenStatus);

	// What the safety surfaces warn about, and what this window already waved
	// off. The banner hides once every open item is acknowledged; the Safety tab
	// badge keeps counting them so there is always a way back.
	const bannerAttentionKeys = useMemo(
		() => cueBannerAttentionKeys({ escalations: cuePolicy.escalations, susFactorFailOpen }),
		[cuePolicy.escalations, susFactorFailOpen]
	);
	const safetyAcks = useCueSafetyAcknowledgements(
		bannerAttentionKeys,
		!cuePolicy.loading && !cuePolicy.error && cuePolicy.presetState !== null
	);
	const failOpenAcknowledged = safetyAcks.acknowledged.has(CUE_FAIL_OPEN_ATTENTION_KEY);
	const showSafetyBanner = hasUnacknowledgedAttention(bannerAttentionKeys, safetyAcks.acknowledged);
	const quarantinedItems = useMemo(
		() => groupOpenQuarantines(cuePolicy.susFactorBlocks).length,
		[cuePolicy.susFactorBlocks]
	);
	const safetyAttention = useMemo(
		() =>
			countCueSafetyAttention({
				escalations: cuePolicy.escalations,
				quarantinedItems,
				susFactorFailOpen,
				failOpenAcknowledged,
			}),
		[cuePolicy.escalations, quarantinedItems, susFactorFailOpen, failOpenAcknowledged]
	);
	const { acknowledge: acknowledgeSafety, restore: restoreSafetyWarning } = safetyAcks;
	const handleDismissSafetyBanner = useCallback(
		() => acknowledgeSafety(bannerAttentionKeys),
		[acknowledgeSafety, bannerAttentionKeys]
	);
	const handleAcknowledgeFailOpen = useCallback(
		() => acknowledgeSafety([CUE_FAIL_OPEN_ATTENTION_KEY]),
		[acknowledgeSafety]
	);
	const handleRestoreFailOpenWarning = useCallback(
		() => restoreSafetyWarning(CUE_FAIL_OPEN_ATTENTION_KEY),
		[restoreSafetyWarning]
	);

	// Retry re-fetches both streams so a transient graph-fetch failure and a
	// main Cue status failure both clear on one click. The fleet summary only
	// matters on the Dashboard, which fetches it again whenever it is shown.
	const handleRetry = useCallback(() => {
		refresh();
		refreshGraphData();
		if (activeTab === 'dashboard') void refreshFleet();
	}, [refresh, refreshGraphData, refreshFleet, activeTab]);
	const resizableModal = useResizableModal({
		resizeKey: 'cue',
		defaultSize: { width: 1200, height: 760 },
		minSize: { width: 760, height: 520 },
		externalRef: cardRef,
	});

	return (
		<>
			{createPortal(
				<div
					className="fixed inset-0 flex items-center justify-center"
					style={{ zIndex: MODAL_PRIORITIES.CUE_MODAL }}
					onClick={(e) => {
						if (e.target === e.currentTarget) handleCloseWithConfirm();
					}}
				>
					{/* Backdrop */}
					<div className="absolute inset-0 bg-black/50" />

					{/* Modal */}
					<div
						ref={resizableModal.modalRef}
						role="dialog"
						aria-modal="true"
						aria-label="Maestro Cue"
						className="relative rounded-xl shadow-2xl flex flex-col select-none"
						style={{
							...resizableModal.style,
							backgroundColor: theme.colors.bgMain,
							border: `1px solid ${theme.colors.border}`,
						}}
						data-modal-resize-key="cue"
					>
						<ResizeHandles
							onResizeStart={resizableModal.onResizeStart}
							accentColor={theme.colors.accent}
							onResetSize={resizableModal.onResetSize}
							canReset={resizableModal.canReset}
						/>

						<CueModalHeader
							theme={theme}
							activeTab={activeTab}
							setActiveTab={handleSetActiveTab}
							isEnabled={isEnabled}
							toggling={toggling}
							handleToggle={handleToggle}
							onOpenHelp={handleOpenHelp}
							onClose={handleCloseWithConfirm}
							safetyPresetLabel={cuePolicy.presetState?.config.label ?? 'Balanced'}
							safetyWaivers={cuePolicy.waivers}
							safetyEscalations={cuePolicy.escalations}
							safetyNowMs={cuePolicy.nowMs}
							susFactorFailOpen={safetyAttention.failOpen}
							screenStatus={cuePolicy.screenStatus}
							onOpenEscalations={() => handleOpenEscalationDrawer()}
							safetyAttentionCount={safetyAttention.count}
							safetyAttentionCritical={safetyAttention.critical}
						/>

						{showSafetyBanner && (
							<CueRuntimeAlertBanner
								theme={theme}
								escalations={cuePolicy.escalations}
								susFactorFailOpen={safetyAttention.failOpen}
								onInspectEscalations={handleOpenEscalationDrawer}
								onApproveEscalation={cuePolicy.approveEscalation}
								onAbortEscalation={cuePolicy.abortEscalation}
								onSwitchFailClosed={() => cuePolicy.setPreset('balanced').then(() => undefined)}
								onDismiss={handleDismissSafetyBanner}
							/>
						)}

						{/* Body */}
						{activeTab === 'dashboard' ? (
							<div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
								<CueDashboard
									theme={theme}
									loading={loading}
									error={error}
									graphError={graphError}
									leaseBlockedReason={leaseBlockedReason}
									onRetry={handleRetry}
									activeRuns={activeRuns}
									queueStatus={queueStatus}
									dashboardPipelines={dashboardPipelines}
									subscriptionPipelineMap={subscriptionPipelineMap}
									fleet={fleetSummary}
									fleetError={fleetError}
									onOpenPipeline={handleOpenPipelineByName}
									onOpenAgent={handleOpenAgent}
									onOpenBattery={() => handleSetActiveTab('battery')}
									onStopRun={stopRun}
									onStopAll={stopAll}
								/>
							</div>
						) : activeTab === 'scheduled' ? (
							<ScheduledTasksTab
								theme={theme}
								active
								agents={scheduledTaskAgents}
								defaultAgentId={activeSessionId ?? undefined}
							/>
						) : activeTab === 'pipeline-list' ? (
							<PipelineListTab
								theme={theme}
								pipelines={dashboardPipelines}
								graphSessions={graphSessions}
								agents={allSessions}
								groups={groups}
								activeRuns={activeRuns}
								activityLog={activityLog}
								loading={loading || graphInitialLoading}
								error={error || graphError}
								onRetry={handleRetry}
								onViewInGraph={handleViewInGraph}
								onTriggerSubscription={triggerSubscription}
								onPipelinesChanged={handleRetry}
								cueAgents={sessions}
								queueStatus={queueStatus}
								focusAgent={focusAgent}
								onEditYaml={handleEditYaml}
								onRemoveCue={handleRemoveCue}
								onViewAgentInGraph={handleViewInGraphFromSession}
							/>
						) : activeTab === 'activity' ? (
							<div className="flex-1 min-h-0 px-5 py-4 select-text">
								<ActivityLog
									log={activityLog}
									theme={theme}
									subscriptionPipelineMap={subscriptionPipelineMap}
									searchQuery={activitySearchQuery}
									setSearchQuery={setActivitySearchQuery}
									searchInputRef={activitySearchInputRef}
									onOpenPolicyReceipt={handleOpenPolicyReceipt}
								/>
							</div>
						) : activeTab === 'battery' ? (
							<CueBatteryTab theme={theme} onChanged={handleRetry} />
						) : activeTab === 'backup' ? (
							<div className="flex-1 min-h-0 flex flex-col">
								<BackupTab theme={theme} />
							</div>
						) : activeTab === 'safety' ? (
							<CueSafetyTab
								theme={theme}
								presetState={cuePolicy.presetState}
								screenStatus={cuePolicy.screenStatus}
								waivers={cuePolicy.waivers}
								escalations={cuePolicy.escalations}
								susFactorBlocks={cuePolicy.susFactorBlocks}
								auditEvents={cuePolicy.auditEvents}
								auditNextCursor={cuePolicy.auditNextCursor}
								loading={cuePolicy.loading}
								error={cuePolicy.error}
								nowMs={cuePolicy.nowMs}
								failOpenAcknowledged={failOpenAcknowledged}
								onAcknowledgeFailOpen={handleAcknowledgeFailOpen}
								onRestoreFailOpenWarning={handleRestoreFailOpenWarning}
								onRefresh={cuePolicy.refresh}
								onSetPreset={cuePolicy.setPreset}
								onRevokeWaiver={cuePolicy.revokeWaiver}
								onRevokeAllWaivers={cuePolicy.revokeAllWaivers}
								onAbortEscalation={cuePolicy.abortEscalation}
								onAllowSusFactorBlock={cuePolicy.allowSusFactorBlock}
								onDismissSusFactorBlock={cuePolicy.dismissSusFactorBlock}
								onLoadMoreAudit={() => cuePolicy.loadMoreAudit()}
								onReviewEscalation={handleOpenEscalationDrawer}
								onOpenSafetySettings={handleOpenSafetySettings}
								auditSearchQuery={auditSearchQuery}
								setAuditSearchQuery={setAuditSearchQuery}
								auditSearchInputRef={auditSearchInputRef}
							/>
						) : (
							<>
								{/* The editor draws whatever graph it was given; without this
								    a failed read looks like a fleet with no pipelines. */}
								{graphError && (
									<CueErrorBanner
										theme={theme}
										message={graphError}
										onRetry={handleRetry}
										className="mx-5 mt-3 flex-shrink-0"
									/>
								)}
								<CuePipelineEditor
									sessions={sessionInfoList}
									groups={groups}
									graphSessions={graphSessions}
									onSwitchToSession={handleSwitchToSession}
									onClose={onClose}
									theme={theme}
									activeRuns={activeRuns}
									onTriggerPipeline={triggerSubscription}
									onSaveSuccess={refreshGraphData}
									initialGraphTarget={pendingGraphTarget ?? undefined}
									graphLoading={graphInitialLoading}
								/>
							</>
						)}
					</div>
				</div>,
				document.body
			)}

			{showHelp && (
				<CueHelpModal theme={theme} onClose={handleCloseHelp} cueShortcutKeys={cueShortcutKeys} />
			)}

			{escalationDrawerOpen && (
				<CueEscalationDrawer
					theme={theme}
					escalations={cuePolicy.escalations}
					resolvedEscalations={cuePolicy.resolvedEscalations}
					focusedEscalationId={focusedEscalationId}
					loading={cuePolicy.loading}
					nowMs={cuePolicy.nowMs}
					onApproveEscalation={cuePolicy.approveEscalation}
					onAbortEscalation={cuePolicy.abortEscalation}
					onGrantTier1Waiver={cuePolicy.grantTier1Waiver}
					onOpenAuditTrail={() => handleSetActiveTab('safety')}
					onClose={handleCloseEscalationDrawer}
				/>
			)}
		</>
	);
}
