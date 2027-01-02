/**
 * CrewModal - Primary Maestro Crew HQ modal shell (Docked & Floating Pop-Out).
 *
 * Implements:
 * - `MODAL_PRIORITIES.CREW_HQ = 548`, `resizeKey="crew-hq"`,
 *   `useMemo(() => viewportModalSize({ width: 0.9, height: 0.88 }), [])` (ratios, not pixels),
 *   `hidden={!isOpen}` parking so live state survives close/reopen.
 * - Capture-phase 5-rung Escape ladder via `<Modal>` / `useModalLayer`:
 *   Rung 1: dismiss Desk Poke bubble ->
 *   Rung 2: blur focused FilterInput ->
 *   Rung 3: clear active filter query ->
 *   Rung 4: close open node/dossier drawer ->
 *   Rung 5: park Crew HQ modal.
 * - Concerto-style `floating` pop-out toggle on the SAME `<Modal>` element via `usePointerDrag`
 *   (`ignoreButtons: true`) + `clampModalPosition()`.
 * - Live IPC & SVG animation pause when hidden or window-blurred (`window.maestro.crew.setVisibility`).
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
} from 'react';
import {
	Award,
	BarChart3,
	Compass,
	Download,
	Eye,
	FileText,
	Globe,
	Maximize2,
	PictureInPicture2,
	RefreshCw,
	Shield,
	Users,
	Coffee,
	Activity,
} from 'lucide-react';
import type { Theme } from '../../types';
import { Modal } from '../ui/Modal';
import { EscCloseButton } from '../ui/EscCloseButton';
import { GhostIconButton } from '../ui/GhostIconButton';
import { SegmentedControl } from '../ui/SegmentedControl';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePointerDrag } from '../../hooks/utils/usePointerDrag';
import { useEventListener } from '../../hooks/utils/useEventListener';
import {
	clampModalPosition,
	defaultModalFloatPosition,
	resolveModalSize,
	viewportModalSize,
	type ModalPosition,
} from '../../utils/modalSizing';
import { useCrewStore, type CrewModalTab } from '../../stores/crewStore';
import { notifyToast } from '../../stores/notificationStore';
import { safeClipboardWrite } from '../../utils/clipboard';
import {
	useResolvedCrewWorkspaceHash,
	useSyncCrewWorkspaceHash,
} from '../../utils/crewWorkspaceHash';
import { CrewStageView } from './CrewStageView';
import { CrewRosterView } from './CrewRosterView';
import { CrewModelEfficacyView } from './CrewModelEfficacyView';
import { CrewDossierModal } from './CrewDossierView';
import { CrewSetupCard } from './CrewSetupCard';
import { CrewWatercoolerView } from './CrewWatercoolerView';
import { CrewPostureControls } from './CrewPostureControls';
import { CrewStandupModal } from './CrewStandupCard';
import { CrewYearbookModal } from './CrewYearbookModal';
import { getCrewSemanticColor } from './crewTheme';
import { AA_CONTRAST, readableTextOn } from '../../../shared/colorContrast';
import type { CrewWorkspaceScope } from '../../../shared/crew/types';
import './crew.css';

export const CREW_HQ_RESIZE_KEY = 'crew-hq';
const CREW_MIN_SIZE = { width: 640, height: 440 };

export interface CrewModalProps {
	theme: Theme;
	isOpen: boolean;
	onClose: () => void;
	/** Optional setup readiness banner slot (wired in CP-05-03). */
	setupBannerSlot?: ReactNode;
	/** Optional roster tab content slot (wired in CP-05-02). */
	rosterTabSlot?: ReactNode;
	/** Optional model efficacy tab content slot (wired in ME-03-01). */
	modelsTabSlot?: ReactNode;
	/** Optional watercooler tab content slot (wired in CP-05-03). */
	watercoolerTabSlot?: ReactNode;
	/** Optional standalone dossier detail modal slot (wired in CP-05-02). */
	dossierDetailModalSlot?: ReactNode;
}

