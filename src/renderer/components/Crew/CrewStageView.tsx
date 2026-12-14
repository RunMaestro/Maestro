/**
 * CrewStageView - Surface 1 ("Live Stage") of Maestro Crew HQ.
 *
 * Clean tabbed architecture (no giant vertical wall):
 * - When a user clicks into a Maestro session: lands directly on that session's tabbed
 *   workspace with `Team Roster` as the first default tab (team member names + who is active,
 *   clicking any member shows their transactions/actions and metadata below), plus switchable
 *   `Agents & Tabs`, `Workflow & Gates`, and `Board Stream` tabs.
 * - At top-level Live Stage (before clicking into a session): provides switchable tabs for
 *   `Sessions` (Active Sessions Directory when local sessions exist), `Team Roster`,
 *   `Workflow & Gates` (Task Progress, actionable Fault Inspector, Pushbacks, Watchdog,
 *   UML DAG + Slice Drawer, Save Draft Playbook), and `Board Stream`.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (strictly `theme.colors.*` + `getCrewSemanticColor`).
 * - Zero raw HTML injection (declarative React text nodes only).
 * - Zero em/en dashes (ASCII `-` only).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
	Activity,
	AlertTriangle,
	BookmarkPlus,
	ChevronDown,
	ChevronRight,
	Clock,
	Eye,
	FileText,
	GitBranch,
	Sparkles,
	Users,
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
import { buildSampleCrewRoster, buildSampleCrewTask, useCrewStore } from '../../stores/crewStore';
import { useModalStore } from '../../stores/modalStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useTabStore } from '../../stores/tabStore';
import { useThoughtStreamStore } from '../../stores/thoughtStreamStore';
import { useComposerInputStore } from '../../stores/composerInputStore';
import { notifyToast } from '../../stores/notificationStore';
import { safeClipboardWrite } from '../../utils/clipboard';
import { useCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { isSessionRemote } from '../../utils/sessionHelpers';
import { CrewProgressBar, diagnoseTaskFaults } from './CrewProgressBar';
import { CrewLiveSessionsPanel, type CrewSessionSubTab } from './CrewLiveSessionsPanel';
import { CrewSessionRosterTab } from './CrewSessionRosterTab';
import { CrewHandoffPill } from './CrewTransactionsFeed';
import { detectSessionOperatingPersonas, type DetectedOperatingPersona } from './crewLiveActivity';
import { CrewUmlDiagram } from './CrewUmlDiagram';
import { CrewPushbackStrip } from './CrewPushbackStrip';
import { CrewWatchdogBadge } from './CrewWatchdogBadge';
import { PlaybookNameModal } from '../PlaybookNameModal';
import {
	CrewStatusIcon,
	getCrewNodeStatusVisual,
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	getPersonaSubtitle,
	sanitizeBoardDisplayText,
} from './crewTheme';
import { transparentize } from '../../../shared/colorContrast';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';

export type CrewTopStageTab = 'sessions' | 'roster' | 'workflow' | 'board';

interface PendingFixOverwriteState {
	taskId: string | null;
	sessionId: string;
	sessionName: string;
	tabId: string;
	prompt: string;
	existingDraft: string;
	existingDraftPreview: string;
}

function readLiveUnsentDraft(
	liveSession: { aiTabs?: Array<{ id: string; inputValue?: string }> },
	tabId: string
): string {
	const targetTab = (liveSession.aiTabs ?? []).find((t) => t.id === tabId);
	const composerState = useComposerInputStore.getState();
	const rawDraft =
		composerState.aiValueTabId === tabId ? composerState.aiValue : (targetTab?.inputValue ?? '');
	return rawDraft.trim();
}

export interface CrewStageViewProps {
	theme: Theme;
	colorBlindMode: boolean;
	paused: boolean;
	boardFilterInputRef?: RefObject<HTMLInputElement>;
	onOpenDossier?: (personaId: string) => void;
	onParkForTabJump?: () => void;
}

export function CrewStageView({
	theme,
	colorBlindMode,
	paused,
	boardFilterInputRef,
	onOpenDossier,
	onParkForTabJump,
}: CrewStageViewProps) {
	const roster = useCrewStore((s) => s.roster);
	const tasks = useCrewStore((s) => s.tasks);
	const selectedTaskId = useCrewStore((s) => s.selectedTaskId);
	const setSelectedTaskId = useCrewStore((s) => s.setSelectedTaskId);
	const selectedLiveSessionId = useCrewStore((s) => s.selectedLiveSessionId);
	const graph = useCrewStore((s) => s.graph);
	const graphSanitized = useCrewStore((s) => s.graphSanitized);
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
	const federationLoading = useCrewStore((s) => s.federationLoading);
	const selectFederationPeer = useCrewStore((s) => s.selectFederationPeer);
	const liveSessions = useSessionStore((s) => s.sessions);
	const thoughtBuffers = useThoughtStreamStore((s) => s.buffers);

	const isViewingHostedPeer = Boolean(selectedPeerId);
	const activeHostedPeer = useMemo(
		() => federationPeers.find((p) => p.peerId === selectedPeerId) ?? null,
		[federationPeers, selectedPeerId]
	);
	const hostedReadOnlyReason = activeHostedPeer
		? `Hosted on ${activeHostedPeer.hostLabel} (read-only mirror). Manage Crew directly on that host.`
		: 'Hosted read-only mirror. Manage Crew directly on that host.';

	const hasLocalSessions = !isViewingHostedPeer && !sampleRunActive && liveSessions.length > 0;
	const drilledSession = useMemo(() => {
		if (!hasLocalSessions || !selectedLiveSessionId) return null;
		return liveSessions.find((s) => s.id === selectedLiveSessionId) ?? null;
	}, [hasLocalSessions, selectedLiveSessionId, liveSessions]);
	const isDrilledIntoSession = Boolean(drilledSession);

	const { hash: drilledSessionWsHash } = useCrewWorkspaceHash({
		path: drilledSession ? drilledSession.cwd || drilledSession.projectRoot || null : null,
		isRemote: isSessionRemote(drilledSession),
		enabled: Boolean(drilledSession),
	});

	const [topStageTab, setTopStageTab] = useState<CrewTopStageTab>(() =>
		hasLocalSessions ? 'sessions' : 'workflow'
	);
	const [sessionSubTab, setSessionSubTab] = useState<CrewSessionSubTab>('roster');
	const [nowMs, setNowMs] = useState(() => Date.now());
	const [expandedStepIndices, setExpandedStepIndices] = useState<Set<number>>(() => new Set());
	const [playbookNameModalOpen, setPlaybookNameModalOpen] = useState(false);
	const [hostedSelectedTaskId, setHostedSelectedTaskId] = useState<string | null>(null);
	const [hostedSelectedNodeId, setHostedSelectedNodeId] = useState<string | null>(null);
	const [draftPlaybookPreviewState, setDraftPlaybookPreviewState] = useState<{
		receipt: CrewPlaybookExportReceipt;
		taskId: string;
		sessionId: string | undefined;
		sanitized: boolean;
		playbookName: string;
		contentFingerprint: string | undefined;
	} | null>(null);
	const playbookPreviewReqSeqRef = useRef(0);
	const [showAllTasks, setShowAllTasks] = useState(false);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode, [
		theme.colors.bgMain,
		theme.colors.bgSidebar,
		theme.colors.bgActivity,
		transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
	]);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const [exportingPlaybook, setExportingPlaybook] = useState(false);
	const [pendingFixOverwrite, setPendingFixOverwrite] = useState<PendingFixOverwriteState | null>(
		null
	);

	// Keep top-level default tab valid when live sessions appear/disappear or Sample Run toggles
	useEffect(() => {
		if (sampleRunActive || isViewingHostedPeer) {
			if (topStageTab === 'sessions') {
				setTopStageTab('workflow');
			}
			return;
		}
		if (!hasLocalSessions && topStageTab === 'sessions') {
			setTopStageTab('workflow');
		}
	}, [sampleRunActive, isViewingHostedPeer, hasLocalSessions, topStageTab]);

	const sampleTask = useMemo(
		() => (sampleRunActive ? buildSampleCrewTask() : null),
		[sampleRunActive]
	);
	const sampleRoster = useMemo(
		() => (sampleRunActive ? buildSampleCrewRoster(roster) : null),
		[sampleRunActive, roster]
	);

	const allEffectiveTasks: CrewTaskSession[] = useMemo(() => {
		if (sampleTask) return [sampleTask];
		if (isViewingHostedPeer) {
			return federationSnapshot?.peerId === selectedPeerId ? federationSnapshot.tasks : [];
		}
		return tasks;
	}, [sampleTask, isViewingHostedPeer, federationSnapshot, selectedPeerId, tasks]);

	const effectiveTasks: CrewTaskSession[] = useMemo(() => {
		if (!drilledSession) return allEffectiveTasks;
		const resolvedHash = drilledSessionWsHash;
		return allEffectiveTasks.filter((t) => {
			if (t.maestroSessionId) {
				return t.maestroSessionId === drilledSession.id;
			}
			return Boolean(resolvedHash && t.workspaceHash === resolvedHash);
		});
	}, [drilledSession, drilledSessionWsHash, allEffectiveTasks]);

	// Reset peer-local selection whenever switching federation peers or returning to Local.
	useEffect(() => {
		setHostedSelectedTaskId(null);
		setHostedSelectedNodeId(null);
	}, [selectedPeerId]);

	const activeTask: CrewTaskSession | null = useMemo(() => {
		if (sampleTask) return sampleTask;
		const preferredTaskId = isViewingHostedPeer ? hostedSelectedTaskId : selectedTaskId;
		if (preferredTaskId) {
			return effectiveTasks.find((t) => t.taskId === preferredTaskId) ?? effectiveTasks[0] ?? null;
		}
		return effectiveTasks[0] ?? null;
	}, [sampleTask, isViewingHostedPeer, hostedSelectedTaskId, selectedTaskId, effectiveTasks]);

	const effectiveSelectedNodeId = isViewingHostedPeer ? hostedSelectedNodeId : selectedNodeId;

	const handleSelectTask = useCallback(
		(taskId: string | null) => {
			if (isViewingHostedPeer) {
				setHostedSelectedTaskId(taskId);
				setHostedSelectedNodeId(null);
				return;
			}
			setSelectedTaskId(taskId);
		},
		[isViewingHostedPeer, setSelectedTaskId]
	);

	const handleSelectNode = useCallback(
		(nodeId: string | null) => {
			if (isViewingHostedPeer) {
				setHostedSelectedNodeId(nodeId);
				return;
			}
			setSelectedNodeId(nodeId);
		},
		[isViewingHostedPeer, setSelectedNodeId]
	);

	const handleHostedAtStepNoop = useCallback((_step: number | null) => {
		// Hosted peer snapshots are live-head mirrors without local time-travel projection.
	}, []);

	const activeTaskId = activeTask?.taskId ?? null;
	const activeTaskSessionId = activeTask?.maestroSessionId ?? undefined;

	// When drilled into a session whose workspace hash resolves after click, sync selectedTaskId
	// to the matched task so its graph loads and Workflow/Board Stream stay strictly scoped.
	useEffect(() => {
		if (isDrilledIntoSession && activeTask && selectedTaskId !== activeTask.taskId) {
			setSelectedTaskId(activeTask.taskId);
		}
	}, [isDrilledIntoSession, activeTask, selectedTaskId, setSelectedTaskId]);

	const effectivePushbacks = useMemo(() => {
		if (isViewingHostedPeer) return [];
		if (isDrilledIntoSession) {
			if (!activeTask) return [];
			return pushbacks.filter((pb) => pb.taskId === activeTask.taskId);
		}
		return pushbacks;
	}, [isViewingHostedPeer, isDrilledIntoSession, activeTask, pushbacks]);

	const openPushbackCount = useMemo(
		() => effectivePushbacks.filter((pb) => pb.status === 'open').length,
		[effectivePushbacks]
	);
	const hasOpenPushbacks = openPushbackCount > 0;

	// Invalidate any playbook preview or in-flight preview request whenever the selected
	// task or its review inputs change so confirmation can never save an unreviewed task.
	useEffect(() => {
		playbookPreviewReqSeqRef.current += 1;
		setDraftPlaybookPreviewState(null);
		setPlaybookNameModalOpen(false);
		setExportingPlaybook(false);
	}, [activeTaskId, activeTaskSessionId, sanitizedShareMode, isViewingHostedPeer, sampleRunActive]);

	const matchingDraftPreview =
		draftPlaybookPreviewState &&
		activeTask &&
		!isViewingHostedPeer &&
		!sampleRunActive &&
		draftPlaybookPreviewState.taskId === activeTask.taskId &&
		draftPlaybookPreviewState.sessionId === (activeTask.maestroSessionId ?? undefined) &&
		draftPlaybookPreviewState.sanitized === sanitizedShareMode
			? draftPlaybookPreviewState
			: null;
	const draftPlaybookPreview = matchingDraftPreview?.receipt ?? null;

	// Hosted peer views NEVER fall back to the local graph; drilled sessions never render another
	// task's stale graph while a newly matched task graph is loading; and non-sanitized graphs
	// never render while Sanitized Share Mode is active (or vice versa).
	const graphMatchesSanitizedMode = sampleRunActive
		? true
		: sanitizedShareMode
			? graphSanitized === true
			: graphSanitized !== true;
	const modeSafeGraph = graph && graphMatchesSanitizedMode ? graph : null;
	const effectiveGraph: CrewGraphModel | null = isViewingHostedPeer
		? activeTask && federationSnapshot?.peerId === selectedPeerId
			? (federationSnapshot.graphsByTaskId?.[activeTask.taskId] ?? null)
			: null
		: isDrilledIntoSession
			? activeTask && modeSafeGraph?.taskId === activeTask.taskId
				? modeSafeGraph
				: null
			: activeTask && modeSafeGraph && modeSafeGraph.taskId !== activeTask.taskId
				? null
				: modeSafeGraph;

	const diagramGraph: CrewGraphModel | null = useMemo(() => {
		if (!effectiveGraph) return null;
		if (!isViewingHostedPeer) return effectiveGraph;
		// Hosted peer snapshots are live-head mirrors; disable replay scrubbing so interacting
		// with a peer view never mutates local graph or replay state.
		return { ...effectiveGraph, totalSteps: 0, atStep: null };
	}, [effectiveGraph, isViewingHostedPeer]);

	const activeFaultCount = useMemo(
		() => (activeTask ? diagnoseTaskFaults(activeTask, effectiveGraph).length : 0),
		[activeTask, effectiveGraph]
	);

	const effectiveRoster: CrewPersonaProfile[] = useMemo(() => {
		if (sampleRoster) return sampleRoster;
		if (isViewingHostedPeer) {
			return federationSnapshot?.peerId === selectedPeerId ? federationSnapshot.roster : [];
		}
		return roster;
	}, [sampleRoster, isViewingHostedPeer, federationSnapshot, selectedPeerId, roster]);

	// Detect Crew personas actively operating across live Maestro sessions
	const liveOperatingByPersona = useMemo(() => {
		const map = new Map<string, DetectedOperatingPersona>();
		if (sampleRunActive || isViewingHostedPeer) return map;
		for (const session of liveSessions) {
			const detected = detectSessionOperatingPersonas(
				session,
				thoughtBuffers[session.id],
				effectiveRoster
			);
			for (const op of detected) {
				const prev = map.get(op.personaId);
				if (!prev || (!prev.isWorking && op.isWorking)) {
					map.set(op.personaId, op);
				}
			}
		}
		return map;
	}, [sampleRunActive, isViewingHostedPeer, liveSessions, thoughtBuffers, effectiveRoster]);

	const activeLiveSessionCount = useMemo(
		() =>
			liveSessions.filter((s) => s.state === 'busy' || s.aiTabs.some((t) => t.state === 'busy'))
				.length,
		[liveSessions]
	);

	// 1-second timer only while global Team Roster tab is active and a session is busy
	useEffect(() => {
		if (
			paused ||
			isDrilledIntoSession ||
			topStageTab !== 'roster' ||
			activeLiveSessionCount === 0
		) {
			return;
		}
		setNowMs(Date.now());
		const id = setInterval(() => setNowMs(Date.now()), 1000);
		return () => clearInterval(id);
	}, [paused, isDrilledIntoSession, topStageTab, activeLiveSessionCount]);

	const activeRosterCount = useMemo(() => {
		let count = 0;
		const seen = new Set<string>();
		for (const [id, op] of liveOperatingByPersona.entries()) {
			if (op.isWorking) {
				seen.add(id);
				count += 1;
			}
		}
		for (const p of effectiveRoster) {
			if (
				!seen.has(p.id) &&
				(p.engagementStatus === 'engaged' ||
					p.engagementStatus === 'verifying' ||
					p.engagementStatus === 'blocked')
			) {
				count += 1;
			}
		}
		return count;
	}, [liveOperatingByPersona, effectiveRoster]);

	const selectedNode: CrewGraphNode | null = useMemo(() => {
		if (!effectiveGraph || !effectiveSelectedNodeId) return null;
		return effectiveGraph.nodes.find((n) => n.id === effectiveSelectedNodeId) ?? null;
	}, [effectiveGraph, effectiveSelectedNodeId]);

	const targetFixSession = useMemo(() => {
		if (liveSessions.length === 0) return null;
		if (selectedLiveSessionId) {
			const drilled = liveSessions.find((s) => s.id === selectedLiveSessionId);
			if (drilled) return drilled;
		}
		if (activeTask?.maestroSessionId) {
			const exact = liveSessions.find((s) => s.id === activeTask.maestroSessionId);
			if (exact) return exact;
		}
		if (activeTask?.workspaceLabel) {
			const byWorkspace = liveSessions.find((s) =>
				s.cwd?.toLowerCase().endsWith(activeTask.workspaceLabel.toLowerCase())
			);
			if (byWorkspace) return byWorkspace;
		}
		const activeId = useSessionStore.getState().activeSessionId;
		return liveSessions.find((s) => s.id === activeId) ?? liveSessions[0] ?? null;
	}, [
		liveSessions,
		selectedLiveSessionId,
		activeTask?.maestroSessionId,
		activeTask?.workspaceLabel,
	]);

	const targetFixTabId = useMemo(() => {
		if (!targetFixSession || isViewingHostedPeer || sampleRunActive) return null;
		const tabs = targetFixSession.aiTabs ?? [];
		if (activeTask?.maestroTabId) {
			return tabs.some((t) => t.id === activeTask.maestroTabId) ? activeTask.maestroTabId : null;
		}
		if (targetFixSession.activeTabId && tabs.some((t) => t.id === targetFixSession.activeTabId)) {
			return targetFixSession.activeTabId;
		}
		return tabs[0]?.id ?? null;
	}, [targetFixSession, isViewingHostedPeer, sampleRunActive, activeTask?.maestroTabId]);

	// Auto-dismiss any open unsent-draft overwrite confirmation when the active Crew task,
	// target session/tab, or view mode changes so a stale banner can never overwrite a different tab.
	useEffect(() => {
		setPendingFixOverwrite(null);
	}, [
		activeTaskId,
		activeTaskSessionId,
		selectedLiveSessionId,
		targetFixSession?.id,
		targetFixTabId,
		isViewingHostedPeer,
		sampleRunActive,
	]);

	const resolveLiveFixTarget = useCallback(() => {
		const crewState = useCrewStore.getState();
		const sessionStore = useSessionStore.getState();
		const currentSessions = sessionStore.sessions;
		if (crewState.selectedPeerId || crewState.sampleRunActive || currentSessions.length === 0) {
			return { taskId: activeTaskId, session: null, tabId: null };
		}
		const currentSelectedLiveSessionId = crewState.selectedLiveSessionId;
		const scopedTasks = currentSelectedLiveSessionId
			? crewState.tasks.filter((t) => {
					if (t.maestroSessionId) {
						return t.maestroSessionId === currentSelectedLiveSessionId;
					}
					return Boolean(drilledSessionWsHash && t.workspaceHash === drilledSessionWsHash);
				})
			: crewState.tasks;
		const currentTask =
			(crewState.selectedTaskId
				? scopedTasks.find((t) => t.taskId === crewState.selectedTaskId)
				: null) ??
			scopedTasks[0] ??
			null;
		const resolvedTaskId = currentTask?.taskId ?? null;

		let resolvedSession: (typeof currentSessions)[number] | null = null;
		if (currentSelectedLiveSessionId) {
			resolvedSession = currentSessions.find((s) => s.id === currentSelectedLiveSessionId) ?? null;
		}
		if (!resolvedSession && currentTask?.maestroSessionId) {
			resolvedSession = currentSessions.find((s) => s.id === currentTask.maestroSessionId) ?? null;
		}
		if (!resolvedSession && currentTask?.workspaceLabel) {
			const wsLower = currentTask.workspaceLabel.toLowerCase();
			resolvedSession = currentSessions.find((s) => s.cwd?.toLowerCase().endsWith(wsLower)) ?? null;
		}
		if (!resolvedSession) {
			resolvedSession =
				currentSessions.find((s) => s.id === sessionStore.activeSessionId) ??
				currentSessions[0] ??
				null;
		}
		if (!resolvedSession) {
			return { taskId: resolvedTaskId, session: null, tabId: null };
		}
		const liveTabs = resolvedSession.aiTabs ?? [];
		const resolvedTabId = currentTask?.maestroTabId
			? liveTabs.some((t) => t.id === currentTask.maestroTabId)
				? currentTask.maestroTabId
				: null
			: resolvedSession.activeTabId && liveTabs.some((t) => t.id === resolvedSession.activeTabId)
				? resolvedSession.activeTabId
				: (liveTabs[0]?.id ?? null);
		return { taskId: resolvedTaskId, session: resolvedSession, tabId: resolvedTabId };
	}, [activeTaskId, drilledSessionWsHash]);

	const stageFixPromptIntoTab = useCallback(
		(prompt: string, confirmedOverwrite?: PendingFixOverwriteState) => {
			if (isViewingHostedPeer || sampleRunActive) {
				setPendingFixOverwrite(null);
				return;
			}
			const crewState = useCrewStore.getState();
			if (crewState.selectedPeerId || crewState.sampleRunActive) {
				setPendingFixOverwrite(null);
				return;
			}
			const sessionStore = useSessionStore.getState();
			const liveTarget = resolveLiveFixTarget();
			const liveSession = liveTarget.session;
			const candidateTabId = liveTarget.tabId;

			if (confirmedOverwrite) {
				// Re-verify originating { taskId, sessionId, tabId } and unsent draft snapshot
				// against live store state so an open confirmation can never overwrite a different
				// tab or an edited, unreviewed draft.
				if (
					!liveSession ||
					!candidateTabId ||
					liveTarget.taskId !== confirmedOverwrite.taskId ||
					liveSession.id !== confirmedOverwrite.sessionId ||
					candidateTabId !== confirmedOverwrite.tabId
				) {
					setPendingFixOverwrite(null);
					notifyToast({
						color: 'orange',
						title: 'Crew Fault Fix',
						message:
							'Target task, session, or AI tab changed before confirmation. Review and click Ask Agent to Fix again.',
					});
					return;
				}
				const currentDraft = readLiveUnsentDraft(liveSession, candidateTabId);
				if (currentDraft !== confirmedOverwrite.existingDraft) {
					if (currentDraft.length > 0 && currentDraft !== confirmedOverwrite.prompt.trim()) {
						setPendingFixOverwrite({
							...confirmedOverwrite,
							sessionName: liveSession.name,
							existingDraft: currentDraft,
							existingDraftPreview:
								currentDraft.length > 100 ? `${currentDraft.slice(0, 100)}...` : currentDraft,
						});
						notifyToast({
							color: 'orange',
							title: 'Draft Changed',
							message: `Unsent draft in ${liveSession.name} changed while confirmation was open. Review the updated draft before replacing.`,
						});
					} else {
						setPendingFixOverwrite(null);
						notifyToast({
							color: 'orange',
							title: 'Draft Changed',
							message: `Unsent draft in ${liveSession.name} changed while confirmation was open. Click Ask Agent to Fix again to stage the prompt.`,
						});
					}
					return;
				}
			} else {
				if (!liveSession) {
					notifyToast({
						color: 'orange',
						title: 'Crew Fault Fix',
						message: 'No Maestro agent session available to stage the fix prompt.',
					});
					return;
				}
				if (!candidateTabId) {
					notifyToast({
						color: 'orange',
						title: 'Crew Fault Fix',
						message: `Target AI tab is no longer open in ${liveSession.name}. Use Copy Fix Prompt instead.`,
					});
					return;
				}
				// Guard against silently overwriting unsent draft text in the target tab (I12).
				const existingDraft = readLiveUnsentDraft(liveSession, candidateTabId);
				if (existingDraft.length > 0 && existingDraft !== prompt.trim()) {
					setPendingFixOverwrite({
						taskId: liveTarget.taskId,
						sessionId: liveSession.id,
						sessionName: liveSession.name,
						tabId: candidateTabId,
						prompt,
						existingDraft,
						existingDraftPreview:
							existingDraft.length > 100 ? `${existingDraft.slice(0, 100)}...` : existingDraft,
					});
					return;
				}
			}

			setPendingFixOverwrite(null);
			const previousActiveSessionId = sessionStore.activeSessionId;
			sessionStore.setActiveSessionId(liveSession.id);
			const selectedTab = useTabStore.getState().selectTab(candidateTabId);
			if (!selectedTab) {
				if (
					previousActiveSessionId &&
					useSessionStore.getState().sessions.some((s) => s.id === previousActiveSessionId)
				) {
					useSessionStore.getState().setActiveSessionId(previousActiveSessionId);
				}
				notifyToast({
					color: 'orange',
					title: 'Crew Fault Fix',
					message: `Could not activate target AI tab in ${liveSession.name}. Use Copy Fix Prompt instead.`,
				});
				return;
			}
			useSessionStore.getState().setSessions((prev) =>
				prev.map((s) =>
					s.id !== liveSession.id
						? s
						: {
								...s,
								aiTabs: s.aiTabs.map((t) =>
									t.id === candidateTabId ? { ...t, inputValue: prompt } : t
								),
							}
				)
			);
			useComposerInputStore.getState().loadAiDraft(candidateTabId, prompt, 'off');
			notifyToast({
				color: 'green',
				title: 'Fix Prompt Staged',
				message: `Loaded fault fix prompt into ${liveSession.name} - press Enter to send.`,
			});
			onParkForTabJump?.();
		},
		[isViewingHostedPeer, sampleRunActive, resolveLiveFixTarget, onParkForTabJump]
	);

	const handleStageFixPrompt = useCallback(
		(prompt: string) => stageFixPromptIntoTab(prompt),
		[stageFixPromptIntoTab]
	);

	const handleCopyFixPrompt = useCallback(async (prompt: string) => {
		const copied = await safeClipboardWrite(prompt);
		if (copied) {
			notifyToast({
				color: 'green',
				title: 'Fix Prompt Copied',
				message: 'Copied fault diagnostic & fix prompt to clipboard.',
			});
			return;
		}
		notifyToast({
			color: 'theme',
			title: 'Fix Prompt Ready',
			message: `Generated ${prompt.length}-char diagnostic fix prompt.`,
		});
	}, []);

	const handleInspectBoardStream = useCallback(() => {
		if (isDrilledIntoSession) {
			setSessionSubTab('board');
		} else {
			setTopStageTab('board');
		}
	}, [isDrilledIntoSession]);

	const handleStartSampleRun = useCallback(() => {
		setSampleRunActive(true);
		setTopStageTab('workflow');
	}, [setSampleRunActive]);

	const handleJumpToSessionTab = useCallback(
		(sessionId: string, tabId?: string) => {
			if (isViewingHostedPeer) return;
			const sessionStore = useSessionStore.getState();
			const targetSession = sessionStore.sessions.find((s) => s.id === sessionId);
			if (!targetSession) {
				notifyToast({
					color: 'orange',
					title: 'Crew Stage',
					message: 'That Maestro session is no longer open.',
				});
				return;
			}
			if (tabId && !(targetSession.aiTabs ?? []).some((t) => t.id === tabId)) {
				notifyToast({
					color: 'orange',
					title: 'Crew Stage',
					message: `Target AI tab is no longer open in ${targetSession.name}.`,
				});
				return;
			}
			const previousActiveSessionId = sessionStore.activeSessionId;
			sessionStore.setActiveSessionId(targetSession.id);
			if (tabId) {
				const selectedTab = useTabStore.getState().selectTab(tabId);
				if (!selectedTab) {
					if (
						previousActiveSessionId &&
						useSessionStore.getState().sessions.some((s) => s.id === previousActiveSessionId)
					) {
						useSessionStore.getState().setActiveSessionId(previousActiveSessionId);
					}
					notifyToast({
						color: 'orange',
						title: 'Crew Stage',
						message: `Could not activate target AI tab in ${targetSession.name}.`,
					});
					return;
				}
			}
			onParkForTabJump?.();
		},
		[isViewingHostedPeer, onParkForTabJump]
	);

	const handleJumpToTab = useCallback(
		(node?: CrewGraphNode) => {
			if (isViewingHostedPeer) return;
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
			handleJumpToSessionTab(activeTask.maestroSessionId, activeTask.maestroTabId ?? undefined);
		},
		[isViewingHostedPeer, activeTask, handleJumpToSessionTab]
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
			const copied = await safeClipboardWrite(result.content);
			if (copied) {
				notifyToast({
					color: 'green',
					title: 'Diagram Exported',
					message: `Copied ${format.toUpperCase()} diagram${result.sanitized ? ' (sanitized)' : ''} to clipboard.`,
				});
			} else {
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
		const steps = effectiveGraph?.sequenceSteps ?? [];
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
	}, [effectiveGraph?.sequenceSteps, boardFilterQuery, boardPersonaFilter]);

	const handleRetry = useCallback(() => {
		if (isViewingHostedPeer && selectedPeerId) {
			void selectFederationPeer(selectedPeerId);
			return;
		}
		if (activeTask && !sampleRunActive) {
			void loadTaskGraph(activeTask.taskId, atStep);
		} else {
			void loadSnapshot();
		}
	}, [
		isViewingHostedPeer,
		selectedPeerId,
		selectFederationPeer,
		activeTask,
		sampleRunActive,
		loadTaskGraph,
		atStep,
		loadSnapshot,
	]);

	const banterEnabled =
		!isViewingHostedPeer && (settings?.defaultBanterLevel ?? 'playful') !== 'off';
	const boardStepCount = effectiveGraph?.sequenceSteps.length ?? 0;

	// -------------------------------------------------------------------------
	// Reusable Tab Content: Workflow, Faults & UML Gates
	// -------------------------------------------------------------------------
	const workflowTabContent = (
		<div className="space-y-3" data-testid="crew-workflow-tab-panel">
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
									color: accentText,
								}}
							>
								<Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
								Sandboxed Sample Run Preview (read-only, never writes to local stats)
							</span>
						) : (
							<>
								{(showAllTasks ? effectiveTasks : effectiveTasks.slice(0, 6)).map((t) => {
									const isActive = t.taskId === activeTask?.taskId;
									return (
										<button
											key={t.taskId}
											type="button"
											onClick={() => handleSelectTask(t.taskId)}
											className="px-2.5 py-1 rounded border text-xs truncate max-w-[260px]"
											style={{
												backgroundColor: isActive ? theme.colors.accentDim : theme.colors.bgSidebar,
												borderColor: isActive ? theme.colors.accent : theme.colors.border,
												color: isActive ? accentText : theme.colors.textMain,
											}}
										>
											{t.title}
										</button>
									);
								})}
								{effectiveTasks.length > 6 && (
									<button
										type="button"
										onClick={() => setShowAllTasks((prev) => !prev)}
										className="px-2 py-1 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: accentText,
										}}
										data-testid="crew-stage-tasks-show-more"
									>
										{showAllTasks ? 'Show fewer' : `+${effectiveTasks.length - 6} more`}
									</button>
								)}
							</>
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

			{/* Segmented Task Progress Bar + Actionable Fault Inspector + Save Draft Playbook */}
			{activeTask && (
				<div className="space-y-2">
					{/* Unsent draft overwrite confirmation banner for Ask Agent to Fix (I12) */}
					{pendingFixOverwrite && pendingFixOverwrite.taskId === activeTaskId && (
						<div
							className="rounded-lg border px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: getCrewSemanticColor('warning', theme, colorBlindMode),
								color: theme.colors.textMain,
							}}
							role="alert"
							data-testid="crew-stage-fix-overwrite-confirm"
						>
							<div className="min-w-0 flex-1 space-y-0.5">
								<div className="font-semibold" style={{ color: warningText }}>
									Replace unsent draft in{' '}
									{sanitizeBoardDisplayText(pendingFixOverwrite.sessionName)}?
								</div>
								<div className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
									Existing draft: &ldquo;
									{sanitizeBoardDisplayText(pendingFixOverwrite.existingDraftPreview)}&rdquo;
								</div>
							</div>
							<div className="flex items-center gap-1.5 shrink-0">
								<button
									type="button"
									onClick={() =>
										stageFixPromptIntoTab(pendingFixOverwrite.prompt, pendingFixOverwrite)
									}
									className="px-2.5 py-1 rounded text-2xs font-semibold"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
									data-testid="crew-stage-fix-overwrite-replace-btn"
								>
									Replace Draft
								</button>
								<button
									type="button"
									onClick={() => {
										void handleCopyFixPrompt(pendingFixOverwrite.prompt);
										setPendingFixOverwrite(null);
									}}
									className="px-2.5 py-1 rounded border text-2xs font-medium"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-stage-fix-overwrite-copy-btn"
								>
									Copy Fix Prompt
								</button>
								<button
									type="button"
									onClick={() => setPendingFixOverwrite(null)}
									className="px-2 py-1 rounded border text-2xs"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									data-testid="crew-stage-fix-overwrite-cancel-btn"
								>
									Cancel
								</button>
							</div>
						</div>
					)}

					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex-1 min-w-0">
							<CrewProgressBar
								theme={theme}
								colorBlindMode={colorBlindMode}
								task={activeTask}
								graph={effectiveGraph}
								onSelectNode={handleSelectNode}
								onStageFixPrompt={
									!isViewingHostedPeer && !sampleRunActive ? handleStageFixPrompt : undefined
								}
								onCopyFixPrompt={handleCopyFixPrompt}
								onInspectBoardStream={handleInspectBoardStream}
								canStageFixInAgent={
									Boolean(targetFixTabId) && !isViewingHostedPeer && !sampleRunActive
								}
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
										color: accentText,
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
										style={{ color: warningText }}
									>
										{draftPlaybookPreview.untrustedBanner || PLAYBOOK_UNTRUSTED_HEADER}
									</span>
								</div>
								<button
									type="button"
									onClick={() => setDraftPlaybookPreviewState(null)}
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
										<div className="font-semibold mb-1" style={{ color: accentText }}>
											{file.relativePath} ({file.taskCount} tasks)
										</div>
										{file.previewMarkdown}
									</div>
								))}
							</div>

							<div className="flex items-center justify-end gap-2">
								<button
									type="button"
									onClick={() => setDraftPlaybookPreviewState(null)}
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
									disabled={exportingPlaybook || !matchingDraftPreview}
									onClick={async () => {
										const bridge = window.maestro?.crew;
										if (!bridge?.exportDagAsPlaybook || !matchingDraftPreview) return;
										const saveSeq = ++playbookPreviewReqSeqRef.current;
										setExportingPlaybook(true);
										try {
											const saved = await bridge.exportDagAsPlaybook({
												taskId: matchingDraftPreview.taskId,
												playbookName: matchingDraftPreview.playbookName,
												sessionId: matchingDraftPreview.sessionId,
												dryRun: false,
												sanitized: matchingDraftPreview.sanitized,
												...(matchingDraftPreview.contentFingerprint
													? { expectedContentFingerprint: matchingDraftPreview.contentFingerprint }
													: {}),
											});
											if (playbookPreviewReqSeqRef.current !== saveSeq) return;
											if (saved.ok) {
												notifyToast({
													type: 'info',
													title: 'Saved Draft Playbook',
													message: `Saved Draft playbook "${saved.playbookName}" (${saved.totalTasks} tasks). Review before running.`,
												});
												setDraftPlaybookPreviewState(null);
											} else {
												if (saved.errorCode === 'CONTENT_CHANGED') {
													setDraftPlaybookPreviewState(null);
												}
												notifyToast({
													type: 'error',
													title: 'Playbook Export Rejected',
													message: saved.error ?? 'Unable to save Draft playbook.',
												});
											}
										} catch (err) {
											if (playbookPreviewReqSeqRef.current !== saveSeq) return;
											notifyToast({
												type: 'error',
												title: 'Playbook Export Failed',
												message:
													err instanceof Error ? err.message : 'Unable to save Draft playbook.',
											});
										} finally {
											if (playbookPreviewReqSeqRef.current === saveSeq) {
												setExportingPlaybook(false);
											}
										}
									}}
									className="px-2.5 py-1 rounded border text-xs font-medium"
									style={{
										backgroundColor: theme.colors.accentDim,
										borderColor: theme.colors.accent,
										color: accentText,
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
								const bridge = window.maestro?.crew;
								if (!bridge?.exportDagAsPlaybook || !activeTask) return;
								const reqSeq = ++playbookPreviewReqSeqRef.current;
								const targetTaskId = activeTask.taskId;
								const targetSessionId = activeTask.maestroSessionId ?? undefined;
								const targetSanitized = sanitizedShareMode;
								setDraftPlaybookPreviewState(null);
								setExportingPlaybook(true);
								try {
									const preview = await bridge.exportDagAsPlaybook({
										taskId: targetTaskId,
										playbookName: chosenName,
										sessionId: targetSessionId,
										dryRun: true,
										sanitized: targetSanitized,
									});
									if (playbookPreviewReqSeqRef.current !== reqSeq) return;
									if (preview.ok) {
										setDraftPlaybookPreviewState({
											receipt: preview,
											taskId: targetTaskId,
											sessionId: targetSessionId,
											sanitized: targetSanitized,
											playbookName: chosenName || preview.playbookName,
											contentFingerprint: preview.contentFingerprint,
										});
									} else {
										notifyToast({
											type: 'error',
											title: 'Cannot Export Draft Playbook',
											message: preview.error ?? 'Crew DAG did not pass export checks.',
										});
									}
								} catch (err) {
									if (playbookPreviewReqSeqRef.current !== reqSeq) return;
									notifyToast({
										type: 'error',
										title: 'Playbook Preview Failed',
										message:
											err instanceof Error ? err.message : 'Unable to preview Draft playbook.',
									});
								} finally {
									if (playbookPreviewReqSeqRef.current === reqSeq) {
										setExportingPlaybook(false);
									}
								}
							}}
						/>
					)}
				</div>
			)}

			{/* Signal-only Pushback Decision Cards (Local host only; omitted in hosted mirror & Sample Run preview [O8]) */}
			{!isViewingHostedPeer && !sampleRunActive && (
				<CrewPushbackStrip
					theme={theme}
					colorBlindMode={colorBlindMode}
					pushbacks={effectivePushbacks}
					resolvingPushbackId={resolvingPushbackId}
					focusedPushbackId={focusedPushbackId}
					lastReceipt={lastPushbackReceipt}
					onResolve={resolvePushback}
					readOnly={false}
					readOnlyReason={hostedReadOnlyReason}
					onJumpToNode={(personaId) => {
						const matchingNode = effectiveGraph?.nodes.find((n) => n.personaId === personaId);
						if (matchingNode) {
							setSelectedNodeId(matchingNode.id);
						}
					}}
					onOpenSetup={() =>
						useModalStore
							.getState()
							.openModal('settings', { tab: 'encore', settingId: 'encore-crew-setup' })
					}
				/>
			)}

			{/* Non-blocking [crew-meter] Watchdog pill (Local host only; hidden in read-only mirror & Sample Run) */}
			{!isViewingHostedPeer && !sampleRunActive && meterSnapshot && (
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
						graph={diagramGraph}
						view={diagramView}
						onViewChange={setDiagramView}
						selectedNodeId={effectiveSelectedNodeId}
						onSelectNode={handleSelectNode}
						atStep={isViewingHostedPeer ? null : atStep}
						onAtStepChange={isViewingHostedPeer ? handleHostedAtStepNoop : setAtStep}
						onExport={isViewingHostedPeer ? undefined : handleExport}
						onJumpToTab={isViewingHostedPeer ? undefined : handleJumpToTab}
						onOpenDossier={isViewingHostedPeer ? undefined : onOpenDossier}
						onStartSampleRun={isViewingHostedPeer ? undefined : handleStartSampleRun}
						onRetry={handleRetry}
						loading={isViewingHostedPeer ? federationLoading : loading || graphLoading}
						error={
							isViewingHostedPeer
								? federationSnapshot?.peerId === selectedPeerId
									? (federationSnapshot.error ?? null)
									: null
								: (graphError ?? error)
						}
						partialNotice={null}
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
								onClick={() => handleSelectNode(null)}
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

						{!isViewingHostedPeer && (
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
								{selectedNode.personaId && onOpenDossier && (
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
						)}
					</aside>
				)}
			</div>
		</div>
	);

	// -------------------------------------------------------------------------
	// Reusable Tab Content: Live Board & Handoff Stream
	// -------------------------------------------------------------------------
	const boardStreamTabContent = (
		<section
			aria-label="Live board and handoff stream"
			className="rounded-lg border p-3 space-y-2.5"
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-live-board-stream"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<FileText
						className="w-3.5 h-3.5"
						style={{ color: theme.colors.textDim }}
						aria-hidden="true"
					/>
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textMain }}
					>
						Board &amp; Handoff Stream ({boardStepCount})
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
							boardStepCount > 0 ? `${filteredSteps.length} of ${boardStepCount}` : undefined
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
								color: accentText,
							}}
						>
							Persona: {boardPersonaFilter}
							<X className="w-3 h-3" aria-hidden="true" />
						</button>
					)}
				</div>
			</div>

			{filteredSteps.length === 0 ? (
				<div className="text-xs py-3" style={{ color: theme.colors.textDim }}>
					{boardStepCount > 0
						? 'No board posts match the current filter.'
						: 'No FlashMob board handoffs recorded yet. Wire envelopes ([TASK], [DONE], [PUSHBACK]) will stream here as personas collaborate.'}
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

						const resolveBoardActor = (rawNodeId: string) => {
							const cleaned = sanitizeBoardDisplayText(rawNodeId).trim();
							const lower = cleaned.toLowerCase();
							if (lower === 'user' || lower === 'human' || lower === 'sponsor') {
								return {
									personaId: null,
									participantId: 'user',
									displayName: 'You',
									avatarDataUrl: null,
								};
							}
							const node = effectiveGraph?.nodes.find(
								(n) => n.id.toLowerCase() === lower || n.personaId?.toLowerCase() === lower
							);
							const personaKey =
								node?.personaId?.toLowerCase() ?? (lower === 'coordinator' ? 'headhoncho' : lower);
							const profile = effectiveRoster.find((p) => p.id.toLowerCase() === personaKey);
							const builtin = CREW_BUILTIN_PERSONA_CATALOG.find(
								(b) => b.id.toLowerCase() === personaKey
							);
							return {
								personaId: personaKey || null,
								participantId: personaKey || 'shared',
								displayName:
									profile?.displayName ?? builtin?.displayName ?? node?.displayName ?? cleaned,
								avatarDataUrl: profile?.avatarDataUrl ?? null,
							};
						};

						const fromActor = resolveBoardActor(step.fromNodeId);
						const toActor = resolveBoardActor(step.toNodeId);
						const railKey =
							fromActor.participantId === 'user'
								? (toActor.personaId ?? toActor.participantId)
								: (fromActor.personaId ?? fromActor.participantId);
						const railTokens = getCrewPersonaTokens(railKey, theme, colorBlindMode);

						return (
							<li
								key={`${step.stepIndex}-${step.postNumber ?? 'live'}`}
								className="rounded border"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderTopColor: theme.colors.border,
									borderRightColor: theme.colors.border,
									borderBottomColor: theme.colors.border,
									borderLeftWidth: 3.5,
									borderLeftColor: railTokens.solid,
								}}
								data-testid={`crew-board-stream-row-${step.stepIndex}`}
								data-persona-id={railKey}
								data-rail-color={railTokens.solid}
							>
								<button
									type="button"
									onClick={() => toggleStepExpanded(step.stepIndex)}
									aria-expanded={isOpen}
									className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs cursor-pointer"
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
										{step.postNumber !== null
											? `#${step.postNumber}`
											: `S${Math.max(1, step.stepIndex)}`}
									</span>
									<span
										className="text-2xs font-mono px-1.5 py-0.5 rounded border shrink-0"
										style={{
											borderColor: verdictColor,
											color: verdictColor,
											backgroundColor: theme.colors.bgMain,
										}}
									>
										{safeWire}
									</span>
									<CrewHandoffPill
										fromPersonaId={fromActor.personaId}
										fromParticipantId={fromActor.participantId}
										fromDisplayName={fromActor.displayName}
										fromAvatarDataUrl={fromActor.avatarDataUrl}
										toPersonaId={toActor.personaId}
										toParticipantId={toActor.participantId}
										toDisplayName={toActor.displayName}
										toAvatarDataUrl={toActor.avatarDataUrl}
										theme={theme}
										colorBlindMode={colorBlindMode}
										compact={true}
									/>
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
	);

	// -------------------------------------------------------------------------
	// Top-level Stage Tabs (when not drilled into an individual session)
	// -------------------------------------------------------------------------
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const topTabs: Array<{
		id: CrewTopStageTab;
		label: string;
		icon: typeof Activity;
		badge?: string;
		badgeColor?: string;
	}> = [];
	if (hasLocalSessions) {
		topTabs.push({
			id: 'sessions',
			label: 'Sessions',
			icon: Activity,
			badge:
				activeLiveSessionCount > 0
					? `${activeLiveSessionCount} active`
					: String(liveSessions.length),
			badgeColor: activeLiveSessionCount > 0 ? theme.colors.accent : undefined,
		});
	}
	topTabs.push({
		id: 'roster',
		label: 'Team Roster',
		icon: Users,
		badge: activeRosterCount > 0 ? `${activeRosterCount} active` : undefined,
		badgeColor: theme.colors.accent,
	});
	topTabs.push({
		id: 'workflow',
		label: 'Workflow & Gates',
		icon: GitBranch,
		badge:
			activeFaultCount > 0
				? `${activeFaultCount} fault${activeFaultCount === 1 ? '' : 's'}`
				: openPushbackCount > 0
					? `${openPushbackCount} open`
					: undefined,
		badgeColor:
			activeFaultCount > 0 ? errorColor : openPushbackCount > 0 ? warningColor : undefined,
	});
	topTabs.push({
		id: 'board',
		label: 'Board Stream',
		icon: FileText,
		badge: boardStepCount > 0 ? String(boardStepCount) : undefined,
	});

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
								color: !isViewingHostedPeer ? accentText : theme.colors.textDim,
							}}
							data-testid="crew-source-local-btn"
						>
							Local
						</button>
						{federationPeers.map((peer) => {
							const isSelected = selectedPeerId === peer.peerId;
							const tone: 'error' | 'warning' | 'accent' = peer.offline
								? 'error'
								: peer.stale
									? 'warning'
									: 'accent';
							const toneColor = getCrewSemanticColor(tone, theme, colorBlindMode);
							const toneTextColor = getCrewSemanticTextColor(tone, theme, colorBlindMode);
							return (
								<button
									key={peer.peerId}
									type="button"
									onClick={() => void selectFederationPeer(peer.peerId)}
									className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-2xs font-semibold"
									style={{
										backgroundColor: isSelected ? theme.colors.accentDim : theme.colors.bgActivity,
										borderColor: isSelected ? toneColor : theme.colors.border,
										color: toneTextColor,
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

			{/* Mode A: Drilled into a Maestro Session -> Dedicated Session Tabs (Default: Team Roster) */}
			{isDrilledIntoSession ? (
				<CrewLiveSessionsPanel
					theme={theme}
					colorBlindMode={colorBlindMode}
					paused={paused}
					linkedTasks={allEffectiveTasks}
					activeTask={activeTask}
					activeGraph={effectiveGraph}
					banterEnabled={banterEnabled}
					activePokeBubble={hasOpenPushbacks ? null : activePokeBubble}
					onDismissPokeBubble={() => setActivePokeBubble(null)}
					onDeskPoke={(profile) => void handleDeskPoke(profile)}
					activeSubTab={sessionSubTab}
					onActiveSubTabChange={setSessionSubTab}
					faultCount={activeFaultCount}
					openPushbackCount={openPushbackCount}
					boardStepCount={boardStepCount}
					workflowTabSlot={workflowTabContent}
					boardStreamTabSlot={boardStreamTabContent}
					onSelectCrewTask={setSelectedTaskId}
					onOpenDossier={isViewingHostedPeer ? undefined : onOpenDossier}
					onParkForTabJump={onParkForTabJump}
				/>
			) : (
				/* Mode B: Top-Level Live Stage -> Switchable Stage Tabs */
				<div className="space-y-3">
					<div
						role="tablist"
						aria-label="Live Stage views"
						className="flex flex-wrap items-center gap-1.5 border-b pb-2"
						style={{ borderColor: theme.colors.border }}
						data-testid="crew-stage-tabs"
					>
						{topTabs.map((tabItem) => {
							const Icon = tabItem.icon;
							const isSelected = topStageTab === tabItem.id;
							return (
								<button
									key={tabItem.id}
									type="button"
									role="tab"
									aria-selected={isSelected}
									onClick={() => setTopStageTab(tabItem.id)}
									className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-xs font-medium transition-colors cursor-pointer"
									style={{
										backgroundColor: isSelected ? theme.colors.accentDim : theme.colors.bgSidebar,
										borderColor: isSelected ? theme.colors.accent : theme.colors.border,
										color: isSelected ? accentText : theme.colors.textMain,
									}}
									data-testid={`crew-stage-tab-${tabItem.id}`}
								>
									<Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
									<span>{tabItem.label}</span>
									{tabItem.badge && (
										<span
											className="text-2xs px-1.5 py-0.5 rounded tabular-nums font-semibold"
											style={{
												backgroundColor: theme.colors.bgMain,
												color: tabItem.badgeColor ?? theme.colors.textDim,
											}}
										>
											{tabItem.badge}
										</span>
									)}
								</button>
							);
						})}
					</div>

					{topStageTab === 'sessions' && hasLocalSessions && (
						<div role="tabpanel" aria-label="Active Sessions">
							<CrewLiveSessionsPanel
								theme={theme}
								colorBlindMode={colorBlindMode}
								paused={paused}
								linkedTasks={allEffectiveTasks}
								activeTask={activeTask}
								activeGraph={effectiveGraph}
								banterEnabled={banterEnabled}
								activePokeBubble={hasOpenPushbacks ? null : activePokeBubble}
								onDismissPokeBubble={() => setActivePokeBubble(null)}
								onDeskPoke={(profile) => void handleDeskPoke(profile)}
								faultCount={activeFaultCount}
								openPushbackCount={openPushbackCount}
								boardStepCount={boardStepCount}
								workflowTabSlot={workflowTabContent}
								boardStreamTabSlot={boardStreamTabContent}
								onSelectCrewTask={setSelectedTaskId}
								onOpenDossier={isViewingHostedPeer ? undefined : onOpenDossier}
								onParkForTabJump={onParkForTabJump}
							/>
						</div>
					)}

					{topStageTab === 'roster' && (
						<div
							role="tabpanel"
							aria-label="Team Roster"
							className="rounded-lg border p-3"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							<CrewSessionRosterTab
								theme={theme}
								colorBlindMode={colorBlindMode}
								paused={paused}
								nowMs={nowMs}
								session={null}
								allSessions={isViewingHostedPeer || sampleRunActive ? [] : liveSessions}
								thoughtBuffers={thoughtBuffers}
								roster={effectiveRoster}
								activeTask={activeTask}
								graph={effectiveGraph}
								banterEnabled={banterEnabled}
								activePokeBubble={hasOpenPushbacks ? null : activePokeBubble}
								onDismissPokeBubble={() => setActivePokeBubble(null)}
								onDeskPoke={(profile) => void handleDeskPoke(profile)}
								onOpenDossier={isViewingHostedPeer ? undefined : onOpenDossier}
								onJumpToTab={isViewingHostedPeer ? undefined : handleJumpToSessionTab}
							/>
						</div>
					)}

					{topStageTab === 'workflow' && (
						<div role="tabpanel" aria-label="Workflow and Gates">
							{workflowTabContent}
						</div>
					)}

					{topStageTab === 'board' && (
						<div role="tabpanel" aria-label="Board Stream">
							{boardStreamTabContent}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
