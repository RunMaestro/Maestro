/**
 * CrewStageView - Surface 1 ("Live Stage") of Maestro Crew HQ.
 *
 * Composes:
 * - Hired / Engaged Roster Strip (portraits/SVG monograms, alter-egos, icon+text status pills,
 *   1-click Desk Poke, Maestro tab jump, and Dossier jump).
 * - CrewProgressBar (segmented task progress + 3-gate board audit pills + inline slice drawer).
 * - CrewUmlDiagram (5-layer React SVG Sequence / Activity DAG + replay scrubber) alongside
 *   a responsive Selected Node / Slice detail panel.
 * - Sanitized Live Board & Handoff Stream (zero raw HTML, zero external Markdown images,
 *   persona filter chips, FilterInput, and inline expand drawers).
 */

import { useCallback, useMemo, useState, type RefObject } from 'react';
import {
	AlertTriangle,
	BookmarkPlus,
	ChevronDown,
	ChevronRight,
	Clock,
	Eye,
	ExternalLink,
	FileText,
	MessageSquare,
	Sparkles,
	UserRound,
	WifiOff,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import { PLAYBOOK_UNTRUSTED_HEADER } from '../../../shared/crew/constants';
import type {
	CrewGraphModel,
	CrewGraphNode,
	CrewPersonaProfile,
	CrewPlaybookExportReceipt,
	CrewTaskSession,
} from '../../../shared/crew/types';
import { formatCost, formatRelativeTime, formatTokensCompact } from '../../../shared/formatters';
import { FilterInput } from '../ui/FilterInput';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { buildSampleCrewRoster, buildSampleCrewTask, useCrewStore } from '../../stores/crewStore';
import { getModalActions } from '../../stores/modalStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useTabStore } from '../../stores/tabStore';
import { notifyToast } from '../../stores/notificationStore';
import { CrewProgressBar } from './CrewProgressBar';
import { CrewUmlDiagram } from './CrewUmlDiagram';
import { CrewPushbackStrip } from './CrewPushbackStrip';
import { CrewWatchdogBadge } from './CrewWatchdogBadge';
import { PlaybookNameModal } from '../PlaybookNameModal';
import {
	CrewAvatar,
	CrewStatusIcon,
	getCrewEngagementVisual,
	getCrewNodeStatusVisual,
	getCrewSemanticColor,
	getPersonaSubtitle,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewStageViewProps {
	theme: Theme;
	colorBlindMode: boolean;
	paused: boolean;
	boardFilterInputRef?: RefObject<HTMLInputElement>;
	onOpenDossier: (personaId: string) => void;
	onParkForTabJump?: () => void;
}

const MAX_COLLAPSED_ROSTER_CHIPS = 7;

export function CrewStageView({
	theme,
	colorBlindMode,
	paused,
	boardFilterInputRef,
	onOpenDossier,
	onParkForTabJump,
}: CrewStageViewProps) {
	const status = useCrewStore((s) => s.status);
	const roster = useCrewStore((s) => s.roster);
	const tasks = useCrewStore((s) => s.tasks);
	const selectedTaskId = useCrewStore((s) => s.selectedTaskId);
	const setSelectedTaskId = useCrewStore((s) => s.setSelectedTaskId);
	const graph = useCrewStore((s) => s.graph);
	const diagramView = useCrewStore((s) => s.diagramView);
	const setDiagramView = useCrewStore((s) => s.setDiagramView);
	const selectedNodeId = useCrewStore((s) => s.selectedNodeId);
	const setSelectedNodeId = useCrewStore((s) => s.setSelectedNodeId);
	const atStep = useCrewStore((s) => s.atStep);
	const setAtStep = useCrewStore((s) => s.setAtStep);
	const sampleRunActive = useCrewStore((s) => s.sampleRunActive);
	const setSampleRunActive = useCrewStore((s) => s.setSampleRunActive);
	const sanitizedShareMode = useCrewStore((s) => s.sanitizedShareMode);
	const settings = useCrewStore((s) => s.settings);
	const loading = useCrewStore((s) => s.loading);
	const graphLoading = useCrewStore((s) => s.graphLoading);
	const graphError = useCrewStore((s) => s.graphError);
	const error = useCrewStore((s) => s.error);
	const loadSnapshot = useCrewStore((s) => s.loadSnapshot);
	const loadTaskGraph = useCrewStore((s) => s.loadTaskGraph);
	const exportDiagram = useCrewStore((s) => s.exportDiagram);
	const triggerBanter = useCrewStore((s) => s.triggerBanter);
	const boardFilterQuery = useCrewStore((s) => s.boardFilterQuery);
	const setBoardFilterQuery = useCrewStore((s) => s.setBoardFilterQuery);
	const boardPersonaFilter = useCrewStore((s) => s.boardPersonaFilter);
	const setBoardPersonaFilter = useCrewStore((s) => s.setBoardPersonaFilter);
	const activePokeBubble = useCrewStore((s) => s.activePokeBubble);
	const setActivePokeBubble = useCrewStore((s) => s.setActivePokeBubble);
	const pushbacks = useCrewStore((s) => s.pushbacks);
	const resolvingPushbackId = useCrewStore((s) => s.resolvingPushbackId);
	const focusedPushbackId = useCrewStore((s) => s.focusedPushbackId);
	const lastPushbackReceipt = useCrewStore((s) => s.lastPushbackReceipt);
	const resolvePushback = useCrewStore((s) => s.resolvePushback);
	const meterSnapshot = useCrewStore((s) => s.meterSnapshot);
	const acknowledgeWatchdogAlert = useCrewStore((s) => s.acknowledgeWatchdogAlert);
	const federationPeers = useCrewStore((s) => s.federationPeers);
	const selectedPeerId = useCrewStore((s) => s.selectedPeerId);
	const federationSnapshot = useCrewStore((s) => s.federationSnapshot);
	const selectFederationPeer = useCrewStore((s) => s.selectFederationPeer);

	const isViewingHostedPeer = Boolean(selectedPeerId);
	const activeHostedPeer = useMemo(
		() => federationPeers.find((p) => p.peerId === selectedPeerId) ?? null,
		[federationPeers, selectedPeerId]
	);
	const hostedReadOnlyReason = activeHostedPeer
		? `Hosted on ${activeHostedPeer.hostLabel} (read-only mirror). Manage Crew directly on that host.`
		: 'Hosted read-only mirror. Manage Crew directly on that host.';

	const [rosterExpanded, setRosterExpanded] = useState(false);
	const [expandedStepIndices, setExpandedStepIndices] = useState<Set<number>>(() => new Set());
	const [playbookNameModalOpen, setPlaybookNameModalOpen] = useState(false);
	const [draftPlaybookPreview, setDraftPlaybookPreview] =
		useState<CrewPlaybookExportReceipt | null>(null);
	const [pendingPlaybookName, setPendingPlaybookName] = useState<string>('');
	const [exportingPlaybook, setExportingPlaybook] = useState(false);
	const hasOpenPushbacks = useMemo(() => pushbacks.some((pb) => pb.status === 'open'), [pushbacks]);

	const sampleTask = useMemo(
		() => (sampleRunActive ? buildSampleCrewTask() : null),
		[sampleRunActive]
	);
	const sampleRoster = useMemo(
		() => (sampleRunActive ? buildSampleCrewRoster() : null),
		[sampleRunActive]
	);

	const effectiveTasks: CrewTaskSession[] = useMemo(() => {
		if (sampleTask) return [sampleTask];
		if (isViewingHostedPeer) return federationSnapshot?.tasks ?? [];
		return tasks;
	}, [sampleTask, isViewingHostedPeer, federationSnapshot, tasks]);

	const activeTask: CrewTaskSession | null = useMemo(() => {
		if (sampleTask) return sampleTask;
		if (selectedTaskId) {
			return effectiveTasks.find((t) => t.taskId === selectedTaskId) ?? effectiveTasks[0] ?? null;
		}
		return effectiveTasks[0] ?? null;
	}, [sampleTask, selectedTaskId, effectiveTasks]);

	const displayedRoster: CrewPersonaProfile[] = useMemo(() => {
		const source =
			sampleRoster ?? (isViewingHostedPeer ? (federationSnapshot?.roster ?? []) : roster);
		const hiredOrEngaged = source.filter(
			(p) =>
				p.hired ||
				p.engagementStatus === 'engaged' ||
				p.engagementStatus === 'verifying' ||
				p.engagementStatus === 'blocked'
		);
		return hiredOrEngaged.length > 0 ? hiredOrEngaged : source.slice(0, 5);
	}, [sampleRoster, isViewingHostedPeer, federationSnapshot, roster]);

	const visibleRosterChips = rosterExpanded
		? displayedRoster
		: displayedRoster.slice(0, MAX_COLLAPSED_ROSTER_CHIPS);
	const overflowRosterCount = Math.max(0, displayedRoster.length - MAX_COLLAPSED_ROSTER_CHIPS);

	const selectedNode: CrewGraphNode | null = useMemo(() => {
		if (!graph || !selectedNodeId) return null;
		return graph.nodes.find((n) => n.id === selectedNodeId) ?? null;
	}, [graph, selectedNodeId]);

	const partialNotice = useMemo(() => {
		if (sampleRunActive) return null;
		if (activeTask && status && !status.ledgerConnected) {
			return 'Board-only mode: Crew ledger.db is not connected. Live stage and UML work at 100%, while token burn and VV telemetry show "--" until ledger.db is available.';
		}
		return null;
	}, [sampleRunActive, activeTask, status]);

	const handleJumpToTab = useCallback(
		(node?: CrewGraphNode) => {
			if (!activeTask?.maestroSessionId) {
				notifyToast({
					color: 'theme',
					title: 'Crew Stage',
					message: node
						? `${node.displayName} is running outside a linked Maestro AI tab.`
						: 'This task is not linked to an open Maestro AI tab.',
				});
				return;
			}
			useSessionStore.getState().setActiveSessionId(activeTask.maestroSessionId);
			if (activeTask.maestroTabId) {
				useTabStore.getState().selectTab(activeTask.maestroTabId);
			}
			onParkForTabJump?.();
		},
		[activeTask, onParkForTabJump]
	);

	const handleExport = useCallback(
		async (format: 'svg' | 'mermaid') => {
			if (!activeTask) return;
			const result = await exportDiagram(activeTask.taskId, format);
			if (!result) {
				notifyToast({
					color: 'orange',
					title: 'Diagram Export',
					message: 'Export unavailable while previewing a sample or offline task.',
				});
				return;
			}
			try {
				if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
					await navigator.clipboard.writeText(result.content);
					notifyToast({
						color: 'green',
						title: 'Diagram Exported',
						message: `Copied ${format.toUpperCase()} diagram${result.sanitized ? ' (sanitized)' : ''} to clipboard.`,
					});
				}
			} catch {
				notifyToast({
					color: 'green',
					title: 'Diagram Ready',
					message: `Generated ${format.toUpperCase()} diagram (${result.content.length} chars).`,
				});
			}
		},
		[activeTask, exportDiagram]
	);

	const handleDeskPoke = useCallback(
		async (profile: CrewPersonaProfile) => {
			const banterLevel = settings?.defaultBanterLevel ?? 'playful';
			if (banterLevel === 'off') return;
			if (sampleRunActive) {
				setActivePokeBubble({
					personaId: profile.id,
					displayName: profile.displayName,
					text: `${getPersonaSubtitle(profile)}: "Sample run looks clean. Wire up a real FlashMob to see receipts."`,
					createdAtMs: Date.now(),
				});
				return;
			}
			await triggerBanter('poke', profile.id);
		},
		[settings?.defaultBanterLevel, sampleRunActive, setActivePokeBubble, triggerBanter]
	);

	const toggleStepExpanded = useCallback((stepIndex: number) => {
		setExpandedStepIndices((prev) => {
			const next = new Set(prev);
			if (next.has(stepIndex)) next.delete(stepIndex);
			else next.add(stepIndex);
			return next;
		});
	}, []);

	const filteredSteps = useMemo(() => {
		const steps = graph?.sequenceSteps ?? [];
		const q = boardFilterQuery.trim().toLowerCase();
		return steps.filter((step) => {
			if (boardPersonaFilter) {
				const matchesNode =
					step.fromNodeId.toLowerCase().includes(boardPersonaFilter.toLowerCase()) ||
					step.toNodeId.toLowerCase().includes(boardPersonaFilter.toLowerCase());
				if (!matchesNode) return false;
			}
			if (!q) return true;
			const haystack =
				`${step.wireTag ?? ''} ${step.fromNodeId} ${step.toNodeId} ${step.summary}`.toLowerCase();
			return haystack.includes(q);
		});
	}, [graph?.sequenceSteps, boardFilterQuery, boardPersonaFilter]);

	const handleRetry = useCallback(() => {
		if (activeTask && !sampleRunActive) {
			void loadTaskGraph(activeTask.taskId, atStep);
		} else {
			void loadSnapshot();
		}
	}, [activeTask, sampleRunActive, loadTaskGraph, atStep, loadSnapshot]);

	const effectiveGraph: CrewGraphModel | null =
		isViewingHostedPeer && activeTask
			? (federationSnapshot?.graphsByTaskId?.[activeTask.taskId] ?? null)
			: graph;
	const banterEnabled =
		!isViewingHostedPeer && (settings?.defaultBanterLevel ?? 'playful') !== 'off';

	return (
		<div className="flex flex-col gap-3 p-4 overflow-y-auto h-full" data-testid="crew-stage-view">
			{/* Feature #11 (Floor #7): Compact HOSTED remote filter pill (zero clutter when 0 peers) */}
			{federationPeers.length > 0 && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-hosted-filter-bar"
				>
					<div className="flex flex-wrap items-center gap-1.5">
						<button
							type="button"
							onClick={() => void selectFederationPeer(null)}
							className="px-2 py-0.5 rounded border text-2xs font-semibold"
							style={{
								backgroundColor: !isViewingHostedPeer
									? theme.colors.accentDim
									: theme.colors.bgActivity,
								borderColor: !isViewingHostedPeer ? theme.colors.accent : theme.colors.border,
								color: !isViewingHostedPeer ? theme.colors.accent : theme.colors.textDim,
							}}
							data-testid="crew-source-local-btn"
						>
							Local
						</button>
						{federationPeers.map((peer) => {
							const isSelected = selectedPeerId === peer.peerId;
							const toneColor = peer.offline
								? getCrewSemanticColor('error', theme, colorBlindMode)
								: peer.stale
									? getCrewSemanticColor('warning', theme, colorBlindMode)
									: theme.colors.accent;
							return (
								<button
									key={peer.peerId}
									type="button"
									onClick={() => void selectFederationPeer(peer.peerId)}
									className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-2xs font-semibold"
									style={{
										backgroundColor: isSelected ? theme.colors.accentDim : theme.colors.bgActivity,
										borderColor: isSelected ? toneColor : theme.colors.border,
										color: toneColor,
									}}
									title={`Hosted on ${peer.hostLabel} (read-only mirror)`}
									data-testid={`crew-hosted-peer-pill-${peer.peerId}`}
								>
									<span>HOSTED</span>
									<span style={{ color: theme.colors.textMain }}>· {peer.hostLabel}</span>
									{peer.offline ? (
										<span
											className="inline-flex items-center gap-0.5"
											data-testid="crew-hosted-offline-indicator"
										>
											<WifiOff className="w-2.5 h-2.5" aria-hidden="true" />
											Offline
										</span>
									) : peer.stale ? (
										<span
											className="inline-flex items-center gap-0.5"
											data-testid="crew-hosted-stale-indicator"
										>
											<Clock className="w-2.5 h-2.5" aria-hidden="true" />
											Stale
										</span>
									) : peer.latencyMs !== null ? (
										<span className="tabular-nums opacity-75">{peer.latencyMs}ms</span>
									) : null}
								</button>
							);
						})}
					</div>

					{isViewingHostedPeer && (
						<span
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							title={hostedReadOnlyReason}
							data-testid="crew-hosted-readonly-badge"
						>
							<Eye className="w-3 h-3" aria-hidden="true" />
							Read-Only Mirror
						</span>
					)}
				</div>
			)}
			{/* Hired / Engaged Roster Strip */}
			<section
				aria-label="Hired and engaged Crew roster"
				className="rounded-lg border p-2.5 space-y-2"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-roster-strip"
			>
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-2 text-xs">
						<span
							className="font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							Hired & Engaged Roster
						</span>
						<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
							({displayedRoster.length} active)
						</span>
					</div>
					{overflowRosterCount > 0 && (
						<button
							type="button"
							onClick={() => setRosterExpanded((prev) => !prev)}
							className="text-2xs px-2 py-0.5 rounded border"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							{rosterExpanded ? 'Collapse' : `+${overflowRosterCount} more`}
						</button>
					)}
				</div>

				<div className="flex flex-wrap gap-2">
					{visibleRosterChips.map((profile) => {
						const visual = getCrewEngagementVisual(profile.engagementStatus, theme, colorBlindMode);
						const isFiltered = boardPersonaFilter === profile.id;
						return (
							<div
								key={profile.id}
								className="flex items-center gap-2 px-2.5 py-1.5 rounded-md border min-w-[175px] max-w-[235px]"
								style={{
									backgroundColor: isFiltered ? theme.colors.accentDim : theme.colors.bgActivity,
									borderColor: isFiltered ? theme.colors.accent : theme.colors.border,
								}}
								data-testid={`crew-strip-chip-${profile.id}`}
							>
								<button
									type="button"
									onClick={() => void handleDeskPoke(profile)}
									disabled={!banterEnabled}
									title={
										banterEnabled
											? `Desk Poke ${profile.displayName}`
											: `${profile.displayName} (Banter is off)`
									}
									aria-label={`Desk Poke ${profile.displayName}`}
									className="shrink-0 rounded focus-visible:outline-none"
								>
									<CrewAvatar
										profile={profile}
										theme={theme}
										colorBlindMode={colorBlindMode}
										size={32}
									/>
								</button>

								<div
									className="min-w-0 flex-1 cursor-pointer"
									onClick={() => setBoardPersonaFilter(isFiltered ? null : profile.id)}
								>
									<div className="flex items-center gap-1 min-w-0">
										<span
											className="text-xs font-semibold truncate"
											style={{ color: theme.colors.textMain }}
										>
											{profile.displayName}
										</span>
										<span className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
											{getPersonaSubtitle(profile)}
										</span>
									</div>
									<div
										className="inline-flex items-center gap-1 text-2xs font-medium mt-0.5"
										style={{ color: visual.color }}
									>
										<CrewStatusIcon
											tone={visual.tone}
											spinning={profile.engagementStatus === 'engaged' && !paused}
											color={visual.color}
											className="w-2.5 h-2.5"
										/>
										<span>{visual.label}</span>
									</div>
								</div>

								<div className="flex flex-col gap-1 shrink-0">
									<button
										type="button"
										onClick={() => onOpenDossier(profile.id)}
										title={`Open ${profile.displayName} Dossier`}
										aria-label={`Open ${profile.displayName} Dossier`}
										className="p-0.5 rounded hover:opacity-80"
										style={{ color: theme.colors.textDim }}
									>
										<UserRound className="w-3 h-3" aria-hidden="true" />
									</button>
									{activeTask?.maestroSessionId && (
										<button
											type="button"
											onClick={() => handleJumpToTab()}
											title="Jump to owning Maestro AI tab"
											aria-label={`Jump to Maestro tab for ${profile.displayName}`}
											className="p-0.5 rounded hover:opacity-80"
											style={{ color: theme.colors.textDim }}
										>
											<ExternalLink className="w-3 h-3" aria-hidden="true" />
										</button>
									)}
								</div>
							</div>
						);
					})}
				</div>

				{/* Opaque Desk Poke popover bubble (suppressed while open pushbacks demand focus) */}
				{activePokeBubble && !hasOpenPushbacks && (
					<div
						className="flex items-center justify-between gap-2 px-3 py-2 rounded-md text-xs"
						style={elevatedSurfaceStyle(theme)}
						role="status"
						data-testid="crew-poke-bubble"
					>
						<div className="min-w-0 flex items-center gap-2">
							<MessageSquare
								className="w-3.5 h-3.5 shrink-0"
								style={{ color: theme.colors.accent }}
								aria-hidden="true"
							/>
							<span className="font-semibold shrink-0" style={{ color: theme.colors.textMain }}>
								{activePokeBubble.displayName}:
							</span>
							<span style={{ color: theme.colors.textMain }}>
								{sanitizeBoardDisplayText(activePokeBubble.text)}
							</span>
						</div>
						<button
							type="button"
							onClick={() => setActivePokeBubble(null)}
							aria-label="Dismiss desk poke"
							className="p-0.5 rounded shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							<X className="w-3.5 h-3.5" aria-hidden="true" />
						</button>
					</div>
				)}
			</section>

			{/* Task selector strip (multiple tasks or Sample Run exit pill) */}
			{(effectiveTasks.length > 1 || sampleRunActive) && (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-1.5">
						{sampleRunActive ? (
							<span
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.accent,
									color: theme.colors.accent,
								}}
							>
								<Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
								Sandboxed Sample Run Preview (read-only, never writes to ledger)
							</span>
						) : (
							effectiveTasks.slice(0, 6).map((t) => {
								const isActive = t.taskId === activeTask?.taskId;
								return (
									<button
										key={t.taskId}
										type="button"
										onClick={() => setSelectedTaskId(t.taskId)}
										className="px-2.5 py-1 rounded border text-xs truncate max-w-[260px]"
										style={{
											backgroundColor: isActive ? theme.colors.accentDim : theme.colors.bgSidebar,
											borderColor: isActive ? theme.colors.accent : theme.colors.border,
											color: isActive ? theme.colors.accent : theme.colors.textMain,
										}}
									>
										{t.title}
									</button>
								);
							})
						)}
					</div>
					{sampleRunActive && (
						<button
							type="button"
							onClick={() => setSampleRunActive(false)}
							className="px-2.5 py-1 rounded border text-xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							Exit Sample Preview
						</button>
					)}
				</div>
			)}

			{/* Segmented Task Progress Bar + Save Completed Passing DAG as Draft Playbook */}
			{activeTask && (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex-1 min-w-0">
							<CrewProgressBar
								theme={theme}
								colorBlindMode={colorBlindMode}
								task={activeTask}
								graph={effectiveGraph}
								onSelectNode={setSelectedNodeId}
							/>
						</div>
						{!sampleRunActive &&
							!isViewingHostedPeer &&
							activeTask.status === 'completed' &&
							activeTask.boardAuditGates.disjointOwnership !== 'fail' &&
							activeTask.boardAuditGates.verified1to4 !== 'fail' &&
							activeTask.boardAuditGates.idempotentBoard !== 'fail' &&
							!effectiveGraph?.nodes.some(
								(n) =>
									n.status === 'failed' ||
									n.status === 'blocked' ||
									n.status === 'changes_requested'
							) && (
								<button
									type="button"
									onClick={() => setPlaybookNameModalOpen(true)}
									disabled={exportingPlaybook}
									className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border text-xs font-medium shrink-0"
									style={{
										backgroundColor: theme.colors.accentDim,
										borderColor: theme.colors.accent,
										color: theme.colors.accent,
									}}
									data-testid="crew-save-dag-playbook-btn"
								>
									<BookmarkPlus className="w-3.5 h-3.5" aria-hidden="true" />
									Save DAG as Draft Playbook
								</button>
							)}
					</div>

					{/* Mandatory Floor #9 Draft Review Preview (NEVER offers 1-click Auto Run) */}
					{draftPlaybookPreview && (
						<div
							className="p-3 rounded-lg border space-y-2.5"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.warning,
							}}
							data-testid="crew-draft-playbook-review"
						>
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<AlertTriangle
										className="w-4 h-4 shrink-0"
										style={{ color: theme.colors.warning }}
										aria-hidden="true"
									/>
									<span
										className="text-xs font-bold uppercase tracking-wide"
										style={{ color: theme.colors.warning }}
									>
										{draftPlaybookPreview.untrustedBanner || PLAYBOOK_UNTRUSTED_HEADER}
									</span>
								</div>
								<button
									type="button"
									onClick={() => setDraftPlaybookPreview(null)}
									aria-label="Close draft playbook preview"
									className="p-1 rounded"
									style={{ color: theme.colors.textDim }}
								>
									<X className="w-3.5 h-3.5" aria-hidden="true" />
								</button>
							</div>

							<div className="text-xs" style={{ color: theme.colors.textMain }}>
								Draft Playbook <strong>{draftPlaybookPreview.playbookName}</strong> (
								{draftPlaybookPreview.writtenFiles.length} file
								{draftPlaybookPreview.writtenFiles.length === 1 ? '' : 's'},{' '}
								{draftPlaybookPreview.totalTasks} tasks). Draft only - review generated tasks before
								running in Auto Run.
							</div>

							<div className="space-y-1.5 max-h-48 overflow-y-auto">
								{draftPlaybookPreview.writtenFiles.map((file) => (
									<div
										key={file.relativePath}
										className="p-2 rounded border text-2xs font-mono whitespace-pre-wrap select-text"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										<div className="font-semibold mb-1" style={{ color: theme.colors.accent }}>
											{file.relativePath} ({file.taskCount} tasks)
										</div>
										{file.previewMarkdown}
									</div>
								))}
							</div>

							<div className="flex items-center justify-end gap-2">
								<button
									type="button"
									onClick={() => setDraftPlaybookPreview(null)}
									className="px-2.5 py-1 rounded border text-xs"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									Cancel
								</button>
								<button
									type="button"
									disabled={exportingPlaybook}
									onClick={async () => {
										const bridge = window.maestro?.crew;
										if (!bridge?.exportDagAsPlaybook || !activeTask) return;
										setExportingPlaybook(true);
										try {
											const saved = await bridge.exportDagAsPlaybook({
												taskId: activeTask.taskId,
												playbookName: pendingPlaybookName || draftPlaybookPreview.playbookName,
												sessionId: activeTask.maestroSessionId ?? undefined,
												dryRun: false,
												sanitized: sanitizedShareMode,
											});
											if (saved.ok) {
												notifyToast({
													type: 'info',
													title: 'Saved Draft Playbook',
													message: `Saved Draft playbook "${saved.playbookName}" (${saved.totalTasks} tasks). Review before running.`,
												});
												setDraftPlaybookPreview(null);
											} else {
												notifyToast({
													type: 'error',
													title: 'Playbook Export Rejected',
													message: saved.error ?? 'Unable to save Draft playbook.',
												});
											}
										} finally {
											setExportingPlaybook(false);
										}
									}}
									className="px-2.5 py-1 rounded border text-xs font-medium"
									style={{
										backgroundColor: theme.colors.accentDim,
										borderColor: theme.colors.accent,
										color: theme.colors.accent,
									}}
									data-testid="crew-confirm-save-draft-playbook-btn"
								>
									Confirm Save Draft Playbook
								</button>
							</div>
						</div>
					)}

					{playbookNameModalOpen && (
						<PlaybookNameModal
							theme={theme}
							initialName={activeTask.title}
							title="Save Crew DAG as Draft Playbook"
							saveButtonText="Preview Draft"
							onCancel={() => setPlaybookNameModalOpen(false)}
							onSave={async (chosenName) => {
								setPlaybookNameModalOpen(false);
								setPendingPlaybookName(chosenName);
								const bridge = window.maestro?.crew;
								if (!bridge?.exportDagAsPlaybook) return;
								setExportingPlaybook(true);
								try {
									const preview = await bridge.exportDagAsPlaybook({
										taskId: activeTask.taskId,
										playbookName: chosenName,
										sessionId: activeTask.maestroSessionId ?? undefined,
										dryRun: true,
										sanitized: sanitizedShareMode,
									});
									if (preview.ok) {
										setDraftPlaybookPreview(preview);
									} else {
										notifyToast({
											type: 'error',
											title: 'Cannot Export Draft Playbook',
											message: preview.error ?? 'Crew DAG did not pass export checks.',
										});
									}
								} finally {
									setExportingPlaybook(false);
								}
							}}
						/>
					)}
				</div>
			)}

			{/* Signal-only Pushback Decision Cards (0px steady-state height when 0 open pushbacks) */}
			<CrewPushbackStrip
				theme={theme}
				colorBlindMode={colorBlindMode}
				pushbacks={pushbacks}
				resolvingPushbackId={resolvingPushbackId}
				focusedPushbackId={focusedPushbackId}
				lastReceipt={lastPushbackReceipt}
				onResolve={resolvePushback}
				readOnly={isViewingHostedPeer}
				readOnlyReason={hostedReadOnlyReason}
				onJumpToNode={(personaId) => {
					const matchingNode = effectiveGraph?.nodes.find((n) => n.personaId === personaId);
					if (matchingNode) {
						setSelectedNodeId(matchingNode.id);
					}
				}}
				onOpenSetup={() => getModalActions().openSettings('encore', 'encore-crew-setup')}
			/>

			{/* Non-blocking [crew-meter] Watchdog pill (0px when no active meters or alerts) */}
			{meterSnapshot && (
				<CrewWatchdogBadge
					theme={theme}
					colorBlindMode={colorBlindMode}
					meters={meterSnapshot.meters}
					alerts={meterSnapshot.alerts}
					onAcknowledge={(alert) => {
						void acknowledgeWatchdogAlert({
							alertId: alert.alertId,
							runOrSliceKey: alert.runOrSliceKey,
							personaId: alert.personaId,
							workspaceId: alert.workspaceId,
						});
					}}
				/>
			)}

			{/* Main 2-Pane UML Diagram + Selected Slice Detail Drawer */}
			<div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
				<div className={selectedNode ? 'lg:col-span-8 min-w-0' : 'lg:col-span-12 min-w-0'}>
					<CrewUmlDiagram
						theme={theme}
						colorBlindMode={colorBlindMode}
						graph={effectiveGraph}
						view={diagramView}
						onViewChange={setDiagramView}
						selectedNodeId={selectedNodeId}
						onSelectNode={setSelectedNodeId}
						atStep={atStep}
						onAtStepChange={setAtStep}
						onExport={handleExport}
						onJumpToTab={handleJumpToTab}
						onOpenDossier={onOpenDossier}
						onStartSampleRun={() => setSampleRunActive(true)}
						onRetry={handleRetry}
						loading={loading || graphLoading}
						error={graphError ?? error}
						partialNotice={partialNotice}
						sanitizedShareMode={sanitizedShareMode}
						isSampleRun={sampleRunActive}
						paused={paused}
					/>
				</div>

				{selectedNode && (
					<aside
						aria-label="Selected slice details"
						className="lg:col-span-4 rounded-lg border p-3 space-y-3"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-node-detail-drawer"
					>
						<div className="flex items-start justify-between gap-2">
							<div className="min-w-0">
								<h3
									className="text-sm font-semibold truncate"
									style={{ color: theme.colors.textMain }}
								>
									{selectedNode.displayName}
								</h3>
								<p className="text-xs" style={{ color: theme.colors.textDim }}>
									{selectedNode.role} · Wave {selectedNode.waveNumber}
								</p>
							</div>
							<button
								type="button"
								onClick={() => setSelectedNodeId(null)}
								aria-label="Close slice detail drawer"
								className="p-1 rounded"
								style={{ color: theme.colors.textDim }}
							>
								<X className="w-3.5 h-3.5" aria-hidden="true" />
							</button>
						</div>

						{(() => {
							const visual = getCrewNodeStatusVisual(selectedNode.status, theme, colorBlindMode);
							return (
								<div className="flex items-center justify-between text-xs">
									<span
										className="inline-flex items-center gap-1 font-medium"
										style={{ color: visual.color }}
									>
										<CrewStatusIcon tone={visual.tone} color={visual.color} />
										{visual.label}
									</span>
									<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
										Review R{selectedNode.reviewRounds}/{selectedNode.maxReviewRounds}
									</span>
								</div>
							);
						})()}

						<div
							className="grid grid-cols-3 gap-2 rounded border p-2 text-center text-xs tabular-nums"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
						>
							<div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									Tokens
								</div>
								<div className="font-semibold" style={{ color: theme.colors.textMain }}>
									{selectedNode.tokensTotal > 0
										? formatTokensCompact(selectedNode.tokensTotal)
										: '--'}
								</div>
							</div>
							<div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									Cost
								</div>
								<div className="font-semibold" style={{ color: theme.colors.textMain }}>
									{selectedNode.costUsd !== null ? formatCost(selectedNode.costUsd) : '--'}
								</div>
							</div>
							<div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									VV
								</div>
								<div className="font-semibold" style={{ color: theme.colors.textMain }}>
									{selectedNode.vvProduced > 0 ? `+${selectedNode.vvProduced}` : '0'}
								</div>
							</div>
						</div>

						<div className="space-y-1">
							<div
								className="text-2xs font-semibold uppercase tracking-wide"
								style={{ color: theme.colors.textDim }}
							>
								Owned Paths
							</div>
							{selectedNode.ownedPaths.length > 0 ? (
								<ul className="space-y-1">
									{selectedNode.ownedPaths.map((p) => (
										<li
											key={p}
											className="text-2xs font-mono px-2 py-1 rounded border break-all"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
										>
											{sanitizeBoardDisplayText(p)}
										</li>
									))}
								</ul>
							) : (
								<p className="text-xs" style={{ color: theme.colors.textDim }}>
									{selectedNode.checksHandles.length > 0
										? `Verifies: ${selectedNode.checksHandles.join(', ')}`
										: 'Coordinator / read-only lane'}
								</p>
							)}
						</div>

						<div className="flex flex-wrap gap-2 pt-1">
							<button
								type="button"
								onClick={() => handleJumpToTab(selectedNode)}
								className="flex-1 px-2.5 py-1.5 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								Jump to Tab
							</button>
							{selectedNode.personaId && (
								<button
									type="button"
									onClick={() => onOpenDossier(selectedNode.personaId!)}
									className="flex-1 px-2.5 py-1.5 rounded text-xs font-medium"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
								>
									Open Dossier
								</button>
							)}
						</div>
					</aside>
				)}
			</div>

			{/* Sanitized Live Board & Handoff Stream */}
			<section
				aria-label="Live board and handoff stream"
				className="rounded-lg border p-3 space-y-2.5"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-live-board-stream"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<FileText
							className="w-3.5 h-3.5"
							style={{ color: theme.colors.textDim }}
							aria-hidden="true"
						/>
						<h3
							className="text-xs font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textMain }}
						>
							Live Board & Handoff Stream
						</h3>
						{activeTask?.flashmobSlug && (
							<span className="text-2xs font-mono" style={{ color: theme.colors.textDim }}>
								.crew/flashmob/{sanitizeBoardDisplayText(activeTask.flashmobSlug)}/board.md
							</span>
						)}
					</div>

					<div className="flex flex-wrap items-center gap-2">
						<FilterInput
							ref={boardFilterInputRef}
							theme={theme}
							value={boardFilterQuery}
							onChange={setBoardFilterQuery}
							placeholder="Filter board posts..."
							ariaLabel="Filter live board posts"
							width={200}
							resultLabel={
								effectiveGraph?.sequenceSteps.length
									? `${filteredSteps.length} of ${effectiveGraph.sequenceSteps.length}`
									: undefined
							}
						/>
						{boardPersonaFilter && (
							<button
								type="button"
								onClick={() => setBoardPersonaFilter(null)}
								className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.accent,
									color: theme.colors.accent,
								}}
							>
								Persona: {boardPersonaFilter}
								<X className="w-3 h-3" aria-hidden="true" />
							</button>
						)}
					</div>
				</div>

				{filteredSteps.length === 0 ? (
					<div className="text-xs py-2" style={{ color: theme.colors.textDim }}>
						{effectiveGraph?.sequenceSteps.length
							? 'No board posts match the current filter.'
							: 'Board handoffs will stream here as personas post wire envelopes.'}
					</div>
				) : (
					<ul className="space-y-1.5">
						{filteredSteps.map((step) => {
							const isOpen = expandedStepIndices.has(step.stepIndex);
							const verdictColor =
								step.verdict === 'pass'
									? getCrewSemanticColor('success', theme, colorBlindMode)
									: step.verdict === 'reject' || step.verdict === 'blocked'
										? getCrewSemanticColor('error', theme, colorBlindMode)
										: theme.colors.textDim;
							const safeSummary = sanitizeBoardDisplayText(step.summary);
							const safeWire = step.wireTag ? sanitizeBoardDisplayText(step.wireTag) : step.kind;

							return (
								<li
									key={`${step.stepIndex}-${step.postNumber ?? 'live'}`}
									className="rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
								>
									<button
										type="button"
										onClick={() => toggleStepExpanded(step.stepIndex)}
										aria-expanded={isOpen}
										className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs"
									>
										{isOpen ? (
											<ChevronDown
												className="w-3.5 h-3.5 shrink-0"
												style={{ color: theme.colors.textDim }}
												aria-hidden="true"
											/>
										) : (
											<ChevronRight
												className="w-3.5 h-3.5 shrink-0"
												style={{ color: theme.colors.textDim }}
												aria-hidden="true"
											/>
										)}
										<span
											className="text-2xs tabular-nums shrink-0"
											style={{ color: theme.colors.textDim }}
										>
											{step.postNumber !== null ? `#${step.postNumber}` : `S${step.stepIndex + 1}`}
										</span>
										<span
											className="text-2xs font-mono px-1.5 py-0.5 rounded border shrink-0"
											style={{
												borderColor: verdictColor,
												color: verdictColor,
												backgroundColor: theme.colors.bgSidebar,
											}}
										>
											{safeWire}
										</span>
										<span className="text-2xs shrink-0" style={{ color: theme.colors.textDim }}>
											{step.fromNodeId} -&gt; {step.toNodeId}
										</span>
										<span className="truncate flex-1" style={{ color: theme.colors.textMain }}>
											{safeSummary}
										</span>
										{step.timestampMs && (
											<span
												className="text-2xs tabular-nums shrink-0"
												style={{ color: theme.colors.textDim }}
											>
												{formatRelativeTime(step.timestampMs)}
											</span>
										)}
									</button>

									{isOpen && (
										<div
											className="px-3 pb-2.5 pt-1 border-t text-xs space-y-1"
											style={{
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
										>
											<p className="whitespace-pre-wrap break-words">{safeSummary}</p>
											<div
												className="flex flex-wrap gap-3 text-2xs tabular-nums"
												style={{ color: theme.colors.textDim }}
											>
												<span>Verdict: {step.verdict}</span>
												{step.latencyMs !== null && (
													<span>Latency: {Math.round(step.latencyMs)}ms</span>
												)}
											</div>
										</div>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</section>
		</div>
	);
}