export function CrewModal({
	theme,
	isOpen,
	onClose,
	setupBannerSlot,
	rosterTabSlot,
	modelsTabSlot,
	watercoolerTabSlot,
	dossierDetailModalSlot,
}: CrewModalProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const savedSize = useSettingsStore((s) => s.modalSizes[CREW_HQ_RESIZE_KEY]);

	const activeTab = useCrewStore((s) => s.activeTab);
	const setActiveTab = useCrewStore((s) => s.setActiveTab);
	const workspaceScope = useCrewStore((s) => s.workspaceScope);
	const setWorkspaceScope = useCrewStore((s) => s.setWorkspaceScope);
	const floating = useCrewStore((s) => s.floating);
	const setFloating = useCrewStore((s) => s.setFloating);
	const savedPosition = useCrewStore((s) => s.floatingPosition);
	const persistPosition = useCrewStore((s) => s.setFloatingPosition);
	const dossierModalPersonaId = useCrewStore((s) => s.dossierModalPersonaId);
	const setDossierModalPersonaId = useCrewStore((s) => s.setDossierModalPersonaId);
	const standupModalOpen = useCrewStore((s) => s.standupModalOpen);
	const setStandupModalOpen = useCrewStore((s) => s.setStandupModalOpen);
	const yearbookModalOpen = useCrewStore((s) => s.yearbookModalOpen);
	const setYearbookModalOpen = useCrewStore((s) => s.setYearbookModalOpen);
	const dossier = useCrewStore((s) => s.dossier);
	const dossierLoading = useCrewStore((s) => s.dossierLoading);
	const dossierError = useCrewStore((s) => s.dossierError);
	const dossierHorizon = useCrewStore((s) => s.dossierHorizon);
	const setDossierHorizon = useCrewStore((s) => s.setDossierHorizon);
	const dossierWindowMode = useCrewStore((s) => s.dossierWindowMode);
	const setDossierWindowMode = useCrewStore((s) => s.setDossierWindowMode);
	const roster = useCrewStore((s) => s.roster);
	const settings = useCrewStore((s) => s.settings);
	const sanitizedShareMode = useCrewStore((s) => s.sanitizedShareMode);
	const setupReadiness = useCrewStore((s) => s.setupReadiness);
	const setupError = useCrewStore((s) => s.setupError);
	const setupBannerDismissed = useCrewStore((s) => s.setupBannerDismissed);
	const setSetupBannerDismissed = useCrewStore((s) => s.setSetupBannerDismissed);
	const applyRosterAction = useCrewStore((s) => s.applyRosterAction);
	const triggerBanter = useCrewStore((s) => s.triggerBanter);
	const refreshHighlight = useCrewStore((s) => s.refreshHighlight);
	const exportDossier = useCrewStore((s) => s.exportDossier);
	const loadDossier = useCrewStore((s) => s.loadDossier);
	const loadSnapshot = useCrewStore((s) => s.loadSnapshot);
	const loadSetupStatus = useCrewStore((s) => s.loadSetupStatus);
	const loadPushbacks = useCrewStore((s) => s.loadPushbacks);
	const loadPosture = useCrewStore((s) => s.loadPosture);
	const loadMeter = useCrewStore((s) => s.loadMeter);
	const loadModelEfficacy = useCrewStore((s) => s.loadModelEfficacy);
	const loadFederationPeers = useCrewStore((s) => s.loadFederationPeers);
	const selectedPeerId = useCrewStore((s) => s.selectedPeerId);
	const federationPeers = useCrewStore((s) => s.federationPeers);
	const selectFederationPeer = useCrewStore((s) => s.selectFederationPeer);
	const selectedHostedPeer = federationPeers.find((p) => p.peerId === selectedPeerId) ?? null;
	const posture = useCrewStore((s) => s.posture);
	const postureLoading = useCrewStore((s) => s.postureLoading);
	const postureSaving = useCrewStore((s) => s.postureSaving);
	const postureError = useCrewStore((s) => s.postureError);
	const setPosture = useCrewStore((s) => s.setPosture);
	const forceRefresh = useCrewStore((s) => s.forceRefresh);
	const setVisibility = useCrewStore((s) => s.setVisibility);
	const subscribeToEvents = useCrewStore((s) => s.subscribeToEvents);
	const hydrateStoredPreferences = useCrewStore((s) => s.hydrateStoredPreferences);
	const loading = useCrewStore((s) => s.loading);

	useEffect(() => {
		if (isOpen) {
			hydrateStoredPreferences();
		}
	}, [hydrateStoredPreferences, isOpen]);
	const storeWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const workspaceHash = useSyncCrewWorkspaceHash({ enabled: isOpen });
	const {
		hash: activeSessionWorkspaceHash,
		pending: activeSessionWorkspaceHashPending,
		normalizedPath: activeSessionWorkspacePath,
	} = useResolvedCrewWorkspaceHash({ enabled: isOpen });
	const standupWorkspaceHash = activeSessionWorkspacePath
		? activeSessionWorkspaceHash
		: workspaceHash;
	const needsActiveWorkspaceHash =
		workspaceScope === 'current' && !selectedPeerId && Boolean(activeSessionWorkspacePath);
	const workspaceHashReady =
		!needsActiveWorkspaceHash ||
		(Boolean(activeSessionWorkspaceHash) &&
			!activeSessionWorkspaceHashPending &&
			storeWorkspaceHash === activeSessionWorkspaceHash);

	const boardFilterInputRef = useRef<HTMLInputElement>(null);
	const [windowBlurred, setWindowBlurred] = useState(false);

	const defaultModalSize = useMemo(() => viewportModalSize({ width: 0.9, height: 0.88 }), []);

	const [position, setPosition] = useState<ModalPosition>(() =>
		savedPosition
			? clampModalPosition(savedPosition)
			: defaultModalFloatPosition(
					resolveModalSize({
						savedSize,
						defaultSize: defaultModalSize,
						minSize: CREW_MIN_SIZE,
					})
				)
	);

	useEffect(() => {
		if (savedPosition) {
			setPosition(clampModalPosition(savedPosition));
		}
	}, [savedPosition]);

	const startDrag = usePointerDrag();

	useEventListener('resize', () => setPosition((curr) => clampModalPosition(curr)), {
		enabled: floating,
	});

	useEventListener('blur', () => setWindowBlurred(true));
	useEventListener('focus', () => setWindowBlurred(false));

	const isPaused = !isOpen || windowBlurred;

	// Subscribe to main-process Crew IPC deltas & setup progress while mounted.
	useEffect(() => {
		return subscribeToEvents();
	}, [subscribeToEvents]);

	const prevIsOpenRef = useRef(false);

	// Pause live IPC polling & SVG animations whenever Crew HQ is parked or window-blurred.
	// On open (false -> true), the open-hydration effect below owns the initial fetch batch so we
	// pass `{ skipRefresh: true }` to avoid duplicating snapshot/pushbacks/meter/modelEfficacy.
	// On focus resume while already open, `setVisibility(false)` refreshes stale caches once.
	useEffect(() => {
		const openingNow = isOpen && !prevIsOpenRef.current;
		prevIsOpenRef.current = isOpen;
		if (!isPaused && openingNow) {
			void setVisibility(false, { skipRefresh: true });
		} else {
			void setVisibility(isPaused);
		}
	}, [isPaused, isOpen, setVisibility]);

	// Unscoped setup readiness & federation peer checks run immediately on open.
	useEffect(() => {
		if (!isOpen) return;
		void loadSetupStatus();
		void loadFederationPeers();
	}, [isOpen, loadSetupStatus, loadFederationPeers]);

	// Hydrate workspace-scoped snapshot & Phase 6 control-loop state once the current
	// workspace hash lookup has settled (never issuing scoped loads with a stale prior hash).
	useEffect(() => {
		if (!isOpen || !workspaceHashReady) return;
		void loadSnapshot();
		void loadPushbacks();
		void loadPosture();
		void loadMeter();
		const activeDossierId =
			useCrewStore.getState().dossierModalPersonaId ?? useCrewStore.getState().selectedPersonaId;
		if (activeDossierId && !useCrewStore.getState().selectedPeerId) {
			void loadDossier(activeDossierId);
		}
	}, [
		isOpen,
		workspaceHashReady,
		loadSnapshot,
		loadPushbacks,
		loadPosture,
		loadMeter,
		loadDossier,
	]);

	// Hydrate Model Efficacy telemetry on open or tab-switch to Models (Local host only).
	// Workspace scope/hash changes are already reloaded by crewStore.setWorkspaceScope/setWorkspaceHash.
	useEffect(() => {
		if (!isOpen || activeTab !== 'models' || selectedPeerId || !workspaceHashReady) return;
		void loadModelEfficacy();
	}, [isOpen, activeTab, selectedPeerId, workspaceHashReady, loadModelEfficacy]);

	// Close any local dossier modal immediately if switching to a read-only hosted peer mirror.
	useEffect(() => {
		if (selectedPeerId && dossierModalPersonaId) {
			setDossierModalPersonaId(null);
		}
	}, [selectedPeerId, dossierModalPersonaId, setDossierModalPersonaId]);

	// Re-hydrate scoped Crew telemetry when the active session's workspaceHash changes while open.
	const prevWorkspaceHashRef = useRef<string | undefined>(workspaceHash);
	useEffect(() => {
		if (prevWorkspaceHashRef.current === workspaceHash) return;
		prevWorkspaceHashRef.current = workspaceHash;
		if (!isOpen) return;
		void loadPosture();
		if (workspaceScope !== 'current') return;
		void loadSnapshot();
		void loadPushbacks();
		void loadMeter();
		const activeDossierId = dossierModalPersonaId ?? useCrewStore.getState().selectedPersonaId;
		if (activeDossierId && !useCrewStore.getState().selectedPeerId) {
			void loadDossier(activeDossierId);
		}
	}, [
		workspaceHash,
		isOpen,
		workspaceScope,
		dossierModalPersonaId,
		loadSnapshot,
		loadPushbacks,
		loadPosture,
		loadMeter,
		loadDossier,
	]);

	const onMovePointerDown = useCallback(
		(event: ReactPointerEvent<HTMLDivElement>) => {
			const origin = position;
			let latest = origin;
			startDrag(
				event,
				(dx, dy) => {
					latest = clampModalPosition({ x: origin.x + dx, y: origin.y + dy });
					setPosition(latest);
				},
				{ ignoreButtons: true, onEnd: () => persistPosition(latest) }
			);
		},
		[persistPosition, position, startDrag]
	);

	const toggleFloating = useCallback(() => {
		if (!floating && !savedPosition) {
			setPosition(
				defaultModalFloatPosition(
					resolveModalSize({
						savedSize,
						defaultSize: defaultModalSize,
						minSize: CREW_MIN_SIZE,
					})
				)
			);
		}
		setFloating(!floating);
	}, [floating, savedPosition, savedSize, defaultModalSize, setFloating]);

	// Capture-phase 5-rung Escape ladder backed by live store state (zero stale closures).
	const handleEscapeLadder = useCallback(() => {
		const state = useCrewStore.getState();

		// Rung 1: Dismiss any open Desk Poke bubble.
		if (state.activePokeBubble) {
			state.setActivePokeBubble(null);
			return;
		}

		// Rung 2: Blur a focused filter input while keeping its query intact.
		const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
		if (
			activeEl &&
			activeEl.tagName === 'INPUT' &&
			(activeEl === boardFilterInputRef.current ||
				(activeEl as HTMLInputElement).getAttribute('aria-label')?.toLowerCase().includes('filter'))
		) {
			(activeEl as HTMLElement).blur();
			return;
		}

		// Rung 3: Close foreground Model Efficacy drawer before clearing background filter chips,
		// and clear active filter query for the current tab.
		if (state.activeTab === 'models' && state.modelEfficacyDrawer) {
			state.setModelEfficacyDrawer(null);
			return;
		}
		if (state.activeTab === 'stage' && state.boardFilterQuery) {
			state.setBoardFilterQuery('');
			return;
		}
		if (state.activeTab === 'roster' && state.rosterFilterQuery) {
			state.setRosterFilterQuery('');
			return;
		}
		if (state.activeTab === 'models' && state.modelEfficacyBucketFilter !== 'all') {
			state.setModelEfficacyBucketFilter('all');
			return;
		}

		// Rung 4: Clear soloed roster member, open node, live session drill-down, or dossier modal.
		if (state.activeTab === 'stage' && state.selectedSessionRosterMemberId) {
			state.setSelectedSessionRosterMemberId(null);
			return;
		}
		if (state.selectedNodeId) {
			state.setSelectedNodeId(null);
			return;
		}
		if (state.activeTab === 'stage' && state.selectedLiveSessionId) {
			state.setSelectedLiveSessionId(null);
			return;
		}
		if (state.dossierModalPersonaId) {
			state.setDossierModalPersonaId(null);
			return;
		}

		// Rung 5: Park Crew HQ.
		onClose();
	}, [onClose]);

	const handleOpenDossier = useCallback(
		(personaId: string) => {
			if (useCrewStore.getState().selectedPeerId) return;
			setDossierModalPersonaId(personaId);
		},
		[setDossierModalPersonaId]
	);

	const handleParkForTabJump = useCallback(() => {
		if (!floating) {
			onClose();
		}
	}, [floating, onClose]);

	const handleExportDossier = useCallback(
		async (personaId: string, format: 'md' | 'json') => {
			const res = await exportDossier(personaId, format, false);
			if (!res) {
				notifyToast({
					type: 'error',
					title: 'Dossier Export Failed',
					message:
						useCrewStore.getState().dossierError ??
						'Could not export persona dossier. Please try again.',
				});
				return null;
			}
			const copied = await safeClipboardWrite(res.content);
			if (copied) {
				notifyToast({
					type: 'success',
					title: 'Dossier Exported',
					message: `Copied audited dossier${res.sanitized ? ' (sanitized share card)' : ''} to clipboard.`,
				});
			} else {
				notifyToast({
					type: 'warning',
					title: 'Dossier Exported',
					message: `Generated ${res.format.toUpperCase()} dossier (${res.content.length} chars), but clipboard write was unavailable.`,
				});
			}
			return res;
		},
		[exportDossier]
	);

	const handleOpenCrewHqFromStandup = useCallback(
		(pushbackId?: string) => {
			setStandupModalOpen(false);
			setActiveTab('stage');
			const state = useCrewStore.getState();
			const targetPushbackId =
				pushbackId ?? state.pushbacks.find((pb) => pb.status === 'open')?.pushbackId ?? null;
			state.setFocusedPushbackId(targetPushbackId);
			if (targetPushbackId) {
				const matching = state.pushbacks.find((pb) => pb.pushbackId === targetPushbackId);
				if (matching?.taskId) {
					state.setSelectedTaskId(matching.taskId);
				}
			}
			void state.loadPushbacks();
		},
		[setStandupModalOpen, setActiveTab]
	);

	return (
		<>
			<Modal
				theme={theme}
				title="Crew HQ"
				priority={MODAL_PRIORITIES.CREW_HQ}
				onClose={handleEscapeLadder}
				hidden={!isOpen}
				headerIcon={<Compass className="w-4 h-4" style={{ color: theme.colors.accent }} />}
				showCloseButton={false}
				headerActions={
					<>
						<GhostIconButton
							onClick={() => void forceRefresh()}
							disabled={loading}
							ariaLabel="Refresh Crew telemetry"
							title="Refresh Crew snapshot"
							color={theme.colors.textDim}
							className="phone:min-h-[44px] phone:min-w-[44px]"
							testId="crew-refresh-btn"
						>
							<RefreshCw className={`w-3.5 h-3.5 ${loading ? 'motion-safe:animate-spin' : ''}`} />
						</GhostIconButton>

						<GhostIconButton
							onClick={toggleFloating}
							ariaLabel={floating ? 'Dock Crew HQ' : 'Pop Crew HQ out'}
							title={
								floating
									? 'Dock Crew HQ back to the center'
									: 'Pop out into a floating window and keep using Maestro'
							}
							color={theme.colors.textDim}
							className="phone:min-h-[44px] phone:min-w-[44px]"
							testId="crew-float-toggle"
						>
							{floating ? (
								<Maximize2 className="w-4 h-4" />
							) : (
								<PictureInPicture2 className="w-4 h-4" />
							)}
						</GhostIconButton>

						<EscCloseButton
							theme={theme}
							onClose={onClose}
							testId="crew-modal-esc"
							className="phone:min-h-[44px] phone:min-w-[44px]"
						/>
					</>
				}
				zIndex={9000}
				resizeKey={CREW_HQ_RESIZE_KEY}
				defaultSize={defaultModalSize}
				minSize={CREW_MIN_SIZE}
				contentClassName="flex-1 min-h-0 flex flex-col overflow-hidden"
				testId="crew-hq-modal"
				floating={floating ? { position, onMovePointerDown } : null}
				portal
			>
				<div
					className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2 phone:[&_button]:min-h-[44px] phone:[&_button]:min-w-[44px]"
					style={{ borderColor: theme.colors.border }}
				>
					<nav
						aria-label="Crew sections"
						className="max-w-full phone:[&_.segmented-label-full]:hidden phone:[&_.segmented-label-short]:inline"
					>
						<SegmentedControl<CrewModalTab>
							value={activeTab}
							onChange={setActiveTab}
							theme={theme}
							ariaLabel="Crew HQ tabs"
							testId="crew-modal-tabs"
							options={[
								{
									value: 'stage',
									label: 'Live Stage',
									shortLabel: 'Stage',
									icon: <Activity className="w-3.5 h-3.5" aria-hidden="true" />,
								},
								{
									value: 'roster',
									label: 'Team Roster',
									shortLabel: 'Roster',
									icon: <Users className="w-3.5 h-3.5" aria-hidden="true" />,
								},
								{
									value: 'models',
									label: 'Model Efficacy',
									shortLabel: 'Models',
									icon: <BarChart3 className="w-3.5 h-3.5" aria-hidden="true" />,
								},
								{
									value: 'watercooler',
									label: 'Watercooler',
									shortLabel: 'Team',
									icon: <Coffee className="w-3.5 h-3.5" aria-hidden="true" />,
								},
							]}
						/>
					</nav>

					<SegmentedControl<CrewWorkspaceScope>
						value={workspaceScope}
						onChange={setWorkspaceScope}
						theme={theme}
						ariaLabel="Workspace scope"
						testId="crew-workspace-scope"
						options={[
							{
								value: 'current',
								label: 'Current Workspace',
								shortLabel: 'Current',
								icon: <Shield className="w-3 h-3" aria-hidden="true" />,
							},
							{
								value: 'all',
								label: 'All Workspaces',
								shortLabel: 'All',
								icon: <Globe className="w-3 h-3" aria-hidden="true" />,
							},
						]}
					/>

					{isOpen && (
						<CrewPostureControls
							theme={theme}
							colorBlindMode={colorBlindMode}
							posture={posture}
							loading={postureLoading}
							saving={postureSaving}
							error={postureError}
							variant="compact"
							onUpdatePosture={setPosture}
							onRetry={() => loadPosture()}
							readOnly={Boolean(selectedPeerId)}
							readOnlyReason={
								selectedHostedPeer
									? `Hosted on ${selectedHostedPeer.hostLabel} (read-only mirror). Manage Crew directly on that host.`
									: undefined
							}
						/>
					)}

					{setupBannerDismissed &&
						((setupReadiness && !setupReadiness.ready) || Boolean(setupError)) && (
							<button
								type="button"
								onClick={() => setSetupBannerDismissed(false)}
								title="Show Crew setup readiness banner"
								className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.warning,
									color: theme.colors.textMain,
								}}
								data-testid="crew-restore-setup-banner-btn"
							>
								<Download className="w-3 h-3" aria-hidden="true" />
								Show Setup
							</button>
						)}

					<button
						type="button"
						onClick={() => setStandupModalOpen(true)}
						title="Open Shift Handoff / Crew Standup ($0 deterministic)"
						className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="crew-open-standup-btn"
					>
						<FileText className="w-3 h-3" aria-hidden="true" />
						Standup
					</button>

					<button
						type="button"
						onClick={() => setYearbookModalOpen(true)}
						title="Open Executive Impact Review & Crew Yearbook"
						className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="crew-open-yearbook-btn"
					>
						<Award className="w-3 h-3" aria-hidden="true" />
						Yearbook
					</button>
				</div>
				{setupBannerSlot ?? <CrewSetupCard theme={theme} compactBanner />}

				<main className="flex-1 min-h-0 overflow-hidden">
					{activeTab === 'stage' && (
						<CrewStageView
							theme={theme}
							colorBlindMode={colorBlindMode}
							paused={isPaused}
							boardFilterInputRef={boardFilterInputRef}
							onOpenDossier={selectedPeerId ? undefined : handleOpenDossier}
							onParkForTabJump={handleParkForTabJump}
						/>
					)}
					{activeTab === 'roster' &&
						(rosterTabSlot ?? (
							<CrewRosterView
								theme={theme}
								colorBlindMode={colorBlindMode}
								readOnly={Boolean(selectedPeerId)}
								readOnlyReason={
									selectedHostedPeer
										? `Hosted on ${selectedHostedPeer.hostLabel} (read-only mirror). Manage roster directly on that host.`
										: undefined
								}
							/>
						))}
					{activeTab === 'models' &&
						(modelsTabSlot ?? (
							<CrewModelEfficacyView
								theme={theme}
								colorBlindMode={colorBlindMode}
								readOnly={Boolean(selectedPeerId)}
								readOnlyReason={
									selectedHostedPeer
										? `Hosted on ${selectedHostedPeer.hostLabel} (read-only mirror). Manage model profiles directly on that host.`
										: undefined
								}
							/>
						))}
					{activeTab === 'watercooler' &&
						(selectedPeerId
							? (() => {
									const hostLabel = selectedHostedPeer?.hostLabel ?? selectedPeerId;
									const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
									const primaryBtnText = readableTextOn(
										theme.colors.bgMain,
										[accentColor],
										AA_CONTRAST
									);
									return (
										<div
											className="h-full overflow-y-auto p-4 flex flex-col items-center justify-center"
											style={{
												backgroundColor: theme.colors.bgMain,
												color: theme.colors.textMain,
											}}
											data-testid="crew-watercooler-hosted-unavailable"
										>
											<div
												className="max-w-lg w-full rounded-lg border p-6 text-center flex flex-col items-center gap-3"
												style={{
													backgroundColor: theme.colors.bgSidebar,
													borderColor: theme.colors.border,
												}}
											>
												<span
													className="min-w-0 max-w-full inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-semibold"
													style={{
														backgroundColor: theme.colors.bgActivity,
														borderColor: theme.colors.border,
														color: theme.colors.textDim,
													}}
												>
													<Eye className="w-3 h-3" aria-hidden="true" />
													Read-Only Mirror ·{' '}
													<span className="truncate" title={hostLabel}>
														{hostLabel}
													</span>
												</span>
												<h3 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
													Watercooler is local-only
												</h3>
												<p
													className="text-xs leading-relaxed"
													style={{ color: theme.colors.textDim }}
												>
													Hosted on {hostLabel} (read-only mirror). Watercooler chat, kudos, and
													banter settings are only available on the local host and are not mirrored
													from remote peers.
												</p>
												<button
													type="button"
													onClick={() => void selectFederationPeer(null)}
													className="inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2"
													style={{
														backgroundColor: accentColor,
														borderColor: accentColor,
														color: primaryBtnText,
													}}
													data-testid="crew-watercooler-switch-local-btn"
												>
													Switch to Local Host
												</button>
											</div>
										</div>
									);
								})()
							: (watercoolerTabSlot ?? (
									<CrewWatercoolerView theme={theme} colorBlindMode={colorBlindMode} />
								)))}
				</main>
			</Modal>

			{dossierDetailModalSlot ?? (
				<CrewDossierModal
					isOpen={Boolean(isOpen && !selectedPeerId && dossierModalPersonaId)}
					onClose={() => setDossierModalPersonaId(null)}
					theme={theme}
					colorBlindMode={colorBlindMode}
					dossier={dossier?.profile.id === dossierModalPersonaId ? dossier : null}
					roster={roster}
					autonomyLevel={settings?.autonomyLevel ?? 'critical_only'}
					banterEnabled={(settings?.defaultBanterLevel ?? 'playful') !== 'off'}
					aiPolishEnabled={settings?.spotlightAiPolishEnabled ?? false}
					sanitizedShareMode={sanitizedShareMode}
					horizon={dossierHorizon}
					onHorizonChange={setDossierHorizon}
					windowMode={dossierWindowMode}
					onWindowModeChange={setDossierWindowMode}
					loading={dossierLoading}
					error={dossierError}
					onRetry={() => {
						if (dossierModalPersonaId) void loadDossier(dossierModalPersonaId);
					}}
					onRosterAction={applyRosterAction}
					onTriggerBanter={(kind, pid) => triggerBanter(kind, pid)}
					onRefreshHighlight={(pid, h, ai) => refreshHighlight(pid, h, ai)}
					onExportDossier={handleExportDossier}
					onSelectTeammate={(pid) => setDossierModalPersonaId(pid)}
				/>
			)}
			<CrewStandupModal
				theme={theme}
				isOpen={standupModalOpen}
				onClose={() => setStandupModalOpen(false)}
				workspaceScope={workspaceScope}
				workspaceHash={standupWorkspaceHash}
				workspaceHashPending={activeSessionWorkspaceHashPending}
				sanitized={sanitizedShareMode}
				onOpenCrewHq={handleOpenCrewHqFromStandup}
			/>

			<CrewYearbookModal
				theme={theme}
				isOpen={yearbookModalOpen}
				onClose={() => setYearbookModalOpen(false)}
				workspaceScope={workspaceScope}
				workspaceHash={workspaceHash}
				banterEnabled={(settings?.defaultBanterLevel ?? 'playful') !== 'off'}
			/>
		</>
	);
}
